import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectRunEgress } from './run-egress.mjs';
import { allocationNumber, previousAllocations, runnerDecision, BLOCKED_RUNNER_IPS,
  withRunnerPreflight, buildRunnerBlockedCard } from './runner-egress-preflight.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const env = { GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1' };
const row = ip => ({ ...env, runId: '123', runAttempt: '1', status: 'observed', ip,
  capturedAt: '2026-12-28T01:00:00.000Z', source: 'https://api.ipify.org' });

test('六个禁用IP准确匹配，最多三次分配，仅名单命中触发换机', () => {
  assert.equal(new Set(BLOCKED_RUNNER_IPS).size, 6);
  for (const ip of BLOCKED_RUNNER_IPS) {
    assert.deepEqual(runnerDecision(row(ip), 1), { allowed: false, blocked: true, terminal: false });
    assert.deepEqual(runnerDecision(row(ip), 2), { allowed: false, blocked: true, terminal: false });
    assert.deepEqual(runnerDecision(row(ip), 3), { allowed: false, blocked: true, terminal: true });
  }
  assert.deepEqual(runnerDecision(row('8.8.8.8'), 1), { allowed: true, blocked: false, terminal: false });
  assert.deepEqual(runnerDecision({ status: 'unavailable', ip: null }, 1), { allowed: false, blocked: false, terminal: true });
  assert.throws(() => runnerDecision(row('8.8.8.8'), 4));
  for (const prefix of ['audit', 'regression']) {
    assert.equal(allocationNumber(prefix), 1);
    assert.equal(allocationNumber(`${prefix}_retry_1`), 2);
    assert.equal(allocationNumber(`${prefix}_retry_2`), 3);
  }
  assert.throws(() => allocationNumber('regression_retry_3'));
});

test('换机历史限定同一run和attempt，阻止混入已运行或旧记录', () => {
  const needs = rows => ({ ...env, EGRESS_PREVIOUS_JOBS: JSON.stringify({ prior: { outputs: { egress_history: JSON.stringify(rows) } } }) });
  assert.deepEqual(previousAllocations(env, 1), []);
  assert.equal(previousAllocations(needs([row(BLOCKED_RUNNER_IPS[0])]), 2).length, 1);
  assert.throws(() => previousAllocations(env, 2));
  assert.throws(() => previousAllocations(needs([row('8.8.8.8')]), 2));
  assert.throws(() => previousAllocations(needs([{ ...row(BLOCKED_RUNNER_IPS[0]), runAttempt: '2' }]), 2));
  assert.throws(() => previousAllocations(needs([row(BLOCKED_RUNNER_IPS[0])]), 3));
});

test('预检优先IPv4，失败后查询备用服务', async () => {
  const urls = [];
  const result = await collectRunEgress({ preferIPv4: true, fetchImpl: async url => {
    urls.push(url);
    return Response.json({}, { status: 500 });
  } });
  assert.deepEqual(urls, ['https://api.ipify.org', 'https://checkip.amazonaws.com']);
  assert.equal(result.status, 'unavailable');
});

test('真实预检命令以受控IP验证三台runner和停止边界', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'runner-egress-'));
  try {
    const preload = path.join(directory, 'fetch.mjs');
    await writeFile(preload, "globalThis.fetch = async () => new Response(process.env.TEST_EGRESS_IP);");
    let history = '[]';
    for (let allocation = 1; allocation <= 3; allocation++) {
      const output = path.join(directory, `out-${allocation}`);
      const job = allocation === 1 ? 'regression' : `regression_retry_${allocation - 1}`;
      execFileSync(process.execPath, ['--import', preload, path.join(project, 'automation/runner-egress-preflight.mjs')], {
        cwd: directory, env: { ...process.env, ...env, GITHUB_JOB: job, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: '',
          TEST_EGRESS_IP: BLOCKED_RUNNER_IPS[allocation - 1], EGRESS_PREVIOUS_JOBS: allocation === 1 ? '{}' : JSON.stringify({ previous: { outputs: { egress_history: history } } }) }
      });
      const text = await readFile(output, 'utf8');
      assert.match(text, /allowed=false/);
      assert.match(text, new RegExp(`terminal=${allocation === 3}`));
      history = text.split('\n').find(line => line.startsWith('egress_history=')).slice('egress_history='.length);
      assert.equal(JSON.parse(history).length, allocation);
    }
    const preflight = JSON.parse(await readFile(path.join(directory, 'test-results/runner-egress-preflight.json'), 'utf8'));
    assert.match(JSON.stringify(buildRunnerBlockedCard(preflight, 'https://github.com/owner/repo/actions/runs/123')), /3 台 runner/);
    for (const card of [{ elements: [] }, { body: { elements: [] } }]) {
      const original = JSON.stringify(card);
      assert.match(JSON.stringify(withRunnerPreflight(card, preflight)), /重新申请 2\/2 次/);
      assert.equal(JSON.stringify(card), original);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('终止分支只发送环境阻塞卡片并返回失败，零业务用例', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'blocked-runner-card-'));
  try {
    const results = path.join(directory, 'results.json');
    await writeFile(path.join(directory, 'runner-egress-preflight.json'), JSON.stringify({ blocked: true, terminal: true,
      rows: BLOCKED_RUNNER_IPS.slice(0, 3).map(row) }));
    const log = path.join(directory, 'messages.jsonl');
    const preload = path.join(directory, 'mock.mjs');
    await writeFile(preload, `import {appendFileSync} from 'node:fs'; globalThis.fetch=async(url,init)=>{
      if(url.includes('/auth/v3/')) return Response.json({code:0,tenant_access_token:'fake'});
      if(url.includes('/im/v1/messages?')) {appendFileSync(${JSON.stringify(log)},init.body+'\\n');return Response.json({code:0,data:{message_id:'om_fake'}});}
      throw Error('Unexpected API');
    };`);
    const child = spawnSync(process.execPath, ['--import', preload, path.join(project, 'automation/run-and-notify.mjs'), '--runner-egress-blocked'], {
      cwd: directory, encoding: 'utf8', timeout: 10000, env: { PATH: process.env.PATH, DOTENV_CONFIG_PATH: path.join(directory, 'none'),
        SCHEDULED_TEST_MODE: 'daily', PLAYWRIGHT_RESULTS_FILE: results, GITHUB_RUN_ID: '123', GITHUB_REPOSITORY: 'owner/repo',
        FEISHU_APP_ID: 'fake', FEISHU_APP_SECRET: 'fake', FEISHU_RECEIVE_ID_TYPE: 'chat_id', FEISHU_RECEIVE_ID: 'oc_fake' }
    });
    assert.equal(child.status, 1, child.stderr);
    const messages = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].msg_type, 'interactive');
    assert.match(messages[0].content, /执行环境阻塞/);
    const elements = JSON.parse(messages[0].content).body.elements;
    assert.match(elements[0].content, /业务用例执行数为 0/);
    assert.equal(elements.at(-1).tag, 'collapsible_panel');
    assert.equal(elements.at(-1).expanded, false);
    assert.match(JSON.stringify(elements.at(-1).elements), /运行前出口检查/);
    assert.match(messages[0].content, /3.42.157.192/);
    assert.deepEqual(JSON.parse(await readFile(results, 'utf8')).suites, []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('两个远端工作流都仅提供两次换机，运行及占用时段必须通过IP检查', async () => {
  for (const [file, job] of [['ui-regression.yml', 'regression'], ['homepage-clickable.yml', 'audit']]) {
    const yaml = await readFile(path.join(project, '.github/workflows', file), 'utf8');
    for (const attempt of [1, 2]) {
      assert.match(yaml, new RegExp(`  ${job}_retry_${attempt}:`));
    }
    assert.doesNotMatch(yaml, /_retry_3:/);
    assert.match(yaml, /result == 'success' && needs\..*outputs.blocked == 'true'/);
    assert.match(yaml, /name: Run .*\n(?:.*\n)*?        if: .*steps.egress.outputs.allowed == 'true'/);
    assert.match(yaml, /name: Reserve .*\n        if: .*steps.egress.outputs.allowed == 'true'/);
    assert.match(yaml, /cancel-in-progress: false/);
  }
});

test('第二台通过后放行，成功结果卡片展示换机记录', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'allowed-runner-card-'));
  try {
    const rows = [row(BLOCKED_RUNNER_IPS[0]), row('8.8.8.8')];
    const decision = runnerDecision(rows[1], 2);
    assert.deepEqual(decision, { allowed: true, blocked: false, terminal: false });
    const resultFile = path.join(directory, 'results.json');
    await writeFile(resultFile, JSON.stringify({ runnerPreflight: { ...decision, rows },
      stats: { expected: 1, unexpected: 0, skipped: 0, flaky: 0, duration: 1000 },
      suites: [{ specs: [{ title: 'TC-00', ok: true, tests: [{ status: 'expected', results: [{ status: 'passed' }] }] }] }] }));
    const stdout = execFileSync(process.execPath, [path.join(project, 'automation/run-and-notify.mjs'), '--notification-card-preview'], {
      cwd: directory, encoding: 'utf8', env: { PATH: process.env.PATH, DOTENV_CONFIG_PATH: path.join(directory, 'none'),
        SCHEDULED_TEST_MODE: 'safe', PLAYWRIGHT_RESULTS_FILE: resultFile, GITHUB_RUN_ID: '123',
        GITHUB_SHA: 'a'.repeat(40), GITHUB_REPOSITORY: 'owner/repo' }
    });
    const card = JSON.parse(stdout);
    assert.equal(card.header.template, 'green');
    assert.match(stdout, /重新申请 1\/2 次/);
    assert.match(stdout, /8\.8\.8\.8 · 检查通过/);
    assert.match(stdout, /3\.42\.157\.192 · 命中禁用名单/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

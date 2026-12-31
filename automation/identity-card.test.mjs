import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { collectIdentitySetup, collectCanvasGroup, withIdentitySetup } from './identity-card.mjs';
import { mergeRecheckResult, finalSummary } from './failure-recheck.mjs';
import { buildGroupFailureCard, groupFailurePolicy } from './group-failure-policy.mjs';

const annotations = ['sdk_anonymous_id', 'sdk_id_v2'].map(type => ({ type, description: 'test' }));
const identitySetup = collectIdentitySetup([{ annotations }]);

test('identity setup requires exact annotations from every test', () => {
  assert.deepEqual(identitySetup, { sdk_anonymous_id: true, sdk_id_v2: true });
  assert.deepEqual(collectIdentitySetup(), { sdk_anonymous_id: false, sdk_id_v2: false });
  assert.deepEqual(collectIdentitySetup([{ annotations: annotations.slice(0, 1) }]), { sdk_anonymous_id: true, sdk_id_v2: false });
  assert.deepEqual(collectIdentitySetup([{ annotations }, {}]), { sdk_anonymous_id: false, sdk_id_v2: false });
  assert.deepEqual(collectIdentitySetup([{ annotations: [{ type: 'sdk_id_v2', description: 'other' }] }]), { sdk_anonymous_id: false, sdk_id_v2: false });
});

test('both card schemas preserve source and render missing and partial evidence', () => {
  for (const card of [{ elements: [] }, { schema: '2.0', body: { elements: [] } }]) {
    const before = JSON.stringify(card);
    const updated = withIdentitySetup(card, { caseResults: [{ identitySetup }, {}] });
    assert.equal(JSON.stringify(card), before);
    assert.match(JSON.stringify(updated), /sdk_id_v2=test/);
    assert.match(JSON.stringify(updated), /首次已登记 1\/2 条/);
    assert.match(JSON.stringify(withIdentitySetup(card)), /首次已登记 0\/0 条/);
  }
});

test('recheck setup evidence survives serialization and group failure rendering', () => {
  const title = 'TC-03: generation';
  const summary = { caseResults: [{ title, status: 'failed', identitySetup }],
    failureDetails: [{ title, reason: '[SITE_ACCESS_DENIED] HTTP 403' }] };
  const merged = mergeRecheckResult(summary, { caseResults: [{ title, status: 'failed', identitySetup }] }, summary.caseResults);
  const restored = finalSummary(JSON.parse(JSON.stringify(merged)));
  const card = withIdentitySetup(buildGroupFailureCard(restored, groupFailurePolicy(restored), ''), restored);
  assert.match(JSON.stringify(card), /复核已登记 1\/1 条/);
  const missing = mergeRecheckResult(summary, { readError: 'missing' }, summary.caseResults);
  assert.match(JSON.stringify(withIdentitySetup({ elements: [] }, missing)), /复核已登记 0\/1 条/);
});

test('notification entry point renders identities on successful, recovered, failed and canvas cards', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'identity-card-'));
  const project = fileURLToPath(new URL('../', import.meta.url));
  try {
    for (const kind of ['passed', 'recovered', 'failed', 'canvas']) {
      const failed = ['recovered', 'failed'].includes(kind);
      const title = kind === 'canvas' ? 'EXP-TC-01: 新画板' : 'TC-03: generation';
      const egress = { phase: 'initial', status: 'observed', ip: '8.8.8.8' };
      const report = {
        runEgress: [egress], runnerPreflight: { rows: [egress] },
        stats: { expected: failed ? 0 : 1, unexpected: failed ? 1 : 0, skipped: 0, flaky: 0, duration: 1000 },
        suites: [{ specs: [{ title, file: 'tests/example.spec.ts', ok: !failed,
          tests: [{ annotations: [...annotations, {type:'canvas_v4_group', description: kind === 'canvas' ? '131' : '130'}],
            status: failed ? 'unexpected' : 'expected', results: [{ status: failed ? 'failed' : 'passed',
            ...(failed ? { error: { message: '[SITE_ACCESS_DENIED] HTTP 403' } } : {}) }] }] }] }],
        ...(kind === 'recovered' ? { recheck: { cases: [{ title, finalStatus: 'passed-on-recheck', firstFailure: { reason: '[SITE_ACCESS_DENIED] HTTP 403' }, secondIdentitySetup: identitySetup }] } } : {})
      };
      const file = path.join(root, 'results.json');
      await writeFile(file, JSON.stringify(report));
      const output = execFileSync(process.execPath, ['automation/run-and-notify.mjs', '--notification-card-preview'], {
        cwd: project, encoding: 'utf8', env: { ...process.env, SCHEDULED_TEST_MODE: 'daily', CANVAS_AB_ENABLED: 'false',
          SELECTED_CASE_IDS: '', GITHUB_RUN_ID: '123', GITHUB_SHA: 'a'.repeat(40),
          GITHUB_REPOSITORY: 'owner/repo', GITHUB_EVENT_NAME: 'workflow_dispatch', DISPATCH_DEDUPE_KEY: '', PLAYWRIGHT_RESULTS_FILE: file }
      });
      assert.match(output, /sdk_anonymous_id=test/);
      assert.match(output, /sdk_id_v2=test/);
      assert.match(output, /首次已登记 1\/1 条/);
      if (kind === 'recovered') assert.match(output, /复核已登记 1\/1 条/);
      const card = JSON.parse(output);
      const elements = card.body.elements;
      const footer = elements.at(-1);
      assert.equal(footer.tag, 'collapsible_panel');
      assert.equal(footer.expanded, false);
      assert.match(footer.header.title.content, /运行详情/);
      assert.equal(elements.filter(e => e.element_id === 'runDetails').length, 1);
      const hidden = JSON.stringify(footer.elements);
      const outside = JSON.stringify(elements.slice(0, -1));
      for (const label of ['出口 IP', 'sdk_anonymous_id=test', 'sdk_id_v2=test', '画板 4.0 实际分组', '运行前出口检查']) {
        assert.ok(hidden.includes(label), label);
        assert.ok(!outside.includes(label), label);
      }
      if (failed) assert.match(outside, /Task ID.*Trace ID/);
      if (kind !== 'canvas') assert.equal(card.header.template, kind === 'passed' ? 'green' : kind === 'recovered' ? 'orange' : 'red');
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('画板按实际登记分组展示首次和复核，不以项目名推断未采集的分组', () => {
  const group = (...values) => collectCanvasGroup([{ annotations: values.map(description => ({ type: 'canvas_v4_group', description })) }]);
  assert.equal(group('131','131'), '131');
  assert.equal(group('130','132'), '130 → 132');
  assert.equal(group('unexpected'), '未确认');
  assert.equal(group(), undefined);
  const title = 'EXP-TC-01：画板 4.0';
  const first = {caseResults:[{title,status:'failed',canvasGroup:group('132')}]};
  const retry = {caseResults:[{title,status:'passed',canvasGroup:group('131')}]};
  const summary = finalSummary(mergeRecheckResult(first, retry, first.caseResults));
  assert.match(JSON.stringify(withIdentitySetup({ elements: [] }, summary)), /EXP-TC-01 · 首次 132 · 复核 131/);
});

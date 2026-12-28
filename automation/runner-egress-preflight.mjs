import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { collectRunEgress, sanitizeRunEgress } from './run-egress.mjs';

export const BLOCKED_RUNNER_IPS = Object.freeze([
  '3.42.157.192', '3.42.157.130', '39.181.28.173',
  '99.227.234.60', '98.255.177.12', '173.181.116.184'
]);
export const MAX_RUNNER_ALLOCATIONS = 3;

export function allocationNumber(job) {
  const match = /^(?:regression|audit)(?:_retry_([12]))?$/.exec(job ?? '');
  if (!match) throw new Error('无法识别 runner 分配任务');
  return Number(match[1] ?? 0) + 1;
}

export function previousAllocations(env, allocation) {
  const jobs = JSON.parse(env.EGRESS_PREVIOUS_JOBS || '{}');
  const previous = Object.values(jobs).filter(job => job.outputs?.egress_history);
  if (allocation === 1 && previous.length === 0) return [];
  if (previous.length !== 1) throw new Error('缺少前一次出口检查记录');
  const rows = JSON.parse(previous[0].outputs.egress_history);
  if (!Array.isArray(rows) || rows.length !== allocation - 1) throw new Error('出口检查次数不匹配');
  const clean = sanitizeRunEgress(rows);
  if (clean.some(row => row.runId !== env.GITHUB_RUN_ID || row.runAttempt !== env.GITHUB_RUN_ATTEMPT
    || row.status !== 'observed' || !BLOCKED_RUNNER_IPS.includes(row.ip))) {
    throw new Error('出口检查记录与当前运行不匹配');
  }
  return clean;
}

export function runnerDecision(row, allocation) {
  if (!Number.isInteger(allocation) || allocation < 1 || allocation > MAX_RUNNER_ALLOCATIONS) {
    throw new Error('runner 分配次数超出范围');
  }
  const unavailable = row.status !== 'observed' || !row.ip;
  const blocked = !unavailable && BLOCKED_RUNNER_IPS.includes(row.ip);
  return { allowed: !unavailable && !blocked, blocked,
    terminal: unavailable || (blocked && allocation === MAX_RUNNER_ALLOCATIONS) };
}

export function runnerPreflightText(preflight) {
  const rows = sanitizeRunEgress(preflight?.rows);
  if (!rows.length) return '';
  return ['**运行前出口检查**', `已分配 ${rows.length}/${MAX_RUNNER_ALLOCATIONS} 台 runner，重新申请 ${rows.length - 1}/2 次`,
    ...rows.map((row, index) => `第 ${index + 1} 台 · ${row.ip ?? '探测失败'} · ${row.status !== 'observed' ? '出口未确认' : BLOCKED_RUNNER_IPS.includes(row.ip) ? '命中禁用名单' : '检查通过'}`),
    '记录为 IPv4 出口探测值，网站实际 clientIp 以服务端日志为准。'].join('\n');
}

export function withRunnerPreflight(card, preflight) {
  const content = runnerPreflightText(preflight);
  if (!card || !content) return card;
  const section = { tag: 'markdown', content };
  if (card.body?.elements) return { ...card, body: { ...card.body, elements: [...card.body.elements, section] } };
  return { ...card, elements: [...(card.elements ?? []), section] };
}

export function buildRunnerBlockedCard(preflight, runUrl) {
  if (!preflight?.terminal) throw new Error('出口检查尚未达到终止条件');
  const reason = preflight.blocked ? '已用完 2 次重新申请，3 台 runner 均命中禁用 IP 名单。' : '出口 IP 探测失败，当前运行无法确认可用出口。';
  const card = { schema: '2.0', header: { title: { tag: 'plain_text', content: 'JuJuBit · 执行环境阻塞' }, template: 'red' },
    body: { elements: [{ tag: 'markdown', content: `${reason}\n业务用例执行数为 0，请检查出口配置。` }] } };
  if (runUrl?.startsWith('https://github.com/')) card.body.elements.push({ tag: 'button',
    text: { tag: 'plain_text', content: '查看运行记录' }, behaviors: [{ type: 'open_url', default_url: runUrl }] });
  return withRunnerPreflight(card, preflight);
}

export async function readRunnerPreflight(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function checkRunnerEgress(env = process.env, probe = collectRunEgress) {
  const allocation = allocationNumber(env.GITHUB_JOB);
  const previous = previousAllocations(env, allocation);
  const row = await probe({ env, preferIPv4: true });
  const decision = runnerDecision(row, allocation);
  const rows = sanitizeRunEgress([...previous, row]);
  const preflight = { ...decision, rows };
  await mkdir('test-results', { recursive: true });
  await writeFile('test-results/runner-egress-preflight.json', JSON.stringify(preflight, null, 2));
  await appendFile(env.GITHUB_OUTPUT, [
    `allowed=${decision.allowed}`, `blocked=${decision.blocked}`, `terminal=${decision.terminal}`,
    `egress_history=${JSON.stringify(rows)}`, ''
  ].join('\n'));
  const text = runnerPreflightText(preflight);
  console.log(text);
  if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, `${text}\n\n`);
  return preflight;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  checkRunnerEgress().catch(error => { console.error(`[runner-egress] ${error.message}`); process.exitCode = 1; });
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { collectRunEgress, sanitizeRunEgress, formatRunEgress, withRunEgress, persistRunEgress } from './run-egress.mjs';
import { buildBundle } from './build-diagnostic-bundle.mjs';
import { finalSummary, mergeRecheckResult } from './failure-recheck.mjs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildGroupFailureCard, groupFailurePolicy } from './group-failure-policy.mjs';

const response = text => ({ ok: true, text: async () => text });
const env = { GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2', SHOPIFY_UI_SIGNATURE: 'must-not-leak' };
test('collects initial IP and scoped metadata without passing credentials; no mutation requests', async () => {
  const row = await collectRunEgress({ env, fetchImpl: async (url, options) => {
    assert.equal(url, 'https://api64.ipify.org');
    assert.deepEqual(Object.keys(options).sort(), ['redirect', 'signal']);
    assert.equal(options.redirect, 'error');
    return response('8.8.8.8\n');
  } });
  assert.equal(row.ip, '8.8.8.8'); assert.equal(row.runId, '123');
  assert.equal(row.runAttempt, '2'); assert.equal(row.phase, 'initial');
  assert.equal(row.family, 'IPv4');
  assert.ok(!JSON.stringify(row).includes('must-not-leak'));
});
test('fallback handles HTTP, invalid or private IP, redirects and thrown errors', async () => {
  for (const bad of [response('10.0.0.1'), response('garbage'), { ok: false }, null]) {
    let calls = 0;
    const row = await collectRunEgress({ phase: 'recheck', caseId: 'TC-03', env,
      fetchImpl: async () => { if (++calls === 1) { if (!bad) throw new Error('secret'); return bad; } return response('1.1.1.1'); } });
    assert.equal(calls, 2); assert.equal(row.source, 'https://checkip.amazonaws.com');
    assert.equal(row.ip, '1.1.1.1'); assert.equal(row.caseId, 'TC-03');
  }
});
test('hanging headers or body cannot block tests; both time out and degrade safely', async () => {
  for (const fetchImpl of [async () => new Promise(() => {}), async () => ({ ok: true, text: () => new Promise(() => {}) })]) {
    const started = Date.now();
    const row = await collectRunEgress({ env, timeoutMs: 10, fetchImpl });
    assert.equal(row.status, 'unavailable'); assert.equal(row.ip, null);
    assert.ok(Date.now() - started < 1500);
    assert.match(formatRunEgress([row]), /采集失败/);
  }
});
test('IPv6 accepted, invalid evidence sanitized and card schemas preserved', async () => {
  const row = await collectRunEgress({ env, fetchImpl: async () => response('2606:4700:4700::1111') });
  assert.equal(row.family, 'IPv6');
  const rows = [row, { ...row, phase: 'recheck', caseId: 'TC-03', ip: '1.1.1.1' }];
  assert.match(formatRunEgress(rows), /复核·TC-03/);
  assert.match(formatRunEgress(rows), /以网关日志为准/);
  for (const card of [{ elements: [] }, { schema: '2.0', body: { elements: [] } }]) {
    const original = JSON.stringify(card);
    const updated = withRunEgress(card, rows);
    assert.equal(JSON.stringify(card), original);
    assert.match(JSON.stringify(updated), /2606:4700/);
    assert.equal(withRunEgress(card, []), card);
  }
  const clean = sanitizeRunEgress([{ ...row, ip: '<at id=all>', source: 'https://secret', caseId: '<script>', secret: 'token' }])[0];
  assert.equal(clean.ip, null); assert.equal(clean.source, null); assert.equal(clean.caseId, null);
  assert.equal(clean.secret, undefined);
});
test('metadata survives recheck reconciliation, JSON reports and read-only bot bundles', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'egress-test-'));
  try {
    const rows = [await collectRunEgress({ env, fetchImpl: async () => response('8.8.8.8') })];
    const { mkdir } = await import('node:fs/promises');
    await mkdir(path.join(root, 'test-results'));
    const file = path.join(root, 'test-results/results.json');
    await writeFile(file, JSON.stringify({ suites: [], errors: [], stats: { unexpected: 1 } }));
    assert.equal(await persistRunEgress(file, rows), true);
    const stored = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(stored.stats.unexpected, 1);
    assert.equal(stored.runEgress[0].ip, '8.8.8.8');
    await buildBundle(root, env);
    const bundle = JSON.parse(await readFile(path.join(root, 'diagnostic-evidence/diagnostic.json'), 'utf8'));
    assert.equal(bundle.runEgress[0].ip, '8.8.8.8');
    const failed = { title: 'TC-03: test', status: 'failed' };
    const summary = mergeRecheckResult({ runEgress: rows, caseResults: [failed] }, { caseResults: [{ ...failed, status: 'passed' }] }, [failed]);
    assert.equal(finalSummary(summary).runEgress, rows);
    assert.equal(await persistRunEgress(path.join(root, 'missing.json'), rows), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('real notification preview renders IP for clean, recovered and failed cards without changing verdict', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'egress-preview-'));
  const project = fileURLToPath(new URL('../', import.meta.url));
  try {
    const row = await collectRunEgress({ env, fetchImpl: async () => response('8.8.8.8') });
    for (const kind of ['passed', 'recovered', 'failed']) {
      const failed = kind !== 'passed';
      const title = 'TC-03: test';
      const reason = '[SITE_ACCESS_DENIED] HTTP 403';
      const report = { stats: { expected: failed ? 0 : 1, unexpected: failed ? 1 : 0, skipped: 0, flaky: 0, duration: 1000 },
        runEgress: [row, ...(failed ? [{ ...row, phase: 'recheck', caseId: 'TC-03', ip: '1.1.1.1' }] : [])],
        suites: [{ specs: [{ title, file: 'tests/example.spec.ts', ok: !failed,
          tests: [{ status: failed ? 'unexpected' : 'expected', results: [{ status: failed ? 'failed' : 'passed',
            ...(failed ? { error: { message: reason } } : {}) }] }] }] }],
        ...(kind === 'recovered' ? { recheck: { cases: [{ title, initialStatus: 'failed', finalStatus: 'passed-on-recheck', firstFailure: { reason } }] } } : {}) };
      const file = path.join(root, 'results.json'); await writeFile(file, JSON.stringify(report));
      const output = execFileSync(process.execPath, ['automation/run-and-notify.mjs', '--notification-card-preview'], {
        cwd: project, encoding: 'utf8', env: { ...process.env, SCHEDULED_TEST_MODE: 'daily', CANVAS_AB_ENABLED: 'false',
          GITHUB_EVENT_NAME: 'workflow_dispatch', DISPATCH_DEDUPE_KEY: '', GITHUB_RUN_ID: '123', GITHUB_SHA: 'a'.repeat(40),
          GITHUB_REPOSITORY: 'owner/repo', PLAYWRIGHT_RESULTS_FILE: file }
      });
      const card = JSON.parse(output);
      assert.match(output, /8\.8\.8\.8/);
      if (failed) assert.match(output, /复核·TC-03/);
      assert.equal(card.header.template, kind === 'passed' ? 'green' : kind === 'recovered' ? 'orange' : 'red');
    }
    const summary = { runEgress: [row], caseResults: [{ title: 'TC-03', status: 'failed' }],
      failureDetails: [{ title: 'TC-03', reason: '[SITE_ACCESS_DENIED] HTTP 403' }] };
    const card = withRunEgress(buildGroupFailureCard(summary, groupFailurePolicy(summary), 'https://github.com/owner/repo/actions/runs/123'), summary.runEgress);
    assert.match(JSON.stringify(card), /8\.8\.8\.8/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

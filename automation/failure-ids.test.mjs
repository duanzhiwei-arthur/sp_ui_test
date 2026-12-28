import test from 'node:test';
import assert from 'node:assert/strict';
import { collectFailureIds, withFailureIds } from './failure-ids.mjs';
import { mergeRecheckResult, finalSummary } from './failure-recheck.mjs';

const result = audit => ({ startTime: '2026-12-28T01:00:00Z', duration: 10000,
  error: { message: 'expect(locator).toBeEnabled() failed' },
  attachments: [{ name: 'run-assets', body: Buffer.from(JSON.stringify(audit)).toString('base64') }] });
const audit = { generationRequests: [{ at: '2026-12-28T01:00:01Z', traceId: 'trace-first' }],
  taskIds: ['task-first'], assets: [{ taskId: 'task-first', traceId: 'trace-asset' }] };

test('普通断言失败及尚未产生资产的请求也能读取本次Task和Trace', () => {
  assert.deepEqual(collectFailureIds(result(audit)), { taskIds: ['task-first'], traceIds: ['trace-first', 'trace-asset'] });
  assert.deepEqual(collectFailureIds(result({ ...audit, assets: [] })), { taskIds: ['task-first'], traceIds: ['trace-first'] });
  assert.deepEqual(collectFailureIds(result({ ...audit, taskIds: [], assets: [] })), { taskIds: [], traceIds: ['trace-first'] });
});

test('缺失、损坏、越界记录安全降级，非法标识被过滤', () => {
  assert.deepEqual(collectFailureIds(null), { taskIds: [], traceIds: [] });
  assert.deepEqual(collectFailureIds({ attachments: [{ name: 'run-assets', body: 'invalid' }] }), { taskIds: [], traceIds: [] });
  assert.deepEqual(collectFailureIds(result({ ...audit, generationRequests: [{ at: '2026-12-27T01:00:00Z', traceId: 'stale' }] })), { taskIds: [], traceIds: [] });
  assert.deepEqual(collectFailureIds(null, { records: [{ taskId: 123, traceIds: ['<at id=all>', 'valid'] }] }), { taskIds: ['123'], traceIds: ['valid'] });
});

test('首次和复核标识独立显示，复核通过仍显示首次失败，兼容历史报告', () => {
  const title = 'TC-04';
  const input = { caseResults: [{ title, status: 'failed' }], failureDetails: [{ title, failureIds: collectFailureIds(result(audit)) }] };
  const second = { caseResults: [{ title, status: 'failed' }], failureDetails: [{ title, failureIds: { taskIds: ['task-second'], traceIds: ['trace-second'] } }] };
  const merged = finalSummary(mergeRecheckResult(input, second, input.caseResults));
  for (const card of [{ elements: [] }, { schema: '2.0', body: { elements: [] } }]) {
    const original = JSON.stringify(card);
    const rendered = withFailureIds(card, merged);
    const elements = rendered.body?.elements ?? rendered.elements;
    assert.match(elements[0].content, /task-first/);
    assert.doesNotMatch(elements[0].content, /task-second/);
    assert.match(elements[1].content, /task-second/);
    assert.equal(JSON.stringify(card), original);
    const recovered = finalSummary(mergeRecheckResult(input, { caseResults: [{ title, status: 'passed' }] }, input.caseResults));
    const recoveredCard = JSON.stringify(withFailureIds(card, recovered));
    assert.match(recoveredCard, /task-first/);
    assert.doesNotMatch(recoveredCard, /复核失败/);
    assert.match(JSON.stringify(withFailureIds(card, { caseResults: [{ title, status: 'failed' }] })), /未采集/);
    assert.equal(withFailureIds(card, { caseResults: [{ title, status: 'passed' }] }), card);
  }
});

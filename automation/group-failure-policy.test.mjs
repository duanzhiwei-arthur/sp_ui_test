import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupFailureKind, groupFailurePolicy, buildGroupFailureCard } from './group-failure-policy.mjs';
const summary = reason => ({ caseResults: [{ title: 'TC-00: test', status: 'failed', gaCookie: { cookieValue: 'GA1.1.1.2', cookieClientId: '1.2' } }], failureDetails: [{ title: 'TC-00: test', reason }] });
test('mutation lifecycle errors stay reportable and are not invented network causes',()=>{
 assert.equal(groupFailureKind('[WRITE_RESPONSE_TIMEOUT] timeout'),'请求已发出但响应超时（原因待查）');
 assert.equal(groupFailureKind('[WRITE_REQUEST_NOT_SENT] timeout'),'交互后未观察到请求（原因待查）');
 assert.equal(groupFailureKind('[WRITE_REQUEST_FAILED] net::ERR_BLOCKED_BY_CLIENT'),'请求被客户端拦截');
 assert.equal(groupFailureKind('[WRITE_REQUEST_FAILED] net::ERR_CONNECTION_RESET'),'网络问题');
 for(const reason of ['[WRITE_REQUEST_NOT_SENT]','[WRITE_RESPONSE_TIMEOUT]','[WRITE_CONTEXT_CLOSED]'])assert.equal(groupFailurePolicy(summary(reason)).alert,true);
});
test('explicit challenge and network evidence take precedence over assertions', () => {
  assert.equal(groupFailureKind('expect(locator).toBeVisible() [SITE_VERIFICATION]'), '人机验证阻断');
  assert.equal(groupFailureKind('expect(locator).toBeVisible() net::ERR_CONNECTION_RESET'), '网络问题');
  assert.equal(groupFailureKind('[SITE_ACCESS_DENIED] HTTP403'), '访问被拒绝');
  assert.equal(groupFailureKind('[GENERATION_TIMEOUT]'), '生成等待超时（原因待查）');
  assert.equal(groupFailureKind('[NAV_DOM_READY]'), '页面就绪异常（原因待查）');
});
test('pure assertions use quiet cards; business failures and missing evidence keep alerts', () => {
  for (const reason of ['Error: expect(locator).toBeVisible() failed', '[UI_VIEW_TIMEOUT]', '[UI_INPUT_RESET]']) assert.equal(groupFailurePolicy(summary(reason)).alert, false);
  for (const reason of ['', '[CART_ASSET] expect(received)', '[GENERATION_FAILED]', '[SITE_VERIFICATION]', 'unknown error', '[READ_TRANSPORT]']) assert.equal(groupFailurePolicy(summary(reason)).alert, true);
  assert.equal(groupFailurePolicy({ ...summary('expect(received)'), readError: 'missing report' }).alert, true);
});
test('mixed failures and first-attempt challenge are not swallowed by a later assertion', () => {
  const input = summary('expect(locator).toBeVisible()');
  input.recheck = { cases: [{ title: input.caseResults[0].title, firstFailure: { reason: '[SITE_VERIFICATION]' }, secondFailure: { reason: 'expect(locator).toBeVisible()' } }] };
  const policy = groupFailurePolicy(input);
  assert.equal(policy.alert, true);
  assert.deepEqual(policy.reportable[0].kinds, ['人机验证阻断']);
  const card = buildGroupFailureCard(input, policy, 'https://github.com/run');
  assert.match(card.header.title.content, /人机验证/);
  assert.match(JSON.stringify(card), /cookieValue=GA1.1.1.2/);
});

test('简短卡片保留步骤和链接，混合失败分开选择提醒与录屏', () => {
  const input = summary('expect(locator).toBeEnabled() failed');
  input.failureDetails[0].step = '返回 Create 后检查 Generate 可用';
  const quiet = groupFailurePolicy(input);
  assert.equal(quiet.alert, false);
  assert.equal(quiet.reportable.length, 0);
  const card = buildGroupFailureCard(input, quiet, 'https://github.com/run');
  assert.equal(card.header.template, 'red');
  assert.match(JSON.stringify(card), /返回 Create 后检查 Generate 可用/);
  assert.match(JSON.stringify(card), /https:\/\/github.com\/run/);
  input.caseResults.push({ title: 'TC-03: 生成', status: 'failed' });
  input.failureDetails.push({ title: 'TC-03: 生成', reason: '[GENERATION_FAILED]' });
  assert.equal(quiet.videoTitles.size, 0);
  input.recheck = { cases: input.caseResults.map(row => ({ title: row.title, finalStatus: 'failed-on-recheck' })) };
  const mixed = groupFailurePolicy(input);
  assert.deepEqual([...mixed.videoTitles], ['TC-00: test', 'TC-03: 生成']);
  assert.equal(mixed.alert, true);
  assert.deepEqual(mixed.reportable.map(row => row.title), ['TC-03: 生成']);
  const mixedCard = JSON.stringify(buildGroupFailureCard(input, mixed, 'https://github.com/run'));
  assert.match(mixedCard, /TC-00/);
  assert.match(mixedCard, /TC-03/);
});

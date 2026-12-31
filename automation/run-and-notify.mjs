import 'dotenv/config';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { readFile, writeFile, rm, stat, mkdtemp } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { scheduledSlot } from './schedule-policy.mjs';
import { shouldSendScheduledNotification } from './scheduled-notification-policy.mjs';
import { failureMentionText } from './failure-mentions.mjs';
import { selectedCaseIds, selectedGrep, completeSelectedScope } from './selected-case-scope.mjs';
import { groupFailurePolicy, buildGroupFailureCard } from './group-failure-policy.mjs';
import { collectGenerationEvidence, formatGenerationEvidence, firstGenerationFailureMessages } from './generation-evidence.mjs';
import { buildCompactSuccessCard } from './compact-success-card.mjs';
import { buildCanvasResultCard, isCanvasTreatment } from './canvas-result-card.mjs';
import { CANVAS_CASE_IDS, CANVAS_MAX_GENERATIONS_PER_RUN, hasCompleteCanvasScope, ALL_CASE_IDS, ALL_MAX_GENERATIONS_PER_RUN, hasCompleteAllScope, isCanvasControl } from './canvas-scope.mjs';
import { failureCategory, failureCategoryLabel } from './failure-category.mjs';
import { gaCookieRows } from './ga-cookie.mjs';
import { collectIdentitySetup, collectCanvasGroup, withIdentitySetup } from './identity-card.mjs';
import { collectFailureIds, withFailureIds } from './failure-ids.mjs';
import { readRunnerPreflight, withRunnerPreflight, buildRunnerBlockedCard } from './runner-egress-preflight.mjs';
import { collectRunEgress, formatRunEgress, withRunEgress, persistRunEgress } from './run-egress.mjs';
import { deliverFailureVideo } from './failure-video-delivery.mjs';
import { finalSummary, finalExitCode, mergeRecheckResult, recheckArgs, recheckMessage, recheckableCases } from './failure-recheck.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testResultsDir = path.join(projectRoot, 'test-results');
const resultsFile = process.env.PLAYWRIGHT_RESULTS_FILE
  ? path.resolve(process.env.PLAYWRIGHT_RESULTS_FILE)
  : path.join(projectRoot, 'test-results', 'results.json');
const runnerPreflight = await readRunnerPreflight(path.join(path.dirname(resultsFile), 'runner-egress-preflight.json'));
const reportFile = path.join(projectRoot, 'playwright-report', 'index.html');
const requestedMode = (process.env.SCHEDULED_TEST_MODE ?? 'safe').trim().toLowerCase();
const mode = requestedMode === 'homepage-clickable'
  ? requestedMode
  : process.env.GITHUB_EVENT_NAME === 'schedule' || process.env.DISPATCH_DEDUPE_KEY
    ? 'daily'
    : requestedMode;
const experimentKey = (process.env.EXPERIMENT_KEY ?? '').trim().toLowerCase();
const canvasDaily = mode === 'daily' && process.env.CANVAS_AB_ENABLED === 'true';
const canvasAll = mode === 'all' && process.env.CANVAS_AB_ENABLED === 'true';
const selectedIds = mode === 'selected' ? selectedCaseIds(process.env.SELECTED_CASE_IDS) : null;
const canvasSuite = canvasDaily || canvasAll || !!selectedIds;
const canvasConfig = canvasAll || selectedIds ? 'experiments/canvas-v4/all.config.ts' : 'experiments/canvas-v4/stable.config.ts';
const feishuApiBase = 'https://open.feishu.cn';
const maxImageBytes = 10 * 1024 * 1024;
const maxFileBytes = 30 * 1024 * 1024;
const maxCommandOutputBytes = 2 * 1024 * 1024;
const commandTimeoutMs = 60_000;
const knowledgeFetchConcurrency = 4;
const experimentCommandRegistry = loadExperimentCommandRegistry();
const selectedExperiment = experimentCommandRegistry.experiments.find(
  (experiment) => experiment.enabled && experiment.key === experimentKey
);

if (!['safe', 'daily', 'all', 'selected', 'experiment', 'homepage-clickable'].includes(mode)) {
  throw new Error('SCHEDULED_TEST_MODE 仅支持 safe、daily、all、selected、experiment 或 homepage-clickable');
}

if (mode === 'experiment' && !selectedExperiment) {
  const available = experimentCommandRegistry.experiments
    .filter((experiment) => experiment.enabled)
    .map((experiment) => experiment.key);
  throw new Error(`未配置实验 ${experimentKey || '(空)'}；可选实验：${available.join('、')}`);
}

if (process.argv.includes('--runner-egress-blocked')) {
  const card = buildRunnerBlockedCard(runnerPreflight, buildGitHubRunUrl());
  await writeFile(resultsFile, JSON.stringify({ suites: [], errors: [{ message: card.body.elements[0].content }], runnerPreflight }));
  try {
    await sendFeishuNotification(card.body.elements[0].content, [], card, false);
  } finally { process.exitCode = 1; }
} else if (process.argv.includes('--execution-record-preview') || process.argv.includes('--execution-record-test')) {
  const finishedAt = new Date();
  const summary = await loadSummary();
  const durationMs = summary.stats?.duration ?? 0;
  const startedAt = new Date(finishedAt.getTime() - durationMs);
  const testExitCode = hasBusinessFailure(summary) ? 1 : 0;
  if (process.argv.includes('--execution-record-test')) {
    await createExecutionRecord({ testExitCode, mode, startedAt, finishedAt, summary });
  } else if (testExitCode === 0) {
    console.log('[feishu-doc] 最近一次用例没有失败，不会创建执行文档。');
  } else {
    const title = `UI 自动化失败记录 - ${formatRecordTime(finishedAt)}`;
    console.log(buildExecutionRecord({
      title,
      testExitCode,
      mode,
      startedAt,
      finishedAt,
      summary,
      knowledgeResult: { status: 'preview', matches: [], documentCount: 0 }
    }));
  }
} else if (process.argv.includes('--notification-preview') || process.argv.includes('--notification-card-preview') || process.argv.includes('--notification-test')) {
  const finishedAt = new Date();
  const summary = await loadSummary();
  const durationMs = summary.stats?.duration ?? 0;
  const startedAt = new Date(finishedAt.getTime() - durationMs);
  const testExitCode = hasBusinessFailure(summary) ? 1 : 0;
  const message = buildMessage({ testExitCode, mode, startedAt, finishedAt, summary });
  const card = buildResultCard({ testExitCode, mode, startedAt, finishedAt, summary });

  if (process.argv.includes('--notification-card-preview')) {
    // Local-only render: no message sending and no test execution.
    console.log(JSON.stringify(card, null, 2));
  } else if (process.argv.includes('--notification-test')) {
    await sendFeishuNotification(message, summary.failureArtifacts, card, testExitCode !== 0, summary);
  } else {
    console.log(message);
  }
} else {
  // Recheck after dependency/browser installation and any runner queue delay.
  if (mode !== 'homepage-clickable' && (process.env.GITHUB_EVENT_NAME === 'schedule' || process.env.DISPATCH_DEDUPE_KEY)) {
    const schedule = scheduledSlot({
      key: process.env.DISPATCH_DEDUPE_KEY,
      cron: process.env.GITHUB_EVENT_NAME === 'schedule' ? process.env.SCHEDULE_CRON : ''
    });
    if (schedule.skip) {
      console.log(`[scheduler] ${schedule.reason}，本档跳过，不发送测试结果卡片。`);
      if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `执行前复核：${schedule.reason}；未运行用例。\n`);
      }
      process.exit(0);
    }
  }
  const startedAt = new Date();
  await rm(resultsFile, { force: true });
  await rm(path.join(testResultsDir, 'notification-error.json'), { force: true });

  const playwrightBin = path.join(projectRoot, 'node_modules', '.bin', 'playwright');
  const playwrightArgs = canvasSuite ? ['test', `--config=${canvasConfig}`, '--retries=0'] : ['test', '--project=chromium', '--retries=0'];
  if (canvasSuite) {
    if (!process.env.CANVAS_CONTROL_STABLE_ID?.trim() || !process.env.CANVAS_TREATMENT_STABLE_ID?.trim()) throw new Error('画板双组定时任务必须同时配置对照与实验stable_id');
    if (!process.env.CANVAS_PARITY_LEDGER) {
      // Both groups: four initial generations plus at most four isolated
      // rechecks. Local QA uses its shared daily ledger instead.
      if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('本地双组运行需指定CANVAS_PARITY_LEDGER共享账本');
      process.env.CANVAS_PARITY_LEDGER = path.join(projectRoot, 'test-results', `canvas-budget-${Date.now()}.json`);
      await (await import('node:fs/promises')).mkdir(testResultsDir, { recursive: true });
      await writeFile(process.env.CANVAS_PARITY_LEDGER, JSON.stringify({ scope: 'run', runId: process.env.GITHUB_RUN_ID, date: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date()), limit: canvasAll ? ALL_MAX_GENERATIONS_PER_RUN : CANVAS_MAX_GENERATIONS_PER_RUN, attempts: 0, basis: '本次任务及每条最多一次复核', entries: [] }), { flag: 'wx' });
    }
  } else if (mode === 'safe') {
    playwrightArgs.push('tests/00-safe-cases.spec.ts');
  } else if (mode === 'homepage-clickable') {
    playwrightArgs.push('tests/home-clickable.spec.ts', '--grep', 'TC-001');
  } else if (mode === 'daily') {
    playwrightArgs.push(
      'tests/00-safe-cases.spec.ts',
      'tests/full-flow-inventory.spec.ts',
      'tests/generation.spec.ts'
    );
  } else if (mode === 'experiment') {
    playwrightArgs.push(...selectedExperiment.specs, '--grep', selectedExperiment.caseIds.join('|'));
  }
  if (process.argv.includes('--headed')) {
    playwrightArgs.push('--headed');
  }
  if (selectedIds) playwrightArgs.push('--grep', selectedGrep(selectedIds));
  const runEgress = [await collectRunEgress()];
  console.log(`[egress] ${JSON.stringify(runEgress[0])}`);
  const playwrightExitCode = await run(playwrightBin, playwrightArgs, {
    ...process.env,
    PLAYWRIGHT_RESULTS_FILE: resultsFile,
    ...(canvasSuite ? { CANVAS_PARITY_ALLOW_GENERATION: 'true' } : {}),
    ALLOW_PRODUCTION_GENERATION: ['daily', 'all', 'selected', 'experiment'].includes(mode) ? 'true' : 'false',
    CONFIRM_PRODUCTION_GENERATION: ['daily', 'all', 'selected', 'experiment'].includes(mode) ? 'YES' : 'NO',
    TRACKING_TEST_ENABLED: 'false',
    TRACKING_FAULT_INJECTION_ENABLED: 'false'
  });

  let summary = await loadSummary();
  summary.runEgress = runEgress;
  if (runnerPreflight) {
    try {
      const report = JSON.parse(await readFile(resultsFile, 'utf8'));
      await writeFile(resultsFile, JSON.stringify({ ...report, runnerPreflight }));
    } catch { console.warn('[runner-egress] 出口预检记录未写入结果报告，已保存独立证据。'); }
  }
  if (!await persistRunEgress(resultsFile, runEgress)) console.warn('[egress] 报告写入失败，日志与通知仍保留探测结果。');
  if (canvasSuite) {
    if (!(selectedIds ? completeSelectedScope(summary.caseResults, selectedIds) : (canvasAll ? hasCompleteAllScope : hasCompleteCanvasScope)(summary.caseResults)) || summary.caseResults.some(row => row.status === 'skipped')) {
      summary.reportErrors = [...(summary.reportErrors ?? []), { message: `应完整执行${(selectedIds ?? (canvasAll ? ALL_CASE_IDS : CANVAS_CASE_IDS)).length}条，不允许缺组、重复或跳过冒充通过` }];
      try {
        const raw = JSON.parse(await readFile(resultsFile, 'utf8'));
        await writeFile(resultsFile, JSON.stringify({ ...raw, errors: summary.reportErrors }, null, 2));
      } catch { console.error('[canvas] 完整性检查失败且报告无法写回，保留内存失败状态'); }
    }
  }
  const recheckCases = recheckableCases(mode, summary.caseResults);
  for (const [index, failedCase] of (process.env.DISABLE_FAILURE_RECHECK === 'true' ? [] : recheckCases).entries()) {
    const recheckResultsFile = path.join(testResultsDir, `failure-recheck-${index + 1}-results.json`);
    await rm(recheckResultsFile, { force: true });
    const recheckArgsValue = recheckArgs(mode, canvasSuite ? [{ ...failedCase, file: undefined }] : [failedCase]);
    console.log(`[recheck] 30秒冷却后单独复核（最多一次）：${failedCase.title}`);
    await delay(30_000);
    const recheckEgress = await collectRunEgress({ phase: 'recheck', caseId: failedCase.title.match(/(?:EXP-)?TC-\d{2,3}/)?.[0] ?? null });
    runEgress.push(recheckEgress);
    console.log(`[egress] ${JSON.stringify(recheckEgress)}`);
    const projectArgs = canvasSuite ? [`--config=${canvasConfig}`, `--project=${isCanvasTreatment(failedCase.title) ? 'canvas-treatment' : isCanvasControl(failedCase.title) ? 'canvas-control' : 'other-cases'}`] : ['--project=chromium'];
    const recheckExit = await run(playwrightBin, ['test', ...projectArgs, '--retries=0',
      '--output', path.join(testResultsDir, `failure-recheck-artifacts-${index + 1}`), ...recheckArgsValue], {
      ...process.env, PLAYWRIGHT_RESULTS_FILE: recheckResultsFile,
      ...(canvasSuite ? { CANVAS_PARITY_ALLOW_GENERATION: 'true' } : {}),
      PLAYWRIGHT_HTML_OUTPUT_DIR: path.join(projectRoot, 'playwright-report', `failure-recheck-${index + 1}`),
      ALLOW_PRODUCTION_GENERATION: ['daily', 'all', 'selected', 'experiment'].includes(mode) ? 'true' : 'false',
      CONFIRM_PRODUCTION_GENERATION: ['daily', 'all', 'selected', 'experiment'].includes(mode) ? 'YES' : 'NO',
      TRACKING_TEST_ENABLED: 'false', TRACKING_FAULT_INJECTION_ENABLED: 'false'
    });
    const recheckSummary = await loadSummary(recheckResultsFile);
    await persistRunEgress(recheckResultsFile, [recheckEgress]);
    if (recheckExit !== 0 && recheckSummary.caseResults?.every(item => item.status === 'passed')) {
      recheckSummary.reportErrors = [...(recheckSummary.reportErrors ?? []), { message: '复核进程异常退出，不能按通过处理' }];
    }
    summary = mergeRecheckResult(summary, recheckSummary, [failedCase]);
    summary.recheck.cases.at(-1).exitCode = recheckExit;
    // Keep the original Playwright outcome and evidence; add only review metadata.
    try {
      const originalReport = JSON.parse(await readFile(resultsFile, 'utf8'));
      await writeFile(resultsFile, JSON.stringify({ ...originalReport, runEgress, initialExitCode: playwrightExitCode, recheck: summary.recheck }, null, 2));
    } catch (error) {
      // A metadata write failure must not suppress the original failure alert.
      console.error(`[recheck] 复核元数据写入失败；仍发送首次结果与内存复核结论：${error.message}`);
    }
    console.log(`[recheck] 二次复核退出码：${recheckExit}；${recheckMessage(summary)}`);
  }
  summary = finalSummary(summary);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${formatRunEgress(runEgress)}\n`); }
    catch { console.warn('[egress] GitHub摘要写入失败，不影响测试结论。'); }
  }
  const finishedAt = new Date();
  if (summary.stats) summary.stats.duration = finishedAt.getTime() - startedAt.getTime();
  const validateFailureRecord = process.env.FEISHU_FAILURE_RECORD_VALIDATION === 'true';
  if (validateFailureRecord) {
    console.warn('[feishu-doc] 已启用失败记录权限验证：将创建一份明确标注的验证文档，但不会影响用例结果。');
  }
  // Alert only after the second attempt; missing evidence is never recovery.
  const messageExitCode = finalExitCode(summary, playwrightExitCode);
  const message = buildMessage({ testExitCode: messageExitCode, mode, startedAt, finishedAt, summary });
  const card = buildResultCard({ testExitCode: messageExitCode, mode, startedAt, finishedAt, summary });

  try {
    await sendFeishuNotification(message, summary.failureArtifacts, card, messageExitCode !== 0, summary);
  } catch (error) {
    console.error(`[feishu] 结果通知失败：${error instanceof Error ? error.message : String(error)}`);
    // Independent workflow_run notifier consumes this; never change case verdict.
    try { await writeFile(path.join(testResultsDir, 'notification-error.json'), JSON.stringify({ message: '飞书结果通知发送失败，请检查本次运行通知步骤及机器人配置。' })); }
    catch { console.error('[feishu] 通知故障标记保存失败'); }
  }

  try {
    await createExecutionRecord({
      testExitCode: messageExitCode,
      mode,
      startedAt,
      finishedAt,
      summary,
      force: validateFailureRecord
    });
  } catch (error) {
    // A documentation failure must not hide the original Playwright outcome.
    console.error(`[feishu-doc] 执行记录创建失败：${error instanceof Error ? error.message : String(error)}`);
  }

  process.exitCode = messageExitCode;
}

function run(command, args, env) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (code) => {
      if (!settled) {
        settled = true;
        resolve(code);
      }
    };
    const child = spawn(command, args, {
      cwd: projectRoot,
      env,
      stdio: 'inherit'
    });
    child.once('error', (error) => {
      console.error(`[playwright] 无法启动：${error.message}`);
      finish(1);
    });
    child.once('exit', (code, signal) => {
      if (signal) {
        console.error(`[playwright] 进程被信号 ${signal} 终止`);
      }
      finish(code ?? 1);
    });
  });
}

async function readSummary(file) {
  const report = JSON.parse(await readFile(file, 'utf8'));
  const failures = [];
  const failureArtifacts = [];
  const failureDetails = [];
  const caseResults = [];

  for (const suite of report.suites ?? []) {
    await collectFailures(suite, failures, failureArtifacts, failureDetails, caseResults);
  }

  return finalSummary({
    stats: report.stats ?? null,
    reportErrors: report.errors ?? [],
    failures: [...new Set(failures)],
    failureArtifacts,
    failureDetails,
    caseResults,
    recheck: report.recheck,
    runEgress: report.runEgress,
    runnerPreflight: report.runnerPreflight ?? runnerPreflight,
    readError: null
  });
}

async function loadSummary(file = resultsFile) {
  return readSummary(file).catch((error) => ({
    stats: null,
    failures: [],
    failureArtifacts: [],
    failureDetails: [],
    caseResults: [],
    readError: error instanceof Error ? error.message : String(error)
  }));
}

function failedStepTitle(steps = []) {
  for (const step of steps) {
    const nested = failedStepTitle(step.steps);
    if (nested) return nested;
    if (step.error) return step.title;
  }
  return undefined;
}

async function collectFailures(suite, failures, failureArtifacts, failureDetails, caseResults) {
  for (const spec of suite.specs ?? []) {
    const caseStatus = resolveCaseStatus(spec);
    const rawFile = spec.file ?? suite.file;
    const file = isCanvasTreatment(spec.title) ? 'experiments/canvas-v4/v4.spec.ts'
      : rawFile && (path.isAbsolute(rawFile) ? rawFile : rawFile.startsWith('tests/') ? rawFile : `tests/${path.basename(rawFile)}`);
    const gaCookie = await collectGaCookie(spec.tests ?? []);
    const readRetries = (spec.tests ?? []).flatMap(test => test.annotations ?? []).filter(a => a.type === 'read-only-retry').length;
    caseResults.push({ title: spec.title, status: caseStatus, file, gaCookie, readRetries,
      canvasGroup: collectCanvasGroup(spec.tests), identitySetup: collectIdentitySetup(spec.tests ?? []) });
    if (['failed', 'flaky'].includes(caseStatus)) {
      failures.push(spec.title);
      const failedResults = (spec.tests ?? [])
        .flatMap((test) => test.results ?? [])
        .filter((result) => ['failed', 'timedOut', 'interrupted', 'flaky'].includes(result.status));
      const attachments = failedResults.flatMap((result) => result.attachments ?? []);
      failureArtifacts.push({
        title: spec.title,
        screenshot: findSafeAttachment(attachments, (item) => item.contentType?.startsWith('image/')),
        video: findSafeAttachment(attachments, (item) => item.contentType?.startsWith('video/'))
      });
      const reason = normalizeFailureReason(failedResults.at(-1)?.error?.message ?? (
        caseStatus === 'flaky' ? '用例首次执行失败，重试后通过（Playwright flaky）。' : undefined
      ));
      const generationEvidence = await collectGenerationEvidence(failedResults.at(-1), projectRoot);
      failureDetails.push({
        title: spec.title,
        reason,
        step: failedStepTitle(failedResults.at(-1)?.steps),
        category: failureCategory(reason),
        generationEvidence,
        failureIds: collectFailureIds(failedResults.at(-1), generationEvidence),
        analysis: analyzeFailureReason(spec.title, reason)
      });
    }
  }
  for (const child of suite.suites ?? []) {
    await collectFailures(child, failures, failureArtifacts, failureDetails, caseResults);
  }
}

async function collectGaCookie(tests) {
  const result = tests.flatMap(test => test.results ?? []).at(-1);
  const attachment = result?.attachments?.find(item => item.name === 'ga-cookie-diagnostics');
  if (!attachment) return null;
  try {
    const text = typeof attachment.body === 'string'
      ? Buffer.from(attachment.body, 'base64').toString('utf8')
      : await readFile(path.resolve(attachment.path), 'utf8');
    const data = JSON.parse(text);
    return { cookieValue: typeof data.cookieValue === 'string' ? data.cookieValue : null,
      cookieClientId: typeof data.cookieClientId === 'string' ? data.cookieClientId : null };
  } catch { return null; }
}

function resolveCaseStatus(spec) {
  const statuses = (spec.tests ?? []).map((test) => test.status).filter(Boolean);
  if (spec.ok === false || statuses.includes('unexpected')) {
    return 'failed';
  }
  if (statuses.includes('flaky')) {
    return 'flaky';
  }
  if (statuses.length > 0 && statuses.every((status) => status === 'skipped')) {
    return 'skipped';
  }
  if (statuses.includes('expected') || spec.ok === true) {
    return 'passed';
  }
  return 'unknown';
}

function hasBusinessFailure(summary) {
  return Boolean(summary.readError) || Boolean(summary.reportErrors?.length) || !(summary.caseResults ?? []).length || (summary.caseResults ?? [])
    .some((item) => ['failed', 'flaky', 'unknown'].includes(item.status));
}

function normalizeFailureReason(message) {
  if (!message) {
    return 'Playwright 未提供具体错误信息，请查看本机 HTML 报告和 trace。';
  }
  return stripVTControlCharacters(message).replace(/\s+/g, ' ').trim().slice(0, 800);
}

function analyzeFailureReason(title, reason) {
  if (/\[UI_INPUT_RESET\]/u.test(reason)) return `输入框填入后反复被页面重置，本次尚未提交生成；检查页面重渲染与输入持久化。${reason}`;
  if (/\[UI_VIEW_TIMEOUT\]/u.test(reason)) return `视图切换未完成，不能据此判定后台生成失败；检查按钮可用性、遮罩、视图自动切换及本次资产状态。${reason}`;
  if (/\[EXPERIMENT_ASSIGNMENT\]/u.test(reason)) return `实验分组前置未满足，业务尚未验证；请核对stable_id、实际SDK分桶与画板部署版本。${reason}`;
  if (/\[READ_TRANSPORT\]/u.test(reason)) return `只读查询两次尝试后仍未完成；不能据此判定生成失败或重复加购。${reason}`;
  if (/\[READ_HTTP\]/u.test(reason)) return `只读查询HTTP异常；403/429不在步骤内重试，保留原状态。${reason}`;
  if (/\[ASSET_OWNERSHIP\]|\[CART_ASSET\]/u.test(reason)) return `${failureCategoryLabel(failureCategory(reason))}：${reason}；未以其他历史资产或旧商品代替本轮结果，不自动重复生成/加购。`;
  if (/\[GENERATION_FAILED\]/u.test(reason)) return `生成页面已明确显示业务失败，不是单纯加载超时；${reason}`;
  if (/\[GENERATION_TIMEOUT\]/u.test(reason)) return `生成等待超时但未观察到明确业务错误；请结合任务事件与页面状态排查，不能直接归因为网络。${reason}`;
  if (/\[SITE_VERIFICATION\]/u.test(reason)) return `环境阻断：主页面进入浏览器验证/验证失败页；本阶段业务未验证，不归因于生成/删除功能。${reason}`;
  if (/\[SITE_RATE_LIMITED\]/u.test(reason)) return `环境阻断：主文档HTTP 429；保留首次证据并按现有规则复核一次，不算业务通过。${reason}`;
  if (/\[SITE_ACCESS_DENIED\]/u.test(reason)) return `访问阻断：主文档HTTP 403，具体原因待查；不能单凭403判断是浏览器验证或登录失败。${reason}`;
  if (/\[NAV_HTTP\]/u.test(reason)) return '页面主文档返回异常 HTTP 状态，尚未开始业务断言。查看 navigation-diagnostics 中的状态码与请求记录。';
  if (/\[NAV_RESPONSE\]/u.test(reason)) return '页面主文档未在导航提交期限内完成提交。查看 navigation-diagnostics，区分网络/TLS/重定向与服务器响应异常。';
  if (/\[NAV_DOM_READY\]/u.test(reason)) return '主文档已返回，但 DOMContentLoaded 未在就绪期限内完成；页面可能仍有模块加载或脚本执行阻塞。查看 navigation-diagnostics，不能仅凭首屏有画面判定正常。';
  if (/\[NAV_RENDERER\]/u.test(reason)) return '文档就绪后主页面事件循环未及时响应，优先排查脚本长任务、渲染线程或浏览器异常。';
  if (/toBeHidden/u.test(reason) && /data-view-name=.3d|threeDProcessingOverlay/u.test(reason)) return '3D 生成遮罩在等待期限内未消失（实际仍可见），尚不能证明生成服务根因。结合任务标识、事件流和页面快照排查。';
  if (/newsletter-popup[\s\S]*intercepts pointer events|intercepts pointer events[\s\S]*newsletter-popup/i.test(reason)) {
    return '首页营销弹窗延迟出现并覆盖 Create，遮罩持续拦截点击直至超时。属于弹窗处理时序问题，不是 Create 链接不可用。';
  }
  if (/strict mode violation/i.test(reason) && /model-viewer canvas|webgl-canvas|canvas/i.test(reason)) {
    return '3D 内容已经生成，但页面同时渲染了多个 canvas，旧定位器无法唯一确定目标并触发 Playwright 严格模式冲突。属于自动化定位器误报。';
  }
  if (/browserType\.launch|Target page, context or browser has been closed|SIGABRT|kill EPERM/i.test(reason)) {
    return 'Chromium 在用例开始前异常退出，页面步骤没有执行。优先检查本机浏览器启动权限、残留进程和 launchd 运行环境。';
  }
  if (/legal-rate-limited|HTTP 429/i.test(reason)) {
    return '站点拒绝了当前网络出口或触发访问限流，页面业务流程尚未开始。应检查本机出口网络并等待限流窗口恢复。';
  }
  if (/Loading customizer|customizerLoading/i.test(reason) && /Timeout/i.test(reason)) {
    return '自定义器在等待上限内没有完成初始化，Loading 状态未消失或 Generate 未出现。需要结合截图判断资源加载、接口响应或页面改版。';
  }
  if (/Generated Toy Result|生成图片未完成加载|twoDResultImage/i.test(reason)) {
    return '2D 结果图片没有在等待上限内形成可加载的有效资源。需要确认生成任务状态、图片请求响应和 Gallery 中是否已有结果。';
  }
  if (/History 应新增本次生成记录/i.test(reason)) {
    return '2D/3D 流程完成后，History 条目数量没有增加 1。可能是生成记录尚未同步到 Gallery，或 History 列表结构发生变化。';
  }
  if (/删除后本次生成记录应从 History 消失/i.test(reason)) {
    return '删除确认操作完成后，History 条目数量没有恢复到生成前，说明删除请求未生效或列表没有及时刷新。';
  }
  if (/deleteRecordDialog|confirmDeleteRecordButton|delete record/i.test(reason)) {
    return '最新 History 记录已定位，但删除 icon 或确认弹窗没有达到可操作状态。优先检查删除弹窗的角色和确认按钮名称是否改版。';
  }
  if (/threeDProcessingOverlay|3D 预览画布|横向拖动后 3D|model-viewer/i.test(reason)) {
    return '3D 阶段没有满足可交互条件：可能仍在生成、模型区域不可拖动，或拖动前后画面没有变化。需要结合录屏确认实际模型状态。';
  }
  if (/strict mode violation/i.test(reason)) {
    return '页面中出现了多个符合条件的元素，定位器不再唯一，Playwright 严格模式主动终止了操作。应收窄定位范围，而不是延长超时。';
  }
  if (/intercepts pointer events/i.test(reason)) {
    return '目标元素本身可见，但被其他页面层遮挡，点击事件无法到达目标。需要先关闭遮挡层并确认其完全消失。';
  }
  if (/TimeoutError.*locator\.click|locator\.click.*Timeout/i.test(reason)) {
    return '目标点击在等待上限内未完成，常见原因是元素被遮挡、状态不稳定或定位器已经失效。需要优先查看失败截图和 trace。';
  }
  if (/toBeVisible|element\(s\) not found|waiting for locator/i.test(reason)) {
    return '预期页面元素在等待上限内未达到可见状态，可能是页面状态未进入目标阶段或定位器与当前 DOM 不一致。';
  }

  const summary = reason.replace(/\s+/g, ' ').trim().slice(0, 260);
  return `自动化在“${title}”执行失败，现有证据不足以可靠归类。原始错误摘要：${summary}`;
}

function findSafeAttachment(attachments, predicate) {
  const attachment = [...attachments].reverse().find((item) => item.path && predicate(item));
  if (!attachment) {
    return null;
  }

  const resolved = path.resolve(attachment.path);
  return resolved.startsWith(`${testResultsDir}${path.sep}`) ? resolved : null;
}

function buildMessage({ testExitCode, mode, startedAt, finishedAt, summary }) {
  const passed = testExitCode === 0;
  const stats = summary.stats;
  const modeLabel = executionScopeLabel();
  const durationMs = stats?.duration ?? finishedAt.getTime() - startedAt.getTime();
  const headline = summary.readError
    ? '❌ 结果报告缺失'
    : passed
      ? '✅ 执行通过'
      : '❌ 执行失败';
  const lines = [
    `[JuJuBit UI] ${headline}`,
    `模式：${modeLabel}`,
    `机器：${hostname()}`,
    formatRunEgress(summary.runEgress),
    `开始：${formatChinaTime(startedAt)}`,
    `耗时：${formatDuration(durationMs)}`
  ];

  if (stats) {
    const expected = stats.expected ?? 0;
    const unexpected = stats.unexpected ?? 0;
    const flaky = stats.flaky ?? 0;
    const skipped = stats.skipped ?? 0;
    const total = expected + unexpected + flaky + skipped;
    lines.push(
      `结果：共 ${total}，通过 ${expected}，失败 ${unexpected}，不稳定 ${flaky}，跳过 ${skipped}`
    );
  } else {
    lines.push(`结果：未能读取 JSON 报告（${summary.readError}）`);
  }

  if (summary.caseResults.length > 0) {
    lines.push('全部用例：');
    for (const item of sortCaseResults(summary.caseResults)) {
      lines.push(`- [${formatCaseStatus(item.status)}] ${item.title}`);
      if (item.readRetries) lines.push(`  只读操作重试 ${item.readRetries} 处，首次证据保留；不代表首次无异常。`);
      if (['failed', 'flaky'].includes(item.status)) {
        const detail = summary.failureDetails.find((failure) => failure.title === item.title);
        lines.push(`  失败原因：${formatFailureReasonForMessage(detail?.analysis)}`);
        if (detail?.generationEvidence) lines.push(formatGenerationEvidence(detail.generationEvidence));
      }
    }
  }

  const gaRows = gaCookieRows(summary).map(item =>
    `- ${item.title}：cookieValue=${item.cookieValue}；cookieClientId=${item.cookieClientId}`);
  if (gaRows.length) lines.push('GA Cookie诊断（本次独立浏览器上下文）：', ...gaRows);

  if (recheckMessage(summary)) lines.push(recheckMessage(summary));
  lines.push(...firstGenerationFailureMessages(summary));
  lines.push(buildReportReference());
  return lines.join('\n');
}

function executionScopeLabel() {
  if (selectedIds) return `指定失败用例重跑：${selectedIds.join('、')}${/^\d+$/.test(process.env.SOURCE_RUN_ID ?? '') ? `（来源Run ${process.env.SOURCE_RUN_ID}）` : ''}`;
  if (canvasDaily) return '画板对照组 TC-00～TC-05 + 画板实验组 EXP-TC-01';
  if (mode === 'all') return '全部用例（真实生成）';
  if (mode === 'daily') return '日常回归 TC-00～TC-05（真实生成用例含 TC-03～TC-05）';
  if (mode === 'homepage-clickable') return '首页按钮巡检 TC-001（无生成）';
  if (mode === 'experiment') {
    const label = selectedExperiment?.label ?? experimentKey ?? '未指定';
    const scope = selectedExperiment?.scopeLabel ?? '实验用例';
    return `实验：${label}（${scope}）`;
  }
  return '安全用例 TC-01、TC-02';
}

function loadExperimentCommandRegistry() {
  const registryPath = path.join(projectRoot, 'automation', 'experiment-command-registry.json');
  const registry = JSON.parse(readFileSync(registryPath, 'utf8'));
  if (registry?.version !== 1 || !Array.isArray(registry.experiments)) {
    throw new Error('实验命令注册表格式无效：需要 version=1 和 experiments 数组');
  }
  const keys = new Set();
  for (const experiment of registry.experiments) {
    if (
      !experiment || typeof experiment.key !== 'string' ||
      typeof experiment.label !== 'string' || !Array.isArray(experiment.aliases) ||
      !Array.isArray(experiment.specs) || !Array.isArray(experiment.caseIds) ||
      typeof experiment.scopeLabel !== 'string' || typeof experiment.enabled !== 'boolean'
    ) {
      throw new Error('实验命令注册表存在字段缺失或类型错误');
    }
    if (keys.has(experiment.key)) throw new Error(`实验 key 重复：${experiment.key}`);
    if (experiment.specs.length === 0 || experiment.caseIds.length === 0) {
      throw new Error(`实验必须至少登记一个 spec 和一个 case：${experiment.key}`);
    }
    for (const spec of experiment.specs) {
      if (typeof spec !== 'string' || !spec.startsWith('tests/') || !spec.endsWith('.spec.ts') || spec.includes('..')) {
        throw new Error(`实验 spec 路径不安全：${String(spec)}`);
      }
    }
    keys.add(experiment.key);
  }
  return registry;
}

function buildResultCard({ testExitCode, mode, startedAt, finishedAt, summary }) {
  return withRunnerPreflight(withFailureIds(withIdentitySetup(withRunEgress(buildResultCardBody({ testExitCode, mode, startedAt, finishedAt, summary }), summary.runEgress), summary), summary), summary.runnerPreflight);
}

function buildResultCardBody({ testExitCode, mode, startedAt, finishedAt, summary }) {
  if (!selectedIds && (canvasSuite || summary.caseResults?.some(item => isCanvasTreatment(item.title)))) return buildCanvasResultCard({ summary, testExitCode, finishedAt, runId: process.env.GITHUB_RUN_ID, headSha: process.env.GITHUB_SHA, runUrl: buildGitHubRunUrl(), allCases: canvasAll });
  const compactCard = buildCompactSuccessCard({
    testExitCode, summary, finishedAt,
    scope: mode === 'daily' ? '日常回归 · TC-00～TC-05' : executionScopeLabel(),
    runId: process.env.GITHUB_RUN_ID, headSha: process.env.GITHUB_SHA, runUrl: buildGitHubRunUrl()
  });
  if (compactCard) return compactCard;
  const passed = testExitCode === 0 && !summary.readError;
  const stats = summary.stats;
  const expected = stats?.expected ?? 0;
  const unexpected = stats?.unexpected ?? 0;
  const flaky = stats?.flaky ?? 0;
  const skipped = stats?.skipped ?? 0;
  const total = expected + unexpected + flaky + skipped;
  const businessFailures = unexpected + flaky;
  const duration = formatDuration(stats?.duration ?? finishedAt.getTime() - startedAt.getTime());
  const status = summary.readError ? '结果报告缺失' : passed ? '执行通过' : '发现业务失败';
  const statusColor = passed ? 'green' : 'red';
  const headerTitle = `JuJuBit 自动化测试 · ${status}`;
  const modeLabel = executionScopeLabel();
  const runUrl = buildGitHubRunUrl();
  const artifactUrl = buildGitHubArtifactUrl();
  const moduleLine = buildModuleResultLine(summary, { expected, businessFailures, skipped, total, duration });
  const resultColor = passed ? 'green' : 'red';

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      summary: { content: `JuJuBit UI 自动化：${status}，通过 ${expected}/${total}` }
    },
    header: {
      title: { tag: 'plain_text', content: headerTitle },
      subtitle: { tag: 'plain_text', content: `${modeLabel} · ${formatChinaTime(finishedAt)}` },
      template: statusColor,
      icon: { tag: 'standard_icon', token: passed ? 'chart_colorful' : 'warning_colorful' },
      text_tag_list: [
        {
          tag: 'text_tag',
          text: { tag: 'plain_text', content: status },
          color: statusColor
        }
      ]
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 20px 12px',
      vertical_spacing: '12px',
      elements: [
        {
          tag: 'markdown',
          content: `**状态：** <font color='${resultColor}'>${status}</font>　　**总用例：** ${total}`,
          element_id: 'resultSummary'
        },
        {
          tag: 'column_set',
          flex_mode: 'trisect',
          horizontal_spacing: '12px',
          margin: '0px',
          element_id: 'metrics',
          columns: [
            metricColumn('执行通过率', `${total === 0 ? '0.0' : ((expected / total) * 100).toFixed(1)}%`, `${expected}/${total}`, statusColor),
            metricColumn('业务失败', String(businessFailures), businessFailures > 0 ? '需要关注' : '无', statusColor),
            metricColumn('跳过 / 耗时', String(skipped), duration, statusColor)
          ]
        },
        {
          tag: 'div',
          element_id: 'runInfo',
          fields: [
            field('分支', process.env.GITHUB_REF_NAME ?? 'main'),
            field('提交', `\`${(process.env.GITHUB_SHA ?? '本地').slice(0, 12)}\``),
            field('开始时间', formatChinaTime(startedAt)),
            field('运行标识', process.env.GITHUB_RUN_ID ?? formatRecordTime(startedAt))
          ]
        },
        {
          tag: 'interactive_container',
          element_id: 'moduleResult',
          has_border: true,
          border_color: `${statusColor}-100`,
          background_style: `${statusColor}-50`,
          corner_radius: '8px',
          padding: '12px',
          vertical_spacing: '4px',
          elements: [
            { tag: 'markdown', content: `**<font color='${statusColor}'>模块结果</font>**` },
            { tag: 'markdown', content: moduleLine, text_size: 'normal' }
          ]
        },
        buildCaseDetails(summary),
        buildGaCookieCard(summary),
        ...(recheckMessage(summary) ? [{ tag: 'markdown', content: escapeCardText(recheckMessage(summary)) }] : []),
        ...firstGenerationFailureMessages(summary).map(content => ({ tag: 'markdown', content: escapeCardText(content) })),
        ...(!passed ? [buildFailureDetail(summary)] : []),
        {
          tag: 'column_set',
          flex_mode: 'bisect',
          horizontal_spacing: '12px',
          element_id: 'actions',
          columns: [
            actionColumn('查看运行', runUrl, 'primary_filled'),
            actionColumn('查看证据', artifactUrl, 'default')
          ]
        }
      ]
    }
  };
}

function buildGaCookieCard(summary) {
  const rows = gaCookieRows(summary);
  return { tag: 'interactive_container', element_id: 'gaCookieDiagnostics', has_border: true,
    border_color: 'blue-100', background_style: 'blue-50', corner_radius: '8px', padding: '12px', vertical_spacing: '4px',
    elements: [{ tag: 'markdown', content: '**GA Cookie诊断（每个独立浏览器上下文）**' },
      { tag: 'markdown', content: rows.length ? rows.map(row =>
        `- **${escapeCardText(row.title)}**<br>cookieValue=${escapeCardText(row.cookieValue)}<br>cookieClientId=${escapeCardText(row.cookieClientId)}`).join('<br>') : '本轮没有可读取的浏览器上下文值。' }] };
}

function metricColumn(label, value, detail, color) {
  return {
    tag: 'column',
    width: 'weighted',
    weight: 1,
    background_style: `${color}-50`,
    padding: '12px',
    vertical_spacing: '2px',
    elements: [
      { tag: 'markdown', content: `**<font color='${color}'>${label}</font>**`, text_size: 'notation' },
      { tag: 'markdown', content: `## <font color='${color}'>${value}</font>` },
      { tag: 'markdown', content: `<font color='grey'>${escapeCardText(detail)}</font>`, text_size: 'notation' }
    ]
  };
}

function field(label, value) {
  return { is_short: true, text: { tag: 'lark_md', content: `**${label}**\n${escapeCardText(value)}` } };
}

function actionColumn(label, url, type) {
  return {
    tag: 'column',
    elements: [{
      tag: 'button',
      text: { tag: 'plain_text', content: label },
      type,
      width: 'fill',
      behaviors: [{ type: 'open_url', default_url: url }]
    }]
  };
}

function buildModuleResultLine(summary, { expected, businessFailures, skipped, total, duration }) {
  const failedTitles = sortCaseResults(summary.caseResults ?? [])
    .filter((item) => ['failed', 'flaky'].includes(item.status))
    .map((item) => item.title)
    .slice(0, 2);
  if (failedTitles.length > 0) {
    return `<font color='red'>失败</font>｜${escapeCardText(failedTitles.join('、'))}<br><font color='grey'>通过 ${expected}/${total} · 业务失败 ${businessFailures} · 跳过 ${skipped} · ${duration}</font>`;
  }
  return `<font color='green'>通过</font>｜全部模块正常<br><font color='grey'>通过 ${expected}/${total} · 业务失败 ${businessFailures} · 跳过 ${skipped} · ${duration}</font>`;
}

function buildCaseDetails(summary) {
  const cases = sortCaseResults(summary.caseResults ?? []);
  const content = cases.length > 0
    ? cases.map((item, index) => {
      const status = caseStatusPresentation(item.status);
      return `${index + 1}. <font color='${status.color}'>${status.label}</font>｜${escapeCardText(item.title)}`;
    }).join('<br>')
    : '<font color="grey">未读取到用例明细</font>';

  return {
    tag: 'interactive_container',
    element_id: 'caseDetails',
    has_border: true,
    border_color: 'grey-100',
    background_style: 'grey-50',
    corner_radius: '8px',
    padding: '12px',
    vertical_spacing: '4px',
    elements: [
      { tag: 'markdown', content: '**用例明细**' },
      { tag: 'markdown', content, text_size: 'normal' }
    ]
  };
}

function caseStatusPresentation(status) {
  return {
    passed: { label: '✅ 通过', color: 'green' },
    failed: { label: '❌ 失败', color: 'red' },
    flaky: { label: '⚠️ 不稳定', color: 'orange' },
    skipped: { label: '⏭️ 跳过', color: 'yellow' },
    unknown: { label: '❓ 未知', color: 'grey' }
  }[status] ?? { label: '❓ 未知', color: 'grey' };
}

function sortCaseResults(caseResults) {
  return [...caseResults].sort((left, right) => {
    const leftKey = caseSortKey(left.title);
    const rightKey = caseSortKey(right.title);
    return leftKey.localeCompare(rightKey, 'en', { numeric: true, sensitivity: 'base' });
  });
}

function caseSortKey(title) {
  const match = String(title ?? '').match(/\bTC-(?:(EXP|TRACK)-)?(\d+)\b/i);
  if (!match) return `9-${String(title ?? '')}`;
  const group = match[1]?.toUpperCase() === 'EXP' ? '2' : match[1]?.toUpperCase() === 'TRACK' ? '3' : '1';
  return `${group}-${String(Number(match[2])).padStart(6, '0')}-${String(title ?? '')}`;
}

function buildFailureDetail(summary) {
  const detail = summary.failureDetails?.[0];
  const title = detail?.title ?? '测试执行或报告生成';
  const analysis = formatFailureReasonForMessage(detail?.analysis ?? detail?.reason);
  const suggestion = buildFixSuggestions(summary, 1)[0] ?? '查看运行证据，确认页面状态后再调整自动化定位器。';
  return {
    tag: 'interactive_container',
    element_id: 'failureDetail',
    has_border: true,
    border_color: 'red-100',
    background_style: 'red-50',
    corner_radius: '8px',
    padding: '12px',
    vertical_spacing: '4px',
    elements: [
      { tag: 'markdown', content: "**<font color='red'>失败原因</font>**" },
      ...((summary.failureDetails ?? []).length ? summary.failureDetails.map(item => ({
        tag: 'markdown', content: `**${escapeCardText(item.title)}**<br>${escapeCardText(item.analysis ?? item.reason)}`, text_size: 'normal'
      })) : [{ tag: 'markdown', content: `**${escapeCardText(title)}**<br>${escapeCardText(analysis)}`, text_size: 'normal' }]),
      ...(summary.failureDetails ?? []).filter(item => item.generationEvidence).map(item => ({
        tag: 'markdown', content: `${summary.recheck?.cases?.some(row => row.title === item.title && row.secondFailure?.generationEvidence) ? '二次生成失败：' : ''}${escapeCardText(item.title)}\n${escapeCardText(formatGenerationEvidence(item.generationEvidence))}`, text_size: 'normal'
      })),
      { tag: 'markdown', content: `<font color='grey'>建议：${escapeCardText(suggestion)}</font>`, text_size: 'notation' }
    ]
  };
}

function escapeCardText(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function formatFailureReasonForMessage(reason) {
  if (!reason) {
    return '当前证据不足以生成自动分析，请查看失败截图、录屏和 HTML 报告。';
  }
  return reason.replace(/\s+/g, ' ').trim().slice(0, 500);
}

function formatCaseStatus(status) {
  return {
    passed: '✅ 通过',
    failed: '❌ 失败',
    flaky: '❌ 不稳定',
    skipped: '❌ 跳过',
    unknown: '❌ 未知'
  }[status] ?? '❌ 未知';
}

function buildReportReference() {
  const repository = process.env.GITHUB_REPOSITORY?.trim();
  const runId = process.env.GITHUB_RUN_ID?.trim();
  if (repository && runId) {
    const server = process.env.GITHUB_SERVER_URL?.trim() || 'https://github.com';
    return `GitHub 运行：${server}/${repository}/actions/runs/${runId}`;
  }
  return `本机报告：${reportFile}`;
}

async function createExecutionRecord({ testExitCode, mode, startedAt, finishedAt, summary, force = false }) {
  if (testExitCode === 0 && !force) {
    console.log('[feishu-doc] 用例全部通过，不创建执行文档。');
    return;
  }

  const parentToken = parseWikiNodeToken(process.env.FEISHU_EXECUTION_RECORDS_PARENT?.trim());
  if (!parentToken) {
    console.warn('[feishu-doc] 未配置 FEISHU_EXECUTION_RECORDS_PARENT，本次不创建执行记录。');
    return;
  }

  const knowledgeResult = await loadKnowledgeSuggestions(summary).catch((error) => ({
    status: 'error',
    matches: [],
    documentCount: 0,
    error: error instanceof Error ? error.message : String(error)
  }));
  const title = `${force ? 'UI 自动化失败报告写入验证' : 'UI 自动化失败记录'} - ${formatRecordTime(finishedAt)}`;
  const content = buildExecutionRecord({
    title,
    testExitCode,
    mode,
    startedAt,
    finishedAt,
    summary,
    knowledgeResult
  });

  // GitHub-hosted runners do not have a persisted lark-cli user login. Create
  // the Docx through the application bot instead, so scheduled failures are
  // still written into the configured Wiki folder.
  if (process.env.GITHUB_ACTIONS === 'true') {
    const appConfig = readAppConfig();
    if (!appConfig) {
      throw new Error('远端创建失败记录需要 FEISHU_APP_ID 和 FEISHU_APP_SECRET。');
    }
    const documentUrl = await createExecutionRecordWithBot({
      parentToken,
      title,
      testExitCode,
      mode,
      startedAt,
      finishedAt,
      summary,
      force,
      token: await getTenantAccessToken(appConfig)
    });
    console.log(`[feishu-doc] 远端失败记录已创建：${documentUrl}`);
    return;
  }

  const result = await runCommand(resolveLarkCli(), [
    'docs',
    '+create',
    '--as',
    'user',
    '--parent-token',
    parentToken,
    '--content',
    content,
    '--format',
    'json'
  ]);
  const response = parseCommandJson(result.stdout);
  if (!response.ok || !response.data?.document?.url) {
    throw new Error(`飞书未返回新建执行记录的文档链接：${formatCommandOutput(result.stdout)}`);
  }
  console.log(`[feishu-doc] 执行记录已创建：${response.data.document.url}`);
}

async function createExecutionRecordWithBot({ parentToken, title, testExitCode, mode, startedAt, finishedAt, summary, force, token }) {
  const parent = await fetchFeishu(
    `/open-apis/wiki/v2/spaces/get_node?token=${encodeURIComponent(parentToken)}`,
    { headers: appHeaders(token) }
  );
  const parentNode = parent.data?.node;
  if (!parentNode?.space_id || !parentNode?.node_token) {
    throw new Error('无法读取 FEISHU_EXECUTION_RECORDS_PARENT 对应的 Wiki 节点。');
  }

  const created = await fetchFeishu(`/open-apis/wiki/v2/spaces/${encodeURIComponent(parentNode.space_id)}/nodes`, {
    method: 'POST',
    headers: appHeaders(token),
    body: JSON.stringify({
      obj_type: 'docx',
      node_type: 'origin',
      parent_node_token: parentNode.node_token,
      title
    })
  });
  const documentId = created.data?.node?.obj_token;
  if (!documentId) {
    throw new Error('飞书未返回新建失败记录的 Docx token。');
  }

  const blocks = buildRemoteExecutionRecordBlocks({ testExitCode, mode, startedAt, finishedAt, summary, force });
  await fetchFeishu(
    `/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(documentId)}/children`,
    {
      method: 'POST',
      headers: appHeaders(token),
      body: JSON.stringify({ children: blocks })
    }
  );

  return `https://a9ihi0un9c.feishu.cn/docx/${documentId}`;
}

function buildRemoteExecutionRecordBlocks({ testExitCode, mode, startedAt, finishedAt, summary, force = false }) {
  const stats = summary.stats;
  const expected = stats?.expected ?? 0;
  const failed = stats?.unexpected ?? 0;
  const flaky = stats?.flaky ?? 0;
  const skipped = stats?.skipped ?? 0;
  const total = expected + failed + flaky + skipped;
  const duration = formatDuration(finishedAt.getTime() - startedAt.getTime());
  const modeLabel = executionScopeLabel();
  const status = force ? '权限验证通过（用例结果未受影响）' : testExitCode === 0 ? '执行通过' : '发现业务失败';
  const reportUrl = buildGitHubRunUrl();
  const artifactUrl = buildGitHubArtifactUrl();
  const blocks = [
    headingBlock(force ? 'JuJuBit 自动化��试 · 失败报告写入验证' : 'JuJuBit 自动化测试 · 发现业务失败', 1),
    textBlock(`状态：${status}    总用例：${total}`),
    headingBlock('执行概览', 2),
    textBlock(`执行通过率：${total === 0 ? '0.0' : ((expected / total) * 100).toFixed(1)}%（${expected}/${total}）`),
    textBlock(`业务失败：${failed + flaky}    跳过：${skipped}    耗时：${duration}`),
    headingBlock('运行信息', 2),
    textBlock(`分支：${process.env.GITHUB_REF_NAME ?? 'main'}    执行人：${process.env.GITHUB_ACTOR ?? 'GitHub Actions'}`),
    textBlock(`提交：${(process.env.GITHUB_SHA ?? 'unknown').slice(0, 12)}    开始时间：${formatChinaTime(startedAt)}`),
    textBlock(`运行标识：${process.env.GITHUB_RUN_ID ?? 'unknown'}    执行范围：${modeLabel}`),
    headingBlock('模块结果', 2)
  ];

  for (const item of sortCaseResults(summary.caseResults ?? [])) {
    const detail = summary.failureDetails?.find((failure) => failure.title === item.title);
    const description = ['failed', 'flaky'].includes(item.status)
      ? `${item.status === 'flaky' ? '不稳定' : '失败'}｜${item.title}｜${formatFailureReasonForMessage(detail?.analysis ?? detail?.reason)}`
      : `${formatCaseStatus(item.status)}｜${item.title}`;
    blocks.push(textBlock(description));
  }

  if (recheckMessage(summary)) blocks.push(textBlock(recheckMessage(summary)));
  for (const content of firstGenerationFailureMessages(summary)) blocks.push(textBlock(content));
  blocks.push(headingBlock('失败原因与建议', 2));
  for (const detail of summary.failureDetails ?? []) {
    blocks.push(textBlock(`失败用例：${detail.title}`));
    blocks.push(textBlock(`自动分析：${detail.analysis || '当前证据不足，请查看报告。'}`));
    blocks.push(textBlock(`原始错误：${detail.reason || '无'}`));
    if (detail.generationEvidence) blocks.push(textBlock(formatGenerationEvidence(detail.generationEvidence)));
  }
  for (const suggestion of buildFixSuggestions(summary, testExitCode)) {
    blocks.push(textBlock(`建议：${suggestion}`));
  }

  blocks.push(headingBlock('运行与报告', 2));
  blocks.push(linkBlock('查看 GitHub Actions 运行与报告', reportUrl));
  blocks.push(linkBlock('下载 HTML 报告、Trace 与录屏附件', artifactUrl));
  return blocks.slice(0, 50);
}

function headingBlock(content, level) {
  const key = `heading${level}`;
  return {
    block_type: level === 1 ? 3 : 4,
    [key]: { elements: [textRun(content)] }
  };
}

function textBlock(content) {
  return { block_type: 2, text: { elements: [textRun(content)] } };
}

function linkBlock(content, url) {
  return {
    block_type: 2,
    text: { elements: [textRun(content, { link: { url: encodeURIComponent(url) } })] }
  };
}

function textRun(content, style = {}) {
  return { text_run: { content, text_element_style: style } };
}

function buildGitHubRunUrl() {
  const repository = process.env.GITHUB_REPOSITORY?.trim();
  const runId = process.env.GITHUB_RUN_ID?.trim();
  const server = process.env.GITHUB_SERVER_URL?.trim() || 'https://github.com';
  return repository && runId ? `${server}/${repository}/actions/runs/${runId}` : reportFile;
}

function buildGitHubArtifactUrl() {
  const runUrl = buildGitHubRunUrl();
  return runUrl.startsWith('http') ? `${runUrl}/artifacts` : testResultsDir;
}

async function loadKnowledgeSuggestions(summary) {
  const rootValue = process.env.FEISHU_SOLUTION_LIBRARY_ROOT?.trim();
  if (!rootValue) {
    return { status: 'not-configured', matches: [], documentCount: 0 };
  }

  const cli = resolveLarkCli();
  const rootResponse = parseCommandJson((await runCommand(cli, [
    'wiki',
    '+node-get',
    '--node-token',
    rootValue,
    '--as',
    'user',
    '--format',
    'json'
  ])).stdout);
  const rootNode = rootResponse.data?.node ?? rootResponse.data;
  if (!rootResponse.ok || !rootNode?.space_id || !rootNode?.node_token) {
    throw new Error('无法解析故障知识库根节点。');
  }

  const nodes = await listKnowledgeNodes(cli, rootNode.space_id, rootNode.node_token);
  const documents = await fetchKnowledgeDocuments(cli, nodes);
  return {
    status: 'ok',
    matches: matchKnowledgeDocuments(summary, documents),
    documentCount: documents.length
  };
}

async function listKnowledgeNodes(cli, spaceId, rootNodeToken) {
  const queue = [rootNodeToken];
  const visitedParents = new Set();
  const seenNodes = new Set();
  const documents = [];

  while (queue.length > 0) {
    const parentNodeToken = queue.shift();
    if (!parentNodeToken || visitedParents.has(parentNodeToken)) {
      continue;
    }
    visitedParents.add(parentNodeToken);

    const response = parseCommandJson((await runCommand(cli, [
      'wiki',
      '+node-list',
      '--space-id',
      String(spaceId),
      '--parent-node-token',
      parentNodeToken,
      '--page-all',
      '--page-limit',
      '0',
      '--as',
      'user',
      '--format',
      'json'
    ])).stdout);
    if (!response.ok) {
      throw new Error(`无法读取知识库子节点：${parentNodeToken}`);
    }

    for (const node of response.data?.nodes ?? []) {
      if (!node.node_token || seenNodes.has(node.node_token)) {
        continue;
      }
      seenNodes.add(node.node_token);
      if (['doc', 'docx'].includes(node.obj_type) && node.obj_token) {
        documents.push(node);
      }
      if (node.has_child) {
        queue.push(node.node_token);
      }
    }
  }
  return documents;
}

async function fetchKnowledgeDocuments(cli, nodes) {
  const documents = [];
  for (let index = 0; index < nodes.length; index += knowledgeFetchConcurrency) {
    const batch = nodes.slice(index, index + knowledgeFetchConcurrency);
    const results = await Promise.all(batch.map(async (node) => {
      try {
        const response = parseCommandJson((await runCommand(cli, [
          'docs',
          '+fetch',
          '--doc',
          node.obj_token,
          '--doc-format',
          'markdown',
          '--detail',
          'simple',
          '--as',
          'user',
          '--format',
          'json'
        ])).stdout);
        const content = response.data?.document?.content;
        return response.ok && typeof content === 'string' ? { ...node, content } : null;
      } catch (error) {
        console.warn(`[feishu-doc] 知识文档读取失败（${node.title ?? node.obj_token}）：${error instanceof Error ? error.message : String(error)}`);
        return null;
      }
    }));
    documents.push(...results.filter(Boolean));
  }
  return documents;
}

function matchKnowledgeDocuments(summary, documents) {
  const failureText = (summary.failureDetails ?? [])
    .map((item) => `${item.title} ${item.analysis ?? ''} ${item.reason}`)
    .join(' ');
  const terms = extractSearchTerms(failureText);

  return documents
    .map((document) => {
      const title = document.title ?? '';
      const searchable = `${title} ${document.content}`.toLowerCase();
      const matchedTerms = terms.filter((term) => searchable.includes(term.toLowerCase()));
      const titleHits = matchedTerms.filter((term) => title.toLowerCase().includes(term.toLowerCase())).length;
      return {
        ...document,
        score: matchedTerms.length + titleHits * 3,
        matchedTerms,
        excerpt: buildKnowledgeExcerpt(document.content, matchedTerms)
      };
    })
    .filter((document) => document.score > 0)
    .sort((left, right) => right.score - left.score)
    .slice(0, 5);
}

function extractSearchTerms(text) {
  const domainTerms = [
    '429', 'rate limit', 'legal-rate-limited', 'timeout', 'locator', 'strict mode',
    'popup', 'create', 'loading customizer', 'generate', '2d', '3d', 'canvas',
    'model-viewer', 'add to cart', 'checkout', 'history', 'delete record', 'prompt',
    'browser', 'network'
  ].filter((term) => text.toLowerCase().includes(term));
  const tokens = text.match(/[a-z][a-z0-9_-]{2,}|\b\d{3,}\b|[\u4e00-\u9fff]{2,8}/gi) ?? [];
  const ignored = new Set([
    'error', 'expected', 'received', 'failed', 'waiting', 'element', 'visible',
    'playwright', 'locator', '用例', '失败', '执行', '页面', '元素', '等待', '查看'
  ]);
  return [...new Set([...domainTerms, ...tokens.map((item) => item.toLowerCase())])]
    .filter((term) => !ignored.has(term) && term.length >= 2)
    .slice(0, 40);
}

function buildKnowledgeExcerpt(content, matchedTerms) {
  const plain = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*_`\[\]()~-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const lower = plain.toLowerCase();
  const positions = matchedTerms
    .map((term) => lower.indexOf(term.toLowerCase()))
    .filter((position) => position >= 0);
  const start = positions.length > 0 ? Math.max(0, Math.min(...positions) - 120) : 0;
  const excerpt = plain.slice(start, start + 700);
  return `${start > 0 ? '...' : ''}${excerpt}${start + 700 < plain.length ? '...' : ''}`;
}

function resolveLarkCli() {
  const configured = process.env.LARK_CLI_PATH?.trim();
  if (configured) {
    return configured;
  }

  for (const candidate of ['/opt/homebrew/bin/lark-cli', '/usr/local/bin/lark-cli']) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return 'lark-cli';
}

function runCommand(command, args) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    let stdout = '';
    let stderr = '';
    const child = spawn(command, args, {
      cwd: projectRoot,
      env: {
        ...process.env,
        LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
        LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const finish = (error, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error) {
        reject(error);
      } else {
        resolve(value);
      }
    };

    child.stdout?.on('data', (chunk) => {
      stdout = appendBounded(stdout, chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = appendBounded(stderr, chunk);
    });
    child.once('error', (error) => {
      finish(new Error(`无法启动 ${path.basename(command)}：${error.message}`));
    });
    child.once('exit', (code, signal) => {
      if (code === 0) {
        finish(null, { stdout, stderr });
        return;
      }
      const detail = formatCommandOutput(stderr || stdout);
      const status = signal ? `signal ${signal}` : `exit ${code ?? 'unknown'}`;
      finish(new Error(`${path.basename(command)} 执行失败（${status}）：${detail || '无错误输出'}`));
    });

    timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(new Error(`${path.basename(command)} 执行超过 ${commandTimeoutMs / 1000} 秒，已终止。`));
    }, commandTimeoutMs);
  });
}

function appendBounded(current, chunk) {
  return `${current}${chunk}`.slice(-maxCommandOutputBytes);
}

function parseCommandJson(output) {
  try {
    return JSON.parse(output.trim());
  } catch (error) {
    throw new Error(`无法解析 lark-cli 返回结果：${formatCommandOutput(output) || 'stdout 为空'}`);
  }
}

function formatCommandOutput(output) {
  return String(output).replace(/\s+/g, ' ').trim().slice(0, 800);
}

function parseWikiNodeToken(value) {
  if (!value) {
    return null;
  }
  const matched = value.match(/\/wiki\/([^/?#]+)/i);
  return matched?.[1] ?? value;
}

function buildExecutionRecord({ title, testExitCode, mode, startedAt, finishedAt, summary, knowledgeResult }) {
  const passed = testExitCode === 0;
  const stats = summary.stats;
  const details = summary.failureDetails ?? [];
  const failureRows = details.length > 0
    ? details.map((item) => `<tr><td>${escapeXml(item.title)}</td><td>${escapeXml(item.analysis)}<br/>${escapeXml(formatGenerationEvidence(item.generationEvidence)).replaceAll('\n', '<br/>')}</td><td>${escapeXml(item.reason)}</td></tr>`).join('')
    : passed
      ? '<tr><td colspan="3">无失败用例</td></tr>'
      : `<tr><td>测试执行或报告生成</td><td>当前证据不足以生成自动分析。</td><td>${escapeXml(summary.readError ?? '测试进程返回失败，但 JSON 报告中没有失败详情，请查看本机日志和 HTML 报告。')}</td></tr>`;
  const recommendations = buildFixSuggestions(summary, testExitCode);
  const recommendationItems = recommendations.map((item) => `<li>${escapeXml(item)}</li>`).join('');
  const knowledgeSection = buildKnowledgeSection(knowledgeResult);
  const modeLabel = executionScopeLabel();
  const resultLabel = passed ? '成功' : '失败';
  const resultColor = passed ? 'green' : 'red';
  const total = stats
    ? (stats.expected ?? 0) + (stats.unexpected ?? 0) + (stats.flaky ?? 0) + (stats.skipped ?? 0)
    : 0;
  const statistics = stats
    ? `共 ${total} 条，通过 ${stats.expected ?? 0}，失败 ${stats.unexpected ?? 0}，不稳定 ${stats.flaky ?? 0}，跳过 ${stats.skipped ?? 0}`
    : `未能读取测试报告：${summary.readError ?? '未知原因'}`;

  return [
    `<title>${escapeXml(title)}</title>`,
    '<h1>UI 自动化失败记录</h1>',
    `<p><b>执行时间：</b>${escapeXml(formatChinaTime(finishedAt))}</p>`,
    `<p><b>执行范围：</b>${escapeXml(modeLabel)}</p>`,
    `<p><b>开始时间：</b>${escapeXml(formatChinaTime(startedAt))}</p>`,
    `<p><b>耗时：</b>${escapeXml(formatDuration(finishedAt.getTime() - startedAt.getTime()))}</p>`,
    `<p><b>执行结果：</b><span text-color="${resultColor}">${resultLabel}</span></p>`,
    `<p><b>测试统计：</b>${escapeXml(statistics)}</p>`,
    ...(recheckMessage(summary) ? [`<p>${escapeXml(recheckMessage(summary))}</p>`] : []),
    ...firstGenerationFailureMessages(summary).map(content => `<p>${escapeXml(content).replaceAll('\n', '<br/>')}</p>`),
    ...(summary.runEgress?.length ? [`<h2>出口IP记录</h2><p>${escapeXml(formatRunEgress(summary.runEgress)).replaceAll('\n', '<br/>')}</p>`] : []),
    '<h2>失败原因</h2>',
    `<table><thead><tr><th background-color="light-gray">用例</th><th background-color="light-gray">自动分析</th><th background-color="light-gray">原始错误</th></tr></thead><tbody>${failureRows}</tbody></table>`,
    '<h2>初步判断与修复建议</h2>',
    `<ul>${recommendationItems}</ul>`,
    knowledgeSection,
    '<h2>本机证据</h2>',
    `<p><b>HTML 报告：</b>${escapeXml(reportFile)}</p>`,
    `<p><b>失败附件：</b>${escapeXml(testResultsDir)}</p>`
  ].join('');
}

function buildKnowledgeSection(result) {
  if (!result || result.status === 'preview') {
    return '<h2>知识库解决方案</h2><p>预览模式未连接飞书知识库。</p>';
  }
  if (result.status === 'not-configured') {
    return '<h2>知识库解决方案</h2><p>未配置故障知识库节点，本次仅提供框架内置建议。</p>';
  }
  if (result.status === 'error') {
    return `<h2>知识库解决方案</h2><p>知识库查询失败：${escapeXml(result.error)}</p>`;
  }
  if ((result.matches ?? []).length === 0) {
    return `<h2>知识库解决方案</h2><p>已检索 ${result.documentCount ?? 0} 篇文档，未找到与本次错误直接相关的记录。</p>`;
  }

  const matches = result.matches.map((item) => [
    `<p><b>相关文档：</b><cite type="doc" doc-id="${escapeXml(item.obj_token)}"></cite></p>`,
    `<p><b>匹配关键词：</b>${escapeXml(item.matchedTerms.slice(0, 8).join('、'))}</p>`,
    `<blockquote>${escapeXml(item.excerpt || '文档没有可展示的正文摘要。')}</blockquote>`
  ].join('')).join('<hr/>');
  return `<h2>知识库解决方案</h2><p>已检索 ${result.documentCount} 篇文档，以下内容与本次失败最相关。</p>${matches}`;
}

function buildFixSuggestions(summary, testExitCode) {
  if (testExitCode === 0 && (summary.failures ?? []).length === 0) {
    return ['全部用例通过，继续观察下一次定时执行结果。'];
  }

  const reasons = (summary.failureDetails ?? []).map((item) => item.reason).join('\n');
  const suggestions = [];
  if (/legal-rate-limited|HTTP 429/i.test(reasons)) {
    suggestions.push('确认本机网络未被站点限流；不要切换回 GitHub 托管 Runner。');
  }
  if (/browserType\.launch|Target page, context or browser has been closed/i.test(reasons)) {
    suggestions.push('检查 launchd 用户是否可启动 Chromium，并在本机终端执行安全冒烟以复现浏览器启动问题。');
  }
  if (/Timeout|locator|element\(s\) not found/i.test(reasons)) {
    suggestions.push('查看失败截图和 trace，确认页面元素是否改版；优先更新稳定定位器，再调整等待时间。');
  }
  if (/生成|Generate|2D|3D/i.test(reasons)) {
    suggestions.push('检查生成任务是否进入 History，并确认 2D 图片或 3D model-viewer 的视觉状态后再修改断言。');
  }
  if (/History|delete record|deleteRecordDialog|confirmDeleteRecordButton/i.test(reasons)) {
    suggestions.push('检查 Gallery 最新记录排序、删除弹窗可访问名称和删除后的列表刷新状态。');
  }
  if (suggestions.length === 0) {
    suggestions.push('查看 HTML 报告、失败截图和 trace，依据首个失败步骤定位环境或页面变化。');
  }
  return [...new Set(suggestions)];
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function formatRecordTime(date) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(date).replaceAll('/', '-').replaceAll(':', '-').replace(/\s+/g, ' ');
}

async function sendFeishuNotification(text, failureArtifacts, card, mentionAllOnFailure = false, summary = {}) {
  const appConfig = readAppConfig();
  if (!await shouldSendScheduledNotification(process.env)) return;
  if (appConfig) {
    await sendAppNotification(appConfig, text, failureArtifacts, card, mentionAllOnFailure, summary);
    return;
  }

  if (mentionAllOnFailure) {
    const policy = groupFailurePolicy(summary);
    card = withRunnerPreflight(withFailureIds(withIdentitySetup(withRunEgress(buildGroupFailureCard(summary, policy, buildGitHubRunUrl()), summary.runEgress), summary), summary), summary.runnerPreflight);
  }
  await sendWebhookMessage(text, card);
}

function readAppConfig() {
  const values = {
    appId: process.env.FEISHU_APP_ID?.trim(),
    appSecret: process.env.FEISHU_APP_SECRET?.trim(),
    receiveIdType: process.env.FEISHU_RECEIVE_ID_TYPE?.trim() || 'open_id',
    receiveId: process.env.FEISHU_RECEIVE_ID?.trim()
  };
  const configured = [values.appId, values.appSecret, values.receiveId].filter(Boolean).length;
  if (configured === 0) {
    return null;
  }
  if (configured !== 3) {
    throw new Error('企业应用机器人配置不完整，需要 FEISHU_APP_ID、FEISHU_APP_SECRET、FEISHU_RECEIVE_ID');
  }
  if (!['open_id', 'email', 'chat_id', 'user_id', 'union_id'].includes(values.receiveIdType)) {
    throw new Error('FEISHU_RECEIVE_ID_TYPE 仅支持 open_id、email、chat_id、user_id、union_id');
  }
  return values;
}

async function sendAppNotification(config, text, failureArtifacts, card, mentionAllOnFailure, summary) {
  const token = await getTenantAccessToken(config);
  if (mentionAllOnFailure && config.receiveIdType === 'chat_id' && process.env.FEISHU_PRIVATE_REPORT !== 'true') {
    // A chat_id may be P2P. Private reports must retain every failure.
    const chat = await fetchFeishu(`/open-apis/im/v1/chats/${encodeURIComponent(config.receiveId)}`, { headers: { authorization: `Bearer ${token}` } });
    if (['group', 'topic'].includes(chat.data?.chat_mode)) {
      const policy = groupFailurePolicy(summary);
      mentionAllOnFailure = policy.alert;
      card = withRunnerPreflight(withFailureIds(withIdentitySetup(withRunEgress(buildGroupFailureCard(summary, policy, buildGitHubRunUrl()), summary.runEgress), summary), summary), summary.runnerPreflight);
      const allowed = new Set(policy.reportable.map(row => row.title));
      failureArtifacts = failureArtifacts.filter(row => allowed.has(row.title));
    }
  }
  const preparedArtifacts = [];

  for (const artifact of failureArtifacts) {
    let imageKey = null;
    if (artifact.screenshot) {
      imageKey = await sendArtifactSafely('截图上传', () => uploadImage(token, artifact.screenshot));
    }
    preparedArtifacts.push({ ...artifact, imageKey });
  }

  await sendArtifactSafely('失败定向提醒', async () => {
    const mentionText = await failureMentionText(config, mentionAllOnFailure, process.env,
      url => fetchFeishu(url, { headers: { authorization: `Bearer ${token}` } }));
    if (mentionText) await sendAppMessage(config, token, 'text', { text: mentionText });
  });

  await sendAppMessage(config, token, 'interactive', card ?? buildLegacyCard(text));

  for (const artifact of preparedArtifacts) {
    if (!artifact.video) {
      continue;
    }
    await sendArtifactSafely('录屏', async () => {
      await deliverFailureVideo(artifact, {
        cover: async (video) => {
          const directory = await mkdtemp(path.join(tmpdir(), 'jujubit-video-cover-'));
          const output = path.join(directory, 'cover.jpg');
          try {
            await runProcess(await resolveFfmpeg(), ['-n', '-i', video, '-frames:v', '1', '-q:v', '3', output], 30_000);
            return await uploadImage(token, output);
          } finally { await rm(output, { force: true }); await rm(directory, { recursive: true, force: true }); }
        },
        convert: convertVideoToMp4,
        upload: (file, type) => uploadFile(token, file, type),
        send: (type, content) => sendAppMessage(config, token, type, content),
        warn: (message) => console.warn(`[feishu] ${message}`)
      });
    });
  }
  console.log('[feishu] 企业应用机器人测试结果已发送。');
}

async function sendArtifactSafely(label, action) {
  try {
    return await action();
  } catch (error) {
    console.warn(`[feishu] ${label}发送失败：${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function buildLegacyCard(text) {
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header: {
      title: { tag: 'plain_text', content: 'JuJuBit UI 自动化测试' },
      template: 'blue',
      icon: { tag: 'standard_icon', token: 'notice_colorful' }
    },
    body: { direction: 'vertical', padding: '12px', elements: [{ tag: 'markdown', content: escapeCardText(text) }] }
  };
}

async function getTenantAccessToken(config) {
  const body = await fetchFeishu('/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: config.appId, app_secret: config.appSecret })
  });
  if (!body.tenant_access_token) {
    throw new Error('飞书未返回 tenant_access_token');
  }
  return body.tenant_access_token;
}

async function sendAppMessage(config, token, msgType, content) {
  await fetchFeishu(
    `/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(config.receiveIdType)}`,
    {
      method: 'POST',
      headers: appHeaders(token),
      body: JSON.stringify({
        receive_id: config.receiveId,
        msg_type: msgType,
        content: JSON.stringify(content)
      })
    }
  );
}

async function uploadImage(token, filePath) {
  const file = await readUpload(filePath, maxImageBytes);
  const form = new FormData();
  form.append('image_type', 'message');
  form.append('image', new Blob([file.data]), file.name);
  const body = await fetchFeishu('/open-apis/im/v1/images', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: form
  });
  if (!body.data?.image_key) {
    throw new Error('飞书未返回 image_key');
  }
  return body.data.image_key;
}

async function uploadFile(token, filePath, fileType = 'stream') {
  const file = await readUpload(filePath, maxFileBytes);
  const form = new FormData();
  form.append('file_type', fileType);
  form.append('file_name', file.name);
  form.append('file', new Blob([file.data]), file.name);
  const body = await fetchFeishu('/open-apis/im/v1/files', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: form
  });
  if (!body.data?.file_key) {
    throw new Error('飞书未返回 file_key');
  }
  return body.data.file_key;
}

async function convertVideoToMp4(videoPath) {
  const outputPath = path.join(path.dirname(videoPath), 'video.mp4');
  const ffmpeg = await resolveFfmpeg();
  await runProcess(ffmpeg, [
    '-y',
    '-i', videoPath,
    '-an',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    outputPath
  ]);
  await readUpload(outputPath, maxFileBytes);
  return outputPath;
}

async function resolveFfmpeg() {
  const configured = process.env.FFMPEG_PATH?.trim();
  if (configured) {
    return configured;
  }

  const bundled = await import('ffmpeg-static')
    .then((module) => module.default)
    .catch(() => null);
  return bundled || 'ffmpeg';
}

function runProcess(command, args, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: projectRoot, stdio: ['ignore', 'ignore', 'pipe'] });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`视频处理超过 ${timeoutMs}ms，已中止并降级`));
    }, timeoutMs);
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-4_000);
    });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`视频转换失败（exit ${code}）：${stderr.trim()}`));
      }
    });
  });
}

async function readUpload(filePath, maxBytes) {
  const info = await stat(filePath);
  if (!info.isFile() || info.size === 0) {
    throw new Error(`附件为空或不是文件：${path.basename(filePath)}`);
  }
  if (info.size > maxBytes) {
    throw new Error(`附件超过 ${Math.round(maxBytes / 1024 / 1024)} MB：${path.basename(filePath)}`);
  }
  return { name: path.basename(filePath), data: await readFile(filePath) };
}

async function fetchFeishu(apiPath, options) {
  const response = await fetch(`${feishuApiBase}${apiPath}`, {
    ...options,
    signal: AbortSignal.timeout(30_000)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.code !== 0) {
    throw new Error(`OpenAPI 返回 HTTP ${response.status}，code=${body.code ?? 'unknown'}，msg=${body.msg ?? 'unknown'}`);
  }
  return body;
}

function appHeaders(token) {
  return {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json; charset=utf-8'
  };
}

async function sendWebhookMessage(text, card) {
  const webhook = process.env.FEISHU_WEBHOOK_URL?.trim();
  if (!webhook) {
    console.warn('[feishu] 未配置企业应用机器人或 FEISHU_WEBHOOK_URL，本次仅完成测试，不发送消息。');
    return;
  }

  const url = new URL(webhook);
  if (url.protocol !== 'https:') {
    throw new Error('FEISHU_WEBHOOK_URL 必须使用 HTTPS');
  }

  const payload = card ? { msg_type: 'interactive', card } : {
    msg_type: 'text',
    content: {
      // Webhooks cannot verify group members with an app token. Never fall
      // back to @all or IDs resolved under an unrelated application.
      text
    }
  };
  const secret = process.env.FEISHU_WEBHOOK_SECRET?.trim();
  if (secret) {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const stringToSign = `${timestamp}\n${secret}`;
    payload.timestamp = timestamp;
    payload.sign = createHmac('sha256', stringToSign).update('').digest('base64');
  }

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || (body.code !== undefined && body.code !== 0)) {
    throw new Error(`Webhook 返回 HTTP ${response.status}，code=${body.code ?? 'unknown'}`);
  }
  console.log('[feishu] 测试结果已发送。');
}

function formatChinaTime(date) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(date);
}

function formatDuration(durationMs) {
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}分${seconds}秒` : `${seconds}秒`;
}

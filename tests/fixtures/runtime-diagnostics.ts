import { type Page, type Request, type ConsoleMessage } from '@playwright/test';
import { test as base, expect } from './ga-cookie.js';
import { watchSiteAccess } from '../pages/site-access.js';
import { RunAssets, registerRunAssets } from './run-assets.js';
import { installCanvasAssignment, type CanvasAssignment } from './canvas-assignment.js';
import { redactWebBotSecrets } from './shopify-web-bot-auth.js';

export function redactDiagnostic(value: string): string {
  return redactWebBotSecrets(value).replace(/\b(?:sk-|gh[pousr]_|github_pat_)[\w-]+/gu, '[SECRET]')
    .replace(/(authorization|cookie|token|secret|password|api[_-]?key)["']?\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|(?:Bearer\s+)?[^\s,;]+)/giu, '$1=[REDACTED]')
    .replace(/\bBearer\s+[\w.+/=-]+/giu, 'Bearer [SECRET]')
    .replace(/https?:\/\/[^\s"'<>]+/gu, '[URL]')
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/gu, '[EMAIL]');
}

function safeUrl(value: string): string {
  try {
    const url = new URL(value);
    // No query, credentials, checkout/session IDs or upload resource URLs.
    const path = /^\/(?:en-us\/?|products\/customize-your-own|cart\/?)$/.test(url.pathname) || url.pathname === '/'
      ? url.pathname : url.pathname.includes('/assets/') ? `/assets/${url.pathname.split('/').at(-1)}` : '/[path-redacted]';
    return `${url.origin}${path}`;
  } catch { return '[invalid-url]'; }
}

export async function bounded<T>(operation: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} 超过 ${timeoutMs}ms`)), timeoutMs);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

export function monitorPage(page: Page) {
  const startedAt = new Date().toISOString();
  const events: Array<Record<string, unknown>> = [];
  const requests = new Map<Request, { url: string; method: string; type: string; startedAt: number; status?: number }>();
  let droppedEvents = 0;
  let droppedRequests = 0;
  const record = (kind: string, details: Record<string, unknown> = {}) => {
    if (events.length === 100) { events.shift(); droppedEvents++; }
    events.push({ at: new Date().toISOString(), kind, ...details });
  };
  const onRequest = (request: Request) => {
    if (requests.size >= 200) { droppedRequests++; return; }
    requests.set(request, { url: safeUrl(request.url()), method: request.method(), type: request.resourceType(), startedAt: Date.now() });
  };
  const onResponse = (response: import('@playwright/test').Response) => {
    const item = requests.get(response.request());
    if (item) item.status = response.status();
    if (response.status() >= 400) record('http-error', { url: safeUrl(response.url()), status: response.status() });
  };
  const onFinished = (request: Request) => { requests.delete(request); };
  const onFailed = (request: Request) => {
    record('request-failed', { url: safeUrl(request.url()), type: request.resourceType(), error: redactDiagnostic(request.failure()?.errorText ?? 'unknown') });
    requests.delete(request);
  };
  const onPageError = (error: Error) => record('page-error', { error: redactDiagnostic(error.message).slice(0, 600) });
  const onConsole = (message: ConsoleMessage) => {
    if (message.type() === 'error') record('console-error', { error: redactDiagnostic(message.text()).slice(0, 600) });
  };
  const onDom = () => record('domcontentloaded');
  const onLoad = () => record('load');
  const onCrash = () => record('crash');
  const onClose = () => record('close');
  page.on('request', onRequest); page.on('response', onResponse);
  page.on('requestfinished', onFinished); page.on('requestfailed', onFailed);
  page.on('pageerror', onPageError); page.on('console', onConsole);
  page.on('domcontentloaded', onDom); page.on('load', onLoad); page.on('crash', onCrash); page.on('close', onClose);
  return {
    record,
    async snapshot(probeTimeoutMs = 2_000) {
      const state = await bounded(page.evaluate(() => ({ readyState: document.readyState,
        mainPresent: Boolean(document.querySelector('main')), visibility: document.visibilityState,
        navigation: performance.getEntriesByType('navigation').slice(0, 1).map(entry => {
          const timing = entry as PerformanceNavigationTiming;
          return { responseEnd: timing.responseEnd, domInteractive: timing.domInteractive,
            domContentLoadedEventStart: timing.domContentLoadedEventStart, domContentLoadedEventEnd: timing.domContentLoadedEventEnd };
        }) })), probeTimeoutMs, '主页面状态探测')
        .catch((error: unknown) => ({ unavailable: true, reason: redactDiagnostic(String(error)) }));
      return { version: 1, startedAt, capturedAt: new Date().toISOString(), url: safeUrl(page.url()), state,
        events: [...events], pendingRequests: [...requests.values()].map(item => ({ ...item, ageMs: Date.now() - item.startedAt })),
        droppedEvents, droppedRequests,
        caveat: '未完成请求不等于HTTP失败；页面脚本报错和挂起请求不单独证明根因。' };
    },
    dispose() {
      page.off('request', onRequest); page.off('response', onResponse); page.off('requestfinished', onFinished);
      page.off('requestfailed', onFailed); page.off('pageerror', onPageError); page.off('console', onConsole);
      page.off('domcontentloaded', onDom); page.off('load', onLoad); page.off('crash', onCrash); page.off('close', onClose);
    }
  };
}

export { readGaCookie } from './ga-cookie.js';

export const test = base.extend<{ runtimeDiagnostics: void; canvasAssignment: void }>({
  canvasAssignment: [async ({ context, baseURL }, use, testInfo) => {
    const assignment = testInfo.project.metadata.canvasAssignment as CanvasAssignment | undefined;
    if (assignment) {
      await installCanvasAssignment(context, baseURL!, assignment);
      testInfo.annotations.push({ type: 'stable_id', description: assignment.stableId }, { type: 'canvas_variant', description: assignment.variant });
      // Install before SDK boot; actual assignment is checked on the case's
      // own navigation by CreatePage/ExperimentBoard. No extra storefront GET.
    }
    await use();
  }, { auto: true, timeout: 120_000 }],
  runtimeDiagnostics: [async ({ page }, use, testInfo) => {
    const monitor = monitorPage(page);
    const access = watchSiteAccess(page);
    const assets = new RunAssets(page);
    registerRunAssets(page, assets);
    await assets.install();
    try { await use(); } finally {
      if (testInfo.status !== testInfo.expectedStatus &&
          testInfo.errors.some(error => /\[GENERATION_(?:FAILED|TIMEOUT)\]/.test(error.message ?? ''))) {
        try { await bounded(assets.captureFrontendState(), 1500, '生成失败只读页面诊断'); }
        catch { testInfo.annotations.push({ type: 'diagnostic-gap', description: '生成页面快照不可用；不改变原始用例结果。' }); }
      }
      try {
        const phases = (page as Page & { __qaPhaseTimings?: unknown[] }).__qaPhaseTimings ?? [];
        await testInfo.attach('phase-timings', { body: JSON.stringify(phases), contentType: 'application/json' });
        const snapshot = await monitor.snapshot();
        await testInfo.attach('runtime-diagnostics', { body: JSON.stringify(snapshot, null, 2), contentType: 'application/json' });
        if (testInfo.status !== testInfo.expectedStatus && !page.isClosed()) {
          try {
            const image = await bounded(page.screenshot({ timeout: 3_000 }), 4_000, '失败截图');
            await testInfo.attach('runtime-failure-screenshot', { body: image, contentType: 'image/png' });
          } catch { testInfo.annotations.push({ type: 'diagnostic-gap', description: '失败截图不可用，保留录像并由通知层抽帧兜底。' }); }
        }
      } catch { testInfo.annotations.push({ type: 'diagnostic-gap', description: '运行时诊断采集失败，保留原始测试结果和Trace。' }); }
      finally {
        try { await testInfo.attach('run-assets', { body: JSON.stringify({ runId: process.env.GITHUB_RUN_ID ?? 'local', case: testInfo.title, retry: testInfo.retry, ...assets.snapshot() }), contentType: 'application/json' }); }
        catch { testInfo.annotations.push({ type: 'diagnostic-gap', description: '资产审计附件不可用，未伪造资产标识' }); }
        finally { try { await assets.dispose(); } finally { monitor.dispose(); access.dispose(); } }
      }
    }
  }, { auto: true, timeout: 12_000 }]
});
export { expect };

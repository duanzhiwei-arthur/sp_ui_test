import type { BrowserContext, Page } from '@playwright/test';

const fields = ['SHOPIFY_UI_SIGNATURE', 'SHOPIFY_UI_SIGNATURE_INPUT', 'SHOPIFY_UI_SIGNATURE_AGENT'] as const;
export const SHOPIFY_SIGNATURE_ORIGIN = 'https://jujubit.ai';

export function webBotAuthRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return fields.some(key => Boolean(env[key]));
}

export function webBotHeaders(env: NodeJS.ProcessEnv = process.env): Record<string, string> | undefined {
  if (!webBotAuthRequested(env)) return;
  const values = fields.map(key => env[key]?.trim());
  if (values.some(value => !value || /[\r\n]/u.test(value))) {
    throw new Error('[WEB_BOT_AUTH_CONFIG] 三项签名必须完整且不得包含换行；未输出签名值。');
  }
  const [signature, input, agent] = values as string[];
  if (!/^sig\w*=:[A-Za-z0-9+/=]+:$/u.test(signature) || !input.includes('"@authority"') ||
      !input.includes('"signature-agent"') || agent !== '"https://shopify.com"') {
    throw new Error('[WEB_BOT_AUTH_CONFIG] 签名格式不符，请使用Shopify复制按钮完整复制三个字段。');
  }
  const expires = /;expires=(\d+)(?:;|$)/u.exec(input)?.[1];
  if (!expires || Number(expires) <= Date.now() / 1000) {
    throw new Error('[WEB_BOT_AUTH_CONFIG] 签名已过期或缺少有效期，请更新Secrets。');
  }
  return { 'Signature': signature, 'Signature-Input': input, 'Signature-Agent': agent };
}

export function redactWebBotSecrets(text: string): string {
  for (const key of fields) {
    const value = process.env[key]?.trim();
    if (value) text = text.split(value).join('[WEB_BOT_AUTH_REDACTED]');
  }
  return text;
}

export function webBotHeadersForUrl(raw: string, env: NodeJS.ProcessEnv = process.env) {
  const url = new URL(raw);
  return url.origin === SHOPIFY_SIGNATURE_ORIGIN && !url.username && !url.password ? webBotHeaders(env) : undefined;
}

// Chromium Fetch overrides apply to this request ONLY, not subsequent redirect
// hops. Playwright route.continue(headers) propagates headers across redirects,
// so it must not be used for this domain-scoped credential. No response buffering
// or request replay: SSE/generation and mutation ownership guards stay intact.
export async function signPageRequests(page: Page, headers: Record<string, string>, origin = SHOPIFY_SIGNATURE_ORIGIN) {
  const session = await page.context().newCDPSession(page);
  const names = new Set(Object.keys(headers).map(name => name.toLowerCase()));
  session.on('Fetch.requestPaused', async event => {
    try {
      const url = new URL(event.request.url);
      if (url.origin !== origin || url.username || url.password) {
        await session.send('Fetch.continueRequest', { requestId: event.requestId });
        return;
      }
      const retained = Object.entries(event.request.headers)
        .filter(([name]) => !names.has(name.toLowerCase()))
        .map(([name, value]) => ({ name, value }));
      await session.send('Fetch.continueRequest', { requestId: event.requestId,
        headers: [...retained, ...Object.entries(headers).map(([name, value]) => ({ name, value }))] });
    } catch {
      // Never print protocol errors: they can contain request parameters.
      await session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
      await page.close().catch(() => {});
    }
  });
  await session.send('Fetch.enable', { patterns: [{ urlPattern: `${origin}/*`, requestStage: 'Request' }] });
}

export function installWebBotAuth(context: BrowserContext, headers: Record<string, string>) {
  const pending = new WeakMap<Page, Promise<void>>();
  const attach = (page: Page) => {
    let promise = pending.get(page);
    if (!promise) {
      promise = signPageRequests(page, headers).catch(async () => {
        await context.close().catch(() => {});
        throw new Error('[WEB_BOT_AUTH_SETUP] 无法启用域名限定签名，已关闭上下文。');
      });
      pending.set(page, promise);
    }
    return promise;
  };
  // This covers test pages and explicitly-created login tabs before navigation.
  // Popups attach on creation; their very first request may precede attachment,
  // so callers must not assume an initial popup navigation is authenticated.
  context.on('page', page => { void attach(page).catch(() => {}); });
  const newPage = context.newPage.bind(context);
  context.newPage = async () => { const page = await newPage(); await attach(page); return page; };
}

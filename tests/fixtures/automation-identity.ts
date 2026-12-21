import { test as base, expect, type Browser, type BrowserContext, type BrowserContextOptions } from '@playwright/test';
import { installWebBotAuth, webBotHeaders } from './shopify-web-bot-auth.js';

export const SDK_ANONYMOUS_ID_KEY = 'sdk_anonymous_id';
export const SDK_ID_V2_KEY = 'sdk_id_v2';
export const SDK_ANONYMOUS_ID_VALUE = 'test';

export function automationOrigins(baseURL?: string): string[] {
  const url = new URL(baseURL ?? process.env.BASE_URL ?? 'https://jujubit.ai');
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('自动化目标必须是 HTTP(S) 地址');
  const origins = new Set([url.origin]);
  // Allow the storefront's www redirect, not arbitrary payment/login domains.
  if (['jujubit.ai', 'www.jujubit.ai'].includes(url.hostname)) {
    origins.add('https://jujubit.ai');
    origins.add('https://www.jujubit.ai');
  }
  return [...origins];
}

export async function installAutomationIdentity(context: BrowserContext, baseURL?: string): Promise<void> {
  await context.addInitScript(({ origins, anonymousIdKey, idV2Key, value }) => {
    if (!origins.includes(window.location.origin)) return;
    // Run before the site's SDK initializes, on every navigation/new page.
    window.localStorage.setItem(anonymousIdKey, value);
    window.localStorage.setItem(idV2Key, value);
  }, {
    origins: automationOrigins(baseURL),
    anonymousIdKey: SDK_ANONYMOUS_ID_KEY,
    idV2Key: SDK_ID_V2_KEY,
    value: SDK_ANONYMOUS_ID_VALUE
  });
}

export async function createAutomationContext(browser: Browser, options: BrowserContextOptions = {}): Promise<BrowserContext> {
  const context = await browser.newContext(options);
  try {
    await installAutomationIdentity(context, options.baseURL);
    return context;
  } catch (error) {
    await context.close();
    throw error;
  }
}

export const test = base.extend({
  context: async ({ context, baseURL, trace, serviceWorkers }, use, testInfo) => {
    const headers = webBotHeaders();
    if (headers) {
      if (trace !== 'off' || serviceWorkers !== 'block') {
        throw new Error('[WEB_BOT_AUTH_CONFIG] 签名运行必须关闭Trace并禁用Service Worker，防止泄露或漏签。');
      }
      installWebBotAuth(context, headers);
      testInfo.annotations.push({ type: 'web-bot-auth', description: '已配置；仅签名https://jujubit.ai请求，不证明服务端已接受' });
    }
    await installAutomationIdentity(context, baseURL);
    testInfo.annotations.push(
      { type: SDK_ANONYMOUS_ID_KEY, description: SDK_ANONYMOUS_ID_VALUE },
      { type: SDK_ID_V2_KEY, description: SDK_ANONYMOUS_ID_VALUE }
    );
    await use(context);
  }
});
export { expect };

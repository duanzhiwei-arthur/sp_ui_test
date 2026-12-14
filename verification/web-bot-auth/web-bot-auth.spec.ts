import { test, expect } from '@playwright/test';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { signPageRequests, webBotHeaders, webBotHeadersForUrl, redactWebBotSecrets, installWebBotAuth } from '../../tests/fixtures/shopify-web-bot-auth.js';

const fake = {
  SHOPIFY_UI_SIGNATURE: 'sig1=:dGVzdA==:',
  SHOPIFY_UI_SIGNATURE_INPUT: 'sig1=("@authority" "signature-agent");expires=4102444800',
  SHOPIFY_UI_SIGNATURE_AGENT: '"https://shopify.com"',
};

test('all absent stays off; partial, newline, malformed and expired signatures fail without exposing values', () => {
  expect(webBotHeaders({})).toBeUndefined();
  expect(webBotHeaders(fake)?.Signature).toBe(fake.SHOPIFY_UI_SIGNATURE);
  for (const env of [
    { SHOPIFY_UI_SIGNATURE: fake.SHOPIFY_UI_SIGNATURE },
    { ...fake, SHOPIFY_UI_SIGNATURE: 'sig1=:dGVz\r\ndA==:' },
    { ...fake, SHOPIFY_UI_SIGNATURE_AGENT: 'https://shopify.com' },
    { ...fake, SHOPIFY_UI_SIGNATURE_INPUT: fake.SHOPIFY_UI_SIGNATURE_INPUT.replace('4102444800', '1') },
  ]) {
    let message = '';
    try { webBotHeaders(env); } catch (error) { message = String(error); }
    expect(message).toContain('[WEB_BOT_AUTH_CONFIG]');
    expect(message).not.toContain(fake.SHOPIFY_UI_SIGNATURE);
  }
});

test('diagnostics replace actual configured values', () => {
  const before = process.env.SHOPIFY_UI_SIGNATURE;
  try {
    process.env.SHOPIFY_UI_SIGNATURE = fake.SHOPIFY_UI_SIGNATURE;
    expect(redactWebBotSecrets('header=' + fake.SHOPIFY_UI_SIGNATURE)).toBe('header=[WEB_BOT_AUTH_REDACTED]');
  } finally {
    if (before === undefined) delete process.env.SHOPIFY_UI_SIGNATURE;
    else process.env.SHOPIFY_UI_SIGNATURE = before;
  }
});

test('Node DELETE signer only permits the exact HTTPS origin, never userinfo or neighboring domains', () => {
  expect(webBotHeadersForUrl('https://jujubit.ai/apps/ai/activity/assets/123', fake)?.Signature).toBe(fake.SHOPIFY_UI_SIGNATURE);
  for (const url of ['http://jujubit.ai/', 'https://www.jujubit.ai/', 'https://jujubit.ai:444/',
    'https://jujubit.ai.example/', 'https://shop.app/', 'https://user@jujubit.ai/']) {
    expect(webBotHeadersForUrl(url, fake)).toBeUndefined();
  }
});

type Seen = { path: string; method: string; headers: IncomingHttpHeaders };
let signed: Server, thirdParty: Server, origin: string, otherOrigin: string;
let seen: Seen[], otherSeen: Seen[];
test.beforeEach(async () => {
  seen = []; otherSeen = [];
  const listen = async (server: Server) => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('No test listener');
    return `http://127.0.0.1:${address.port}`;
  };
  thirdParty = createServer((req, res) => {
    otherSeen.push({ path: req.url!, method: req.method!, headers: req.headers });
    res.setHeader('Access-Control-Allow-Origin', '*'); res.end('third party');
  });
  otherOrigin = await listen(thirdParty);
  signed = createServer((req, res) => {
    seen.push({ path: req.url!, method: req.method!, headers: req.headers });
    if (req.url === '/cross') { res.writeHead(302, { location: otherOrigin + '/landing' }); res.end(); }
    else if (req.url === '/same') { res.writeHead(302, { location: '/landing' }); res.end(); }
    else if (req.url === '/post-redirect') { res.writeHead(307, { location: otherOrigin + '/post' }); res.end(); }
    else if (req.url === '/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ready\n\n');
      // Intentionally no end: a buffered implementation cannot pass this check.
    } else { res.setHeader('content-type', 'text/html'); res.end('<main>local mock</main>'); }
  });
  origin = await listen(signed);
});
test.afterEach(async () => {
  for (const server of [signed, thirdParty]) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('signs exact-origin requests and each same-origin redirect; never forwards signature on cross-origin redirect', async ({ page }) => {
  await signPageRequests(page, webBotHeaders(fake)!, origin);
  await page.goto(origin + '/same');
  for (const path of ['/same', '/landing']) {
    expect(seen.find(item => item.path === path)?.headers.signature).toBe(fake.SHOPIFY_UI_SIGNATURE);
  }
  await page.goto(origin + '/cross');
  expect(otherSeen.find(item => item.path === '/landing')?.headers.signature).toBeUndefined();
  expect(otherSeen.find(item => item.path === '/landing')?.headers['signature-input']).toBeUndefined();
  expect(otherSeen.find(item => item.path === '/landing')?.headers['signature-agent']).toBeUndefined();
});

test('POST is not replayed, cross-origin 307 stays unsigned; streamed responses arrive before close', async ({ page }) => {
  await signPageRequests(page, webBotHeaders(fake)!, origin);
  await page.goto(origin + '/');
  await page.evaluate(async () => { await fetch('/post-redirect', { method: 'POST', body: 'mock-only' }); });
  expect(seen.filter(item => item.path === '/post-redirect')).toHaveLength(1);
  expect(otherSeen.filter(item => item.path === '/post')).toHaveLength(1);
  expect(otherSeen.find(item => item.path === '/post')?.headers.signature).toBeUndefined();
  const stream = await page.evaluate(async () => {
    const response = await fetch('/stream');
    const reader = response.body!.getReader();
    const value = await reader.read(); await reader.cancel();
    return new TextDecoder().decode(value.value);
  });
  expect(stream).toContain('data: ready');
  expect(seen.find(item => item.path === '/stream')?.headers.signature).toBe(fake.SHOPIFY_UI_SIGNATURE);
});

test('Playwright DELETE protection still aborts mutation before it reaches the server', async ({ page }) => {
  await signPageRequests(page, webBotHeaders(fake)!, origin);
  await page.route('**/protected', route => route.abort('blockedbyclient'));
  await page.goto(origin + '/');
  await page.evaluate(async () => { await fetch('/protected', { method: 'DELETE' }).catch(() => {}); });
  expect(seen.some(item => item.path === '/protected')).toBe(false);
});

test('explicit Node DELETE signature is one-shot and cannot follow a cross-origin redirect', async ({ page }) => {
  await signPageRequests(page, webBotHeaders(fake)!, origin);
  await page.route('**/post-redirect', async route => {
    const response = await route.fetch({ maxRedirects: 0, maxRetries: 0,
      headers: { ...await route.request().allHeaders(), ...webBotHeaders(fake) } });
    try {
      expect(response.status()).toBe(307);
      await route.abort('blockedbyclient');
    } finally { await response.dispose(); }
  });
  await page.goto(origin + '/');
  await page.evaluate(async () => { await fetch('/post-redirect', { method: 'DELETE' }).catch(() => {}); });
  expect(seen.filter(item => item.path === '/post-redirect')).toHaveLength(1);
  expect(seen.find(item => item.path === '/post-redirect')?.headers.signature).toBe(fake.SHOPIFY_UI_SIGNATURE);
  expect(otherSeen).toHaveLength(0);
});

test('context installation prepares multiple new pages and never signs an unconfigured domain', async ({ browser }) => {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  installWebBotAuth(context, webBotHeaders(fake)!);
  try {
    for (let i = 0; i < 2; i++) {
      const page = await context.newPage(); await page.goto(origin + '/'); await page.close();
    }
    expect(seen.filter(item => item.path === '/')).toHaveLength(2);
    expect(seen.every(item => item.headers.signature === undefined)).toBe(true);
  } finally { await context.close(); }
});

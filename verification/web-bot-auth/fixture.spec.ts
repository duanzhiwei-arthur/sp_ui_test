import { createServer } from 'node:http';
import { test as base, expect } from '../../tests/fixtures/automation-identity.js';

const test = base.extend<{}, { fakeWebBotEnv: void }>({
  fakeWebBotEnv: [async ({}, use) => {
    const fake = {
      SHOPIFY_UI_SIGNATURE: 'sig1=:dGVzdA==:',
      SHOPIFY_UI_SIGNATURE_INPUT: 'sig1=("@authority" "signature-agent");expires=4102444800',
      SHOPIFY_UI_SIGNATURE_AGENT: '"https://shopify.com"',
    };
    const previous = Object.fromEntries(Object.keys(fake).map(key => [key, process.env[key]]));
    Object.assign(process.env, fake);
    try { await use(); } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  }, { scope: 'worker', auto: true }],
});

test('real shared fixture installs on the test page and extra pages without leaking headers', async ({ page, context }, info) => {
  const signatures: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    signatures.push(req.headers.signature as string | undefined);
    res.end('<main>local verification only</main>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('No listener');
  const url = `http://127.0.0.1:${address.port}/`;
  try {
    await page.goto(url);
    const extra = await context.newPage(); await extra.goto(url); await extra.close();
    expect(signatures.length).toBeGreaterThanOrEqual(2);
    expect(signatures.every(value => value === undefined)).toBe(true);
    expect(info.annotations.some(item => item.type === 'web-bot-auth')).toBe(true);
    expect(info.project.use.trace).toBe('off');
    expect(info.project.use.serviceWorkers).toBe('block');
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

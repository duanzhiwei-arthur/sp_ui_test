import { isIP } from 'node:net';
import { readFile, writeFile } from 'node:fs/promises';

const sources = ['https://api64.ipify.org', 'https://checkip.amazonaws.com'];
const ipv4Sources = ['https://api.ipify.org', 'https://checkip.amazonaws.com'];
export const EGRESS_CAVEAT = '运行机器出口探测值，非网站实收客户端IP；IPv4/IPv6、代理及目标路由可能不同，以网关日志为准。';
const publicIP = value => {
  if (typeof value !== 'string' || value.length > 45 || !isIP(value)) return null;
  if (isIP(value) === 4) {
    const [a, b] = value.split('.').map(Number);
    if ([0, 10, 127].includes(a) || a >= 224 || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127)) return null;
  } else if (!/^[23][0-9a-f]{3}:/i.test(value)) return null;
  return value;
};

// Node fetch never receives browser cookies, Shopify signatures or auth headers.
// Header and body reads share a deadline; failures never change test verdicts.
export async function collectRunEgress({ phase = 'initial', caseId = null, env = process.env,
  fetchImpl = globalThis.fetch, timeoutMs = 2000, preferIPv4 = false } = {}) {
  const row = { phase, caseId, runId: env.GITHUB_RUN_ID ?? null, runAttempt: env.GITHUB_RUN_ATTEMPT ?? null,
    capturedAt: new Date().toISOString(), status: 'unavailable', ip: null, source: null };
  for (const source of preferIPv4 ? ipv4Sources : sources) {
    const controller = new AbortController();
    let timer;
    try {
      const ip = await Promise.race([
        (async () => {
          const response = await fetchImpl(source, { signal: controller.signal, redirect: 'error' });
          if (!response.ok) throw new Error('HTTP');
          const value = publicIP((await response.text()).trim());
          if (!value || (preferIPv4 && isIP(value) !== 4)) throw new Error('Invalid IP');
          return value;
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('Timeout')); }, timeoutMs); })
      ]);
      return { ...row, capturedAt: new Date().toISOString(), status: 'observed', ip,
        family: isIP(ip) === 4 ? 'IPv4' : 'IPv6', source };
    } catch { /* Do not print raw errors, proxy credentials or response bodies. */ }
    finally { clearTimeout(timer); controller.abort(); }
  }
  return row;
}

export function sanitizeRunEgress(rows) {
  return (Array.isArray(rows) ? rows : []).slice(0, 50).map(row => {
    const ip = publicIP(row?.ip);
    return { phase: row?.phase === 'recheck' ? 'recheck' : 'initial',
      caseId: /^(?:EXP-)?TC-\d{2,3}$/.test(row?.caseId ?? '') ? row.caseId : null,
      runId: /^\d+$/.test(row?.runId ?? '') ? String(row.runId) : null,
      runAttempt: /^\d+$/.test(row?.runAttempt ?? '') ? String(row.runAttempt) : null,
      capturedAt: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(row?.capturedAt ?? '') ? row.capturedAt : null,
      status: ip && row.status === 'observed' ? 'observed' : 'unavailable',
      ip: row?.status === 'observed' ? ip : null,
      source: [...sources, ...ipv4Sources].includes(row?.source) ? row.source : null };
  });
}

export function formatRunEgress(rows) {
  const clean = sanitizeRunEgress(rows);
  if (!clean.length) return '';
  return ['出口 IP（北京时间）', ...clean.map(row => {
    const time = row.capturedAt && Number.isFinite(Date.parse(row.capturedAt))
      ? new Date(row.capturedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '时间未知';
    return `${row.phase === 'initial' ? '首次·本轮全部用例' : `复核·${row.caseId ?? '单条用例'}`}：${row.ip ?? '采集失败（不影响用例）'} ｜ ${time}`;
  }), EGRESS_CAVEAT].join('\n');
}

export function withRunEgress(card, rows) {
  const text = formatRunEgress(rows);
  if (!card || !text) return card;
  const section = { tag: 'markdown', content: text };
  if (card.body?.elements) return { ...card, body: { ...card.body, elements: [...card.body.elements, section] } };
  return { ...card, elements: [...(card.elements ?? []), section] };
}

export async function persistRunEgress(file, rows) {
  try {
    const report = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify({ ...report, runEgress: sanitizeRunEgress(rows) }, null, 2));
    return true;
  } catch { return false; }
}

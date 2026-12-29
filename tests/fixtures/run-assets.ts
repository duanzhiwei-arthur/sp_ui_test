import { createHash, randomUUID } from 'node:crypto';
import { expect, type CDPSession, type Page, type Request, type Response, type Route } from '@playwright/test';
import { webBotHeadersForUrl } from './shopify-web-bot-auth.js';

export interface OwnedAsset { assetId: string; taskId?: string; traceId?: string; imageUrl?: string; terminal: boolean; deleted?: boolean }
const safeId = (value: unknown): string | undefined => (typeof value === 'string' || Number.isSafeInteger(value))
  && /^[a-zA-Z0-9_-]{1,128}$/.test(String(value)) ? String(value) : undefined;
const endpoint = (raw: string, origin: string, pathname: string) => {
  try { const u = new URL(raw); return u.origin === origin && u.pathname === pathname; } catch { return false; }
};

// 只从本次点击产生的生成POST响应建立归属，不从History列表或固定test标记推断。
export class RunAssets {
  readonly attemptId = randomUUID();
  readonly assets = new Map<string, OwnedAsset>();
  private origin = '';
  private armed = false;
  private armedUntil = 0;
  private requests = new Map<Request, { at: string; status?: number; traceId?: string; requestId?: string; complete: boolean }>();
  private pending = new Set<Promise<void>>();
  private gaps = new Set<string>();
  private armedDelete?: string;
  private deleteBlocked = false;
  private cartLines: Array<{ assetId: string; key: string }> = [];
  private taskIds = new Set<string>();
  private disposed = false;
  private guarding = false;
  private cdp?: CDPSession;
  private streamArmed = false;
  private streams = new Map<string, string>();
  private observedEvents = new Set<string>();
  private timeline: Array<{ at: string; event: string; taskId?: string; assetId?: string }> = [];
  private resourceStates = new Map<string, { status?: number; failed?: boolean }>();
  private frontendState?: unknown;
  private observeResource = (response: Response) => {
    try {
      if (!this.taskIds.size || !['image', 'fetch', 'xhr'].includes(response.request().resourceType())) return;
      this.rememberResource(response.url(), { status: response.status() });
    } catch { this.gaps.add('资源状态旁路采集不可用'); }
  };
  private observeResourceFailure = (request: Request) => {
    try { if (this.taskIds.size) this.rememberResource(request.url(), { failed: true }); }
    catch { this.gaps.add('资源失败旁路采集不可用'); }
  };
  private rememberResource(url: string, state: { status?: number; failed?: boolean }) {
    if (this.resourceStates.size >= 200 && !this.resourceStates.has(url)) {
      this.resourceStates.delete(this.resourceStates.keys().next().value!);
    }
    this.resourceStates.set(url, state);
  }
  constructor(readonly page: Page) {}

  private onRequest = (request: Request) => {
    if (this.armed && Date.now() <= this.armedUntil && request.method() === 'POST' && endpoint(request.url(), this.origin, '/apps/ai/activity/tasks')) {
      this.armed = false;
      this.requests.set(request, { at: new Date().toISOString(), complete: false });
    }
  };
  private onResponse = (response: Response) => {
    const request = response.request(), meta = this.requests.get(request);
    if (!meta) return;
    meta.status = response.status();
    meta.traceId = safeId(response.headers()['x-trace-id']); meta.requestId = safeId(response.headers()['x-request-id']);
    const job = (async () => {
      await response.finished();
      if (this.disposed) return;
      const size = (await request.sizes()).responseBodySize;
      if (size > 1024 * 1024) { this.gaps.add('生成响应超过1MiB，未用于资产归属'); return; }
      const text = await response.text();
      if (this.disposed) return;
      meta.complete = true;
      if (response.ok()) this.consume(text);
    })().catch(() => { if (!this.disposed) this.gaps.add('生成响应未完整采集，未猜测资产归属'); });
    this.pending.add(job); void job.finally(() => this.pending.delete(job));
  };
  // 仅本case的浏览器上下文；未知DELETE在出站前拦截。普通GET/生成流不经route.fetch缓冲。
  private deleteGuard = async (route: Route) => {
    const request = route.request();
    if (request.method() !== 'DELETE') { await route.fallback(); return; }
    const url = new URL(request.url()), assetId = url.pathname.match(/^\/apps\/ai\/activity\/assets\/([a-zA-Z0-9_-]+)$/)?.[1];
    if (url.origin !== this.origin || !assetId || this.armedDelete !== assetId || !this.assets.has(assetId)) {
      const reason = url.origin !== this.origin ? 'origin-mismatch' : !assetId ? 'path-mismatch'
        : !this.armedDelete ? 'authorization-not-active' : this.armedDelete !== assetId ? 'asset-mismatch' : 'asset-not-owned';
      this.deleteBlocked = true;
      this.gaps.add(`DELETE已拦截：reason=${reason}; expectedAsset=${this.armedDelete ?? 'none'}; actualAsset=${assetId ?? 'unknown'}; owned=${Boolean(assetId && this.assets.has(assetId))}`);
      await route.abort('blockedbyclient'); return;
    }
    this.armedDelete = undefined; // 一次性授权，禁止应用重放或重复删除。
    try {
      // DELETE不能通过307/308重定向到其他资产；最多发一次，不做网络重试。
      // route.fetch uses Node's HTTP client, outside Chromium's request signer.
      // Retain the same origin and one-shot DELETE guards; do not follow redirects.
      const auth = webBotHeadersForUrl(request.url());
      const response = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 20_000,
        ...(auth ? { headers: { ...await request.allHeaders(), ...auth } } : {}) });
      try {
        if (response.status() >= 300 && response.status() < 400) {
          this.deleteBlocked = true; this.gaps.add('已阻止DELETE重定向，不重放删除'); await route.abort('blockedbyclient');
        } else await route.fulfill({ response });
      } finally { await response.dispose(); }
    } catch { this.gaps.add('DELETE传输未确认；未重试或宣称清理成功'); await route.abort('failed').catch(() => {}); }
  };
  async install() {
    this.page.on('request', this.onRequest); this.page.on('response', this.onResponse);
    this.page.on('response', this.observeResource); this.page.on('requestfailed', this.observeResourceFailure);
    // Chromium被动读取已到达的网络数据，不替换fetch、不缓冲页面SSE、不重放请求。
    try {
      this.cdp = await this.page.context().newCDPSession(this.page);
      await this.cdp.send('Network.enable');
      this.cdp.on('Network.requestWillBeSent', event => {
        if (this.streamArmed && Date.now() <= this.armedUntil && event.request.method === 'POST'
          && endpoint(event.request.url, this.origin, '/apps/ai/activity/tasks')) {
          this.streamArmed = false; this.streams.set(event.requestId, '');
        }
      });
      this.cdp.on('Network.responseReceived', event => {
        if (!this.streams.has(event.requestId)) return;
        if (event.response.status < 200 || event.response.status >= 300) { this.streams.delete(event.requestId); return; }
        void this.cdp!.send('Network.streamResourceContent', { requestId: event.requestId }).then(result => {
          if (this.disposed || !this.streams.has(event.requestId)) return;
          // 启用流读取时已有缓冲必须放在后续dataReceived前面。
          const text = Buffer.from(result.bufferedData, 'base64').toString('utf8') + this.streams.get(event.requestId)!;
          this.acceptStream(event.requestId, text);
        }).catch(() => { if(!this.disposed)this.gaps.add('实时SSE采集不可用，保留完成响应采集'); });
      });
      this.cdp.on('Network.dataReceived', event => {
        if (!event.data || !this.streams.has(event.requestId) || this.disposed) return;
        this.acceptStream(event.requestId, this.streams.get(event.requestId)! + Buffer.from(event.data,'base64').toString('utf8'));
      });
    } catch { this.gaps.add('浏览器不支持实时SSE采集，保留完成响应采集'); }
  }
  private acceptStream(requestId: string, text: string) {
    if (Buffer.byteLength(text)>1024*1024) { this.streams.delete(requestId); this.gaps.add('实时SSE超过1MiB');return; }
    this.streams.set(requestId,text);
    const normalized = text.replaceAll('\r\n', '\n');
    const end=normalized.lastIndexOf('\n\n');if(end>=0)this.consume(normalized.slice(0,end+2));
  }
  beginGeneration() {
    this.origin = new URL(this.page.url()).origin;
    this.armed = true; this.streamArmed = true; this.armedUntil = Date.now() + 120_000;
  }
  endGenerationAction() { this.armed = false; this.streamArmed = false; }
  consume(text: string) {
    let taskId: string | undefined;
    for (const block of text.replaceAll('\r\n', '\n').split(/\n\s*\n/).slice(0, 1000)) {
      const event = block.match(/^event:\s*(\w+)/m)?.[1];
      if (!/^(task_start|asset_start|asset_2d_done|asset_3d_start|asset_3d_done|asset_done|task_done|asset_error|task_error)$/.test(event ?? '')) continue;
      try {
        const data = JSON.parse(block.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n'));
        taskId = safeId(data.taskId) ?? taskId;
        if (taskId) this.taskIds.add(taskId);
        // CDP delivers cumulative buffers and response.text repeats them. Keep
        // first-observed timestamps, never manufacture repeated SSE events.
        const key = createHash('sha256').update(block).digest('hex');
        if (!this.observedEvents.has(key) && this.observedEvents.size < 1000) {
          this.observedEvents.add(key);
          this.timeline.push({ at: new Date().toISOString(), event: event!, taskId, assetId: safeId(data.assetId) });
          if (this.timeline.length > 40) this.timeline.shift();
        }
        const assetId = safeId(data.assetId); if (!assetId) continue;
        const asset = this.assets.get(assetId) ?? { assetId, terminal: false };
        asset.taskId = taskId ?? asset.taskId;
        asset.traceId = safeId(data.extra?.traceId) ?? asset.traceId;
        if (typeof data.extra?.imageUrl === 'string') {
          const image = new URL(data.extra.imageUrl);
          if (image.protocol === 'https:' && !image.username && !image.password) asset.imageUrl = image.href;
        }
        if (['asset_done', 'asset_error'].includes(event!)) asset.terminal = true;
        this.assets.set(assetId, asset);
      } catch { this.gaps.add('部分SSE无法解析'); }
    }
  }
  async requireSingleAsset(timeout = 30_000): Promise<OwnedAsset> {
    await expect.poll(() => this.assets.size, { timeout, message: '[ASSET_OWNERSHIP] 等待本次生成响应提供唯一Asset ID，不重复生成' }).toBe(1);
    return [...this.assets.values()][0];
  }
  // Install before opening History confirmation. No DELETE is allowed until confirmation.
  async guardDeletes() {
    if (this.page.context().serviceWorkers().length) throw Error('[ASSET_OWNERSHIP] 存在Service Worker，无法保证删除出站拦截，拒绝删除');
    if (!this.guarding) {
      await this.page.route('**/apps/ai/activity/assets/**', this.deleteGuard);
      this.guarding = true;
    }
  }
  async authorizeDelete(assetId: string) {
    const asset = this.assets.get(assetId);
    if (!asset || asset.deleted) throw Error('[ASSET_OWNERSHIP] 无法确认本轮资产，拒绝删除');
    await this.guardDeletes();
    if (this.deleteBlocked) throw Error('[ASSET_OWNERSHIP] 确认前已拦截删除请求，拒绝再次删除');
    this.armedDelete = assetId;
  }
  cancelDelete() { this.armedDelete = undefined; }
  wasDeleteBlocked() { return this.deleteBlocked; }
  markDeleted(assetId: string) { const asset = this.assets.get(assetId); if (asset) asset.deleted = true; }
  recordCart(assetId: string, key: string) { this.cartLines.push({ assetId, key }); }
  async captureFrontendState() {
    // Read only: no view switch, reload, fetch, generation or task-state guess.
    const state = await this.page.evaluate(() => {
      const root = document.querySelector('#jjb-create-canvas .jjb-v3-viewer') ??
        document.querySelector('.product-image-container .jjb-app');
      if (!root) return { available: false, images: [], models: [], progress: [] };
      const visible = (el: Element) => el.checkVisibility({ visibilityProperty: true });
      return {
        available: true,
        progress: [...root.querySelectorAll('[role="progressbar"]')].filter(visible).slice(0, 5)
          .map(el => ({ kind: /image/i.test(el.getAttribute('aria-label') ?? '') ? 'image' :
            /model/i.test(el.getAttribute('aria-label') ?? '') ? 'model' : 'unknown',
            percent: /^\d{1,3}$/.test(el.getAttribute('aria-valuenow') ?? '') ? Number(el.getAttribute('aria-valuenow')) : null })),
        images: [...root.querySelectorAll<HTMLImageElement>('img')].slice(0, 10)
          .map(el => ({ visible: visible(el), complete: el.complete, naturalWidth: el.naturalWidth, url: el.currentSrc })),
        models: [...root.querySelectorAll('model-viewer')].slice(0, 5)
          .map(el => ({ visible: visible(el), loaded: (el as Element & { loaded?: boolean }).loaded === true,
            url: el.getAttribute('src') ?? '' })),
      };
    });
    const resource = (url: string) => this.resourceStates.get(url) ?? {};
    this.frontendState = { ...state, capturedAt: new Date().toISOString(),
      images: state.images.map(({ url, ...image }) => ({ ...image, ...resource(url) })),
      models: state.models.map(({ url, ...model }) => ({ ...model, ...resource(url) })) };
  }
  snapshot() {
    return { version: 1, attemptId: this.attemptId, taskIds: [...this.taskIds], generationRequests: [...this.requests.values()],
      assets: [...this.assets.values()].map(({ imageUrl, ...asset }) => ({ ...asset, imageObserved: Boolean(imageUrl) })),
      cartLines: this.cartLines, gaps: [...this.gaps],
      browserEvidence: { timeline: this.timeline, frontend: this.frontendState,
        taskQuery: 'not-performed', timingBasis: 'browser-first-observed-or-completed-response' },
      unfinishedRequests: [...this.requests.values()].filter(r => !r.complete).length,
      caveat: '浏览器关闭不等于任务取消；未完整收到响应的任务状态未知，不自动清理或借用上轮ID。' };
  }
  async dispose() {
    this.disposed = true; this.armed = false;
    this.page.off('request', this.onRequest); this.page.off('response', this.onResponse);
    this.page.off('response', this.observeResource); this.page.off('requestfailed', this.observeResourceFailure);
    if (this.guarding) await this.page.unroute('**/apps/ai/activity/assets/**', this.deleteGuard);
    await this.cdp?.detach().catch(() => {});
  }
}

const trackers = new WeakMap<Page, RunAssets>();
export function registerRunAssets(page: Page, tracker: RunAssets) { trackers.set(page, tracker); }
// 原实验fixture不依赖资产清理/加购追踪，不因新增观测强制改变实验用例。
export function optionalRunAssets(page: Page) { return trackers.get(page); }
export function runAssets(page: Page): RunAssets {
  const tracker = trackers.get(page);
  if (!tracker) throw Error('[ASSET_OWNERSHIP] 缺少本轮资产追踪fixture，不能猜测归属');
  return tracker;
}

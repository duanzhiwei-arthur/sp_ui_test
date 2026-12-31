import { errors, type Page, type TestInfo } from '@playwright/test';
import { test as base, expect } from '../../tests/fixtures/runtime-diagnostics.js';
import fs from 'node:fs';
import path from 'node:path';
import { assertCanvasAssignment, type CanvasAssignment } from '../../tests/fixtures/canvas-assignment.js';
import { runAssets } from '../../tests/fixtures/run-assets.js';
import { CartDrawer } from '../../tests/pages/cart-drawer.page.js';
import { CheckoutPage } from '../../tests/pages/checkout.page.js';
import { reserveCanvasGeneration } from '../../tests/fixtures/generation-budget.js';
import { readCartJson } from '../../tests/fixtures/read-only-retry.js';
import { gotoWithDiagnostics } from '../../tests/pages/navigation.js';
import { assertSiteAccess, expectVisibleWithAccessCheck } from '../../tests/pages/site-access.js';
import { waitForGenerationState } from '../../tests/pages/generation-wait.js';
import { selectCanvasView } from '../../tests/pages/canvas-view.js';

type RecordRow = { at: string; method: string; path: string; status?: number; trace?: string; taskId?: string };
export class ExperimentBoard {
  readonly root;
  readonly records;
  readonly log: RecordRow[] = [];
  readonly createdRecords = new Set<string>();
  readonly checkpoints: { name: string; actual: unknown }[] = [];
  readonly deniedDeletes: string[] = [];
  private initialIds = new Set<string>();
  private generated = false;
  constructor(readonly page: Page, readonly info: TestInfo) {
    this.root = page.locator('#jjb-create-canvas');
    this.records = this.root.locator('article[data-history-record-id]');
  }
  note(name: string, actual: unknown) { this.checkpoints.push({ name, actual }); }
  async install() {
    if (!this.info.project.metadata.canvasAssignment) {
      const origin = new URL(this.info.project.use.baseURL!).origin;
      await this.page.addInitScript(origin => {
        if (location.origin === origin) localStorage.setItem('_statsig_override', JSON.stringify({ canvas_v3_109: { enable: true } }));
      }, origin);
    }
    await this.page.route('**/activity/assets/*', async route => {
      const req = route.request(), id = new URL(req.url()).pathname.split('/').pop()!;
      // The only remaining canvas scenario never deletes assets.
      if (req.method() === 'DELETE') {
        this.deniedDeletes.push(id); await route.abort('blockedbyclient'); return;
      }
      await route.continue();
    });
    this.page.on('response', async response => {
      try {
        const req = response.request(), pathname = new URL(response.url()).pathname;
        if (!/\/activity\/(tasks|assets)|\/cart\/add/.test(pathname)) return;
        const row: RecordRow = { at: new Date().toISOString(), method: req.method(), path: pathname, status: response.status(), trace: response.headers()['x-trace-id'] };
        const task = pathname.match(/\/activity\/tasks\/(\d+)$/); if (task) row.taskId = task[1];
        this.log.push(row);
      } catch { /* 不阻断业务；缺证据不伪造 */ }
    });
    await this.page.addLocatorHandler(this.page.locator('.newsletter-popup-v2__close:visible'), async close => {
      await close.focus(); await this.page.keyboard.press('Enter');
    });
  }
  async dismiss() {
    const hide = this.page.frameLocator('#PBarNextFrame').getByRole('button', { name: 'Hide bar', exact: true });
    if (await hide.isVisible().catch(() => false)) { await hide.focus(); await this.page.keyboard.press('Enter'); }
    const accept = this.page.getByRole('button', { name: 'Accept', exact: true });
    if (await accept.isVisible()) { await accept.focus(); await this.page.keyboard.press('Enter'); }
  }
  async open() {
    await gotoWithDiagnostics(this.page, '/products/customize-your-own');
    await this.ready();
  }
  async ready() {
    await assertSiteAccess(this.page, true);
    const assignment = this.info.project.metadata.canvasAssignment as CanvasAssignment | undefined;
    if (assignment) await assertCanvasAssignment(this.page, this.info, assignment);
    await expect(this.root).toHaveAttribute('data-jjb-create-mount-status', 'mounted', { timeout: 120_000 });
    await this.dismiss();
    const version = await this.page.evaluate(() => {
      const w = window as unknown as { __jjbCanvasV3Enabled?: boolean; Shopify?: { theme?: { id: number; name: string } } };
      return { actualV3: w.__jjbCanvasV3Enabled, theme: w.Shopify?.theme, scripts: [...document.scripts].map(s => s.src).filter(s => /jjb-create.*canvas/.test(s)) };
    });
    this.note('实际实验与部署版本', version);
    expect(version.actualV3, '必须命中canvas_v3_109实验组').toBe(true);
    await expectVisibleWithAccessCheck(this.page, this.root.locator('.jjb-v3-upload-card'));
  }
  async upload() {
    const file = path.resolve(__dirname, '../../assets/two-dogs.jpeg');
    if (!fs.existsSync(file)) throw new Error('缺少与定时基线同源的two-dogs.jpeg测试素材');
    const [chooser] = await Promise.all([this.page.waitForEvent('filechooser'), this.root.getByRole('button', { name: /^(Upload your photo|Replace photo)$/ }).click()]);
    await chooser.setFiles(file);
    await expect(this.root.getByRole('button', { name: 'Generate', exact: true })).toBeEnabled();
    this.note('正常图片上传', '与定时基线同源two-dogs.jpeg；Generate已可用');
  }
  async selectDuoAndTrpg() {
    await this.root.getByRole('button', { name: 'Settings: SOLO', exact: true }).click();
    await this.page.getByRole('menuitemradio', { name: 'DUO', exact: true }).click();
    await expect(this.root.getByRole('button', { name: 'Settings: DUO', exact: true })).toBeVisible();
    await this.root.getByRole('button', { name: /^Choose template:/ }).click();
    await this.page.getByRole('menuitemradio', { name: 'TRPG', exact: true }).click();
    await expect(this.root.getByRole('button', { name: 'Choose template: TRPG', exact: true })).toBeVisible();
    this.note('生成设置', { subjects: 'DUO', template: 'TRPG', order: '上传→Duo→TRPG' });
  }
  async snapshotHistory() {
    this.initialIds = new Set(await this.records.evaluateAll(es => es.map(e => e.getAttribute('data-history-record-id')!)));
    this.note('原有History记录', [...this.initialIds]);
    // 独立游客不应有既存作品；有则停止，绝不借用或删除。
    expect(this.initialIds.size, '隔离游客应无既存History；不触碰历史资产').toBe(0);
  }
  reserve() {
    if (process.env.CANVAS_PARITY_ALLOW_GENERATION !== 'true') throw new Error('真实生成需CANVAS_PARITY_ALLOW_GENERATION=true');
    const file = process.env.CANVAS_PARITY_LEDGER;
    if (!file || !path.isAbsolute(file)) throw new Error('必须指定绝对路径CANVAS_PARITY_LEDGER');
    reserveCanvasGeneration(this.info.title);
  }
  async generate() {
    await assertSiteAccess(this.page);
    const assignment = this.info.project.metadata.canvasAssignment as CanvasAssignment | undefined;
    if (assignment) await assertCanvasAssignment(this.page, this.info, assignment);
    await this.snapshotHistory(); this.reserve();
    await this.submitOnce(this.root.getByRole('button', { name: 'Generate', exact: true }));
    await expect(this.root.locator('.jjb-v3-steps [aria-current="step"]')).toContainText('3D Preview');
  }
  protected async submitOnce(button: import('@playwright/test').Locator) {
    runAssets(this.page).beginGeneration();
    const origin = new URL(this.page.url()).origin;
    const [response] = await Promise.all([
      this.page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).origin === origin
        && new URL(r.url()).pathname.endsWith('/activity/tasks'), { timeout: 60_000 }),
      button.click(),
    ]);
    expect(response.ok(), '[GENERATION_FAILED] 真实任务创建应成功；不自动重复提交').toBe(true);
    this.generated = true;
    this.note('真实生成请求', { status: response.status(), trace: response.headers()['x-trace-id'] });
  }
  protected get viewer() { return this.root.locator('.jjb-v3-viewer'); }
  async wait2D(timeout = 300_000) {
    const image = this.viewer.locator('img[alt="Generated Toy Result"]');
    const switch2d = this.root.getByRole('button', { name: /^(Switch to )?2D$/ }).filter({ visible: true });
    const generating = () => this.root.getByRole('progressbar', { name: 'Generating model', exact: true }).isVisible();
    const started = Date.now();
    let stableSince = 0, switches = 0;
    // A streamed 2D image can flash before the 3D loading panel replaces it.
    // Reconcile that transition within one generation deadline, not a new
    // 45s UI deadline or a 60s scroll of a now-hidden image. Never re-generate.
    await waitForGenerationState(this.page, async () => {
      if (await generating()) { stableSince = 0; return false; }
      if (!await image.isVisible()) {
        stableSince = 0;
        if (await switch2d.count() !== 1 || !await switch2d.isEnabled()) return false;
        if (switches >= 4) throw new Error('[UI_VIEW_TIMEOUT] 新画板2D视图反复消失，已达4次只读切换上限；未重复生成');
        switches++;
        const switched = await selectCanvasView(this.page, switch2d,
          async () => await generating() || await image.isVisible(), Math.min(45_000, Math.max(1, timeout - (Date.now() - started))));
        this.note('2D视图切换诊断', { ...switched, attempt: switches });
        if (switched.pointerTimeouts) this.info.annotations?.push({ type: 'read-only-retry', description: `2D切换恢复：鼠标超时${switched.pointerTimeouts}次，键盘恢复=${switched.keyboardUsed}，未重新生成` });
        if (await generating() || !await image.isVisible()) return false;
      }
      try {
        await image.scrollIntoViewIfNeeded({ timeout: Math.min(1500, Math.max(1, timeout - (Date.now() - started))) });
      } catch (error) {
        if (!(error instanceof errors.TimeoutError)) throw error;
        stableSince = 0;
        return false;
      }
      const loaded = await image.evaluateAll(es => es.length === 1 && es.every(e => {
        const img = e as HTMLImageElement;
        return img.checkVisibility({ visibilityProperty: true }) && img.complete && img.naturalWidth > 0;
      }));
      if (!loaded || await generating()) { stableSince = 0; return false; }
      // Two observations prevent a transient frame from completing the phase.
      if (!stableSince) { stableSince = Date.now(); return false; }
      return Date.now() - stableSince >= 500;
    }, timeout, '等待新画板真实2D稳定可见并加载完成');
    this.note('真实2D', '生成图片实际加载并可见');
    await this.captureNewRecords();
  }
  async wait3DAndRotate() {
    const model = this.root.locator('model-viewer').filter({ visible: true }).first();
    const switch3d = this.root.getByRole('button', { name: /^(Switch to )?3D$/ }).filter({ visible: true });
    await waitForGenerationState(this.page, async () => await model.isVisible() || await switch3d.count() === 1 && await switch3d.isEnabled(), 300_000, '等待新画板3D生成或切换入口');
    const switched = await selectCanvasView(this.page, switch3d, () => model.isVisible());
    this.note('3D视图切换诊断', switched);
    if (switched.pointerTimeouts) this.info.annotations?.push({ type: 'read-only-retry', description: `3D切换恢复：鼠标超时${switched.pointerTimeouts}次，键盘恢复=${switched.keyboardUsed}，未重新生成` });
    await waitForGenerationState(this.page, () => model.isVisible(), 300_000, '等待新画板3D视图');
    await model.scrollIntoViewIfNeeded();
    await waitForGenerationState(this.page, () => model.evaluate(e => Boolean((e as unknown as { loaded: boolean }).loaded)), 300_000, '等待新画板真实3D模型loaded=true');
    await model.scrollIntoViewIfNeeded();
    const orbit = () => model.evaluate(e => (e as unknown as { getCameraOrbit(): { theta: number; phi: number; radius: number } }).getCameraOrbit());
    const before = await orbit(), box = await model.boundingBox(); if (!box) throw new Error('3D模型无交互区域');
    await this.page.mouse.move(box.x + box.width * .3, box.y + box.height * .5); await this.page.mouse.down();
    try { for (let i = 1; i <= 20; i++) { await this.page.mouse.move(box.x + box.width * (.3 + .4 * i / 20), box.y + box.height * .5); await this.page.waitForTimeout(100); } }
    finally { await this.page.mouse.up(); }
    await expect.poll(async () => Math.abs((await orbit()).theta - before.theta), { message: '两秒横向拖动必须改变3D相机角度' }).toBeGreaterThan(.01);
    this.note('真实3D及拖动', { loaded: true, before, after: await orbit() });
    await this.captureNewRecords();
    await this.page.screenshot({ path: this.info.outputPath('generated-model.png') });
  }
  async captureNewRecords() {
    expect(this.generated).toBe(true);
    const ids = await this.records.evaluateAll(es => es.map(e => e.getAttribute('data-history-record-id')!));
    for (const id of ids) if (!this.initialIds.has(id)) this.createdRecords.add(id);
    this.note('本次新增History', [...this.createdRecords]);
  }
  async zoomThreeD(timeout = 15_000) {
    const model = this.root.locator('model-viewer').filter({ visible: true });
    await expect(model, '仅操作当前可见的3D模型').toHaveCount(1);
    await expect.poll(() => model.evaluate(e => Boolean((e as unknown as { loaded: boolean }).loaded)), { timeout }).toBe(true);
    await model.scrollIntoViewIfNeeded();
    const radius = () => model.evaluate(e => (e as unknown as { getCameraOrbit(): { radius: number } }).getCameraOrbit().radius);
    const before = await radius(); expect(Number.isFinite(before) && before > 0, '模型相机距离必须有效').toBe(true);
    const gesture = async (delta: number) => {
      // A sticky header and layout shifts can leave the model's geometric
      // centre outside its visible area. Recompute a hit-tested visible point
      // before each safe wheel gesture; don't mistake page scrolling for zoom.
      await model.scrollIntoViewIfNeeded();
      const probePoint = () => model.evaluate(e => {
        const r = e.getBoundingClientRect();
        const top = Math.max(r.top, Math.min(140, innerHeight / 4));
        const bottom = Math.min(r.bottom, innerHeight - 40);
        const left = Math.max(0, r.left), right = Math.min(innerWidth, r.right);
        for (const yy of [.5, .3, .7]) for (const xx of [.5, .3, .7]) {
          const x = left + (right - left) * xx, y = top + (bottom - top) * yy;
          const hit = document.elementFromPoint(x, y);
          if (hit === e || Boolean(hit && e.contains(hit))) return { x, y, hit: true };
        }
        return { x: 0, y: 0, hit: false };
      });
      await expect.poll(async () => (await probePoint()).hit,
        { timeout, message: '等待模型加载遮罩退出并取得实际无遮挡滚轮落点' }).toBe(true);
      const point = await probePoint();
      expect(point.hit, '滚轮落点必须属于模型，不绕过遮罩').toBe(true);
      await this.page.mouse.move(point.x, point.y);
      await this.page.mouse.wheel(0, delta);
      await this.page.waitForTimeout(300); // allow camera inertia, not task completion
    };
    for (let attempt = 0; attempt < 3 && await radius() >= before * .99; attempt++) await gesture(-450);
    await expect.poll(radius, { timeout, message: '向上滚轮放大后，相机距离应缩短至少1%' }).toBeLessThan(before * .99);
    const zoomedIn = await radius();
    await this.page.screenshot({ path: this.info.outputPath('model-zoom-in.png') });
    for (let attempt = 0; attempt < 3 && await radius() <= zoomedIn * 1.01; attempt++) await gesture(450);
    await expect.poll(radius, { timeout, message: '向下滚轮缩小后，相机距离应增加至少1%' }).toBeGreaterThan(zoomedIn * 1.01);
    const zoomedOut = await radius();
    await expect(model).toBeVisible();
    await expect.poll(() => model.evaluate(e => Boolean((e as unknown as { loaded: boolean }).loaded)), { timeout }).toBe(true);
    this.note('真实3D放大及缩小', { before, zoomedIn, zoomedOut, gesture: '鼠标滚轮', modelStillLoaded: true });
    await this.page.screenshot({ path: this.info.outputPath('model-zoom-out.png') });
  }
  async addAndCheckout() {
    const before = await readCartJson(this.page, '加购前隔离购物车检查');
    expect(before.item_count, '隔离上下文购物车应为空').toBe(0);
    const add = this.root.getByRole('button', { name: /^Add to Cart$/i }).filter({ visible: true });
    await expect(add).toBeEnabled();
    await new CartDrawer(this.page).addCurrentAsset(() => add.click(), runAssets(this.page));
    const cart = await readCartJson(this.page, '加购后购物车数量与金额检查');
    expect(cart.item_count).toBe(1); expect(cart.total_price).toBeGreaterThan(0);
    this.note('真实加购', { item_count: cart.item_count, total_price: cart.total_price, currency: cart.currency,
      items: cart.items.map((i: { variant_id: number; quantity: number; product_title: string; final_line_price: number }) => ({ variant_id: i.variant_id, quantity: i.quantity, title: i.product_title, final_line_price: i.final_line_price })) });
    await gotoWithDiagnostics(this.page, '/cart'); await this.dismiss();
    const cartRoot = this.page.locator('#custom-cart-page-root'); await expect(cartRoot).toBeVisible({ timeout: 60_000 });
    await expect(cartRoot.getByRole('spinbutton').first()).toHaveValue('1');
    const checkout = cartRoot.getByRole('button', { name: /^Check\s*out$/i }); await expect(checkout).toBeEnabled();
    await checkout.click({ noWaitAfter: true });
    await expect.poll(() => new URL(this.page.url()).pathname.includes('/checkouts/'), { timeout: 120_000 }).toBe(true);
    await new CheckoutPage(this.page).expectVisible();
    this.note('Checkout', '订单商品行及支付入口可见；未点击支付、未提交订单');
  }
  async evidence() {
    const viewer = await this.root.locator('model-viewer').evaluateAll(es => es.map(e => ({
      registered: Boolean(customElements.get('model-viewer')),
      loaded: (e as unknown as { loaded?: boolean }).loaded ?? null,
      loading: e.getAttribute('loading'), visible: e.getBoundingClientRect().height > 0,
    }))).catch(() => []);
    this.note('结束时模型诊断', viewer);
    await this.info.attach('parity-checkpoints', { body: JSON.stringify({ experiment: { mode: this.info.project.metadata.canvasAssignment ? 'stable-id' : 'preview-override', expected: this.info.project.metadata.canvasAssignment ?? { canvas_v3_109: true } }, checkpoints: this.checkpoints, network: this.log, createdRecords: [...this.createdRecords], deniedDeletes: this.deniedDeletes }, null, 2), contentType: 'application/json' });
    expect(this.deniedDeletes, '不得删除非本case资产').toEqual([]);
  }
}
export const test = base.extend<{ board: ExperimentBoard }>({
  board: async ({ page }, use, info) => { const board = new ExperimentBoard(page, info); await board.install(); try { await use(board); } finally { await board.evidence(); } },
});
export { expect };

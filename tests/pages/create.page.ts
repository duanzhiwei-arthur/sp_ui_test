import { errors, expect, Locator, Page, type Dialog } from '@playwright/test';
import { actionResponse } from '../fixtures/action-response.js';
import { gotoWithDiagnostics } from './navigation.js';
import { assertSiteAccess, expectVisibleWithAccessCheck } from './site-access.js';
import { waitForGenerationState } from './generation-wait.js';
import { runAssets, optionalRunAssets } from '../fixtures/run-assets.js';
import { reserveCanvasGeneration } from '../fixtures/generation-budget.js';
import { test } from '@playwright/test';
import { assertCanvasAssignment, type CanvasAssignment } from '../fixtures/canvas-assignment.js';

const customizerTimeout = 120_000;
const generationTimeout = 300_000;
const popupHandlersInstalled = new WeakSet<Page>();

export class CreatePage {
  readonly homeCreateLink: Locator;
  readonly createTab: Locator;
  readonly galleryTab: Locator;
  readonly styleButton: Locator;
  readonly trpgStyleButton: Locator;
  readonly soloMode: Locator;
  readonly duoMode: Locator;
  readonly oneSubjectButton: Locator;
  readonly twoSubjectButton: Locator;
  readonly canvasStyleSection: Locator;
  readonly canvasStyleScroller: Locator;
  readonly freeStyleTemplateButton: Locator;
  readonly trpgTemplateButton: Locator;
  readonly softChibiTemplateButton: Locator;
  readonly trpgPreviewButton: Locator;
  readonly stylePreviewDialog: Locator;
  readonly stylePreviewCloseButton: Locator;
  readonly modeToggleButton: Locator;
  readonly proToolButtons: Locator;
  readonly upload: Locator;
  readonly promptButton: Locator;
  readonly promptInput: Locator;
  readonly uploadButton: Locator;
  readonly generateButton: Locator;
  readonly twoDButton: Locator;
  readonly threeDButton: Locator;
  readonly twoDResultImage: Locator;
  readonly threeDView: Locator;
  readonly threeDProcessingOverlay: Locator;
  readonly addToCartButton: Locator;
  readonly buyNowButton: Locator;
  readonly historyRecordDeleteButtons: Locator;
  readonly historySection: Locator;
  readonly historyRecordArticles: Locator;
  readonly generatingHistoryRecordArticles: Locator;
  readonly deleteImageButton: Locator;
  readonly cancelPromptEditingButton: Locator;
  readonly confirmPromptEditingButton: Locator;
  readonly customizerLoading: Locator;
  readonly marketingPopup: Locator;
  readonly marketingPopupCloseButton: Locator;
  readonly membershipBenefitsText: Locator;
  readonly membershipUpgradeButton: Locator;
  readonly membershipDialogTitle: Locator;
  readonly membershipDialogCloseButton: Locator;
  readonly membershipJoinButton: Locator;
  readonly cookieBanner: Locator;
  readonly cookieAcceptButton: Locator;

  constructor(readonly page: Page) {
    this.homeCreateLink = page.getByRole('navigation', { name: 'Primary', exact: true })
      // Theme text/capitalization may differ from the accessible name. Match the
      // whole label without case sensitivity; keep scope, count and href checks.
      .getByRole('link', { name: /^create$/i });
    const createCanvas = page.locator('#jjb-create-canvas');
    this.createTab = createCanvas.getByRole('button', { name: 'Create', exact: true });
    this.galleryTab = createCanvas.getByRole('button', { name: 'Gallery', exact: true });
    this.styleButton = createCanvas.getByRole('button', { name: 'Free Style', exact: true });
    this.trpgStyleButton = page.getByRole('button', { name: 'TRPG', exact: true });
    this.soloMode = page.getByRole('button', { name: 'Solo', exact: true });
    this.duoMode = page.getByRole('button', { name: 'Duo', exact: true });
    this.oneSubjectButton = createCanvas.getByRole('button', { name: 'One', exact: true });
    this.twoSubjectButton = createCanvas.getByRole('button', { name: 'Two', exact: true });
    this.canvasStyleSection = createCanvas.locator('[data-selection-limit="3"]');
    this.canvasStyleScroller = this.canvasStyleSection.locator('div.overflow-x-auto').first();
    this.freeStyleTemplateButton = createCanvas.getByRole('button', { name: 'Free Style', exact: true });
    this.trpgTemplateButton = createCanvas.getByRole('button', { name: 'TRPG', exact: true });
    this.softChibiTemplateButton = createCanvas.getByRole('button', { name: 'Soft Chibi', exact: true });
    this.trpgPreviewButton = createCanvas.getByRole('button', { name: 'Preview TRPG', exact: true });
    this.stylePreviewDialog = page.getByRole('dialog', { name: 'TRPG style preview', exact: true });
    this.stylePreviewCloseButton = this.stylePreviewDialog.locator('xpath=parent::div')
      .getByRole('button', { name: 'Close', exact: true });
    this.modeToggleButton = createCanvas.getByLabel('Upgrade', { exact: true });
    this.upload = createCanvas.locator('input[type="file"]');
    this.promptButton = page.getByRole('button', { name: 'Add Your Prompt', exact: true });
    this.promptInput = page.getByPlaceholder('Add Your Prompt', { exact: true });
    this.uploadButton = createCanvas.getByRole('button', { name: 'Upload your picture', exact: true });
    this.generateButton = createCanvas.getByRole('button', { name: 'Generate' });
    this.proToolButtons = this.generateButton.locator('xpath=preceding-sibling::button');
    this.twoDButton = page.getByRole('button', { name: '2D', exact: true });
    this.threeDButton = page.getByRole('button', { name: '3D', exact: true });
    const productPreview = page.locator('.product-image-container .jjb-app').first();
    this.twoDResultImage = productPreview.locator('[data-view-name="2d"] img[alt="Generated Toy Result"]');
    this.threeDView = productPreview.locator('[data-view-name="3d"]');
    this.threeDProcessingOverlay = this.threeDView.locator('[class*="bg-white/95"]').filter({
      has: page.locator('[class*="bg-linear-to-r"]')
    });
    this.addToCartButton = page.getByRole('button', { name: 'Add to Cart', exact: true });
    this.buyNowButton = page.getByRole('button', { name: /Buy Now/ });
    this.historyRecordDeleteButtons = page.getByRole('button', { name: 'delete record', exact: true });
    this.historySection = page.getByText(/^History\s*\(\d+\)$/, { exact: true })
      .locator('xpath=ancestor::section[1]');
    this.historyRecordArticles = this.historySection.locator('article');
    this.generatingHistoryRecordArticles = this.historySection
      .locator('article:has(button[aria-label="delete record"].hidden)');
    this.deleteImageButton = page.getByRole('button', { name: 'Delete image', exact: true });
    this.cancelPromptEditingButton = page.getByRole('button', { name: 'Cancel prompt editing', exact: true });
    this.confirmPromptEditingButton = page.getByRole('button', { name: 'Confirm prompt editing', exact: true });
    this.customizerLoading = page.getByText('Loading customizer...', { exact: true });
    this.marketingPopup = page.locator('div[id$="__newsletter-popup"]').first();
    this.marketingPopupCloseButton = this.marketingPopup.getByRole('button', { name: 'Close', exact: true });
    this.membershipBenefitsText = page.locator('span:visible')
      .filter({ hasText: /^Member Benefits:\s*20%\s*OFF$/i }).first();
    this.membershipUpgradeButton = this.membershipBenefitsText.locator('xpath=ancestor::div[1]')
      .getByRole('button', { name: 'Upgrade', exact: true });
    const membershipDialog = page.locator('[data-jjb-membership-popup]:not([hidden])');
    this.membershipDialogTitle = membershipDialog.getByText(/JUJUBIT MEMBERSHIP/i).first();
    this.membershipDialogCloseButton = membershipDialog
      .getByRole('button', { name: 'Close membership dialog', exact: true }).first();
    this.membershipJoinButton = membershipDialog
      .getByRole('button', { name: 'Join for $19.90/mo', exact: true }).first();
    this.cookieBanner = page.locator('#shopify-pc__banner');
    this.cookieAcceptButton = this.cookieBanner.getByRole('button', { name: 'Accept', exact: true });
  }

  async goto(): Promise<void> {
    await this.gotoProductPage();
    await this.waitForCustomizer();
  }

  async gotoProductPage(): Promise<void> {
    // Keep an explicitly configured variant when a test environment needs one.
    await this.navigate(process.env.PRODUCT_URL ?? '/products/customize-your-own');
    const info = test.info();
    const assignment = info.project.metadata.canvasAssignment as CanvasAssignment | undefined;
    if (assignment?.experiment === 'canvas_v4_130') await assertCanvasAssignment(this.page, info, assignment);
    await expectVisibleWithAccessCheck(this.page, this.createTab);
  }

  async gotoHomePage(): Promise<void> {
    await this.navigate('/');
  }

  async expectHomeCreateEntry(timeout = 120_000): Promise<void> {
    await expect(this.homeCreateLink, '主导航应有且仅有一个 Create 入口').toHaveCount(1, { timeout });
    await expect(this.homeCreateLink).toBeVisible({ timeout });
    const href = await this.homeCreateLink.getAttribute('href');
    expect(href, 'Create 入口应具有目标地址').toBeTruthy();
    const target = new URL(href!, this.page.url());
    expect(target.origin, 'Create 应进入同站点创作页').toBe(new URL(this.page.url()).origin);
    expect(target.pathname).toBe('/products/customize-your-own');
  }

  async navigate(path: string): Promise<void> {
    await this.installOptionalPopupHandlers();
    const response = await gotoWithDiagnostics(this.page, path);
    await this.assertSiteAvailable(response?.status());
    await this.acceptCookieConsent();
  }

  async assertSiteAvailable(status?: number): Promise<void> {
    await assertSiteAccess(this.page, true);
    const bodyText = await this.page.locator('body').textContent({ timeout: 10_000 }).catch(() => '');
    const rateLimited = status === 429 || /legal-rate-limited/i.test(bodyText ?? '');

    if (rateLimited) {
      throw new Error(
        `站点拒绝当前运行环境（HTTP ${status ?? 'unknown'}，legal-rate-limited）：${this.page.url()}。` +
          'GitHub 托管 Runner 的共享出口可能被限流，请使用 self-hosted runner。'
      );
    }
    if (status !== undefined && (status < 200 || status >= 400)) {
      throw new Error(`页面加载失败（HTTP ${status}）：${this.page.url()}`);
    }
  }

  async waitForCustomizer(timeout = customizerTimeout): Promise<void> {
    await this.assertSiteAvailable();
    await expect(this.customizerLoading).toBeHidden({ timeout });
    const info = test.info();
    const assignment = info.project.metadata.canvasAssignment as CanvasAssignment | undefined;
    // TC-01 arrives via the home link, without gotoProductPage().
    if (assignment && !info.annotations.some(a => a.type === 'canvas_v4_group')) {
      await assertCanvasAssignment(this.page, info, assignment);
    }
    await expectVisibleWithAccessCheck(this.page, this.generateButton, timeout);
    await this.dismissMarketingPopup();
  }

  private async installOptionalPopupHandlers(): Promise<void> {
    if (popupHandlersInstalled.has(this.page)) return;
    await this.page.addLocatorHandler(this.marketingPopupCloseButton, async close => {
      await close.click({ timeout: 5_000 });
    });
    await this.page.addLocatorHandler(this.cookieAcceptButton, async accept => {
      await accept.click({ timeout: 5_000 });
    });
    popupHandlersInstalled.add(this.page);
  }

  async dismissMarketingPopup(timeout = 0): Promise<void> {
    await this.installOptionalPopupHandlers();
    const appeared = timeout > 0 ? await this.marketingPopupCloseButton
      .waitFor({ state: 'visible', timeout }).then(() => true).catch(() => false)
      : await this.marketingPopupCloseButton.isVisible();
    if (!appeared) {
      return;
    }

    // Avoid the locator handler closing the very control we're clicking.
    await this.page.removeLocatorHandler(this.marketingPopupCloseButton);
    try { await this.marketingPopupCloseButton.click(); }
    finally { await this.page.addLocatorHandler(this.marketingPopupCloseButton, async close => { await close.click({ timeout: 5_000 }); }); }
    await expect(this.marketingPopup).toBeHidden({ timeout: 10_000 });
  }

  async acceptCookieConsent(timeout = 0): Promise<void> {
    await this.installOptionalPopupHandlers();
    const appeared = timeout > 0 ? await this.cookieAcceptButton
      .waitFor({ state: 'visible', timeout }).then(() => true).catch(() => false)
      : await this.cookieAcceptButton.isVisible();
    if (!appeared) {
      return;
    }

    await this.page.removeLocatorHandler(this.cookieAcceptButton);
    try { await this.cookieAcceptButton.click(); }
    finally { await this.page.addLocatorHandler(this.cookieAcceptButton, async accept => { await accept.click({ timeout: 5_000 }); }); }
    await expect(this.cookieBanner).toBeHidden({ timeout: 10_000 });
  }

  async click(target: Locator): Promise<void> {
    await expect(target).toBeVisible();
    await expect(target).toBeEnabled();
    await target.click();
  }

  async check(target: Locator): Promise<void> {
    await target.check();
    await expect(target).toBeChecked();
  }

  async uploadImage(file: string): Promise<void> {
    await expect(this.upload).toHaveCount(1);
    await this.upload.setInputFiles(file);
    // The theme intentionally clears input.files after consuming the upload.
    // Assert the user-visible uploaded-image state, not the transient input.
    await expect(this.deleteImageButton, '本次上传预览应出现删除图片入口').toBeVisible();
    await expect(this.generateButton).toBeEnabled();
  }

  async enterPrompt(text: string): Promise<void> {
    await this.click(this.promptButton);
    await expect(this.promptInput).toBeVisible();
    await expect(this.promptInput).toBeEditable();
    await expect(this.confirmPromptEditingButton).toBeVisible();
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.promptInput.fill(text);
      // Controlled textareas may be remounted by the opening transition.
      // Confirm persistence on the current node before the caller submits.
      await this.promptInput.blur();
      try {
        await expect(this.promptInput).toHaveValue(text, { timeout: 1000 });
        await this.page.waitForTimeout(300); // bounded persistence observation
        if (await this.promptInput.inputValue() === text) {
          if (attempt) test.info().annotations.push({ type: 'read-only-retry', description: 'Prompt初次输入被页面重置，重新填写一次后值保持；尚未生成' });
          return;
        }
      } catch (error) {
        if (attempt) throw error;
      }
    }
    throw Error('[UI_INPUT_RESET] Prompt填入后反复被页面清空，停止生成；未提交任务');
  }

  async startGeneration(): Promise<void> {
    await expect(this.generateButton).toBeEnabled();
    await assertSiteAccess(this.page);
    const info = test.info();
    const assignment = info.project.metadata.canvasAssignment as CanvasAssignment | undefined;
    if (assignment) await assertCanvasAssignment(this.page, info, assignment);
    reserveCanvasGeneration('画板对照组生成；失败/超时保守计入，不自动回退');
    const assets = optionalRunAssets(this.page);
    assets?.beginGeneration();
    try { await this.click(this.generateButton); }
    catch (error) { assets?.endGenerationAction(); throw error; }
  }

  async selectCanvasTemplates(): Promise<void> {
    for (const template of [
      this.freeStyleTemplateButton,
      this.trpgTemplateButton,
      this.softChibiTemplateButton
    ]) {
      if (await template.getAttribute('aria-pressed') !== 'true') {
        await this.click(template);
      }
      await expect(template).toHaveAttribute('aria-pressed', 'true');
    }
  }

  async scrollCanvasStylesToEnd(): Promise<void> {
    await expect(this.canvasStyleScroller).toBeVisible();
    const box = await this.canvasStyleScroller.boundingBox();
    if (!box) throw new Error('Choose Your Style 未获取到可拖动区域');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const y = box.y + box.height / 2;
      await this.page.mouse.move(box.x + box.width * 0.85, y);
      await this.page.mouse.down();
      await this.page.waitForTimeout(250);
      await this.page.mouse.move(box.x + box.width * 0.1, y, { steps: 12 });
      await this.page.mouse.up();
    }
    await expect.poll(() => this.canvasStyleScroller.evaluate((element) => ({
      atEnd: element.scrollLeft + element.clientWidth >= element.scrollWidth - 1,
      scrollable: element.scrollWidth > element.clientWidth
    })), { message: 'Choose Your Style 应可横向滑动到末尾' })
      .toEqual({ atEnd: true, scrollable: true });
  }

  async expectThreeNewGeneratingHistoryRecords(previousCount: number): Promise<void> {
    await expect(this.historySection).toContainText(`History (${previousCount + 3})`, {
      timeout: customizerTimeout
    });
    await expect(this.historyRecordArticles).not.toHaveCount(0, { timeout: customizerTimeout });
    for (let index = 0; index < 3; index += 1) {
      await expect(this.historyRecordArticles.nth(index)
        .locator('button[aria-label="delete record"].hidden'))
        .toHaveCount(1, { timeout: customizerTimeout });
    }
  }

  async historyTotal(): Promise<number> {
    const text = await this.historySection.locator('div').first().textContent();
    const count = text?.match(/History\s*\((\d+)\)/)?.[1];
    if (!count) throw new Error(`无法从 History 标题读取记录总数：${text ?? '空'}`);
    return Number(count);
  }

  async waitForNewHistoryRecordsComplete(): Promise<void> {
    for (let index = 0; index < 3; index += 1) {
      await expect(this.historyRecordArticles.nth(index)
        .getByRole('button', { name: 'delete record', exact: true }))
        .toBeVisible({ timeout: generationTimeout });
    }
  }

  async verifyNewHistoryRecordsThreeD(): Promise<void> {
    for (let index = 0; index < 3; index += 1) {
      const record = this.historyRecordArticles.nth(index);
      await this.click(record.locator('button').first());
      await expect(record).toHaveClass(/border-2/);
      await this.waitForThreeDGeneration();
      await expect(this.threeDView).toBeVisible();
    }
  }

  async expectImageResourceLoaded(image: Locator, timeout = customizerTimeout): Promise<void> {
    try {
      // Preserve the original separate budgets for attachment and loading.
      await waitForGenerationState(this.page, () => image.evaluateAll(elements => elements.length === 1),
        timeout, '等待生成图片节点');
      await waitForGenerationState(this.page, () => image.evaluateAll((elements: HTMLImageElement[]) =>
        elements.length === 1 && elements[0].complete && elements[0].naturalWidth > 0), timeout, '生成图片未完成加载');
    } catch (error) {
      if (error instanceof Error && error.message.includes('[GENERATION_FAILED]')) throw error;
      const imageState = await image.evaluateAll((elements: HTMLImageElement[]) => elements.map((element) => ({
        complete: element.complete,
        naturalWidth: element.naturalWidth,
        srcPath: element.currentSrc ? new URL(element.currentSrc).pathname : ''
      }))).catch(() => []);
      const visibleErrors = await this.page.locator('[role="alert"], [class*="error" i]')
        .evaluateAll((elements) => elements
          .filter((element) => {
            const style = window.getComputedStyle(element);
            return style.display !== 'none' && style.visibility !== 'hidden';
          })
          .map((element) => element.textContent?.replace(/\s+/g, ' ').trim())
          .filter(Boolean)
          .slice(0, 5))
        .catch(() => []);
      throw new Error(
        `[GENERATION_TIMEOUT] 生成图片未完成加载；图片状态=${JSON.stringify(imageState)}；页面错误=${JSON.stringify(visibleErrors)}；等待原因=${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  }

  async expectImageLoaded(image: Locator, timeout = customizerTimeout): Promise<void> {
    await waitForGenerationState(this.page, () => image.isVisible(), timeout, '生成图片不可见');
    await this.expectImageResourceLoaded(image, timeout);
  }

  async waitForTwoDGeneration(): Promise<void> {
    // The app can switch to 3D automatically. A hidden/lazy 2D image may
    // never finish loading until its view is selected. Do not accept width
    // alone (a partially downloaded image can already have dimensions).
    await waitForGenerationState(this.page, () => this.twoDResultImage.count().then(count => count === 1), generationTimeout, '等待生成图片节点及2D入口');
    let selectionAttempts = 0;
    await waitForGenerationState(this.page, async () => {
      const image = this.twoDResultImage;
      // A single readiness observation must prove BOTH visible and loaded.
      // Generation events can auto-switch to 3D between separate assertions.
      const loadedAndVisible = () => image.evaluateAll((elements: HTMLImageElement[]) => elements.length === 1
        && elements[0].checkVisibility() && elements[0].getBoundingClientRect().width > 0
        && elements[0].getBoundingClientRect().height > 0 && elements[0].complete && elements[0].naturalWidth > 0);
      if (await loadedAndVisible()) return true;
      // asset_2d_done can auto-switch the view after an earlier click. Only
      // reselect the read-only 2D tab; never regenerate or click Retry.
      if (!await image.isVisible() && await this.twoDButton.isVisible() && await this.twoDButton.isEnabled()) {
        if (selectionAttempts >= 4) throw Error('[UI_VIEW_TIMEOUT] 2D视图反复被切走，已达到4次安全选择上限，不重复生成');
        selectionAttempts++;
        try { await this.twoDButton.click({ timeout: 3_000 }); }
        catch (error) { if (!(error instanceof errors.TimeoutError)) throw error; }
      }
      if (await image.isVisible()) {
        try { await image.scrollIntoViewIfNeeded({ timeout: 1000 }); }
        catch (error) { if (!(error instanceof errors.TimeoutError)) throw error; }
      }
      return loadedAndVisible();
    }, generationTimeout, '生成2D结果可见且图片加载完成');
    if (selectionAttempts > 1) test.info().annotations.push({ type: 'read-only-retry', description: `2D结果展示发生${selectionAttempts}次只读选择，未重新生成` });
  }

  async waitForThreeDGeneration(): Promise<void> {
    await waitForGenerationState(this.page, () => this.threeDButton.isVisible(), generationTimeout, '等待 3D 按钮');
    await this.click(this.threeDButton);
    await waitForGenerationState(this.page, () => this.threeDView.isVisible(), customizerTimeout, '等待 3D 视图');
    // A visible progress overlay means the 3D task is still rendering.
    await waitForGenerationState(this.page, () => this.threeDProcessingOverlay.isHidden(), generationTimeout, '等待 3D 生成遮罩消失');
    await waitForGenerationState(this.page, () => this.addToCartButton.evaluateAll(elements =>
      elements.length === 1 && !elements[0].matches(':disabled') && elements[0].getAttribute('aria-disabled') !== 'true'),
    120_000, '等待生成后 Add to Cart 可用');
    await expect(this.addToCartButton).toBeEnabled({ timeout: 120_000 });
  }

  async rotateThreeDPreview(): Promise<void> {
    await expect(this.threeDView).toBeVisible();
    const box = await this.threeDView.boundingBox();
    if (!box) {
      throw new Error('3D 预览画布未获取到可拖拽区域');
    }

    const startX = box.x + box.width * 0.3;
    const endX = box.x + box.width * 0.7;
    const y = box.y + box.height / 2;
    const beforeRotation = await this.threeDView.screenshot();
    await this.page.mouse.move(startX, y);
    await this.page.mouse.down();
    try {
      // Use many small moves so the viewer receives a real two-second horizontal rotation.
      const steps = 20;
      for (let step = 1; step <= steps; step += 1) {
        await this.page.mouse.move(startX + ((endX - startX) * step) / steps, y);
        await this.page.waitForTimeout(100);
      }
    } finally {
      await this.page.mouse.up();
    }
    await this.page.waitForTimeout(500);
    const afterRotation = await this.threeDView.screenshot();
    expect(afterRotation.equals(beforeRotation), '横向拖动后 3D 视图应发生视觉变化').toBe(false);
    await expect(this.threeDView).toBeVisible();
    await expect(this.threeDProcessingOverlay).toBeHidden();
  }

  async openGallery(): Promise<void> {
    await this.click(this.galleryTab);
    await expect(this.galleryTab).toBeVisible();
  }

  async openCreate(): Promise<void> {
    // Generation can keep updating the Gallery briefly. Wait until the tab is
    // actionable before returning instead of assuming Create is immediately ready.
    await expect(this.createTab).toBeVisible();
    await expect(this.createTab).toBeEnabled({ timeout: customizerTimeout });
    await this.click(this.createTab);
    await expect(this.generateButton).toBeVisible({ timeout: customizerTimeout });
  }

  async openBlankCreate(): Promise<void> {
    await this.openCreate();
    await expect(this.uploadButton).toBeVisible();
    await expect(this.generateButton).toBeDisabled();
  }

  async expectHistoryRecordAdded(previousCount: number): Promise<void> {
    await expect.poll(
      () => this.historyRecordDeleteButtons.count(),
      { message: 'History 应新增本次生成记录', timeout: generationTimeout }
    ).toBe(previousCount + 1);
  }

  async deleteLatestHistoryRecord(previousCount: number): Promise<void> {
    const assets = runAssets(this.page);
    const owned = await assets.requireSingleAsset();
    if (!owned.imageUrl) throw Error('[ASSET_OWNERSHIP] 本轮响应缺少图片映射，拒绝按History位置猜测删除');
    const record = this.historyRecordArticles.filter({ has: this.page.locator(`img[src=${JSON.stringify(owned.imageUrl)}]`) });
    await expect(record, '[ASSET_OWNERSHIP] History必须唯一映射本轮生成图片').toHaveCount(1);
    const latestDeleteButton = record.getByRole('button', { name: 'delete record', exact: true });
    await expect(latestDeleteButton).toBeVisible();
    await assets.guardDeletes();
    const origin = new URL(this.page.url()).origin;
    let dialogSeen = false, dialogError: unknown;
    const dialogs: Promise<void>[] = [];
    const onDialog = (dialog: Dialog) => {
      const handling = (async () => {
        try {
          expect(dialogSeen, '删除操作只能确认一次').toBe(false);
          dialogSeen = true;
          expect(dialog.type()).toBe('confirm');
          expect(dialog.message()).toBe('Delete this history record?');
          await assets.authorizeDelete(owned.assetId);
          await dialog.accept();
        } catch (error) {
          dialogError = error;
          await dialog.dismiss().catch(() => undefined);
        }
      })();
      dialogs.push(handling);
    };
    this.page.on('dialog', onDialog);
    try {
      const response = await actionResponse(this.page, async () => {
        // Legacy window.confirm runs synchronously during the card click.
        await this.click(latestDeleteButton);
        this.page.off('dialog', onDialog);
        await Promise.all(dialogs);
        if (dialogError) throw dialogError;
        if (!dialogSeen) {
          // The current History dialog is mounted under document.body, outside the card.
          const confirmation = this.page.getByRole('dialog', { name: /^Delete this design\s*\?$/i });
          await expect(confirmation, '删除本次资产应出现 History 确认弹窗').toBeVisible();
          const confirmDelete = confirmation.getByRole('button', { name: 'Delete', exact: true });
          await expect(confirmDelete).toBeEnabled();
          await assets.authorizeDelete(owned.assetId);
          await confirmDelete.click();
        }
        expect(assets.wasDeleteBlocked(), '[ASSET_OWNERSHIP] 删除请求被安全保护拦截，见run-assets').toBe(false);
      }, r => r.method() === 'DELETE' && new URL(r.url()).origin === origin
        && new URL(r.url()).pathname === `/apps/ai/activity/assets/${owned.assetId}`, { label: '删除本轮History资产' });
      expect(assets.wasDeleteBlocked(), '[ASSET_OWNERSHIP] 不允许删除非本次资产').toBe(false);
      expect(response.ok(), '本次资产DELETE应成功').toBe(true);
      const body = await response.json();
      expect(body, '删除响应应为有效JSON').toBeTruthy();
      expect(body?.success, '删除业务响应不得为失败').not.toBe(false);
      await expect(record, '本轮资产对应的History卡片应消失').toHaveCount(0);
      assets.markDeleted(owned.assetId);
    } finally {
      this.page.off('dialog', onDialog);
      await Promise.all(dialogs);
      assets.cancelDelete();
    }
    await expect.poll(
      () => this.historyRecordDeleteButtons.count(),
      { message: '删除后本次生成记录应从 History 消失', timeout: customizerTimeout }
    ).toBe(previousCount);
  }
}

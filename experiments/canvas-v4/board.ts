import { expect } from '@playwright/test';
import { ExperimentBoard } from '../canvas-v3/board.js';
import { assertCanvasAssignment, type CanvasAssignment } from '../../tests/fixtures/canvas-assignment.js';
import { assetPath, testData } from '../../tests/fixtures/test-data.js';
import { runAssets } from '../../tests/fixtures/run-assets.js';

export class V4Board extends ExperimentBoard {
  protected override get viewer() { return this.root.locator('.jjb-v4-viewer'); }
  private get preview() { return this.root.getByRole('button', { name: 'Create Preview', exact: true }); }

  private assignment(): CanvasAssignment {
    const assignment = this.info.project.metadata.canvasAssignment as CanvasAssignment | undefined;
    if (assignment?.experiment !== 'canvas_v4_130' || assignment.variant !== 'treatment') {
      throw Error('[EXPERIMENT_ASSIGNMENT] 必须配置画板 4.0 真实实验组');
    }
    return assignment;
  }

  override async install() {
    this.assignment();
    await super.install();
  }

  override async ready() {
    await assertCanvasAssignment(this.page, this.info, this.assignment());
    await this.dismiss();
    await expect(this.root.getByTestId('v4-create-dropzone')).toBeVisible();
    await expect(this.preview).toBeDisabled();
    await expect(this.root.getByRole('textbox', { name: 'Description, up to 200 characters' })).toBeEmpty();
  }

  override async upload() {
    const [chooser] = await Promise.all([
      this.page.waitForEvent('filechooser'),
      this.root.getByRole('button', { name: 'Upload Your Image', exact: true }).click(),
    ]);
    await chooser.setFiles(assetPath('assets/two-dogs.jpeg'));
    await expect(this.root.getByRole('img', { name: 'Uploaded reference' })).toBeVisible();
    await expect(this.preview, '图片上传完成后应可提交').toBeEnabled();
    const description = this.root.getByRole('textbox', { name: 'Description, up to 200 characters' });
    await description.fill(testData.prompt);
    await expect(description).toHaveValue(testData.prompt);
    await expect(this.preview).toBeEnabled();
  }

  override async generate() {
    await assertCanvasAssignment(this.page, this.info, this.assignment());
    await this.snapshotHistory();
    this.reserve();
    await this.submitOnce(this.preview);
    await expect(this.viewer).toBeVisible();
  }

  async checkHistory() {
    const owned = await runAssets(this.page).requireSingleAsset();
    await expect(this.records, '隔离游客应只新增本轮作品').toHaveCount(1);
    await expect(this.records).toHaveAttribute('data-history-record-id', owned.assetId);
  }
}

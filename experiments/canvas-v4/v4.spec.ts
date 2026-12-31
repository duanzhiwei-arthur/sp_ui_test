import { test } from '../../tests/fixtures/runtime-diagnostics.js';
import { canRunGeneration } from '../../tests/fixtures/test-data.js';
import { V4Board } from './board.js';

test('EXP-TC-01：画板 4.0 图文生成、3D 旋转缩放及 Checkout @normal-experiment', async ({ page }, info) => {
  const board = new V4Board(page, info);
  await board.install();
  try {
    await test.step('核对真实实验组 131 和空白画板', () => board.open());
    if (!canRunGeneration() || process.env.CANVAS_PARITY_ALLOW_GENERATION !== 'true') {
      throw Error('生成未授权，已在上传前停止');
    }
    await test.step('上传图片并填写描述', () => board.upload());
    await test.step('提交一次 Create Preview 并核验 2D 图片', async () => {
      await board.generate();
      await board.wait2D();
    });
    await test.step('验证 3D 加载、旋转、缩放和本轮 History 记录', async () => {
      await board.wait3DAndRotate();
      await board.zoomThreeD();
      await board.checkHistory();
    });
    await test.step('核对本轮资产加购并进入 Checkout，不支付', () => board.addAndCheckout());
  } finally {
    await board.evidence();
  }
});

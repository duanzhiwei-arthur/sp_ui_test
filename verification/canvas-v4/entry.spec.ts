import { test, expect } from '../../tests/fixtures/runtime-diagnostics.js';
import { CreatePage } from '../../tests/pages/create.page.js';
import { V4Board } from '../../experiments/canvas-v4/board.js';

test('只读检查线上真实分组和首屏 @live', async ({ page }, info) => {
  test.skip(process.env.CANVAS_V4_READ_ONLY !== 'true');
  const writes: string[] = [];
  await page.route('**/apps/ai/activity/**', async route => {
    if (route.request().method() === 'GET') return route.continue();
    writes.push(route.request().method());
    await route.abort();
  });
  if (info.project.name === 'treatment') {
    const board = new V4Board(page, info);
    await board.install();
    await board.open();
  } else {
    await new CreatePage(page).goto();
  }
  expect(info.annotations.filter(a => a.type === 'canvas_v4_group').at(-1)?.description)
    .toBe(info.project.name === 'treatment' ? '131' : '130');
  expect(writes).toEqual([]);
});

test('降级 132 必须在画板业务操作前停止，不算对照组', async ({ page, context }, info) => {
  await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: `
    <div id="jjb-create-canvas" data-jjb-create-mount-status="mounted"><button>Create</button></div>
    <script>
      window.__jjbCanvasV4Enabled = false;
      window.zlog = { recordExperimentGroup: () => [132] };
      window.statsigClient = {
        getContext: () => ({stableID:localStorage.stable_id}),
        getExperiment: () => ({details:{reason:'Network:Recognized'}, get: () => false})
      };
    </script>` }));
  const board = info.project.name === 'control' ? new CreatePage(page).gotoProductPage() : new V4Board(page, info).open();
  await expect(board).rejects.toThrow(/EXPERIMENT_ASSIGNMENT.*132/);
  expect(info.annotations.find(a => a.type === 'canvas_v4_group')?.description).toBe('132');
});

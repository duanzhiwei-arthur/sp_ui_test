import { readFileSync, writeFileSync } from 'node:fs';
import { test, expect } from '../../tests/fixtures/runtime-diagnostics.js';
import { V4Board } from '../../experiments/canvas-v4/board.js';
import { statsigStableIdStorageKey } from '../../tests/experiments/experiment-registry.js';

test('离线验证 4.0 提交一次、切换模型、核对 History 和加购后止于 Checkout', async ({ page, context }, info) => {
  test.skip(info.project.name !== 'treatment');
  const writes: string[] = [];
  const item = { key: 'line1', quantity: 1, properties: { '_Record ID': '42' } };
  const cart = { item_count: 1, total_price: 2000, items: [item] };
  const ledger = info.outputPath('ledger.json');
  const previous = { ...process.env };
  writeFileSync(ledger, JSON.stringify({ date: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date()),
    attempts: 0, limit: 1, entries: [] }));
  process.env.CANVAS_PARITY_LEDGER = ledger;
  process.env.CANVAS_PARITY_ALLOW_GENERATION = 'true';
  await context.route('**/*', async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() !== 'GET') writes.push(req.method() + ' ' + path);
    const html = (body: string) => route.fulfill({ contentType: 'text/html', body });
    if (path === '/products/customize-your-own') return html(`
      <div id="jjb-create-canvas" data-jjb-create-mount-status="mounted" class="jjb-v4-mount">
        <div data-testid="v4-create-dropzone">
          <button onclick="picker.click()">Upload Your Image</button>
          <input type="file" hidden id="picker" onchange="photo.hidden=false;submitPreview.disabled=false">
          <img id="photo" alt="Uploaded reference" hidden>
        </div>
        <textarea aria-label="Description, up to 200 characters"></textarea>
        <button id="submitPreview" disabled>Create Preview</button>
        <div id="result" hidden>
          <section class="jjb-v4-viewer">
            <img id="picture" hidden alt="Generated Toy Result" src="/image.svg">
            <model-viewer id="model" style="display:block;width:340px;height:260px;background:#ddd"></model-viewer>
            <button id="toggle">Switch to 2D</button>
          </section>

          <button onclick="fetch('/cart/add.js',{method:'POST'})">Add to Cart</button>
        </div>
      </div>
      <script>
        window.statsigClient = {
          getContext: () => ({stableID:JSON.parse(localStorage.getItem('${statsigStableIdStorageKey()}'))}),
          getExperiment: key => ({details:{reason:'Network:Recognized'},get:()=>key==='canvas_v4_130'})
        };
        window.__jjbCanvasV4Enabled = true;
        window.zlog = {recordExperimentGroup: () => [121,131]};
        submitPreview.onclick = async () => {
          if (!picker.files.length || !document.querySelector('textarea').value) return;
          await (await fetch('/apps/ai/activity/tasks',{method:'POST'})).text();
          result.hidden=false; result.append(document.createElement("article")); result.lastChild.dataset.historyRecordId="42";
        };
        let theta=0,radius=2;
        model.loaded=true;
        model.getCameraOrbit=()=>({theta,radius,phi:0});
        model.onmousemove=e=>{ if(e.buttons) theta+=0.1; };
        model.onwheel=e=>{e.preventDefault(); radius+=Math.sign(e.deltaY)*0.1;};
        toggle.onclick=()=>{
          picture.hidden=!picture.hidden;
          model.style.display=picture.hidden?'block':'none';
          toggle.textContent=picture.hidden?'Switch to 2D':'Switch to 3D';
        };
      </script>`);
    if (path === '/image.svg') return route.fulfill({ contentType:'image/svg+xml',
      body:'<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><circle r="20"/></svg>' });
    if (path === '/apps/ai/activity/tasks') return route.fulfill({ contentType:'text/event-stream',
      body:'event: task_start\ndata: {"taskId":"123"}\n\nevent: asset_done\ndata: {"assetId":"42"}\n\n' });
    if (path === '/cart/add.js') return route.fulfill({ json: item });
    if (path === '/cart.js') return route.fulfill({ json: writes.includes('POST /cart/add.js') ? cart : {item_count:0} });
    if (path === '/cart') return html(`<div id="custom-cart-page-root"><input type="number" value="1">
      <button onclick="location.href='/checkouts/mock'">Checkout</button></div>`);
    if (path === '/checkouts/mock') return html(`<h2>Order summary</h2>
      <table aria-label="Shopping cart"><tr><td>1</td><td>Model</td></tr></table>
      <button onclick="fetch('/payment',{method:'POST'})">Pay now</button>`);
    return route.abort();
  });
  try {
    const board = new V4Board(page, info);
    await board.install();
    await board.open();
    await board.upload();
    await board.generate();
    await board.wait2D();
    await board.wait3DAndRotate();
    await board.zoomThreeD();
    await board.checkHistory();
    await board.addAndCheckout();
    await board.evidence();
    expect(writes).toEqual(['POST /apps/ai/activity/tasks', 'POST /cart/add.js']);
    expect(JSON.parse(readFileSync(ledger,'utf8')).attempts).toBe(1);
  } finally {
    for (const key of ['CANVAS_PARITY_LEDGER', 'CANVAS_PARITY_ALLOW_GENERATION']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

'use strict';
// node tools/quality/mermaid-workflows.cjs --exe <MarkPilot.exe> --out <empty folder>
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { args, launch, acquireSlot, sleep } = require('./lifecycle.cjs');
const { outputDir, snapshot, reset, frame } = require('./harness.cjs');

const graph = "flowchart TB\n  H[访客] <--> M\n  subgraph Main[馆内服务]\n    M[\"服务中心<br/>Visitor Desk\"]\n    M <--> N1[场馆地图]\n    M <--> N2[讲解预约]\n    M <--> N3[活动安排]\n  end\n  M <--> A[东馆]\n  M <--> B[西馆]\n  M <--> C[南馆]\n  A <--> S\n  B <--> S\n  C <--> S\n  M <--> S\n  subgraph S[共享设施]\n    S1[咨询处]\n    S2[休息区]\n    S3[阅览室]\n    S4[寄存处]\n    S5[餐厅]\n  end\n  E[通知] --> Q[活动广播]\n  Q --> M\n  Q --> A\n  Q --> B\n  Q --> C\n  A --> R[统一出口]\n  B --> R\n  C --> R\n  M --> R\n  H --> R\n  style A fill:#dbeafe,stroke:#2563eb,color:#123\n  style B fill:#dcfce7,stroke:#16a34a,color:#123";
const colors = "flowchart LR\n A([圆角]) --> B{条件} --> C((圆形)) --> D[浅色] --> F[深色] --> G[指定样式]\n style D fill:#eee\n classDef deep fill:#123\n class F deep\n style G fill:#dcfce7,stroke:#16a34a,color:#123";
const fence = '\x60'.repeat(3);
const doc = s => 'START\n\n' + fence + 'mermaid\n' + s + '\n' + fence + '\n\nEND\n';
const selector = '.cm-content .mp-mermaid';
function contrast(fg, bg) {
  function luminance(s) {
    const [r,g,b] = s.match(/\d+/g).slice(0,3).map(n => n / 255).map(v => v <= .04045 ? v/12.92 : ((v+.055)/1.055)**2.4);
    return .2126*r + .7152*g + .0722*b;
  }
  const a = luminance(fg), b = luminance(bg);
  return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);
}
function geometry(svg) {
  return {
    nodes:[...svg.querySelectorAll('g.node')].map(n => n.getAttribute('transform')),
    edges:[...svg.querySelectorAll('path.flowchart-link')].map(n => n.getAttribute('d')),
    bounds:svg.getAttribute('viewBox'),
  };
}
function orthogonal(paths) {
  // ELK emits M/L segments joined with small quadratic corner arcs.
  for (const d of paths) {
    assert(!/[CS]/.test(d), 'unexpected spline');
    let x, y;
    for (const m of d.matchAll(/([MLQ])([^MLQ]+)/g)) {
      const n = m[2].trim().split(/[ ,]+/).map(Number);
      if (m[1] === 'L') assert(Math.abs(x-n[0]) < .1 || Math.abs(y-n[1]) < .1, 'diagonal '+d);
      [x,y] = n.slice(-2);
    }
  }
}
function measured() {
  function inspect(svg) {
    const value = (q,k) => getComputedStyle(svg.querySelector(q))[k];
    return {
      layout:svg.dataset.mpLayout, theme:svg.dataset.mpTheme, bounds:svg.getAttribute('viewBox'),
      background:value('g.node rect','fill'), label:value('.nodeLabel p','color'),
      line:value('path.flowchart-link','stroke'), marker:value('marker[id$=pointEnd] path','stroke'),
      group:value('g.cluster rect','fill'), title:value('.cluster-label span','color'),
      custom:value('g[id*="-A-"] rect','fill'), customInk:value('g[id*="-A-"] .nodeLabel p','color'),
      font:value('.nodeLabel p','fontFamily'), radius:svg.querySelector('g.node rect').getAttribute('rx'),
    };
  }
  const canvas = document.querySelector('.mp-diagram-stage>div');
  const page = document.querySelector('.cm-content .mp-mermaid > svg');
  return { main:inspect(page), viewer:canvas && inspect(canvas.shadowRoot.querySelector('svg')),
    scale:document.querySelector('.mp-diagram-tools output')?.value,
    transform:canvas?.style.transform, editorZoom:window.mpZoom.get() };
}
async function run() {
  const o = args(process.argv.slice(2)), dir = outputDir(o.out,'mermaid'), file = path.join(dir,'test.md');
  const tmp = path.join(dir,'temp'), htmlDir = path.join(dir,'html'), pdfPath = path.join(dir,'diagram.pdf');
  fs.mkdirSync(tmp); fs.mkdirSync(htmlDir); fs.writeFileSync(file,doc(graph));
  const result = { palettes:[], passed:false }, release = acquireSlot();
  let owner;
  try {
    owner = await launch({ ...o, settings:{ theme:'telari-dark', autosaveEnabled:false } },file,dir,
      { MP_EXPORT_DIR:htmlDir, MP_EXPORT_PDF:pdfPath, MP_KEEP_STAGING:'1', TEMP:tmp, TMP:tmp });
    result.asar = owner.metadata.asarSha256; result.exe = owner.metadata.exeSha256;
    const p = owner.page;
    p.setDefaultTimeout(7000);
    const box = p.locator(selector).first(), graphic = box.locator(':scope > svg');
    const viewer = p.locator('dialog.mp-diagram-dialog'), stage = viewer.locator('.mp-diagram-stage');
    const state = () => p.evaluate(measured);
    const shot = id => p.screenshot({ path:path.join(dir,id+'.png') });
    const button = id => viewer.locator('[data-action="'+id+'"]').click();
    async function apply(id,dark) {
      await p.evaluate(name => window.mpTheme.apply(name),id);
      await box.locator('svg[data-mp-theme="'+(dark?'dark':'light')+'"]').waitFor();
    }
    async function show(src,layout) {
      await reset(p,doc(src));
      if (layout) await box.locator('svg[data-mp-layout="'+layout+'"]').waitFor();
      else await graphic.waitFor();
    }
    await graphic.waitFor();
    await apply('telari-dark',true);
    const original = await snapshot(p), reference = await graphic.evaluate(geometry);
    assert.equal(reference.nodes.length,16); assert.equal(reference.edges.length,21);
    orthogonal(reference.edges);
    const base = await state();
    assert.equal(base.main.layout,'elk'); assert.equal(base.main.radius,'12');
    assert.match(base.main.font,/Microsoft YaHei/);
    await box.locator('button').click();
    await viewer.waitFor(); await sleep(160);
    const opened = await state();
    assert.deepEqual(opened.main,opened.viewer);
    await shot('viewer-dark');
    await button('in');
    const plus = await state();
    assert(parseInt(plus.scale)>parseInt(opened.scale));
    await p.keyboard.press('+');
    const key = await state();
    assert(parseInt(key.scale)>parseInt(plus.scale));
    const bounds = await stage.boundingBox(), x = bounds.x+bounds.width/2, y=bounds.y+bounds.height/2;
    await p.mouse.move(x+45,y+30); await p.mouse.wheel(0,-240); await sleep(230);
    const wheel = await state();
    assert(parseInt(wheel.scale)>parseInt(key.scale));
    await p.mouse.move(x,y); await p.mouse.down();
    await p.mouse.move(x+95,y+68,{steps:16}); await p.mouse.up();
    const pan = await state();
    assert.notEqual(pan.transform,wheel.transform);
    await p.keyboard.press('ArrowRight');
    assert.notEqual((await state()).transform,pan.transform);
    await p.keyboard.down('Control');
    try { await p.mouse.wheel(0,-95); } finally { await p.keyboard.up('Control'); }
    await sleep(240);
    const held = await state();
    assert(parseInt(held.scale)>parseInt(pan.scale));
    assert.equal(held.editorZoom,base.editorZoom);
    await apply('github-light',false);
    const switched = await state();
    assert.equal(held.transform,switched.transform);
    assert.deepEqual(switched.main,switched.viewer);
    await p.keyboard.press('Control+0'); await sleep(200);
    assert.equal((await state()).scale,opened.scale);
    await shot('viewer-light');
    await button('actual'); assert.equal((await state()).scale,'100%');
    await button('fit');
    await p.keyboard.press('Escape'); await viewer.waitFor({state:'detached'});
    const restored = await snapshot(p);
    assert(restored.focus); assert.equal(restored.text,original.text);
    assert.deepEqual(restored.selection,original.selection);
    result.zoom = { fit:opened.scale, wheel:wheel.scale, ctrlWheel:held.scale, panned:true, focus:true };
    console.log('viewer gestures passed',result.zoom);
    for (const t of await p.evaluate(() => window.mpTheme.list())) {
      await apply(t.id,t.dark);
      const { main:m } = await state();
      const ratio = { text:contrast(m.label,m.background), group:contrast(m.title,m.group),
        edge:contrast(m.line,m.group), arrow:contrast(m.marker,m.group), custom:contrast(m.customInk,m.custom) };
      assert(ratio.text>=4.5 && ratio.group>=4.5 && ratio.edge>=3 && ratio.arrow>=3 && ratio.custom>=4.5,t.id);
      assert.equal(m.custom,'rgb(219, 234, 254)'); assert.equal(m.customInk,'rgb(17, 34, 51)');
      assert.deepEqual(await graphic.evaluate(geometry),reference);
      result.palettes.push({ theme:t.id, ...ratio });
    }
    await apply('telari-dark',true);
    console.log('palettes passed',result.palettes.length);
    const html = await p.evaluate(dir=>window.mpExtras.exportFolder({dir,silent:true}),htmlDir);
    assert(html.ok && fs.existsSync(html.file),'HTML export');
    const pdf = await p.evaluate(file=>window.mpHost.exportPdf({outFile:file}),pdfPath);
    assert(pdf.ok && fs.readFileSync(pdfPath).subarray(0,5).toString()==='%PDF-','PDF export');
    const staging = fs.readdirSync(tmp,{recursive:true}).filter(s=>s.endsWith('.html') && s.startsWith('markpilot-pdf-'));
    assert.equal(staging.length,1);
    for (const [source,theme] of [[html.file,'dark'],[path.join(tmp,staging[0]),'light']]) {
      const markup = fs.readFileSync(source,'utf8');
      assert(!markup.includes('mp-diagram-expand'));
      const svg = await p.evaluateHandle(html=>new DOMParser().parseFromString(html,'text/html').querySelector('.mp-mermaid>svg'),markup);
      assert.equal(await svg.evaluate(n=>n.dataset.mpTheme),theme);
      assert.deepEqual(await svg.evaluate(geometry),reference);
      await svg.dispose();
    }
    result.export = { html:true,pdf:true,identicalGeometry:true };
    console.log('HTML and PDF passed');
    await show(colors,'elk');
    for (const dark of [true,false]) {
      await apply(dark?'github-dark':'github-light',dark);
      await box.screenshot({ path:path.join(dir,'colors-'+(dark?'dark':'light')+'.png') });
      const pairs = await graphic.evaluate(svg=>[...svg.querySelectorAll('g.node')].map(n=>{
        const shape=n.querySelector('rect, path, polygon, circle, ellipse');
        return [getComputedStyle(shape).fill,getComputedStyle(n.querySelector('.nodeLabel p')).color];
      }));
      for (const pair of pairs) assert(contrast(...pair)>=4.5,JSON.stringify(pair));
    }
    await show('---\nconfig:\n  layout: dagre\n---\n'+graph,'dagre');
    assert((await graphic.evaluate(geometry)).edges.some(s=>s.includes('C')));
    await show('%%{init: {"flowchart":{"defaultRenderer":"dagre-wrapper"}}}%%\ngraph LR\n A-->B','dagre');
    await show('sequenceDiagram\n    Alice->>Bob: Hello');
    assert.equal(await graphic.getAttribute('data-mp-layout'),null);
    await reset(p,doc('flowchart TB\n A[bad --> B'));
    await box.getByText(/mermaid 渲染失败/).waitFor();
    await show(graph,'elk');
    const node = box.locator('g.node').first();
    await node.click();
    await box.waitFor({state:'detached'});
    assert((await snapshot(p)).focus);
    await frame(p,dir,'edit');
    await p.keyboard.press('Control+Home');
    await box.locator('button').waitFor();
    await frame(p,dir,'preview');
    await box.locator('button').click(); await button('close');
    await viewer.waitFor({state:'detached'});
    assert.equal((await snapshot(p)).text,doc(graph));
    assert.equal(fs.readFileSync(file,'utf8'),doc(graph));
    result.compatibility = true;
    result.passed = true;
    console.log('Mermaid checks passed');
  } finally {
    try { if (owner) result.cleanup = await owner.cleanup(); }
    finally { release(); fs.writeFileSync(path.join(dir,'report.json'),JSON.stringify(result,null,2)); }
  }
}
run().catch(e=>{ console.error(e.stack); process.exitCode=1; });

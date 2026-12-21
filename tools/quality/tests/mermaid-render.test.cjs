'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const renderer = import('../../../dsh-markpilot/src-cm6/mermaid-render.js');

test('layout applies to flowcharts only and preserves explicit choices', async () => {
  const { flowLayout } = await renderer;
  for (const diagramType of ['flowchart','flowchart-v2','flowchart-elk']) {
    assert.equal(flowLayout({ diagramType }), 'elk');
  }
  for (const diagramType of ['sequence','classDiagram','er','stateDiagram','gantt','mindmap']) {
    assert.equal(flowLayout({ diagramType, config: { layout:'elk' } }), null);
  }
  for (const config of [{layout:'dagre'}, {flowchart:{defaultRenderer:'dagre-wrapper'}},
    {flowchart:{defaultRenderer:'dagre-d3'}}]) {
    assert.equal(flowLayout({ diagramType:'flowchart-v2', config }), 'dagre');
  }
  assert.equal(flowLayout({diagramType:'flowchart-v2',config:{layout:'elk.stress'}}),'elk.stress');
});

test('identical typography and routing for live and print, different ink', async () => {
  const { diagramConfig } = await renderer;
  const [dark,light,print] = ['dark','default','neutral'].map(t=>diagramConfig(t,'SimSun','elk'));
  for (const c of [dark,light,print]) {
    assert.equal(c.securityLevel,'strict');
    assert.equal(c.startOnLoad,false);
    assert.match(c.fontFamily,/YaHei/);
    assert.equal(c.flowchart.curve,'linear');
    assert.deepEqual(c.elk,dark.elk);
    assert.deepEqual(c.flowchart,dark.flowchart);
    assert.equal(c.themeCSS,dark.themeCSS);
    assert.equal(c.themeVariables.fontSize,dark.themeVariables.fontSize);
  }
  assert.notEqual(dark.themeVariables.lineColor,light.themeVariables.lineColor);
  assert.deepEqual(light,print);
  assert.equal(diagramConfig('dark','SimSun','dagre').flowchart.curve,undefined);
  assert.equal(diagramConfig('neutral','SimSun').theme,'neutral');
});

test('custom backgrounds get contrasting ink without disturbing legible pairs', async () => {
  const { readableInk } = await renderer;
  const pale='rgb(238, 238, 238)', deep='rgb(17, 34, 51)';
  assert.equal(readableInk(pale,pale),'#000');
  assert.equal(readableInk(deep,deep),'#fff');
  assert.equal(readableInk(pale,deep),null);
  assert.equal(readableInk(deep,pale),null);
  assert.equal(readableInk('none',deep),null);
});

test('parse failures never enter either layout, other diagrams keep original renderer', async () => {
  const { renderDiagram } = await renderer;
  const job = { src:'sequenceDiagram', id:'sample', theme:'neutral', holder:{} };
  const calls=[];
  const mk = { initialize:c=>calls.push(c.theme), parse:()=>({diagramType:'sequence'}),
    render:(...args)=>{calls.push(args);return {svg:'<svg/>'};} };
  assert.equal((await renderDiagram(mk,job,'serif','unused')).svg,'<svg/>');
  assert.deepEqual(calls,['neutral',['sample','sequenceDiagram',job.holder]]);
  mk.parse=()=>{throw Error('invalid')};
  await assert.rejects(renderDiagram(mk,job,'serif','unused'),/invalid/);
  assert.equal(calls.length,3);
});

test('missing ELK retries only default flowcharts, once, without mutating source', async () => {
  const { renderDiagram } = await renderer;
  const calls=[];
  const job = { src:'graph LR\n A-->B', id:'x', theme:'dark', holder:{replaceChildren(){calls.push('clear');}} };
  const mk = { initialize:c=>calls.push(c.layout), parse:()=>({diagramType:'flowchart-v2',config:{}}),
    render:(id,src)=>{calls.push(src);throw Error('stop at fallback')} };
  // No browser document in Node, so the loader fails before registering ELK.
  await assert.rejects(renderDiagram(mk,job,'serif','missing'),/stop at fallback/);
  assert.deepEqual(calls,[undefined,'clear','dagre',job.src]);
  calls.length=0;
  mk.parse=()=>({diagramType:'flowchart-elk',config:{}});
  await assert.rejects(renderDiagram(mk,job,'serif','missing'),/document is not defined/);
  assert.deepEqual(calls,[undefined]);
});

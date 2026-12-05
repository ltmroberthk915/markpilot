'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const {pathToFileURL} = require('node:url');
const vm = require('node:vm');
const generated = require('../../vendor/build-codemirror-view.cjs').generate().text;
const engine = path.resolve(__dirname, '../../../dsh-markpilot');
const {Text} = require(path.join(engine, 'node_modules/@codemirror/state'));

function between(source, first, after) {
  const start = source.indexOf(first), end = source.indexOf(after, start);
  assert(start >= 0 && end > start, first + ' through ' + after);
  return source.slice(start, end);
}
function declaration(start) {
  return between(generated, start, '\n}') + '\n}';
}
// Use the real wheel listener, deferred guard, selection/scale checks and
// viewport choice. The DOM and the browser's task delivery are controlled.
const {Wheel, BlockInfo, DOMSelectionState, chooseViewport} = vm.runInNewContext(
  [declaration('function getScale('), declaration('function getSelection('),
    declaration('class DOMSelectionState {'), declaration('class Viewport {'), declaration('class BlockInfo {'),
    declaration('class CoveredWheelScroll {'),
    'function chooseViewport(view, bias, result) {' +
    between(generated, '        const wheel = view.observer?.coveredWheel,', '            result |= this.updateForViewport();') +
    '} }', '({Wheel:CoveredWheelScroll, BlockInfo, DOMSelectionState, chooseViewport})'].join('\n'),
  {viewportMargin:{}, QueryType:{ByPos:0}, BlockType:{Text:0}, PointDecoration:class {}}
);
const loadEngine = name => import(pathToFileURL(path.join(engine, 'src-cm6', name)).href);
const rendering = Promise.all([loadEngine('inline-format.js'), loadEngine('cell-source-map.js')]).then(([inline, cell]) => {
  const source = fs.readFileSync(path.join(engine, 'src-cm6/main.js'), 'utf8');
  // The row's public hand-off and the same parsing/caches used by the app.
  const row = vm.runInNewContext(
    between(source, 'const requestedTableFonts =', '  constructor(cells, widths, isHeader,') +
    '}\nTableRowWidget', {...inline, ...cell, WidgetType: class {}}
  );
  return {row, renderInline:inline.renderInline, mappedCellSource:cell.mappedCellSource};
});

function element(parent = null) {
  const handlers = new Map();
  return {
    parentNode:parent, parentElement:parent, overflowY:'visible',
    hasAttribute(key) { return key === 'contenteditable' && this.editable != null; },
    contains(other) {
      for (let n = other; n; n = n.parentElement) if (n === this) return true;
      return false;
    },
    closest(selector) {
      assert.equal(selector, '.cm-line');
      for (let n = this; n; n = n.parentElement) if (n.isLine) return n;
      return null;
    },
    addEventListener(type, listener) { handlers.set(type, listener); },
    removeEventListener(type, listener) { if (handlers.get(type) === listener) handlers.delete(type); },
    emit(type, event) { handlers.get(type)?.(event); }
  };
}
const table = (cells, ...rows) => ({cols:cells.length, headerBlock:{cells}, rows:rows.map(cells => ({cells}))});

async function fixture({prefix = ['下一段', '', '尾'], source = table(['列'], ['$x$']), otherWidget, widgetBreaks = 0, fonts} = {}) {
  const {row:Row} = await rendering;
  const row = Object.create(Row.prototype);
  row.region = {data:source};
  const loads = [], tasks = [], measures = [], queries = [], records = [];
  const dom = element(), sc = element(dom), content = element(sc), line = element(content), hit = element(line);
  line.isLine = true;
  dom.isConnected = true;
  Object.assign(sc, {clientWidth:800, clientHeight:700, scrollTop:0, scrollLeft:0});
  Object.assign(content, {offsetWidth:800, offsetHeight:700, width:800, height:700,
    getBoundingClientRect() { return {width:this.width, height:this.height}; }});
  const live = {anchorNode:hit, focusNode:hit, anchorOffset:1, focusOffset:1};
  const root = dom.ownerDocument = {activeElement:content, hit,
    getSelection:() => live, elementFromPoint() { return this.hit; },
    fonts:fonts || {load(font) { loads.push(font); return Promise.resolve([]); }}};
  const win = {now:100, performance:{now:() => win.now}, setTimeout:cb => tasks.push(cb),
    getComputedStyle:el => ({overflowY:el.overflowY})};
  const doc = Text.of(['标题', ...prefix, '| a |', '后文']);
  const firstEnd = doc.line(1).to, beforeTable = doc.line(1 + prefix.length).to;
  const state = {doc, facet:() => 300, selection:{ranges:[{}], main:{empty:true, anchor:1, head:1}}};
  const s = {state, viewport:{from:0, to:firstEnd}, viewportLines:[{top:0,bottom:750}],
    pixelViewport:{top:0,bottom:700}, editorWidth:800, editorHeight:700, scaleX:1, scaleY:1,
    scrollParent:sc, lineGaps:[], inView:true, heightOracle:{},
    heightMap:{lineAt(at, type) {
      assert.equal(type, 0);
      queries.push(at);
      const sourceLine = doc.lineAt(at);
      const widget = sourceLine.number === prefix.length + 2 ? (otherWidget || row) : null;
      if (widget) return {from:sourceLine.from, to:sourceLine.to, type:2, widget};
      return new BlockInfo(sourceLine.from, sourceLine.length, 0, 20, widgetBreaks);
    }},
    viewportIsAppropriate:() => true, getViewport:() => ({from:0,to:doc.length})};
  let pendingFlushes = 0;
  const observer = {delayedFlush:-1, resizeTimeout:-1, selectionRange:new DOMSelectionState(),
    pendingRecords:() => records, flushSoon() { pendingFlushes++; }};
  observer.selectionRange.set(live.anchorNode,1,live.focusNode,1);
  const v = {dom, scrollDOM:sc, contentDOM:content, root, win, state, viewState:s, observer, inputState:{},
    updateState:0, measureScheduled:-1, measureRequests:[],
    measure(flush) { measures.push(flush); chooseViewport.call(s,v,0,0); }};
  const wheel = observer.coveredWheel = new Wheel(v);
  function event(extra = {}) {
    const e = {type:'wheel', isTrusted:true, eventPhase:1, target:hit, clientX:100,clientY:100,
      defaultPrevented:false, deltaMode:0, deltaX:0, deltaY:180, timeStamp:100, ...extra};
    sc.emit('wheel', e);
    e.eventPhase = 3;
    dom.emit('wheel', e);
    e.eventPhase = 0;
    return e;
  }
  function drain() { while (tasks.length) tasks.shift()(); }
  return {v,s,wheel,observer,win,sc,dom,line,content,hit,root,live,row,records,event,drain,
    loads,tasks,measures,queries,firstEnd,beforeTable,pendingFlushes:() => pendingFlushes};
}

test('opening, clicking and idle keep the native viewport; a trusted downward wheel adds only the plain prefix', async () => {
  const f = await fixture(), state = f.v.state, native = {...f.live};
  chooseViewport.call(f.s,f.v,0,0);
  f.sc.emit('pointerdown', {isTrusted:true});
  f.drain();
  assert.deepEqual([f.tasks.length,f.queries.length,f.measures.length,f.loads.length], [0,0,0,0]);
  assert.equal(f.s.viewport.to,f.firstEnd);
  f.event();
  assert.equal(f.tasks.length,1);
  assert.equal(f.measures.length + f.loads.length,0);
  f.drain();
  assert.deepEqual(f.measures,[false]);
  assert.equal(f.s.viewport.to,f.beforeTable);
  assert.deepEqual(f.loads,['16px KaTeX_Main','italic 16px KaTeX_Math']);
  assert.equal(f.v.state,state);
  assert.equal(f.v.state.selection.main.head,1);
  assert.deepEqual(f.live,native);
  assert.equal(f.sc.scrollTop,0);
  assert.equal(f.wheel.textEdge,null);
});

test('modifier, synthetic, sideways, upward and already canceled wheels schedule no preparation', async () => {
  for (const changes of [{ctrlKey:true},{shiftKey:true},{metaKey:true},{altKey:true},{buttons:1},
    {deltaX:120},{deltaY:-180},{deltaMode:1},{isTrusted:false},{defaultPrevented:true}]) {
    const f = await fixture();
    f.event(changes);
    assert.equal(f.tasks.length,0,JSON.stringify(changes));
    assert.equal(f.queries.length + f.loads.length + f.measures.length,0);
  }
});

test('late cancellation, stale layout, native input and a changed scroll owner keep the old viewport', async () => {
  const cases = {
    veto:(f,e) => {e.defaultPrevented = true;}, pointer:f => f.sc.emit('pointerdown',{}),
    reverse:f => f.event({deltaY:-180}), undispatched:(f,e) => {e.eventPhase = 3;},
    composition:f => {f.v.compositionStarted = true;}, range:f => {f.v.state.selection.main.empty = false;},
    multiple:f => {f.v.state.selection.ranges.push({});}, nativeCaret:f => {f.live.focusOffset = 2;},
    selectionEvent:f => {f.observer.selectionChanged = true;}, delayedInput:f => {f.observer.delayedFlush = 1;},
    inputMethod:f => {f.observer.delayedAndroidKey = {};}, drag:f => {f.v.inputState.draggedContent = {};},
    document:f => {f.v.state = {...f.v.state, doc:Text.of(['新内容'])};}, window:f => {f.v.win = {...f.win};},
    detached:f => {f.line.parentNode = null;}, scroll:f => {f.sc.scrollTop = 180;},
    scale:f => {f.s.scaleY = 1.25;}, cssScale:f => {f.content.width *= 1.25;},
    viewport:f => {f.s.viewport = {...f.s.viewport};}, covered:f => {f.s.viewportLines[0].bottom += 600;},
    width:f => {f.sc.clientWidth--;}, late:f => {f.win.now += 500;}, busy:f => {f.v.updateState = 2;},
    overlay:f => {f.root.hit = element(f.dom);}, shadow:f => {f.hit.shadowRoot = {};},
    nestedScroller:f => {f.hit.overflowY = 'auto';}, nestedEditable:f => {f.hit.editable = 'true';},
    nestedPlaintext:f => {f.hit.editable = 'plaintext-only';}, protectedWidget:f => {f.hit.editable = 'false';},
    focus:f => {f.root.activeElement = f.hit;}, destroy:f => f.wheel.destroy()
  };
  for (const [name, intercept] of Object.entries(cases)) {
    const f = await fixture(), e = f.event();
    assert.equal(f.tasks.length,1,name);
    intercept(f,e);
    f.drain();
    assert.equal(f.measures.length + f.loads.length,0,name);
    assert.equal(f.s.viewport.to,f.firstEnd,name);
  }
});

test('uncommitted DOM input keeps its original flush and no scroll measure changes selection', async () => {
  const f = await fixture();
  f.event();
  f.records.push({type:'characterData'});
  f.drain();
  assert.equal(f.pendingFlushes(),1);
  assert.equal(f.records.length,1);
  assert.equal(f.measures.length + f.loads.length,0);
  assert.equal(f.s.viewport.to,f.firstEnd);
  assert.equal(f.live.focusOffset,1);
});

test('a directly adjacent math table may request fonts without a measure; blockers stop at bounded work', async () => {
  const f = await fixture({prefix:[]});
  f.event(); f.drain();
  assert.equal(f.measures.length,0);
  assert.equal(f.loads.length,2);
  for (const options of [{prefix:['a','b','c','d']},{prefix:['x'.repeat(129)]},{prefix:['$x$']},
    {prefix:['a','`code`']},{prefix:['<br>']},{prefix:['a_b']},{widgetBreaks:1},{otherWidget:{kind:'image'}}]) {
    const g = await fixture(options);
    g.event(); g.drain();
    assert.equal(g.measures.length + g.loads.length,0,JSON.stringify(options));
    assert(g.queries.length <= 4);
  }
  const plain = await fixture({source:table(['列'], ['普通文字'])});
  plain.event(); plain.drain();
  assert.deepEqual(plain.measures,[false]);
  assert.equal(plain.loads.length,0);
  const required = await fixture();
  required.s.viewportIsAppropriate = () => false;
  required.event(); required.drain();
  assert.equal(required.s.viewport.to,required.v.state.doc.length,'native geometry takes priority when the old viewport does not fit');
});

test('each document owns its font requests, failures retry on the next actual demand', async () => {
  const shared = table(['列'], ['$1$','$x+\\mathbb{R}+\\mathcal{F}$']);
  const a = await fixture({prefix:[],source:shared}), b = await fixture({prefix:[],source:shared});
  for (const f of [a,b]) {
    f.event(); f.drain(); f.event(); f.drain();
    assert.deepEqual([...f.loads].sort(),['16px KaTeX_AMS','16px KaTeX_Caligraphic','16px KaTeX_Main','italic 16px KaTeX_Math']);
  }
  const tries = [];
  const f = await fixture({prefix:[],source:table(['列'], ['$1$']), fonts:{load(font) {
    tries.push(font); return tries.length === 1 ? Promise.reject(new Error('unavailable')) : Promise.resolve([]);
  }}});
  f.event(); f.drain(); await Promise.resolve();
  assert.deepEqual(tries,['16px KaTeX_Main']);
  f.event(); f.drain(); f.event(); f.drain();
  assert.deepEqual(tries,['16px KaTeX_Main','16px KaTeX_Main']);
});

test('table font demand follows actual inline rendering and stays bounded on a long table', async () => {
  const {renderInline,mappedCellSource} = await rendering;
  for (const cell of ['`$x$`','\\$x\\$','$a<br>b$','![formula $x$](a.png)','plain']) {
    let renderedMath = 0;
    renderInline(mappedCellSource(cell).text, {math() {renderedMath++;return ''; }});
    assert.equal(renderedMath,0,cell);
    const f = await fixture({prefix:[],source:table(['列'],[cell])});
    f.event(); f.drain();
    assert.deepEqual(f.loads,[],cell);
  }
  const rows = Array.from({length:65}, () => ['plain','plain']);
  rows[64][1] = '$x$';
  const f = await fixture({prefix:[],source:table(['a','b'],...rows)});
  f.event(); f.drain();
  assert.equal(f.loads.length,0);
});

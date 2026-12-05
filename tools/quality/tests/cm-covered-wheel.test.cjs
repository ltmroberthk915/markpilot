'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const generated = require('../../vendor/build-codemirror-view.cjs').generate().text;

function slice(start, end) {
  const at = generated.indexOf(start);
  const stop = generated.indexOf(end, at);
  assert(at >= 0 && stop > at);
  return generated.slice(at, stop);
}

const {Wheel, Observer} = vm.runInNewContext(
  slice('class CoveredWheelScroll {', 'class DOMObserver {') +
  'class Observer {\n' +
  slice('    onScrollChanged(e) {', '    onResize() {') +
  slice('    flush(readSelection = true, scheduleEmpty', '    readMutation(rec) {') +
  '}\n({Wheel: CoveredWheelScroll, Observer})', {viewportMargin: {}, QueryType: {ByHeight: 1}}
);

function fixture(onScroll = () => {}) {
  const frames = new Map();
  const listeners = new Map();
  const actions = [];
  let tick = 0;
  const win = {
    performance: {now: () => 100},
    requestAnimationFrame(callback) { frames.set(++tick, callback); return tick; },
    cancelAnimationFrame(id) { frames.delete(id); }
  };
  const scroller = {
    scrollTop: 500, scrollLeft: 0, clientWidth: 800, clientHeight: 700,
    contains: () => false,
    getBoundingClientRect: () => ({top: 0, bottom: 700}),
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); }
  };
  const model = {
    viewport: {from: 100, to: 4000}, viewportLines: [{top: 200, bottom: 1500}],
    pixelViewport: {top: 500, bottom: 1200}, scaleY: 1, scrollOffset: 500,
    editorWidth: 800, editorHeight: 700, scrollParent: scroller, inView: true, lineGaps: []
  };
  const observer = new Observer();
  const view = {
    win, scrollDOM: scroller, root: {}, dom: {isConnected: true}, observer, viewState: model,
    state: {facet: () => 300, doc: {length: 10000}, selection: {main: {empty:true}, ranges:[{}]}},
    inputState: {runHandlers() { actions.push('scroll'); onScroll(view); }},
    measureRequests: [], measureScheduled: -1, updateState: 0,
    requestMeasure(request) {
      if (request && !this.measureRequests.includes(request)) this.measureRequests.push(request);
      if (this.measureScheduled < 0) this.measureScheduled = win.requestAnimationFrame(() => this.measure());
    },
    measure() {
      win.cancelAnimationFrame(this.measureScheduled);
      this.measureScheduled = -1;
      this.measureRequests.length = 0;
      actions.push('measure');
    }
  };
  const gap = {isConnected: true, getBoundingClientRect: () => ({height: 500, top: 1000, bottom: 1500})};
  Object.assign(observer, {view, intersecting:true, resizeTimeout:-1, gapIntersection:{}, gaps:[gap],
    delayedFlush:-1, readChange:() => null, readSelectionRange() {}});
  observer.coveredWheel = new Wheel(view);
  function scroll(delta, modifiers = {}) {
    listeners.get('wheel')({isTrusted:true, type:'wheel', deltaY:delta, deltaX:0, ...modifiers});
    scroller.scrollTop += delta;
    observer.onScroll({isTrusted:true, type:'scroll', target:scroller});
  }
  function frame() {
    for (const [id, callback] of [...frames]) if (frames.delete(id)) callback();
  }
  return {scroll, frame, actions, gap, view, model, observer, listeners, frames};
}

test('wheel presents mounted content before overscan and keeps pending EditContext measurement', () => {
  const f = fixture();
  const request = {};
  f.observer.editContext = {measureReq: request};
  f.scroll(180);
  assert.deepEqual(f.actions, ['scroll']);
  f.frame();
  assert.deepEqual(f.actions, ['scroll']);
  assert.equal(f.view.measureRequests[0], request);
  f.frame();
  assert.deepEqual(f.actions, ['scroll', 'measure']);
  assert.equal(f.observer.coveredWheel.takeBias(0), 192);
});

test('fast motion, real gaps, input and scroll handler changes keep synchronous geometry', () => {
  const cases = [
    f => f.scroll(600),
    f => { f.gap.getBoundingClientRect = () => ({height: 10, top: 690, bottom: 700}); f.scroll(180); },
    f => { f.model.lineGaps = [{}]; f.scroll(180); },
    f => { f.model.scrollTarget = {}; f.scroll(180); },
    f => { f.view.compositionStarted = true; f.scroll(180); },
    f => { f.view.inputState.mouseSelection = {}; f.scroll(180); },
    f => f.scroll(180, {ctrlKey:true}),
    f => { f.view.requestMeasure({}); f.scroll(180); }
  ];
  for (const run of cases) {
    const f = fixture(); run(f);
    assert.deepEqual(f.actions, ['scroll', 'measure']);
    assert.equal(f.frames.size, 0);
  }
  const changed = fixture(v => { v.state = {...v.state}; });
  changed.scroll(180);
  assert.deepEqual(changed.actions, ['scroll', 'measure']);
});

test('reverse buffering keeps only previously mounted tiles and teardown cancels owned work', () => {
  const f = fixture();
  f.model.lineBlockAtHeight = () => { throw Error('viewportLines still describe the previous height map'); };
  f.model.scaler = { fromDOM: y => y / 2 };
  f.model.heightMap = { lineAt(height, type) {
    assert.equal(type, 1);
    return height < 250 ? {from: 180} : {to: 3500};
  }};
  assert.equal(Wheel.retain(f.model, {from: 300, to: 4500}, 180).from, 180);
  assert.equal(Wheel.retain(f.model, {from: 0, to: 3000}, -180).to, 3500);
  f.model.viewport = {from: 230, to: 3200};
  assert.equal(Wheel.retain(f.model, {from: 300, to: 4500}, 180).from, 230);
  assert.equal(Wheel.retain(f.model, {from: 0, to: 3000}, -180).to, 3200);
  f.scroll(180);
  f.observer.coveredWheel.destroy();
  f.frame();
  assert.deepEqual(f.actions, ['scroll']);
  assert.equal(f.listeners.size, 0);
});

test('a burst only suppresses an estimated scroll correction when separate visible glyphs stayed fixed', () => {
  const f = fixture(), v = f.view, wheel = f.observer.coveredWheel;
  const glyphs = Array.from({length:4}, (_, i) => ({nodeType:3, length:3, i, top:35 + i * 140}));
  const rect = node => ({top:node.top, bottom:node.top + 14, left:90, right:98, width:8, height:14});
  const doc = {
    caretRangeFromPoint(x, y) { return {startContainer:glyphs[Math.min(3,Math.floor(y / 175))], startOffset:1}; },
    elementFromPoint() { return {contains: () => true}; },
    createRange() {
      return {setStart(node, at) { this.startContainer = node; this.startOffset = at; },
        setEnd(node, at) { this.endContainer = node; this.endOffset = at; },
        getBoundingClientRect() { return rect(this.startContainer); }};
    }
  };
  v.dom.ownerDocument = v.root = doc;
  v.contentDOM = {contains: node => glyphs.includes(node) && !node.detached};
  v.scrollDOM.getBoundingClientRect = () => ({top:0, bottom:700, left:0, right:800, width:800, height:700});
  const event = timeStamp => ({isTrusted:true, type:'wheel', timeStamp, deltaY:180, deltaX:0});
  f.listeners.get('wheel')(event(10));
  assert.equal(wheel.visibleAnchor(), null);
  f.listeners.get('wheel')(event(34));
  const anchor = wheel.visibleAnchor();
  assert(anchor && wheel.anchorStayed(anchor));
  glyphs[1].top += 25;
  assert.equal(wheel.anchorStayed(anchor), false);
  glyphs[1].top -= 25;
  v.scrollDOM.scrollTop++;
  assert.equal(wheel.anchorStayed(anchor), false);
  v.scrollDOM.scrollTop--;
  for (const n of glyphs.slice(1)) n.detached = true;
  assert.equal(wheel.anchorStayed(anchor), false);
  for (const n of glyphs) n.detached = false;
  v.viewState.scrollTarget = {};
  assert.equal(wheel.anchorStayed(anchor), false);
  v.viewState.scrollTarget = null;
  f.listeners.get('pointerdown')({});
  assert.equal(wheel.visibleAnchor(), null);
  assert.equal(wheel.anchorStayed(anchor), false);
});

test('a delayed wheel can verify glyphs after measured travel in the same document and direction', () => {
  const f = fixture(), view = f.view, wheel = f.observer.coveredWheel;
  view.dom.ownerDocument = view.root = {caretRangeFromPoint() {}};
  const send = (timeStamp, deltaY = 180, extra = {}) => f.listeners.get('wheel')({
    isTrusted:true, type:'wheel', timeStamp, deltaY, deltaX:0, ...extra
  });
  send(100);
  assert.equal(wheel.prepareAnchor(), null);
  send(313);
  assert.equal(wheel.prepareAnchor(), null);
  view.scrollDOM.scrollTop += 180;
  send(527);
  assert.ok(wheel.prepareAnchor());
  view.scrollDOM.scrollTop += 180;
  send(738, -180);
  assert.equal(wheel.prepareAnchor(), null);
  f.listeners.get('pointerdown')({});
  view.scrollDOM.scrollTop -= 180;
  send(954, -180);
  assert.equal(wheel.prepareAnchor(), null);
  send(1200, -180, {ctrlKey:true});
  view.scrollDOM.scrollTop -= 180;
  send(1410, -180);
  assert.equal(wheel.prepareAnchor(), null);
});


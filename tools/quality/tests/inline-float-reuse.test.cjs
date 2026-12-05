'use strict';

// Executes the editor's widget and placement code with a deterministic CM measure queue.
// Browser hit testing and native composition are covered by desktop acceptance.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const repo = path.resolve(__dirname, '../../..');
const engine = path.join(repo, 'dsh-markpilot/src-cm6');
const { WidgetType } = require(path.join(repo, 'dsh-markpilot/node_modules/@codemirror/view'));
const { createRenderLifecycle } = require(path.join(engine, 'render-lifecycle.js'));
const { horizontalFrame, localPoint } = require(path.join(engine, 'floating-layout.js'));
const { bindContainer } = require(path.join(engine, 'container-presentation.js'));
const { mathSourcePosition } = require(path.join(engine, 'math-source-map.js'));
const main = fs.readFileSync(path.join(engine, 'main.js'), 'utf8');

function sourceBetween(first, next) {
  const from = main.indexOf(first);
  const end = main.indexOf(next, from + first.length);
  assert.ok(from >= 0 && end > from, 'editor fixture could not find ' + first);
  return main.slice(from, end);
}

const widgetSource = [
  sourceBetween('class InlineFloatWidget extends WidgetType', '// CM owns pointer tracking'),
  sourceBetween('const floatMeasureKey = {};', 'function applyFloatPreference()'),
  sourceBetween('function registerFloat(', '/* ══ 行中段'),
  'globalThis.floats = { Widget: InlineFloatWidget, entries: floatRegistry };',
].join('\n');

function frameClock() {
  const callbacks = new Map();
  let serial = 0;
  return {
    requestAnimationFrame(fn) { callbacks.set(++serial, fn); return serial; },
    cancelAnimationFrame(id) { callbacks.delete(id); },
    tick() {
      for (const [id, fn] of [...callbacks]) {
        if (callbacks.delete(id)) fn();
      }
    },
    get pending() { return callbacks.size; },
  };
}

function rect(left, top, width, height) {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

function createHost(layout) {
  return {
    clientLeft: 0, clientTop: 0, scrollLeft: 0, scrollTop: 0,
    get clientWidth() { return layout.width; },
    getBoundingClientRect() { return rect(0, 0, layout.width, 500); },
  };
}

function createBox(layout, document) {
  const listeners = new Map();
  const classes = new Set();
  return {
    dataset: {}, style: {}, scrollLeft: 0, isConnected: true, ownerDocument: document,
    classList: {
      contains(name) { return classes.has(name); },
      toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
    },
    get innerHTML() { return this.markup || ''; },
    set innerHTML(value) { this.markup = value; this.raw = null; },
    get textContent() { return this.raw; },
    set textContent(value) { this.raw = value; this.markup = ''; },
    get offsetParent() { return layout.parent; },
    closest() { return layout.line; },
    contains(node) { return node === this; },
    get scrollWidth() { return Math.min(240, 18 + this.innerHTML.length * 3); },
    get clientWidth() { return this.scrollWidth; },
    get scrollHeight() { return layout.height; },
    get clientHeight() { return layout.height; },
    get offsetHeight() { return layout.height; },
    getBoundingClientRect() { return rect(0, 0, this.scrollWidth, layout.height); },
    addEventListener(name, fn) { listeners.set(name, fn); },
    clickGlyph() {
      listeners.get('mousedown')({
        button: 0, detail: 2, preventDefault() {}, stopPropagation() {},
      });
    },
  };
}

function fixture() {
  const clock = frameClock();
  const layout = { width: 400, zoom: 1, anchorTop: 88, height: 25 };
  layout.parent = createHost(layout);
  layout.line = createHost(layout);
  const document = {
    activeElement: null, defaultView: clock,
    createElement() { return createBox(layout, document); },
  };
  const indexField = Symbol('index');
  const index = { epoch: 1, byId: new Map() };
  const session = { presentation: new Map() };
  const state = {
    doc: {}, selection: { main: { anchor: 31 } },
    field(key) { return key === indexField ? index : session; },
  };
  const reads = new Map();
  let measureQueued = false;
  const view = {
    state, dom: { ownerDocument: document, contains: node => !!node?.isConnected },
    scrollDOM: createHost(layout), contentDOM: createHost(layout),
    composing: false, compositionStarted: false, scrollTargetTop: null,
    coordsAtPos(pos) { return rect(pos, layout.anchorTop, 1, 12); },
    requestMeasure(record) {
      if (record) reads.set(record.key, record);
      if (measureQueued) return;
      measureQueued = true;
      clock.requestAnimationFrame(() => {
        measureQueued = false;
        const work = [...reads.values()];
        reads.clear();
        const results = work.map(item => item.read(view));
        work.forEach((item, i) => item.write(results[i], view));
        // CM applies an input transaction's scroll target after measure writes.
        if (view.scrollTargetTop !== null) {
          layout.anchorTop = view.scrollTargetTop;
          view.scrollTargetTop = null;
        }
      });
    },
  };
  const lifecycle = createRenderLifecycle(indexField);
  const plugin = lifecycle.extension.create(view);
  const clicks = [];
  const context = {
    WidgetType, rendererLifecycle: lifecycle, regionIndexField: indexField, regionSessionField: Symbol('session'),
    window: clock, document, innerHeight: 500,
    requestAnimationFrame: fn => clock.requestAnimationFrame(fn),
    cancelAnimationFrame: id => clock.cancelAnimationFrame(id),
    mpPref: () => false,
    renderMathHTML: tex => tex.startsWith('invalid') ? null : '<math>' + tex + '</math>',
    bindContainer, floatScrollbarHit: () => false, floatingPointerStarts: new WeakMap(),
    mathGlyphOffset: (_box, _event, tex) => tex.length, mathSourcePosition,
    setMathPointerSelection: (_view, pos) => clicks.push(pos),
    getComputedStyle: () => ({ fontSize: '14px' }), mpZoomOf: () => layout.zoom,
    horizontalFrame, localPoint,
  };
  vm.runInNewContext(widgetSource, context);
  const { Widget, entries } = context.floats;
  let box, widget;

  function edit(tex, { id = '1:1', from = 30, epoch = index.epoch, contextVersion = 0, display = false } = {}) {
    const oldBox = box;
    const previous = widget;
    const to = from + tex.length + 2, texFrom = from + 1;
    const region = {
      id, kind: 'math', from, to, revision: (previous?.region.revision ?? -1) + 1,
      context: { key: 'quote-' + contextVersion }, contextVersion, data: { tex, texFrom, display },
    };
    index.epoch = epoch;
    index.byId.clear();
    index.byId.set(id, region);
    session.presentation.clear();
    session.presentation.set(id, { preview: true });
    state.doc = {};
    plugin.update({ state });
    widget = new Widget(tex, display, from, to, texFrom, region);
    // CM first tries to reuse a tile of the same class, then mounts a replacement.
    const reused = !!(box && widget.updateDOM(box, view, previous));
    if (!reused) {
      if (box) {
        previous.destroy(box);
        box.isConnected = false;
      }
      box = widget.toDOM(view);
    }
    return { reused, oldBox, previous };
  }

  function settle() {
    for (let i = 0; i < 10 && clock.pending; i++) clock.tick();
    assert.equal(clock.pending, 0, 'placement did not settle');
  }

  function framesToVisibility() {
    for (let n = 1; n <= 6; n++) {
      clock.tick();
      if (box.style.visibility === 'visible') return n;
    }
    assert.fail('preview stayed hidden');
  }

  return {
    layout, view, index, reads, clicks, edit, settle, framesToVisibility,
    frame: () => clock.tick(), get box() { return box; },
    entry: () => entries.get(view).get(box),
    mountCount: () => lifecycle.inspect(view).mounts,
  };
}

test('editing a settled formula reuses the shell and locates the new glyphs after caret scrolling', () => {
  const editor = fixture();
  editor.edit('t');
  assert.equal(editor.framesToVisibility(), 3);
  const settledLeft = editor.box.style.left;
  assert.ok(parseFloat(settledLeft) > 0);
  const oldLease = editor.entry().lease;
  const { reused, oldBox, previous } = editor.edit('tx');
  assert.equal(reused, true);
  assert.equal(editor.box, oldBox);
  assert.equal(editor.box.style.left, '', 'remeasure from the safe CSS origin');
  assert.equal(editor.box.innerHTML, '<math>tx</math>');
  assert.equal(editor.box.dataset.mpTo, '34');
  assert.equal(oldLease.valid(), false);
  assert.equal(editor.entry().lease.valid(), true);
  editor.view.scrollTargetTop = 144;
  editor.box.scrollLeft = 23;
  editor.layout.height = 55;
  assert.equal(editor.framesToVisibility(), 2);
  assert.equal(editor.box.style.top, '162px');
  assert.equal(editor.box.style.left, settledLeft, 'restore the measured source anchor');
  assert.equal(editor.box.style.height, '55px');
  assert.equal(editor.box.scrollLeft, 0);
  editor.box.clickGlyph();
  assert.deepEqual(editor.clicks, [33]);
  previous.destroy(editor.box);
  assert.equal(editor.entry().lease.valid(), true);
  assert.equal(editor.mountCount(), 1);
});

test('width, line, containing block, zoom and changed CSS width use full placement', () => {
  const variations = [
    e => { e.layout.width = 300; },
    e => { e.layout.line = createHost(e.layout); },
    e => { e.layout.parent = createHost(e.layout); },
    e => { e.layout.zoom = 1.25; },
    e => { e.box.style.maxWidth = '8px'; },
  ];
  for (const vary of variations) {
    const sameRegion = fixture(), newRegion = fixture();
    for (const editor of [sameRegion, newRegion]) {
      editor.edit('t');
      editor.settle();
      const { reused } = editor.edit('tx', { id: editor === sameRegion ? '1:1' : '1:2' });
      assert.equal(reused, editor === sameRegion);
      vary(editor);
      assert.equal(editor.framesToVisibility(), 3);
    }
    for (const name of ['maxWidth', 'height', 'left', 'top']) {
      assert.equal(sameRegion.box.style[name], newRegion.box.style[name], name);
    }
  }
});

test('a width change between measure passes uses the latest size before revealing the preview', () => {
  const editor = fixture();
  editor.edit('t');
  editor.settle();
  editor.edit('tx');
  editor.frame();
  editor.layout.width = 216;
  editor.frame();
  assert.equal(editor.box.style.visibility, 'hidden');
  assert.equal(editor.box.style.maxWidth, '204px');
  editor.settle();
  assert.equal(editor.box.style.visibility, 'visible');
  assert.equal(editor.box.style.maxWidth, '204px');
});

test('a stale layout result and a detached glyph cannot publish after rapid typing or undo', () => {
  const editor = fixture();
  editor.edit('t');
  editor.frame();
  editor.frame();
  const measure = [...editor.reads.values()][0];
  const snapshot = measure.read(editor.view);
  assert.equal(snapshot.rows.length, 1);
  editor.settle();
  const oldLease = editor.entry().lease;
  assert.equal(editor.edit('tx').reused, true);
  const detached = editor.box;
  measure.write({ ...snapshot, doc: editor.view.state.doc }, editor.view);
  assert.equal(editor.box.style.visibility, 'hidden');
  assert.equal(editor.edit('txx').reused, false);
  measure.write(snapshot, editor.view);
  editor.settle();
  assert.equal(oldLease.valid(), false);
  assert.equal(detached.isConnected, false);
  detached.clickGlyph();
  assert.deepEqual(editor.clicks, []);
  assert.equal(editor.edit('tx').reused, true);
  editor.settle();
  editor.box.clickGlyph();
  assert.equal(editor.box.innerHTML, '<math>tx</math>');
  assert.equal(editor.box.dataset.mpTo, '34');
  assert.equal(editor.mountCount(), 1);
  assert.deepEqual(editor.clicks, [33]);
});

test('the current raw TeX fallback and a subsequent successful render both use the correct shell', () => {
  const editor = fixture();
  editor.edit('t');
  editor.settle();
  assert.equal(editor.edit('invalid{').reused, true);
  assert.equal(editor.box.innerHTML, '');
  assert.equal(editor.box.textContent, 'invalid{');
  editor.settle();
  assert.equal(editor.edit('t').reused, true);
  assert.equal(editor.box.innerHTML, '<math>t</math>');
  editor.settle();
  assert.equal(editor.box.style.visibility, 'visible');
});

test('composition, context changes, epoch changes, moved source and a focused preview remount safely', () => {
  const changes = [
    editor => { editor.view.composing = true; return {}; },
    editor => { editor.view.compositionStarted = true; return {}; },
    () => ({ contextVersion: 1 }), () => ({ epoch: 2 }), () => ({ id: '1:3' }),
    () => ({ from: 43 }), () => ({ display: true }),
    editor => { editor.view.dom.ownerDocument.activeElement = editor.box; return {}; },
  ];
  for (const prepare of changes) {
    const editor = fixture();
    editor.edit('t');
    editor.settle();
    const options = prepare(editor);
    assert.equal(editor.edit('tx', options).reused, false);
    editor.settle();
    editor.view.dom.ownerDocument.activeElement = null;
    editor.view.composing = false;
    editor.view.compositionStarted = false;
    assert.equal(editor.edit('txx', options).reused, !options.display);
    assert.equal(editor.box.innerHTML, '<math>txx</math>');
    assert.equal(editor.mountCount(), 1);
  }
});

test('placement resets a retained horizontal read position only when the preview was scrolled', () => {
  const editor = fixture();
  editor.edit('t');
  editor.settle();
  let offset = 0, resets = 0;
  Object.defineProperty(editor.box, 'scrollLeft', {
    get() { return offset; },
    set(value) { offset = value; resets++; },
  });
  editor.edit('tx');
  editor.settle();
  assert.equal(resets, 0);
  offset = 23;
  editor.edit('txx');
  editor.settle();
  assert.equal(offset, 0);
  assert.equal(resets, 1);
});

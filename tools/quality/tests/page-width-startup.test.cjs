'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '../../../dsh-markpilot/src-cm6/main.js');
const main = fs.readFileSync(sourcePath, 'utf8').replace(/\r\n/g, '\n');
function section(from, to) {
  const first = main.indexOf(from), last = main.indexOf(to, first + from.length);
  assert(first >= 0 && last > first, from);
  return main.slice(first, last);
}
const preferences = section('const MP_PREFS = [', 'function installZoomWrap()');
const boot = section('function boot(content) {', '\nwindow.handler');
const widthKey = '--mp-page-width';

function fixture(settings = {}, existing = '', {round = false, gutter = 0} = {}) {
  const stored = new Map(Object.entries(settings).map(([name, value]) => ['mp-pref-' + name, String(value)]));
  const styles = new Map([[widthKey, existing]]), anchors = [], restored = [], prefReads = [];
  let frame, availableWidth, readingLayout = false;
  const root = {
    style: {getPropertyValue: name => styles.get(name) || '', setProperty: (name, val) => styles.set(name, val)},
    dataset: {mpReading: '1'},
    get clientWidth() { assert(readingLayout, 'clientWidth read before the calibration frame'); return availableWidth; },
  };
  // Stop the real boot entry where mounting continues into the status bar / CodeMirror.
  const nextSubsystem = new Error('mount continued');
  const win = {get innerWidth() { assert(readingLayout, 'innerWidth read before calibration'); return availableWidth + gutter; }};
  const api = vm.runInNewContext(preferences + '\n' + boot + '\n({boot, applyEnginePrefs, schedulePageWidth, geometry: () => mathGeometryVersion})', {
    CSS: {supports: (name, value) => round && name === 'width' && value === 'round(nearest, 2px, 1px)'},
    window: win, document: {documentElement: root, body: root, querySelector(sel) {
      assert.equal(sel, '.mp-statusbar'); throw nextSubsystem;
    }},
    view: null, mathGeometryVersion: 0, installZoomWrap() {}, applyFloatPreference() {}, scheduleTableWidthRefresh() {},
    localStorage: {getItem(name) { prefReads.push(name); return stored.get(name) ?? null; },
      setItem: (name, value) => stored.set(name, value)},
    requestAnimationFrame(fn) { assert.equal(frame, undefined, 'one pending calibration'); frame = fn; return 1; },
    captureParagraphAnchor(reading) { anchors.push(reading); return 'paragraph'; },
    restoreReadingAnchor(anchor) { restored.push(anchor); },
  });
  return {
    boot() { assert.throws(() => api.boot('# Title'), err => err === nextSubsystem); },
    apply: api.applyEnginePrefs, resize: api.schedulePageWidth, geometry: api.geometry,
    prefs: win.mpPrefs, styles, anchors, restored, prefReads,
    frame(width) {
      assert.equal(typeof frame, 'function'); availableWidth = width; readingLayout = true;
      const run = frame; frame = undefined;
      try { run(); } finally { readingLayout = false; }
    },
  };
}

test('boot seeds the centred column before mounting and the layout frame retains its pixel calibration', () => {
  for (const [settings, ratio, viewport, finalPx] of [
    [{}, .74, 1180, 873],
    [{pageWidth:40, zoom:300}, 40 / 300, 1180, 157],
    [{pageWidth:100, zoom:50}, 2, 1180, 2360],
    [{pageWidth:40, zoom:300}, 40 / 300, 240, 43],
  ]) {
    const f = fixture(settings); f.boot();
    for (const name of ['mp-pref-pageWidth', 'mp-pref-zoom'])
      assert.equal(f.prefReads.filter(key => key === name).length, 1, 'reuse the preference snapshot');
    const seeded = f.styles.get(widthKey).match(/^max\(\s*([\d.]+)px\s*,\s*([\d.]+)vw\s*\)$/);
    assert(seeded, 'first editable layout needs a width before requestAnimationFrame');
    assert(Math.abs(Number(seeded[1]) - 320 * ratio) < .0001);
    assert(Math.abs(Number(seeded[2]) - 100 * ratio) < .0001);
    f.frame(viewport);
    assert.equal(f.styles.get(widthKey), finalPx + 'px');
    assert.deepEqual(f.anchors, []);
  }
});

test('the live window width survives the first calibration and later native resizes without a stale pixel frame', () => {
  const f = fixture({}, '', {round:true});
  f.boot();
  const responsive = 'round(nearest, max(236.8px, 74vw), 1px)';
  assert.equal(f.styles.get(widthKey), responsive);
  f.frame(1270);
  assert.equal(f.styles.get(widthKey), responsive);
  const before = f.geometry();
  f.resize(); f.frame(1180);
  assert.equal(f.styles.get(widthKey), responsive);
  assert.equal(f.geometry(), before+1);
  f.resize(); f.frame(1180);
  assert.equal(f.geometry(), before+1);
  f.prefs.set('pageWidth', 40); f.prefs.set('zoom', 50); f.frame(1180);
  assert.equal(f.styles.get(widthKey), 'round(nearest, max(256px, 80vw), 1px)');
  assert.deepEqual(f.anchors, [true]); assert.deepEqual(f.restored, ['paragraph']);
});

test('a root scrollbar uses the available client width even on a CSS-rounding engine', () => {
  const f = fixture({}, '', {round:true, gutter:15}); f.boot(); f.frame(1180);
  assert.equal(f.styles.get(widthKey), '873px');
});

test('an existing width, preference changes and the reading anchor keep the ordinary calibration path', () => {
  const f = fixture({}, '940px'); f.boot();
  assert.equal(f.styles.get(widthKey), '940px');
  f.frame(1180); assert.equal(f.styles.get(widthKey), '873px');
  f.prefs.set('pageWidth', 40); f.prefs.set('zoom', 300);
  assert.equal(f.styles.get(widthKey), '873px');
  f.frame(1180); assert.equal(f.styles.get(widthKey), '157px');
  assert.deepEqual(f.anchors, [true]); assert.deepEqual(f.restored, ['paragraph']);
  f.styles.delete(widthKey); f.apply();
  assert.equal(f.styles.has(widthKey), false, 'only the initial application may seed a width');
  f.frame(1180); assert.equal(f.styles.get(widthKey), '157px');
});

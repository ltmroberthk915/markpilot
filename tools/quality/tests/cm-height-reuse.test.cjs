'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '../../../dsh-markpilot');
const load = file => import(pathToFileURL(path.join(root, file)).href);

test('clean height branches are skipped and measured rows, edits and forced reflow match upstream', async () => {
  const [{ Text }, upstream, maintained] = await Promise.all([
    load('node_modules/@codemirror/state/dist/index.js'), load('node_modules/@codemirror/view/dist/index.js'),
    load('renderer/vendor/codemirror/view.js'),
  ]);
  const initial = Text.of(Array.from({ length: 180 }, (_, i) => 'row ' + i + ' ' + 'x'.repeat(i % 47)));
  function run(cm) {
    const { HeightMap, HeightOracle, MeasuredHeights, ChangedRange, clearHeightChangeFlag, getHeightChangeFlag } = cm.__test;
    const oracle = new HeightOracle(true);
    let doc = initial;
    function decorations() {
      const rows = [];
      for (let n = 2; n < doc.lines; n += 3) {
        const line = doc.line(n);
        rows.push(cm.Decoration.replace({ block: true }).range(line.from, line.to));
      }
      return [cm.Decoration.set(rows)];
    }
    let map = HeightMap.empty().applyChanges(decorations(), Text.empty, oracle.setDoc(doc), [new ChangedRange(0, 0, 0, doc.length)]);
    const states = [];
    function snapshot(node) {
      return [node.length, node.height, node.outdated, node.left ? snapshot(node.left) : null, node.right ? snapshot(node.right) : null];
    }
    function measure(from, heights, force = false) {
      const measured = new MeasuredHeights(doc.line(from).from, heights);
      clearHeightChangeFlag();
      map = map.updateHeight(oracle, 0, force, measured);
      states.push([snapshot(map), measured.index, getHeightChangeFlag()]);
    }
    for (const n of [1, 93, 2, 178, 75, 77, 76, 1]) measure(n, [12 + n, 30, 18]);
    const pos = doc.line(90).to - 1, before = doc;
    doc = doc.replace(pos, pos, Text.of(['new', 'text']));
    map = map.applyChanges(decorations(), before, oracle.setDoc(doc), [new ChangedRange(pos, pos, pos, pos + 8)]);
    measure(89, [-3, 17, 40, 15]);
    oracle.refresh('pre-wrap', 26, 8, 24, 15, []);
    measure(26, [35, 29], true);
    measure(doc.lines, [55]);
    const proto = Object.getPrototypeOf(map), original = proto.updateHeight;
    let calls = 0;
    try {
      proto.updateHeight = function (...args) { calls++; return original.apply(this, args); };
      map.updateHeight(oracle);
    } finally { proto.updateHeight = original; }
    return { states, calls };
  }
  const original = run(upstream), fast = run(maintained);
  assert.deepEqual(fast.states, original.states);
  assert(original.calls > 100);
  assert.equal(fast.calls, 1);
});

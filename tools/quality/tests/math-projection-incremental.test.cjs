'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const engine = path.resolve(__dirname, '../../../dsh-markpilot');
const load = name => import(pathToFileURL(path.join(engine, name)).href);

test('successive math edits retain distant decoration chunks and IME refresh removes an escaped edge widget', async () => {
  const [cm, view, regions, sessions] = await Promise.all([
    load('node_modules/@codemirror/state/dist/index.js'), load('node_modules/@codemirror/view/dist/index.js'),
    load('src-cm6/region-index.js'), load('src-cm6/region-session.js'),
  ]);
  const index = regions.createRegionIndex(state => Array.from(state.doc.toString().matchAll(/\$([a-z]+)\$/g), match => {
    const from = match.index, to = from + match[0].length, tex = match[1];
    return { kind: 'math', form: 'inline', from, to, content: tex, context: { key: '' },
      data: { from, to, tex, texFrom: from + 1, display: false } };
  }));
  const session = sessions.createRegionSession(index);
  class SourceWidget extends view.WidgetType {}
  const scope = { ...regions, StateEffect: cm.StateEffect, Decoration: view.Decoration,
    regionIndexField: index, regionSessionField: session, InlineMathSpace: SourceWidget,
    InlineFloatWidget: SourceWidget, mathWidget: () => new SourceWidget() };
  const main = fs.readFileSync(path.join(engine, 'src-cm6/main.js'), 'utf8');
  const start = main.indexOf('function buildInlineMath('), end = main.indexOf('const mathDecorations =', start);
  assert(start >= 0 && end > start);
  const { buildInlineMath, updateMathProjection, refreshMathAt } = new Function(...Object.keys(scope),
    main.slice(start, end) + ';return {buildInlineMath,updateMathProjection,refreshMathAt};')(...Object.values(scope));
  const projection = cm.StateField.define({
    create: state => buildInlineMath(state, state.field(index).regions.map(r => r.data)),
    update: (value, tr) => updateMathProjection(value, tr, false),
  });
  const doc = '$x$ '.repeat(1000), head = 4 * 500 + 2;
  let state = cm.EditorState.create({ doc, selection: { anchor: head }, extensions: [index, session, projection] });
  const id = regions.regionAt(state.field(index), head, 'math').id;
  const change = spec => { state = state.update(spec).state; return state.field(projection); };
  const first = change({ changes: { from: head, insert: 'x' }, selection: { anchor: head + 1 }, userEvent: 'input.type' });
  const second = change({ changes: { from: head + 1, insert: 'y' }, selection: { anchor: head + 2 }, userEvent: 'input.type' });
  // RangeSet's own comparator skips immutable chunks that survive an edit.
  assert(first.chunk.length >= 3);
  assert(second.chunk.filter(chunk => first.chunk.includes(chunk)).length >= 2);
  const endPos = state.field(index).byId.get(id).to;
  const composing = change({ changes: { from: endPos, insert: '你' }, selection: { anchor: endPos + 1 },
    userEvent: 'input.type.compose' });
  function owned(set) {
    const ranges = [];
    set.between(0, state.doc.length, (from, to, deco) => {
      if (deco.spec.mpRegion === id) ranges.push([from, to]);
    });
    return ranges;
  }
  assert(owned(composing).some(([from]) => from > endPos), 'the composition must exercise an escaped mapped preview');
  const refreshed = change({ effects: refreshMathAt.of(id) });
  const region = state.field(index).byId.get(id);
  assert.deepEqual(owned(refreshed), owned(buildInlineMath(state, [region.data])), 'refresh must match the full source projection');
  assert(owned(refreshed).every(([from, to]) => from >= region.from && to <= region.to));
});

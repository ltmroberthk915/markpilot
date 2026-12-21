'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const engine = path.resolve(__dirname, '../../../dsh-markpilot');
const load = relative => import(pathToFileURL(path.join(engine, relative)).href);

test('ordinary same-line edits preserve line objects and map line decorations at both boundaries', async () => {
  const {EditorState, Line} = await load('node_modules/@codemirror/state/dist/index.js');
  const {Decoration} = await load('node_modules/@codemirror/view/dist/index.js');
  const {editPlan} = await load('src-cm6/edit-plan.js');
  const source = fs.readFileSync(path.join(engine, 'src-cm6/main.js'), 'utf8');
  const extract = (from, to) => source.slice(source.indexOf(from), source.indexOf(to,source.indexOf(from)));
  const {mapLineStyles,buildLineClasses} = new Function('editPlan','Decoration','Line',
    extract('const mappedLineStyleEdits', 'const lineStylesField') +
    extract('function buildLineClasses(', 'const lineClassDecorations') +
    'return {mapLineStyles,buildLineClasses}')(editPlan,Decoration,Line);
  const state = EditorState.create({doc:'one\ntwo\nthree',extensions:[editPlan]});
  const lines = [1,2,3].map(n => state.doc.line(n));
  const styles = {headings:[], styled:lines.map(line => ({line,cls:'test'})),codeLines:[],hrs:[],fenceLines:[]};
  function ranges(set) {
    const out=[];
    for (let i=set.iter();i.value;i.next()) out.push([i.from,i.to,i.value.spec]);
    return out;
  }
  for (const changes of [{from:4,insert:'a'},{from:5,insert:'界'},{from:7,insert:'x'},
    {from:4,to:7,insert:'z'},{from:5,to:6,insert:'y'},[{from:4,insert:'n'},{from:6,to:7,insert:'bb'}]]) {
    const tr=state.update({changes});
    assert(tr.state.field(editPlan));
    const mapped=mapLineStyles(styles,tr);
    for (const {line} of mapped.styled) assert.deepEqual(line,tr.newDoc.line(line.number));
    assert.deepEqual(ranges(buildLineClasses(styles).map(tr.changes)), ranges(buildLineClasses(mapped)));
    assert.deepEqual(lines.map(line=>line.text),['one','two','three']);
  }
});

test('mapped heading, rule and fence decorations match a full rebuild across selections and edits', async () => {
  const { EditorState, EditorSelection, StateField, Line, Compartment } = await load('node_modules/@codemirror/state/dist/index.js');
  const { Decoration, EditorView } = await load('node_modules/@codemirror/view/dist/index.js');
  const { editPlan } = await load('src-cm6/edit-plan.js');
  const context = await load('src-cm6/markdown-context.js');
  const { frontMatterOf } = await load('src-cm6/frontmatter.js');
  const { hiddenFenceLines } = await load('src-cm6/region-index.js');
  const { isMarkdownFence } = await load('src-cm6/markdown-fence.js');
  const source = fs.readFileSync(path.join(engine, 'src-cm6/main.js'), 'utf8');
  function section(first, next) {
    const start = source.indexOf(first);
    const end = source.indexOf(next, start);
    assert(start >= 0 && end > start);
    return source.slice(start, end);
  }
  const inputs = { StateField, Line, Decoration, EditorView, editPlan, ...context, frontMatterOf, hiddenFenceLines, isMarkdownFence };
  const { lineStylesField, headingDecorations, buildHeadingDecorations } = new Function(...Object.keys(inputs),
    section('function scanLineStyles(', '/* ── 表数据层') +
    section('function buildHeadingDecorations(', 'function buildLineClasses(') +
    'return {lineStylesField,headingDecorations,buildHeadingDecorations}'
  )(...Object.values(inputs));
  const readOnly = new Compartment();
  const extensions = [editPlan, context.markdownContext, lineStylesField, headingDecorations,
    EditorState.allowMultipleSelections.of(true), readOnly.of(EditorState.readOnly.of(false))];
  let state = EditorState.create({ doc: '# title\nordinary $t$ text\n---\n~~~js\ncode\n~~~\n## after', extensions });
  function snapshot(set) {
    const items = [];
    for (let i = set.iter(); i.value; i.next()) items.push([i.from, i.to, i.value.spec]);
    return items;
  }
  function step(spec) {
    state = state.update(spec).state;
    // Rebuilding decorations alone still trusts the incrementally mapped prefixes.
    const fresh = EditorState.create({ doc: state.doc, extensions });
    assert.deepEqual(state.field(lineStylesField).headings, fresh.field(lineStylesField).headings);
    assert.deepEqual(snapshot(state.field(headingDecorations)), snapshot(buildHeadingDecorations(state)));
  }
  for (const n of [1, 2, 5, 7]) {
    const pos = state.doc.line(n).to - 1;
    step({ selection: { anchor: pos } });
    step({ changes: { from: pos, insert: '字' }, selection: { anchor: pos + 1 } });
    step({ changes: { from: pos, to: pos + 1 }, selection: { anchor: pos } });
  }
  step({ selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.range(state.doc.line(3).from, state.doc.line(5).to)]) });
  step({ changes: { from: state.doc.line(2).from, insert: 'x' } });
  step({ selection: { anchor: state.doc.line(7).to, head: state.doc.line(4).from } });
  step({ effects: readOnly.reconfigure(EditorState.readOnly.of(true)) });
  step({ effects: readOnly.reconfigure(EditorState.readOnly.of(false)) });
  step({ changes: { from: state.doc.line(3).from + 1, insert: 'x' } });
  step({ changes: { from: 0, to: 1 } });

  for (let level = 1; level <= 6; level++) {
    const prefix = '#'.repeat(level) + (level === 3 ? '\t' : ' ');
    const doc = '# before\n' + prefix + '\nplain\n## after';
    const start = doc.indexOf('\n') + 1, pos = start + prefix.length;
    state = EditorState.create({ doc, extensions, selection: { anchor: pos } });
    const edit = (from, to, insert) => step({ changes: { from, to, insert }, selection: { anchor: from + insert.length } });
    edit(pos, pos, 'k');
    edit(pos, pos + 1, 'kan');
    edit(pos, pos + 3, '看');
    step({ selection: { anchor: state.doc.line(3).from } });
    assert.deepEqual(snapshot(state.field(headingDecorations)).map(([a,b]) => state.sliceDoc(a,b)), ['# ', prefix, '## ']);
    edit(pos, pos, '先');
    edit(pos - 1, pos + 2, prefix.at(-1) + '标题');
    edit(pos, pos + 2, '');
    edit(pos, pos, '文');
    edit(pos + 1, pos + 1, '字');
    step({ selection: { anchor: 0 } });
  }
});

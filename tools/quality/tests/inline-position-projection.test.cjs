'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {createRequire} = require('node:module');
const engine = path.resolve(__dirname, '../../../dsh-markpilot');
const engineRequire = createRequire(path.join(engine, 'package.json'));
const sourceFile = path.join(engine, 'src-cm6/main.js');

const fields = [
  'editPlan', 'markdownContext', 'mathSpansField', 'mathDecorations', 'blockMathField',
  'headingDecorations', 'readingHeadingDecorations', 'lineStylesField', 'tableDataField', 'lineClassDecorations',
  'mermaidBlocksField', 'markdownFenceBlocksField', 'publicAnnotationsField', 'inlineMarksField',
  'regionIndexField', 'regionSessionField', 'inlineMarkDecorations', 'imgBaseField', 'imgPreviewField',
  'activeCellField', 'tableImeTailField', 'tableSelectionField', 'tablePointerFreezeField', 'tableSourceRangeField',
  'tableWidgetSource', 'tableDecorations',
];

// Compile the actual field graph without booting the desktop shell or mounting
// an editor. Skip unrelated top-level startup statements from the browser entry.
function loadStateFields() {
  const source = fs.readFileSync(sourceFile, 'utf8');
  const parsed = engineRequire('@lezer/javascript').parser.parse(source);
  const definitions = new Map(), imports = new Set(), selected = new Set();
  const text = node => source.slice(node.from, node.to);
  function walk(node, visit) {
    visit(node);
    for (let child = node.firstChild; child; child = child.nextSibling) walk(child, visit);
  }
  for (let stmt = parsed.topNode.firstChild; stmt; stmt = stmt.nextSibling) {
    if (stmt.name === 'ImportDeclaration') {
      imports.add(stmt);
      walk(stmt, node => { if (node.name === 'VariableDefinition') definitions.set(text(node), stmt); });
    } else if (['VariableDeclaration','FunctionDeclaration','ClassDeclaration'].includes(stmt.name)) {
      for (let node = stmt.firstChild; node; node = node.nextSibling)
        if (node.name === 'VariableDefinition') definitions.set(text(node), stmt);
    }
  }
  function include(stmt) {
    if (!stmt || selected.has(stmt)) return;
    selected.add(stmt);
    if (!imports.has(stmt)) walk(stmt, node => {
      if (node.name === 'VariableName' || (node.name === 'PropertyDefinition' && node.parent?.name === 'Property' && !node.nextSibling))
        include(definitions.get(text(node)));
    });
  }
  const names = [...fields, 'EditorState','EditorSelection','StateEffect','Transaction','imgBaseBump','activateRegion',
    'buildInlineMarkDecorations','patchInlineMarkDecorations','ImageWidget','undo','redo'];
  for (const name of names) { assert(definitions.has(name), 'Missing field '+name); include(definitions.get(name)); }
  const entry = [...selected].sort((a,b)=>a.from-b.from).map(text).join('\n') +
    '\nexport {'+names.join(',')+'}; export {history} from "@codemirror/commands";';
  const js = engineRequire('esbuild').buildSync({stdin:{contents:entry,resolveDir:path.dirname(sourceFile)},
    bundle:true,format:'cjs',platform:'node',target:'node22',write:false,logLevel:'silent'}).outputFiles[0].text;
  const mod = {exports:{}};
  new Function('require','module','exports',js)(engineRequire,mod,mod.exports);
  return mod.exports;
}

function checkProjection(m, state) {
  const index=state.field(m.regionIndexField);
  const actual=state.field(m.inlineMarkDecorations).iter();
  const expected=m.buildInlineMarkDecorations(state).iter();
  let images=0, underlines=0;
  for (; expected.value; expected.next(),actual.next()) {
    assert(actual.value, 'missing inline decoration');
    assert.deepEqual([actual.from,actual.to,actual.value.startSide,actual.value.endSide],
      [expected.from,expected.to,expected.value.startSide,expected.value.endSide], 'ordered RangeSet');
    assert(actual.value.eq(expected.value) && expected.value.eq(actual.value), 'widget, attributes or order differ from full projection');
    const img=actual.value.spec.widget, tag=actual.value.spec.attributes?.['data-mpu'];
    if (img instanceof m.ImageWidget) {
      const region=index.byId.get(img.region.id);
      assert.strictEqual(img.region,region,'image widget must own the current source region');
      assert.deepEqual([actual.from,actual.to],[region.from,region.to]);
      images++;
    }
    if(tag!==undefined){assert.equal(tag,actual.from+'-'+actual.to);underlines++;}
  }
  assert.equal(actual.value,null);
  return {images,underlines};
}

function chunks(set) {
  const result = new Set();
  for (let layer=set; layer.chunk.length; layer=layer.nextLayer)
    for (const chunk of layer.chunk) result.add(chunk);
  return result;
}

test('mapped inline projection preserves current image and underline coordinates through ordinary editing and history',()=>{
  const m=loadStateFields(), gap=Array.from({length:100},(_,i)=>'**bold '+i+'** and `code` and ~~strike~~');
  const first='![previous](https://example.invalid/first.png)', remote='![asset](asset.png) <u>styled</u> <em>nested</em>',
    tail='<img src="data:image/png;base64,AAAA"> ![final](https://example.invalid/last.png)';
  const doc=[first,...gap,'body edited here',...gap,remote,tail,...gap].join('\n');
  const pos=doc.indexOf('edited'), initial=m.EditorState.create({doc,selection:{anchor:pos},extensions:[
    ...fields.map(k=>m[k]),m.history(),m.EditorState.allowMultipleSelections.of(true)]});
  let current=initial; const historyTarget={get state(){return current;},dispatch(tr){current=tr.state;}};
  assert.deepEqual(checkProjection(m,initial),{images:4,underlines:1});
  const spec={changes:[{from:pos,insert:'例'},{from:pos+3,to:pos+5,insert:'XYZ'}],selection:{anchor:pos+1},userEvent:'input.type'};
  current=current.update(spec).state;
  assert.deepEqual(checkProjection(m,current),{images:4,underlines:1});
  const start=chunks(initial.field(m.inlineMarkDecorations)), end=chunks(current.field(m.inlineMarkDecorations));
  assert([...end].some(chunk=>start.has(chunk)), 'an untouched chunk must survive the multi-change edit');
  const edited=current.doc.toString();
  assert(m.undo(historyTarget));assert.equal(current.doc.toString(),doc);checkProjection(m,current);
  const undone=chunks(current.field(m.inlineMarkDecorations));
  assert(![...undone].some(chunk=>end.has(chunk)), 'shrinking edits with positioned marks keep the full projection');
  assert(m.redo(historyTarget));assert.equal(current.doc.toString(),edited);checkProjection(m,current);

  // A picture must be projected even in a document without an underline;
  // the inverse catches a stale data-mpu tuple when no picture moves.
  for (const [markdown,images,underlines] of [['![r](a.png)',1,0],['<u>underline only</u>',0,1]]) {
    const short=m.EditorState.create({doc:'# Start\n'+markdown,selection:{anchor:7},extensions:fields.map(k=>m[k])});
    const changed=short.update({changes:{from:7,insert:'a'},selection:{anchor:8}}).state;
    assert.deepEqual(checkProjection(m,changed),{images,underlines});
  }

  // Moving a selection on another line, inserting a newline, changing the
  // document on two lines and a resource effect all retain full fallback.
  const fresh = spec => {
    const tr=initial.update(spec);checkProjection(m,tr.state);
    assert.equal(m.patchInlineMarkDecorations(initial.field(m.inlineMarkDecorations),tr,tr.state.field(m.inlineMarksField)),null);
  };
  fresh({changes:{from:pos,insert:'\n'},selection:{anchor:pos+1}});
  fresh({changes:[{from:pos,insert:'q'},{from:doc.length,insert:'t'}]});
  fresh({changes:{from:pos,insert:'q'},selection:{anchor:doc.length}});
  fresh({changes:{from:pos,insert:'q'},effects:m.imgBaseBump.of(true)});
  fresh({changes:{from:pos,insert:'q'},selection:m.EditorSelection.create([
    m.EditorSelection.cursor(pos+1),m.EditorSelection.cursor(doc.length)])});
  const firstImage=initial.field(m.regionIndexField).byKind.get('image')[0];
  fresh({changes:{from:pos,insert:'q'},effects:m.activateRegion.of({id:firstImage.id})});
  const crossing=m.EditorState.create({doc:'# Start\n![r](a.png) <!-- open\nstill hidden -->\nend',selection:{anchor:7},
    extensions:fields.map(k=>m[k])});
  const tr=crossing.update({changes:{from:7,insert:'x'},selection:{anchor:8}});
  checkProjection(m,tr.state);
  assert(tr.state.field(m.inlineMarksField).some(mark=>mark.comment &&
    tr.state.doc.lineAt(mark.from).number!==tr.state.doc.lineAt(mark.to).number),'fixture needs a multiline comment');
  assert.equal(m.patchInlineMarkDecorations(crossing.field(m.inlineMarkDecorations),tr,tr.state.field(m.inlineMarksField)),null,
    'a multiline mark that crosses a rebuilt band must trigger the full projection');
});

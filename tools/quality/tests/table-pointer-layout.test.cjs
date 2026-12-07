'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const acorn = require('acorn');
const root = path.resolve(__dirname, '../../..');
const source = fs.readFileSync(path.join(root, 'dsh-markpilot/src-cm6/main.js'), 'utf8');
const ast = acorn.parse(source, {ecmaVersion: 'latest', sourceType: 'module'});
function declaration(name) {
  const node = ast.body.find(node => node.type === 'FunctionDeclaration' && node.id.name === name);
  assert.ok(node, name);
  return source.slice(node.start, node.end);
}
const paddingOf = Function(declaration('alignedCellPadding') + '; return alignedCellPadding;')();
const modules = Promise.all(['inline-format', 'cell-source-map'].map(name =>
  import(pathToFileURL(path.join(root, 'dsh-markpilot/src-cm6', name + '.js')).href)));

test('alignment bytes stay outside the editable body, including whitespace-only cells', () => {
  for (const left of ['', ' ', '\t  ']) {
    for (const right of ['', ' ', '\t   ', ' '.repeat(133)]) {
      for (const body of ['', 'abc', '汉字', '$P_t$', 'a  b']) {
        const text = left + body + right, padding = paddingOf(text);
        const shown = text.slice(padding.left.length, text.length - padding.right.length);
        assert.equal(shown, body);
        assert.equal(padding.left + shown + padding.right, text);
      }
    }
  }
});
test('active padding keeps spaces typed after the original body', () => {
  const padding = paddingOf('\t note \t   ');
  const next = '\t note  \t   ';
  assert.equal(paddingOf(next, padding), padding);
  assert.equal(next.slice(padding.left.length, next.length-padding.right.length), 'note ');
  assert.deepEqual(paddingOf('other', padding), {left:'',right:''});
});
test('rendered formatting carries parser offsets through code, escapes and line breaks', async () => {
  const [{renderInline}] = await modules;
  const tick=String.fromCharCode(96);
  const text = '**bold** then '+tick+'code'+tick+'<br>next $x_1$ end';
  const spans = [];
  const html = renderInline(text, {cellOffsets:true,
    code:(value,from)=>{spans.push(['code',value,from]);return value;},
    math:(value,display,span)=>{spans.push(['math',value,span.from]);return value;}
  });
  assert.ok(html.includes('data-mp-text-from="2"'));
  assert.ok(html.includes('data-mp-text-from="' + text.indexOf('next') + '"'));
  assert.deepEqual(spans,[['code','code',text.indexOf('code')],['math','x_1',text.indexOf('$x_1$')]]);
});
test('alignment boundaries use the same UTF-16 and escaped-pipe mapping as the source editor', async () => {
  const [,codec] = await modules;
  const raw = ' \t a\\|b😀 $x_1$' + ' '.repeat(75), mapped=codec.mappedCellSource(raw);
  const padding=paddingOf(mapped.text);
  const end=mapped.text.length-padding.right.length;
  for(let offset=padding.left.length;offset<=end;offset++) {
    const pos=codec.cellSourceOffset(mapped,offset);
    assert.equal(codec.cellTextOffset(mapped,pos),offset);
  }
  assert.equal(raw.slice(codec.cellSourceOffset(mapped,padding.left.length),codec.cellSourceOffset(mapped,end)),'a\\|b😀 $x_1$');
});
test('pointer gesture handoffs preserve a newer selection instead of reclaiming it', () => {
  for(const name of ['continueTableSelection','beginCellPointerSelection']) {
    const code=declaration(name);
    assert.match(code,/selection\.eq\(lastSelection\)/,name);
    assert.match(code,/lastSelection = (owner|inputView)\.state\.selection/,name);
  }
  assert.match(source,/!cell && event\.target\?\.closest\('\.mp-inline-float, \.mp-cm6-math, \.mp-cm6-math-block'\)/);
});

test('copying a visual break restores its spelling and the full intersecting math atom',async () => {
  const [,codec]=await modules;
  const projection=await import(pathToFileURL(path.join(root,'dsh-markpilot/src-cm6/cell-math-projection.js')).href);
  const raw=' x\\|y<BR />$abc$<br>z ', text=codec.mappedEditableCell(raw).text;
  const bindings={...codec,...projection,cellPlainOffsetAt:(_div,_node,off)=>off,cellEditPlainText:()=>text,
    cellEdit:{from:0,to:raw.length,surface:{open:-1}},view:{state:{sliceDoc:()=>raw}},cellRenderableMath:()=>true};
  const run=Function(...Object.keys(bindings),declaration('cellPlainSelection')+';return cellPlainSelection;')(...Object.values(bindings));
  const range=(startOffset,endOffset)=>({startOffset,endOffset});
  assert.equal(run({},range(1,3)).text,'x|');
  assert.equal(run({},range(2,7)).text,'|y<BR />$abc$');
  assert.equal(run({},range(9,12)).text,'$abc$<br>z');
});

test('cell pointer endpoints retain source offsets through text, padding and math', async () => {
  const [, codec] = await modules;
  const raw = '  **Q**a\\|b$z$   ', from = 100;
  const run = {dataset:{mpTextFrom:5}};
  const node = {nodeType:3, length:3, parentElement:{closest:()=>run}};
  let caret = 0, textHits = 0;
  const cell = {dataset:{mpFrom:from,mpTo:from+raw.length},contains:n=>n===node,
    ownerDocument:{caretRangeFromPoint(){textHits++;return {startContainer:node,startOffset:caret};}}};
  cell.closest = selector=>selector==='.mp-row [data-mp-from]' ? cell : null;
  const formula = {closest:selector=>selector==='.mp-cm6-math' ? formula : cell};
  const owner = {contentDOM:{contains:n=>n===cell},state:{doc:{},sliceDoc:()=>raw}};
  const bindings = {...codec,tablePointerMappings:new WeakMap(),renderedCellPointerTarget:()=>'**Q**a|b$z'.length};
  const position = Function(...Object.keys(bindings),declaration('tablePointerPosition')+';return tablePointerPosition;')(...Object.values(bindings));
  const detail = {};
  const hit = target=>[position(owner,{clientX:15,clientY:15},target,detail),detail.interior];
  assert.deepEqual(hit(cell),[from+raw.indexOf('a'),false]);
  caret=2;
  assert.deepEqual(hit(cell),[from+raw.indexOf('b'),true]);
  caret=3;
  assert.deepEqual(hit(cell),[from+raw.indexOf('$'),false]);
  assert.deepEqual(hit(formula),[from+raw.lastIndexOf('$'),true]);
  assert.equal(textHits,3);
});

test('a plain drag label uses the shaped advances and falls back outside its line', () => {
  const position = Function('mathGeometryVersion',declaration('plainCellDragOffset')+';return plainCellDragOffset;')(1);
  const node={nodeType:3,length:2,data:'讲五'};
  let left=100, width=80, reads=0, wraps=false;
  const cell={firstChild:node,getBoundingClientRect:()=>({left,top:10,width,height:45}),
    ownerDocument:{fonts:{status:'loaded'},createRange:()=>({
      setStart(n,k){assert.equal(n,node);this.i=k;},setEnd(){},
      getBoundingClientRect(){reads++;const x=left+10+this.i*16,y=15+(wraps?16*this.i:0);
        return {left:x,right:x+16,width:16,top:y,bottom:y+16};}
    })}};
  const cache=new WeakMap();
  assert.equal(position(cell,116,19,cache),0);
  assert.equal(position(cell,122,19,cache),1);
  left+=20;
  assert.equal(position(cell,159,19,cache),2);
  assert.equal(position(cell,159,34,cache),null);
  assert.equal(reads,2);
  wraps=true;width=20;
  assert.equal(position(cell,145,19,cache),null);
});


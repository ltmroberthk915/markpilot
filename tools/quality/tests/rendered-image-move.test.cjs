const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const {createRequire} = require('node:module');
const {pathToFileURL} = require('node:url');

const project = path.resolve(__dirname, '../../../dsh-markpilot');
const projectRequire = createRequire(path.join(project, 'package.json'));
const {EditorState} = projectRequire('@codemirror/state');
const {history, undo, redo, isolateHistory} = projectRequire('@codemirror/commands');
const {parser} = projectRequire('@lezer/markdown');
const product = import(pathToFileURL(path.join(project, 'src-cm6/image-move.mjs')).href);
const image = '![untouched alt](<a%20b.png> "retained title")';

async function move(text, token, pos, kind = 'inline') {
  const {imageSource, imageMoveChanges} = await product;
  const state = EditorState.create({doc: text, extensions: [history()]});
  const root = parser.parse(text).topNode;
  const from = text.indexOf(token);
  const region = {kind: 'image', from, to: from + token.length,
    form: token.startsWith('<') ? 'html' : 'markdown'};
  const source = imageSource(state.doc, region, root);
  const changes = imageMoveChanges(state.doc, source, {kind, pos}, root);
  if (!changes) return null;
  assert.equal(changes.length, 2);
  const change = state.update({changes, userEvent: 'move.drop', annotations: isolateHistory.of('full')});
  const target = {state: change.state, dispatch(transaction) { this.state = transaction.state; }};
  target.dispatch = target.dispatch.bind(target);
  const result = target.state.doc.toString();
  assert.equal(undo(target), true);
  assert.equal(target.state.doc.toString(), text);
  assert.equal(undo(target), false);
  assert.equal(redo(target), true);
  assert.equal(target.state.doc.toString(), result);
  return result;
}

test('rendered image can move across a paragraph, forward or backward in one undo step', async () => {
  const html = '<img width="76" height="35" alt="a>b" src="p.png">';
  for (const token of [image, html]) {
    const text = 'Landing\n\nStart ' + token + ' after the river.';
    assert.equal(await move(text, token, 4), 'Land' + token + 'ing\n\nStart  after the river.');
    const end = text.indexOf('river') + 2;
    assert.equal(await move(text, token, end), 'Landing\n\nStart  after the ri' + token + 'ver.');
  }
});

test('preserve link, quote and list source while inserting into nested strong text', async () => {
  const linked = '[' + image + '](https://example.test/a "link title")';
  const text = '> - A ' + linked + ' after\n\n> 1. Target **landing**.';
  const pos = text.indexOf('landing') + 4;
  assert.equal(await move(text, image, pos), '> - A  after\n\n> 1. Target **land' + linked + 'ing**.');
  const html = '<a href="#keep"><img src="i.png" width="24"></a>';
  const internal = '<img src="i.png" width="24">';
  const mixed = 'One <kbd>key</kbd> ' + html + ' end\n\nLand';
  assert.equal(await move(mixed, internal, mixed.length), 'One <kbd>key</kbd>  end\n\nLand' + html);
});

test('whole image paragraph retains the document separators and original container markup', async () => {
  const img = '<img src="p.png" width="35">';
  const box = '<p align="center">' + img + '</p>';
  const s = 'Above\n\n' + box + '\n\nBelow\n\nNext';
  assert.equal(await move(s, img, s.indexOf('Below') + 2), 'Above\n\nBelow\n\n' + box + '\n\nNext');
  const list = '1. ' + image + '\n2. keep\n\nTarget';
  assert.equal(await move(list, image, list.length), '1. \n2. keep\n\nTarget' + image);
});

test('ignore self-drops and ambiguous source/target ranges without editing another occurrence', async () => {
  const text = 'Start ' + image + ' ' + image + '\n\n[link](URL)\n\n`code`\n\n> - end';
  const from = text.indexOf(image);
  for (const pos of [from, from + 1, from + image.length, -1, text.length + 1,
      text.indexOf('URL') + 1, text.indexOf('code') + 2, text.indexOf('- end')]) {
    assert.equal(await move(text, image, pos), null);
  }
  const mixed = 'A [some ' + image + ' text](#link) B\n\nTarget';
  assert.equal(await move(mixed, image, mixed.length), null);
  const enclosed = 'A <a href="#x">some ' + image + ' text</a> B\n\nTarget';
  assert.equal(await move(enclosed, image, enclosed.length), null);
});

test('a sole formatted image retains the exact parsed emphasis at an unambiguous drop', async () => {
  for (const [wrapped, name] of [['**' + image + '**', 'StrongEmphasis'],
      ['_[' + image + '](#keep)_', 'Emphasis'],
      ['**<a href="#keep">' + image + '</a>**', 'StrongEmphasis']]) {
    const s = 'Before\n\n' + wrapped + '\n\nTarget  here';
    assert.match(parser.parse(s).toString(), new RegExp(name));
    const out = await move(s, image, s.indexOf('  here') + 1);
    assert.equal(out, 'Before\n\nTarget ' + wrapped + ' here');
    assert.match(parser.parse(out).toString(), new RegExp(name));
    assert.doesNotMatch(parser.parse(out).toString(), /HorizontalRule/);
    assert.equal(await move(s, image, s.indexOf('Target') + 3), null);
  }
});

test('fallback uses painted ordinary text with exact DOM/source identity and caret, excluding opaque targets', async () => {
  const {paintedTextDrop} = await product;
  function hit(label = 'normal', method = 'caretPositionFromPoint') {
    const value = label === 'sourceLink' ? '[Landing](url)' : 'Landing';
    const state = EditorState.create({doc:value});
    const root = parser.parse(value).topNode;
    const start = label === 'sourceLink' ? 1 : 0;
    const text = {nodeType:3, length:7, data:label==='wrongText'?'Another':'Landing'};
    const content = {contains(node) {return node===parent && label!=='outside';}};
    const line = {parentElement:content};
    const excluded = new Set(['anchor','widget','control']);
    const parent = {contains(node){return node===parent;},
      closest(sel){return sel==='.cm-line'?line:excluded.has(label)?parent:null;}};
    text.parentElement=parent;
    const ink = {left:10,right:20,top:8,bottom:22,height:14};
    const doc = {createRange(){return {setStart(){},setEnd(){},collapse(){},getBoundingClientRect(){return ink;},
      getClientRects(){return [ink];}};}};
    doc[method] = () => method === 'caretPositionFromPoint' ? {offsetNode:text,offset:3} : {startContainer:text,startOffset:3};
    const view = {state, composing:label==='ime', contentDOM:content,dom:{ownerDocument:doc},
      posAtDOM(node, offset){if(label==='removed')throw Error('detached');
        return start+offset+(label==='inconsistent'&&offset===3?1:0);}};
    return paintedTextDrop(view,parent, label==='noInk'?1:14,16,root);
  }
  assert.equal(hit().pos,3);
  assert.equal(hit('normal','caretRangeFromPoint').pos,3);
  for(const cause of ['outside','ime','noInk','sourceLink','anchor','widget','control','removed','wrongText','inconsistent']){
    assert.equal(hit(cause),null,cause);
  }
});

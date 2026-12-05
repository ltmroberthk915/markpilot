'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {pathToFileURL}=require('node:url'),{parse}=require('acorn');
const project=path.resolve(__dirname,'../../../dsh-markpilot');
const load=relative=>import(pathToFileURL(path.join(project,relative)).href);

// Exercise the menu's actual lexical handlers with a deferred repaint. The
// view stub supplies only CM transactions and focus, without starting a DOM.
async function menuAt(doc, head) {
  const [{EditorState,Transaction},{codeBlockAt},{sourceKind},{localCandidates}]=await Promise.all([
    load('node_modules/@codemirror/state/dist/index.js'),load('src-cm6/markdown-context.js'),
    load('renderer/js/completion-policy.mjs'),load('renderer/js/completion-sources.js')
  ]);
  const src=fs.readFileSync(path.join(project,'src-cm6/completion.js'),'utf8');
  const ast=parse(src,{ecmaVersion:'latest',sourceType:'module'});
  const lexical=ast.body.filter(n=>n.type==='FunctionDeclaration'||n.type==='VariableDeclaration').map(n=>src.slice(n.start,n.end)).join('\n');
  const view={state:EditorState.create({doc,selection:{anchor:head}}),hasFocus:true,composing:false,focus(){}};
  view.dispatch=spec=>{view.state=spec instanceof Transaction?spec.state:view.state.update(spec).state;};
  const menu=new Function('codeBlockAt','sourceKind','localCandidates','owner',lexical+`
    view=owner;
    const hit=candidatesFor(view.state,true);
    rows=hit.rows;tokenFrom=hit.from;tokenTo=hit.head;
    return label=>accept(rows.findIndex(row=>row.label===label));
  `)(codeBlockAt,sourceKind,localCandidates,view);
  return {view,menu};
}

test('accepting a displayed math completion before repaint uses the latest token extent', async()=>{
  const {view,menu}=await menuAt('$\\fr$',4);
  view.dispatch({...view.state.replaceSelection('a'),userEvent:'input.type'});
  menu('\\frac');
  assert.equal(view.state.doc.toString(),'$\\frac{}{}$');
});
test('accepting inside an existing command consumes its suffix and retains its arguments', async()=>{
  const {view,menu}=await menuAt('$\\frac{x}{y}$',4);
  const original=view.state.doc;
  menu('\\frac');
  assert.equal(view.state.doc,original);
  assert.equal(view.state.doc.toString(),'$\\frac{x}{y}$');
  assert.equal(view.state.selection.main.head,6);
});
test('an intervening edit that retires the token makes its completion ineligible', async()=>{
  const {view,menu}=await menuAt('$\\fr$',4);
  view.dispatch({changes:{from:0,to:5,insert:'fresh'},selection:{anchor:5},userEvent:'input.type'});
  assert.equal(menu('\\frac'),false);
  assert.equal(view.state.doc.toString(),'fresh');
});

test('ordinary typing skips the menu frame and editing a live command still schedules it', async () => {
  const {EditorState} = await load('node_modules/@codemirror/state/dist/index.js');
  const source = fs.readFileSync(path.join(project, 'src-cm6/completion.js'), 'utf8');
  const body = parse(source, {ecmaVersion:'latest', sourceType:'module'}).body;
  const code = body.filter(node => node.type !== 'ImportDeclaration').map(node =>
    node.type === 'ExportNamedDeclaration'
      ? source.slice(node.declaration.start, node.declaration.end)
      : source.slice(node.start, node.end)).join('\n');
  const frames = new Set();
  let serial = 0;
  const plugin = new Function('Prec', 'keymap', 'ViewPlugin', 'requestAnimationFrame', 'cancelAnimationFrame',
    code + '\nreturn mathCompletion()[1];')(
    {highest: value => value}, {of: value => value}, {fromClass: cls => cls},
    () => { frames.add(++serial); return serial; }, id => frames.delete(id));
  const view = {};
  const menu = new plugin(view);
  function edit(text, selection = {anchor:text.length}) {
    view.state = EditorState.create({doc:text, selection});
    menu.update({state:view.state, view, docChanged:true});
    return frames.size;
  }
  assert.equal(edit('$tx'), 0);
  assert.equal(edit('普通中文'), 0);
  assert.equal(edit('正文 /ta'), 1);
  assert.equal(edit('正文 /ta.'), 0);
  assert.equal(edit('$\\fr'), 1);
  assert.equal(edit('$\\fr', {anchor:2,head:4}), 0);
  assert.equal(edit('x'.repeat(48)), 0);
  assert.equal(edit('$\\'+'A'.repeat(49)), 1);
  assert.equal(edit(''), 0);
  menu.destroy();
});

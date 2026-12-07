'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const {pathToFileURL} = require('node:url');
const acorn = require('acorn');

const project = path.resolve(__dirname, '../../../dsh-markpilot');
const load = file => import(pathToFileURL(path.join(project, file)).href);
const source = fs.readFileSync(path.join(project, 'src-cm6/main.js'), 'utf8');
const ast = acorn.parse(source, {ecmaVersion:'latest', sourceType:'module'});
const modules = Promise.all([
  load('src-cm6/table-reorder.mjs'), load('src-cm6/tables.js'),
  load('src-cm6/markdown-context.js'), load('src-cm6/frontmatter.js'),
  load('node_modules/@codemirror/state/dist/index.js'),
  load('node_modules/@codemirror/commands/dist/index.js')
]);
const fixture = [
  'Above', '', '> |  Name | Key |',
  '> | :--- | ---: |', '> |  A\\|B | $x^2$ |', '> |  𠮷 | <br> |', '', 'After'
].join('\n');

function code(node) {
  assert.ok(node, 'production declaration missing');
  return source.slice(node.start, node.end);
}

async function editor() {
  const [grips, tables, context, frontmatter, cm, commands] = await modules;
  // Run the production view adapter on real CM state/history. The two DOM
  // seams here provide an already-resolved row and an unrelated caret in "Above".
  let hooks;
  const regionIndexField = cm.StateField.define({create:()=>({epoch:1}), update:r=>r});
  const view = {dom:{isConnected:true}, state:cm.EditorState.create({
    doc:fixture, selection:{anchor:1}, extensions:[regionIndexField, commands.history()]
  }), transactions:[]};
  view.dispatch = tr => { view.transactions.push(tr); view.state = tr.state; };
  const scanNames = ['cellRangesOf','parseTableRow','tablePrefix','scanTables'];
  const definitions = scanNames.map(name => code(ast.body.find(n=>n.type==='FunctionDeclaration' && n.id.name===name))).join('\n');
  const adapter = ast.body.flatMap(n=>n.declarations||[]).find(d=>d.id.name==='tableReorderPlugin');
  const body = code(adapter.init.arguments[0]);
  const seen = new WeakMap();
  const scope = {...tables,...context,...frontmatter, ...grips,
    document:{documentElement:{dataset:{}}},cellEdit:null,cellComposing:false,
    regionIndexField,tableSelectionField:cm.StateField.define({create:()=>null,update:v=>v}),
    activeCellField:cm.StateField.define({create:()=>null,update:v=>v}),
    isolateHistory:commands.isolateHistory,
    attachTableGrips(_view, callbacks) { hooks=callbacks; return {destroy(){}}; },
    tableContaining(state, pos) {
      if (!seen.has(state.doc)) seen.set(state.doc, production.scan(state.doc, []));
      return seen.get(state.doc).find(t=>pos>=t.from && pos<=t.to);
    }
  };
  const production = Function('scope','with(scope){'+definitions+';return {scan:scanTables,attach:'+body+'};}')(scope);
  production.attach(view);
  const start={table:scope.tableContaining(view.state,fixture.indexOf('> |')),row:3,col:1};
  return {view, commands, commit:(axis,to)=>hooks.commit(hooks.begin(start),start,axis,to)};
}

for (const axis of ['row','col']) {
  test(axis+' move emits one CM change transaction and undo/redo restores exact bytes', async()=>{
    const {view, commands, commit} = await editor();
    const lines = fixture.split('\n');
    if (axis==='row') [lines[4],lines[5]]=[lines[5],lines[4]];
    else lines.splice(2,4,'> | Key |  Name |','> | ---: | :--- |','> | $x^2$ |  A\\|B |','> | <br> |  𠮷 |');
    const expected=lines.join('\n');
    assert.equal(commit(axis,axis==='row'?2:0),true);
    assert.equal(view.transactions.length,1);
    assert.equal(view.transactions[0].isUserEvent('move.table'),true);
    assert.equal(view.state.doc.toString(),expected);
    assert.equal(view.state.selection.main.head,1);
    assert.equal(commands.undo(view),true);
    assert.equal(view.state.doc.toString(),fixture);
    assert.equal(commands.undo(view),false);
    assert.equal(commands.redo(view),true);
    assert.equal(view.state.doc.toString(),expected);
  });
}

// An event-target model exercises dispatch decisions, not browser layout.
async function gesture({reduced=false, clipBottom=550, start=true}={}) {
  const [{attachTableGrips}]=await modules;
  const nodes=[], animations=[];
  let frame;
  function node() {
    const listeners=new Map();
    return {
      children:[],childNodes:[],dataset:{},style:{opacity:''},hidden:false,isConnected:true,attributes:[],
      nodeType:1,localName:'div',namespaceURI:'http://www.w3.org/1999/xhtml',
      cloneNode(){return node();},querySelectorAll(){return [];},getAttribute(){return '';},
      animate(keys,timing){animations.push([keys,timing]);return {cancel(){}};},
      append(n){this.children.push(n);n.parent=this;},
      contains(n){for (;n;n=n.parent) if (n===this) return true;return false;},
      setAttribute(){},remove(){if (this.parent) this.parent.children=this.parent.children.filter(c=>c!==this);},hasPointerCapture(){return this.captured===true;},
      releasePointerCapture(){this.captured=false;},setPointerCapture(){this.captured=true;},
      addEventListener(k,fn,options){listeners.set(k,fn);options?.signal?.addEventListener('abort',()=>listeners.delete(k));},
      fire(k,target,x,y,key) {
        listeners.get(k)?.({target,clientX:x,clientY:y,key,buttons:0,button:0,isPrimary:true,pointerId:7,
          pointerType:'mouse',preventDefault(){},stopPropagation(){}});
      }
    };
  }
  const doc=node(), win=node(); doc.body=node(); doc.defaultView=win; doc.createElement=()=>node();doc.createElementNS=()=>node();
  Object.assign(win,{AbortController,innerWidth:800,innerHeight:600,requestAnimationFrame:fn=>(frame=fn,1),
    cancelAnimationFrame(){},getComputedStyle:el=>el.style,matchMedia:()=>({matches:reduced})});
  const table={},other={},wraps=[];
  function cell(row,col,table,top=row*40) {
    const el=node();el.id={row,col,table};el.cellIndex=0;
    el.getBoundingClientRect=()=>({top,bottom:top+40,height:40,left:100,right:240,width:140});
    const tr={cells:[el]};
    el.hasAttribute=name=>name==='data-mp-from';
    el.closest=selector=>selector==='tr'?tr:
      selector==='table'||selector==='table.mp-row'||selector.startsWith('table.mp-row [data-mp-row]')?el:null;
    const columns=Array.from({length:3},(_,i)=>({getBoundingClientRect:()=>({top,bottom:top+40,height:40,left:100+i*45,right:145+i*45,width:45})}));
    el.querySelector=s=>s==='tr'?tr:s==='[data-mp-from]'?el:null;
    el.querySelectorAll=s=>s==='colgroup > col'?columns:[];
    wraps.push({getBoundingClientRect:el.getBoundingClientRect,querySelector:()=>el,scrollLeft:0});
    nodes.push(el);return el;
  }
  const from=cell(3,0,table);cell(6,0,table);cell(0,0,table);cell(6,0,other,360);
  const ok=true;
  const commits=[];
  const v={dom:{ownerDocument:doc},contentDOM:{contains:x=>nodes.includes(x),querySelectorAll:()=>wraps},
    scrollDOM:{scrollTop:0,getBoundingClientRect:()=>({left:60,right:700,top:20,bottom:clipBottom})}};
  doc.elementFromPoint=(x,y)=>nodes.find(cell=>{
    const r=cell.getBoundingClientRect();
    return x>=r.left && x<r.right && y>=r.top && y<r.bottom;
  }) || v.contentDOM;
  const api=attachTableGrips(v,{resolve:x=>x.id,begin:x=>x,valid:()=>ok,commit:(ticket,start,axis,to)=>commits.push([axis,to])});
  const layer=doc.body.children[0], button=layer.children[0];
  doc.fire('pointermove',from,150,135);
  const x=83,y=125;
  if (start) layer.fire('pointerdown',button,x,y);
  return {
    moveAt:(x,y)=>doc.fire('pointermove',doc.elementFromPoint(x,y),x,y),
    updatePreview:rect=>api.updatePreview(rect && {getBoundingClientRect:()=>rect}),
    release:(dest=268)=>doc.fire('pointerup',layer,83,dest),
    preview(){
      doc.fire('pointermove',layer,83,268);frame();
      return layer.children.filter(c=>c.dataset.kind).map(c=>[c.dataset.kind,c.style.transform]);
    },
    ordinaryClick(){
      // The rendered cell belongs to contentDOM, outside the grip layer.
      doc.fire('pointerdown',from,150,135);doc.fire('pointerup',from,150,135);
    },
    hitsOrdinaryPoint(){
      return layer.children.slice(0,2).some((b,i)=>{
        if (b.hidden) return false;
        const left=parseFloat(b.style.left), top=parseFloat(b.style.top);
        return 150>=left && 150<=left+20 && 135>=top && 135<=top+(i===0?20:12);
      });
    },
    activeCopies:()=>layer.children.filter(c=>c.dataset.kind).length,
    escape:()=>doc.fire('keydown',layer,0,0,'Escape'),
    externalScroll:()=>doc.fire('scroll',v.scrollDOM,0,0),
    sourceOpacity:()=>from.style.opacity,
    rowButton:button, commits, animations, destroy:()=>api.destroy()
  };
}

for (const reduced of [false,true]) {
  test('preview preserves source until release and honors reduced-motion '+reduced,async()=>{
    const g=await gesture({reduced});
    try {
      assert.deepEqual(g.preview(),[['lifted','translateY(120px)'],['displaced','translateY(-40px)']]);
      assert.equal(g.sourceOpacity(),'0');
      assert.equal(g.animations.length,reduced?0:1);
      assert.deepEqual(g.commits,[]);
      g.release();g.release();
      assert.deepEqual(g.commits,[['row',6]]);
      assert.equal(g.activeCopies(),0);
      assert.equal(g.sourceOpacity(),'');
    } finally {g.destroy();}
  });
}

for (const action of ['escape','externalScroll']) {
  test(action+' during preview removes copies and cancels the release',async()=>{
    const g=await gesture();
    try {
      assert.ok(g.preview().length>0);
      g[action]();
      assert.equal(g.activeCopies(),0);
      assert.equal(g.sourceOpacity(),'');
      g.release();
      assert.deepEqual(g.commits,[]);
    } finally {g.destroy();}
  });
}
test('a row beyond the clipped scrollport cannot receive a drop',async()=>{
  const g=await gesture({clipBottom:200});
  try {g.release(268);assert.deepEqual(g.commits,[]);} finally {g.destroy();}
});
test('ordinary pointer coordinates remain available to the cell after hover',async()=>{
  const g=await gesture({start:false});
  try {
    assert.equal(g.rowButton.hidden,false);
    assert.equal(g.hitsOrdinaryPoint(),false);
    g.ordinaryClick();
    assert.deepEqual(g.commits,[]);
    assert.equal(g.activeCopies(),0);
  } finally {g.destroy();}
});

test('row grip activates from the exterior rail without entering a cell first', async()=>{
  const g=await gesture({start:false});
  try {
    // First cell is [100, 240) x [120, 160); only the margin is hit here.
    g.moveAt(65,140);
    assert.equal(g.rowButton.hidden,true);
    g.moveAt(88,140);
    assert.equal(g.rowButton.hidden,false);
    assert.equal(g.rowButton.style.pointerEvents,'auto');
    g.moveAt(100,140);
    assert.equal(g.rowButton.hidden,false);
    g.moveAt(65,140);
    assert.equal(g.rowButton.hidden,true);
  } finally {g.destroy();}
});

test('the formula preview clips only its overlap with the row grip and restores it on dismissal', async()=>{
  const g=await gesture({start:false});
  try {
    const grip=g.rowButton;
    const x=parseFloat(grip.style.left), y=parseFloat(grip.style.top);
    const original=grip.style.clipPath;
    g.updatePreview({left:x+11,top:y+5,right:x+28,bottom:y+18});
    // The outer path retains the 20px button. Only x=11..20, y=5..18 is removed.
    assert.equal(grip.style.clipPath,'path(evenodd, "M0 0H20V20H0Z M11 5H20V18H11Z")');
    assert.equal(grip.hidden,false);
    assert.equal(grip.style.pointerEvents,'auto');
    g.updatePreview(null);
    assert.equal(grip.style.clipPath,original);
    assert.equal(grip.hidden,false);
  } finally {g.destroy();}
});

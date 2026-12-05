'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const {pathToFileURL} = require('node:url');
const builder = require('../../vendor/build-codemirror-view.cjs');
const generated = builder.generate().text;
const engine = path.resolve(__dirname, '../../../dsh-markpilot');
const load = rel => import(pathToFileURL(path.join(engine, rel)).href);

// The CM measure method and selection commands are the actual maintained
// implementation. The viewport reproduces the ordered gap/height changes
// from the 55,022 UTF-16 receiver without a display server or timers.
async function fixture(options = {}) {
  const [{EditorState, EditorSelection}, {cursorDocEnd, selectDocEnd}, {EditorView, ViewUpdate}] = await Promise.all([
    load('node_modules/@codemirror/state/dist/index.js'), load('node_modules/@codemirror/commands/dist/index.js'),
    load('renderer/vendor/codemirror/view.js'),
  ]);
  const start = generated.indexOf('    measure(flush = true) {');
  const end = generated.indexOf('\n    /**',start);
  assert(start >= 0 && end > start);
  const measure = new Function('ViewUpdate', 'isScrolledToBottom', 'browser', 'updateListener',
    'return ({' + generated.slice(start,end) + '}).measure')(ViewUpdate,
    el => el.scrollTop > el.scrollHeight - el.clientHeight - 4, {ios:false}, EditorView.updateListener);
  const before = EditorState.create({doc:'a'.repeat(55021)+'\n',selection:{anchor:3,head:9}});
  let state;
  (options.shift ? selectDocEnd : cursorDocEnd)({state:before,dispatch:tr=>{
    assert(tr.scrollIntoView);state=tr.state;
  }});
  const selected = state.selection.main;
  // EditorView.update sends the head of an extended selection to the scroller.
  const head = options.otherTarget ? 100 : selected.head;
  const target = {range:EditorSelection.cursor(head,selected.empty?0:-1), x:'nearest',
    y:options.y||'nearest', isSnapshot:!!options.snapshot};
  const heightMap = {height:13634.38};
  const sc = {scrollTop:0,get scrollHeight(){return heightMap.height+122;},clientHeight:760};
  const calls = [];
  let stages = [];
  const layout = {scrollParent:sc,getScrollOffset:()=>sc.scrollTop,scrollOffset:0,scrollAnchorPos:9,scrollAnchorHeight:0,
    scaleY:1,scrollAnchorAt:()=>({from:9,top:0}),lineBlockAt:()=>({top:0}),editorHeight:760,heightMap,
    heightOracle:{lineWrapping:true},lineGaps:options.noInitialGap?[]:[{from:9,to:46086}],scrollTarget:target,
    measure:()=>stages.shift()?.()??0};
  const view = {state,hasFocus:true,destroyed:false,measureScheduled:-1,measureRequests:[],observer:{},viewState:layout,
    scrollDOM:sc,win:{},inputState:{update(){}},updatePlugins(){},updateAttrs(){},docView:{
      update:()=>false,
      scrollIntoView(request){calls.push(request);sc.scrollTop=heightMap.height-656;return options.handled||undefined;},
    }};
  function run(activeTarget,opts) {
    layout.scrollTarget=activeTarget;
    stages=[()=>0,()=>{
      if(opts.loseFocus)view.hasFocus=false;
      if(opts.moveSelection)view.state=view.state.update({selection:{anchor:10}}).state;
      if(opts.sameGap)return 4;
      layout.lineGaps=[{from:9,to:41077}];return 12;
    },()=>{heightMap.height+=opts.sameHeight?0:514.75;return 2;}];
    measure.call(view,false);
  }
  run(target, options);
  return {view,layout,sc,calls,selected,target,measure,heightMap};
}

for(const shift of [false,true])test('same-pass wrapped EOF reflow keeps the '+(shift?'extended selection':'caret')+' visible',async()=>{
  const f=await fixture({shift});
  assert.equal(f.calls.length,2,'the initial reveal must be corrected after the measured gap grows');
  assert.equal(f.calls[0],f.calls[1],'the head association and original margins must be retained');
  assert(Math.abs(f.heightMap.height+4.17-f.sc.scrollTop-660.17)<.01,'the mounted marker remains at the original visible Y');
  assert.equal(f.view.state.selection.main.anchor,shift?3:55022);
  assert.equal(f.view.state.selection.main.head,55022);
  assert.equal(f.layout.scrollTarget,null);
  assert.equal(f.view.measureScheduled,-1,'the correction does not post another frame');
  // A later wheel scroll, a new selection, and an unrelated measure must win.
  f.sc.scrollTop=445;f.view.state=f.view.state.update({selection:{anchor:10}}).state;
  f.layout.measure=()=>0;f.measure.call(f.view,false);
  assert.equal(f.sc.scrollTop,445);assert.equal(f.view.state.selection.main.head,10);assert.equal(f.calls.length,2);
});

for(const [name,options] of Object.entries({
  'stable gap':{sameGap:true},'unchanged height':{sameHeight:true},'unwrapped text without gaps':{noInitialGap:true},
  'custom scroll owner':{handled:true},'lost focus':{loseFocus:true},'new selection':{moveSelection:true},
  'unrelated target':{otherTarget:true},'explicit alignment':{y:'center'},'scroll snapshot':{snapshot:true},
}))test('a wrapped EOF correction leaves '+name+' alone',async()=>{
  const f=await fixture(options);assert.equal(f.calls.length,1);
});

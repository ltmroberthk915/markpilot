'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {pathToFileURL}=require('node:url');
const project=path.resolve(__dirname,'../../../dsh-markpilot');
const read=name=>fs.readFileSync(path.join(project,'src-cm6',name),'utf8');
const load=name=>import(pathToFileURL(path.join(project,name)).href);
const main=read('main.js'),inline=read('inline-format.js');
function slice(code,from,to){const a=code.indexOf(from),b=code.indexOf(to,a);assert(a>=0&&b>a,from);return code.slice(a,b);}
const libraries=Promise.all([load('node_modules/@codemirror/state/dist/index.js'),load('src-cm6/markdown-context.js'),load('src-cm6/inline-format.js'),load('src-cm6/tables.js'),load('src-cm6/math-source-map.js'),load('src-cm6/single-dollar-math.js')]);
async function scanner(){
 const [cm,md,inf,table,map,single]=await libraries,fm=await load('src-cm6/frontmatter.js'),keys=['frontMatterOf','scanFencedBlocks','scanStructuralContext','structuralContextAt','blockAt','tableLead','inlineMathSpans','hasUnescapedDollar','mappedMathSource','singleLineDisplayTex','scanSingleDollarMath'];
 const helper=inline.includes('export function singleLineDisplayTex(')?new Function(slice(inline,'function singleLineDisplayTex(','const inlineParser')+'; return singleLineDisplayTex;')():undefined;
 const fn=new Function(...keys,slice(main,'function scanMathSpans(', '/** 派生层')+';return scanMathSpans;')(...keys.map(k=>({ ...fm,...md,...table,...map,...inf,...single,singleLineDisplayTex:helper }[k])));
 return s=>fn(cm.Text.of(s.split('\n')));
}
test('orphan math delimiters cannot pair across different note containers',async()=>{
 const scan=await scanner();
 for(const [doc,block] of [
 ['PRE\n\n> $$\n> a\n\nOUTSIDE\n\n$$\nb\n$$','$$\nb\n$$'],
 ['PRE\n\n- $$\n  a\n- unrelated\n\n$$\nb\n$$','$$\nb\n$$'],
 ['> $$a\n\nOUTSIDE\n\n$$\nb\n$$','$$\nb\n$$'],
 ['> $\\begin{cases}a\n\nOUTSIDE\n\n$$\nb\n$$','$$\nb\n$$']
 ]){const spans=scan(doc).filter(x=>x.display);assert.deepEqual(spans.map(x=>[doc.slice(x.from,x.to),x.tex]),[[block,'b']]);}
 const valid='> > $$\n> > a\n> > b\n> > $$';
 assert.deepEqual(scan(valid).map(x=>[x.tex,x.display]),[['a\nb',true]]);
});
test('single-line display parsing does not consume prose between separate atoms',async()=>{
 const scan=await scanner();
 assert.deepEqual(scan('$$a$$ versus $$b$$').map(x=>[x.tex,x.display]),[['a',false],['b',false]]);
 assert.deepEqual(scan('before `$$x$$` then $y$').map(x=>x.tex),['y']);
 assert.deepEqual(scan('$$a\\$b$$').map(x=>[x.tex,x.display]),[['a\\$b',true]]);
 assert.deepEqual(scan('$$a$$').map(x=>[x.tex,x.display]),[['a',true]]);
});
async function mathClick(kind){
 const [cm]=await libraries, {EditorState,EditorSelection,StateField,Transaction}=cm;
 const span={from:5,to:12,tex:'a+b',texFrom:8,display:true}, region={kind:'math',from:5,to:12,id:'m'};
 const index=StateField.define({create:()=>({epoch:1,byId:new Map([['m',region]])}),update:x=>x});
 const math=StateField.define({create:()=>({spans:[span]}),update:x=>x});
 let serial=0;const intent={serial:()=>serial};
 const code=slice(main,'function correctMathPointerHolder(', 'function renderedMathPointerPosition(')+slice(main,'const clickToSource = EditorView.domEventHandlers(','const regionKeys =');
 const handlers=new Function('EditorView','regionIndexField','mathSpansField','viewportIntent','mathGlyphOffset','mathSourcePosition','setMathPointerSelection',code+';return clickToSource;')({domEventHandlers:x=>x},index,math,intent,()=>1,(r,i)=>r.texFrom+i,new Function('EditorSelection','Transaction',slice(main,'function setMathPointerSelection(','function floatScrollbarHit(')+';return setMathPointerSelection;')(EditorSelection,Transaction));
 const text='PRE\n\n$$\na+b\n$$\n\nTAIL',view={state:EditorState.create({doc:text,extensions:[EditorState.allowMultipleSelections.of(true),index,math]}),scrollDOM:{scrollTop:0},focus(){},dispatch(spec){this.state=this.state.update(spec).state;}};
 const holder={dataset:{mpRegion:'m'},getBoundingClientRect:()=>({width:10,height:10,left:0,right:10,top:0,bottom:10})};
 if(kind==='remove')view.dispatch({selection:EditorSelection.create([EditorSelection.cursor(0),EditorSelection.cursor(span.from)],1)});
 const event={target:{closest:s=>s.includes('.mp-cm6-math')?holder:null},button:0,buttons:1,detail:1,ctrlKey:kind==='multiple'||kind==='remove',clientX:4,clientY:4}; handlers.mousedown(event,view);
 if(kind==='multiple')view.dispatch({selection:EditorSelection.create([EditorSelection.cursor(0),EditorSelection.cursor(span.from)],1),userEvent:'select.pointer'});
 if(kind==='remove')view.dispatch({selection:EditorSelection.single(0),userEvent:'select.pointer'});
 if(kind==='later'){serial++;view.dispatch({selection:{anchor:text.length},userEvent:'select'});}
 handlers.mouseup({...event,buttons:0},view);return view.state;
}
test('formula release preserves a newer keyboard destination',async()=>{
 const v=await mathClick('later');assert.equal(v.selection.main.head,v.doc.length);
 assert.equal((await mathClick('click')).selection.main.head,9,'ordinary glyph click stays exact');
});
test('modified formula releases retain the native additional selection',async()=>{const v=await mathClick('multiple');assert.equal(v.selection.ranges.length,2);assert.equal(v.selection.mainIndex,1);assert.equal(v.selection.main.head,9,'a glyph, not its surrounding opening fence');assert.equal((await mathClick('remove')).selection.main.head,0,'native removal stays removed');});
async function autoBreakRig(initial,head){
 const [cm,md,inf]=await libraries;const {EditorState,StateField}=cm;
 const dummy=StateField.define({create:()=>null,update:x=>x});let serial=0,next=0;const frames=new Map();
 const Class=new Function('ViewPlugin','requestAnimationFrame','cancelAnimationFrame','viewportIntent','codeBlockAt','inlineMathSpans','lineStylesField','tableDataField',slice(main,'const autoBreakMath =','/* ── 点公式')+';return autoBreakMath;')({fromClass:C=>C},f=>{frames.set(++next,f);return next;},id=>frames.delete(id),{serial:()=>serial},md.codeBlockAt,inf.inlineMathSpans,dummy,dummy);
 const view={state:EditorState.create({doc:initial,selection:{anchor:head},extensions:[md.markdownContext]}),hasFocus:true,composing:false};
 const plugin=new Class(view);
 view.dispatch=spec=>{const tr=view.state.update(spec);if(tr.docChanged)serial++;view.state=tr.state;plugin.update({docChanged:tr.docChanged,selectionSet:!!tr.selection,transactions:[tr],state:view.state});};
 const type=s=>view.dispatch({...view.state.replaceSelection(s),userEvent:'input.type'}),move=head=>{serial++;view.dispatch({selection:{anchor:head},userEvent:'select'});};
 const paint=()=>{const jobs=[...frames.values()];frames.clear();jobs.forEach(f=>f());};
 return {view,type,move,paint,pendingFrames:()=>frames.size};
}
test('auto-break only rewrites the just-typed plain-text math atom',async()=>{
 const inline=await autoBreakRig('$t$',2);inline.type('x');
 assert.equal(inline.pendingFrames(),0,'ordinary formula input does not schedule a block rewrite');
 for(const text of ['Sample `cmd $$x$` tail','Sample ``cmd ` $$x$`` tail','Sample \\$\\$x$ tail']){
   const pos=text.indexOf('x$')+2,r=await autoBreakRig(text,pos);r.type('$');r.paint();assert.equal(r.view.state.doc.toString(),text.slice(0,pos)+'$'+text.slice(pos));
 }
 const normal='Study $$x$',r=await autoBreakRig(normal,normal.length);r.type('$');
 assert.equal(r.pendingFrames(),1);r.paint();assert.equal(r.view.state.doc.toString(),'Study \n$$x$$');
});
test('a deferred formula break cannot follow a later cursor into old notes',async()=>{
 const text='START\nStudy $$x$$',r=await autoBreakRig(text,0);r.type('N');r.move(r.view.state.doc.length);r.paint();assert.equal(r.view.state.doc.toString(),'N'+text);
});
test('adding a caret keeps earlier partial formula ranges exact in both directions',async()=>{
 const [{EditorState,EditorSelection,StateField,Transaction}]=await libraries;
 const text='START $x+y$ NOTE\n\nSECOND $a+b$ END';
 const spans=[['$x+y$','x+y'],['$a+b$','a+b']].map(([raw,tex])=>({from:text.indexOf(raw),to:text.indexOf(raw)+raw.length,tex}));
 const field=StateField.define({create:()=>({spans}),update:x=>x});
 const renderedTableSelection=StateField.define({create:()=>false,update:v=>v});
 const filter=new Function('EditorState','EditorSelection','Transaction','mathSpansField','renderedTableSelection',slice(main,'function mathSnapRange(','/** 引用标记的零宽占位')+';return mathPointerSelectionSnap;')(EditorState,EditorSelection,Transaction,field,renderedTableSelection);
 const inside=text.indexOf('x+y')+1,outside=text.indexOf('NOTE')+2,second=text.indexOf('a+b')+3;
 for(const [anchor,head] of [[outside,inside],[inside,outside]]){
   const exact=EditorSelection.range(anchor,head),state=EditorState.create({doc:text,selection:EditorSelection.create([exact]),extensions:[EditorState.allowMultipleSelections.of(true),field,filter]});
   const tr=state.update({selection:state.selection.addRange(EditorSelection.cursor(second)),userEvent:'select.pointer'});
   assert.deepEqual(tr.newSelection.ranges[0].toJSON(),exact.toJSON());
 }
 const state=EditorState.create({doc:text,extensions:[field,filter]});
 const ordinary=state.update({selection:{anchor:outside,head:inside},userEvent:'select.pointer'});
 assert.equal(ordinary.newSelection.main.head,inside,'a pointer may stop inside the formula');
 const key=state.update({selection:{anchor:outside,head:inside},userEvent:'select'});
 assert.equal(key.newSelection.main.head,spans[0].from,'keyboard extension still includes the delimiter');
});

test('single-dollar multiline atoms retain closing punctuation and mapped quote/list offsets',async()=>{
 const scan=await scanner(),[, , , , map]=await libraries;
 for(const lead of ['','> ','> > ','  ']){
   const doc=lead+'$\\boxed{\\sum_i\n'+lead+'  x_i}=0$.'; const spans=scan(doc);
   assert.equal(spans.length,1);const span=spans[0];assert.equal(span.display,false);
   assert.equal(doc.slice(span.to),'.');assert.equal(span.tex,'\\boxed{\\sum_i\n'+(lead==='  '?'  ':'')+'  x_i}=0');
   for(const token of ['\\sum','x_i','}=0'])assert.equal(map.mathSourcePosition(span,span.tex.indexOf(token)),doc.indexOf(token));
 }
 const d='- note\n  $a+\n  b$。\n  next $c$';const spans=scan(d);
 assert.deepEqual(spans.map(x=>x.tex),['a+\nb','c']);
 assert.equal(map.mathSourcePosition(spans[0],3),d.indexOf('b$'));
});
test('unclosed single-dollar candidates cannot swallow paragraphs, siblings, code or later atoms',async()=>{
 const scan=await scanner(),fence=String.fromCharCode(96).repeat(3);
 for(const boundary of ['\n','===','# Heading','---','| x | y |\n| --- | --- |',fence+'js\ncode\n'+fence]){
   const doc='$a+\n'+boundary+'\nb$';assert.equal(scan(doc).filter(x=>x.display).length,0,JSON.stringify(boundary));
 }
 assert.deepEqual(scan('> $a+\n\nOUT $z$').map(x=>x.tex),['z']);
 assert.deepEqual(scan('- $a+\n- b$').map(x=>x.tex),[]);
 assert.deepEqual(scan('$a+\ntext $y$').map(x=>x.tex),['y']);
 assert.deepEqual(scan('$a+\n$$\nb\n$$').map(x=>[x.tex,x.display]),[['b',true]]);
 assert.deepEqual(scan('$a+\n|x|$').map(x=>x.tex),['a+\n|x|']);
 assert.equal(scan('A | B\n--- | ---\n$a | x\nb | y$').length,0);
 assert.equal(scan('$a|b\nc|d$\nX|Y\n---|---').length,1);
 assert.equal(scan('--- | ---\n$a|b\nc|d$').length,1);
 const tick=String.fromCharCode(96);
 assert.equal(scan(tick+'literal\n$a\nb$\n'+tick).length,0);
 assert.deepEqual(scan('$x\ny$\n'+tick+'literal\nA|B\n---|---\n$a\nb$\n'+tick).map(s=>s.tex),['x\ny','a\nb']);

});
test('single-dollar scanning skips escaped delimiters and keeps adjacent atoms independent',async()=>{
 const scan=await scanner();
 assert.deepEqual(scan('$\\begin{aligned}\na\\$\nb\\end{aligned}$.').map(x=>x.tex),['\\begin{aligned}\na\\$\nb\\end{aligned}']);
 assert.deepEqual(scan('$\\begin{matrix}x\\end{matrix}$ then $y$').map(x=>[x.tex,x.display]),[['\\begin{matrix}x\\end{matrix}',true],['y',false]]);
 assert.deepEqual(scan('\\$a\nb$').map(x=>x.tex),[]);
});
async function mathState(text){
 const [cm,md,inf,table,map,single]=await libraries;
 const ep=await load('src-cm6/edit-plan.js');
 const ctx={...cm,...md,...inf,...table,...map,...single,...ep,...await load('src-cm6/frontmatter.js')};
 const keys=Object.keys(ctx);
 const field=new Function(...keys,slice(main,'const a1MapSpan =','/** 派生层')+';return mathSpansField;')(...keys.map(k=>ctx[k]));
 const create=doc=>cm.EditorState.create({doc,extensions:[md.markdownContext,ep.editPlan,field]});
 return {state:create(text),field,create};
}
test('incremental multiline recognition equals a fresh scan after boundaries and suffixes change',async()=>{
 for(const [before,remove,add] of [
 ['$a\nb$bad','bad',''],
 ['$a\n\nb$','\n\n','\nx\n'],
 ['$a\n# head\nb$','# ',''],
 ['$a\nx | y\n--- | ---\nb$','--- | ---','--x | ---'],
 ['> $a\n> b$bad','bad',''],
 ['- note\n  $a+\n  b$','b$','c$'],
 ['- parent\n  - child\n    $a\n    # head\n    b$','# head','#head'],
 ['- note\n  $\\begin{aligned}\n  a&=b\n  \\end{aligned}$','a&=b','x&=b']
 ]){
   const rig=await mathState(before),at=before.indexOf(remove);
   const state=rig.state.update({changes:{from:at,to:at+remove.length,insert:add}}).state;
   assert.deepEqual(state.field(rig.field).spans,rig.create(state.doc.toString()).field(rig.field).spans,before);
   assert.ok(state.field(rig.field).spans.some(x=>x.display),before);
 }
 // Filling an empty line is a one-character edit, with no newline or dollar.
 const rig=await mathState('$a\n\nb$'),state=rig.state.update({changes:{from:3,insert:'x'}}).state;
 assert.deepEqual(state.field(rig.field).spans,rig.create(state.doc.toString()).field(rig.field).spans);
 assert.equal(state.field(rig.field).spans.length,1);
});
test('selection-only updates reuse mathematical spans and ordinary prose edits stay local',async()=>{
 const rig=await mathState('PRE\n\n> $a+\n> b$.\n\nTAIL');
 const original=rig.state.field(rig.field),selection=rig.state.update({selection:{anchor:1}}).state;
 assert.equal(selection.field(rig.field),original);
 const changed=selection.update({changes:{from:1,insert:'X'}}).state.field(rig.field);
 assert.equal(changed._incr.fullRescan,0);
});
test('editing a display after nested inline math retains its complete outer source',async()=>{
 const doc=['Start $s$.','','$$','a $p$ and $q$','edit here','$$','','End $e$.'].join('\n');
 const rig=await mathState(doc), before=rig.state.field(rig.field).spans;
 assert.ok(before.some((s,i)=>i>0 && s.to<before[i-1].to),'outer and inner spans overlap');
 const changed=rig.state.update({changes:{from:doc.indexOf('edit here')+2,insert:'x'}}).state;
 const actual=changed.field(rig.field).spans;
 assert.deepEqual(actual,rig.create(changed.doc.toString()).field(rig.field).spans);
 assert.deepEqual(actual.filter(s=>s.display).map(s=>s.tex),['a $p$ and $q$\nedxit here']);
});
test('local formula updates share stationary spans and shift multiline source positions',async()=>{
 const doc='$left$\nplain text\n$$\n  x +\n  y\n$$\n$right$';
 const rig=await mathState(doc), before=rig.state.field(rig.field).spans;
 const position=doc.indexOf('plain')+2;
 const same=rig.state.update({changes:{from:position,to:position+1,insert:'z'}}).state.field(rig.field).spans;
 assert.equal(same.length,before.length);
 same.forEach((s,i)=>assert.equal(s,before[i]));
 const changed=rig.state.update({changes:{from:position,insert:'π'}}).state;
 const shifted=changed.field(rig.field).spans;
 assert.equal(shifted[0],before[0]);
 assert.deepEqual(shifted,rig.create(changed.doc.toString()).field(rig.field).spans);
 const oldMap=before.find(s=>s.display).texMap, newMap=shifted.find(s=>s.display).texMap;
 assert.ok(oldMap.length>=2);
 assert.deepEqual(newMap.map(p=>p.docFrom),oldMap.map(p=>p.docFrom+1));
});
test('public snapshots protect the same multiline math literals',async()=>{
 const {publicMarkdown}=await load('src-cm6/public-markdown.js');
 for(const prefix of ['','> ','> > ']){
   const doc=prefix+'$\\boxed{\n'+prefix+'\\text{<!--keep-->}\n'+prefix+'}$.\n\n<!--hide-->';
   assert.equal(publicMarkdown(doc),doc.replace('<!--hide-->',''));
   const tick=String.fromCharCode(96), literal=doc.replace('<!--keep-->',tick+'literal'+tick+' <!--keep-->');
   assert.equal(publicMarkdown(literal),literal.replace('<!--hide-->',''));
 }
});


async function createHeldGlyphDrag() {
 const [{EditorState,EditorSelection,StateField,Transaction},md]=await libraries;
 const {EditorView}=await load('node_modules/@codemirror/view/dist/index.js');
 const text=['DRAG_BEGIN_32923','','$$','a+b','$$','','P00 ordinary paragraph.'].join('\n');
 const span=(await scanner())(text).find(s=>s.display);
 const glyph=span.texMap[0].docFrom;
 const region={id:'A',kind:'math',from:span.from,to:span.to,data:span};
 const constant=value=>StateField.define({create:()=>value,update:previous=>previous});
 const index=constant(region),session=constant({presentation:new Map([['A',{editing:true}]])});
 const math=constant({spans:[span]}),table=constant([]);
 // Reproduce the DOM hit at the hidden opening line break. Selection filtering and
 // pointer ownership below run the production functions against a real CM state.
 const deps={EditorState,EditorSelection,EditorView,Transaction,mathSpansField:math,tableDataField:table,
   regionIndexField:index,regionSessionField:session,quoteLead:md.quoteLead,view:null,
   regionAt:(r,pos,kind)=>kind===r.kind&&r.from<=pos&&pos<=r.to?r:null,
   renderedMathPointerPosition:()=>glyph,pointerSourcePosition:(_owner,event)=>event.pos};
 const source=slice(main,'const blockFenceLayouts','function buildBlockMath')+
   slice(main,'const mathGlyphDragStyle','function setMathPointerSelection');
 const [filter,makeStyle]=new Function(...Object.keys(deps),source+
   ';return [mathFencePointerSelection, mathGlyphDragStyle.value]')(...Object.values(deps));
 const owner={state:EditorState.create({doc:text,extensions:[index,session,math,table,filter]}),
   composing:false,posAndSideAtCoords:()=>({pos:span.from,assoc:0})};
 const down={button:0,detail:1,clientX:565,clientY:113};
 const style=makeStyle(owner,down);
 function apply(tr) {
   owner.state=tr.state;
   style.update({docChanged:tr.docChanged,transactions:[tr],state:tr.state});
 }
 function step(event) {
   const requested=style.get(event,false);
   if (!requested.eq(owner.state.selection,true)) apply(owner.state.update({selection:requested,userEvent:'select.pointer'}));
   return {requested,actual:owner.state.selection};
 }
 step(down);
 const to=pos=>step({...down,clientX:568,clientY:143,pos});
 const hidden=glyph-1, cross=text.indexOf('paragraph')+2;
 const first=to(hidden);
 assert.deepEqual(first.requested.main.toJSON(),{anchor:glyph,head:hidden});
 assert.deepEqual(first.actual.main.toJSON(),{anchor:glyph,head:glyph});
 assert.notEqual(first.requested,first.actual,'the CM filter emitted a distinct normalized selection');
 return {owner,apply,to,glyph,cross};
}

test('held glyph drag continues from its normalized display fence into later prose',async()=>{
 const h=await createHeldGlyphDrag();
 assert.deepEqual(h.to(h.cross).actual.main.toJSON(),{anchor:h.glyph,head:h.cross});
 assert.deepEqual(h.to(2).actual.main.toJSON(),{anchor:h.glyph,head:2});
});

test('held glyph drag yields after an external pointer selection, document edit or composition',async()=>{
 for (const change of ['pointer','edit','composition']) {
   const h=await createHeldGlyphDrag();
   if(change==='pointer')h.apply(h.owner.state.update({selection:{anchor:5},userEvent:'select.pointer'}));
   if(change==='edit')h.apply(h.owner.state.update({changes:{from:h.cross,insert:'!'},userEvent:'input.type'}));
   if(change==='composition')h.owner.composing=true;
   const selected=h.owner.state.selection;
   assert.ok(h.to(h.cross).actual.eq(selected),change);
   h.owner.composing=false;
   assert.ok(h.to(2).actual.eq(selected),change+' remains yielded');
 }
});

test('container display body edits keep complete owners and document-relative TeX maps',async()=>{
 const {mathSourcePosition}=await load('src-cm6/math-source-map.js');
 const prefix='---\ntitle: "$skip$"\n---\n\nold $a$\n\n';
 const suffix='\n\n> $$\n> other\n> $$\n\nlast $tail$\n';
 const cases=[
   ['> earlier\n> $$\n> x+y\n> $$','x+y',1,0,'中π',3],
   ['> > lead\n>> $$\n> >  ax = β\n> >\t n+2\n> > $$','ax',1,1,'λ',4],
   ['- parent\n  > $$\n  >  ax < b\n  >   tail\n  > $$','ax',1,1,'',4],
   ['> - parent\n>   $$\n>   ax + b\n>    tail\n>   $$','ax',1,0,'√2−',4],
   ['- parent\n  $$\n  ax\n    beta\n  $$','ax',1,0,'39',4],
   ['> $$\n> head $x$ and $y$\n> ax + b\n> tail $g$\n> $$','ax',1,0,'∑',5],
   ['> $$\n> head $ax$ and $y$\n> beta\n> $$','ax',1,0,'9',4],
   ['> $$\n> start\nax lazy\n> $$','ax',1,0,'文',4]
 ];
 for(const [body,marker,off,remove,insert,lines] of cases){
   const text=prefix+body+suffix,pos=text.indexOf(marker)+off;
   const rig=await mathState(text),first=rig.state;
   let state=first.update({selection:{anchor:pos+1,head:pos-1}}).state;
   const change=state.changes({from:pos,to:pos+remove,insert}),inverse=change.invert(state.doc);
   for(const edit of [change,inverse,change]){
     state=state.update({changes:edit}).state;
     const cached=state.field(rig.field),fresh=rig.create(state.doc.toString()).field(rig.field);
     assert.deepEqual(cached.spans,fresh.spans,body);
     assert.deepEqual(cached._incr,{fullRescan:0,localLines:lines},body);
     for(let j=0;j<cached.spans.length;j++){
       const span=cached.spans[j];for(let i=0;i<=span.tex.length;i++)
         assert.equal(mathSourcePosition(span,i),mathSourcePosition(fresh.spans[j],i),body);
     }
   }
 }
});

test('container display syntax and structural edits use authoritative recognition',async()=>{
 const cases=[
   ['> $$\n> ax+b\n> $$','ax',1,0,'$'],
   ['> $$\n> ax+b\n> $$','ax',1,0,'\n'],
   ['> $$\n> ax+b\n> $$','> ax',0,1,''],
   ['> $$\n> ax+b\n> $$','$$',1,1,''],
   ['> $$\n> ax+b\n> $$','ax',1,0,'\x60'],
   // A backslash alone can change an inner opener and consume the former
   // closing fence. The bounded scan must rediscover the complete outer pair.
   ['> lead\n> $$\n> $$a$\n> middle\n> $$\n> later\n> $$\n> final\n> $$','$$a$',3,0,'\\'],
   ['> $ax\n> middle\n> omega$','middle',1,0,'β'],
   ['> $$ax\n> middle\n> omega$$','middle',1,0,'β'],
   ['---\ntitle: "$x$"\n---\n\n> $$\n> ax\n> $$','title',2,0,'β']
 ];
 for(const [text,token,k,remove,insert] of cases){
   const rig=await mathState(text),pos=text.indexOf(token)+k;
   const next=rig.state.update({changes:{from:pos,to:pos+remove,insert}}).state,val=next.field(rig.field);
   assert.deepEqual(val.spans,rig.create(next.doc.toString()).field(rig.field).spans);
   assert.equal(val._incr.fullRescan,1,text);
 }
});

'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'), {pathToFileURL}=require('node:url');
const editor=path.resolve(__dirname,'../../../dsh-markpilot');
const file=(name)=>pathToFileURL(path.join(editor,name)).href;

test('an interior insertion preserves authoritative math data and the full container descriptors',async()=>{
  const {EditorState,StateField}=await import(file('node_modules/@codemirror/state/dist/index.js'));
  const {createRegionIndex}=await import(file('src-cm6/region-index.js'));
  const {markdownContext,blockAt}=await import(file('src-cm6/markdown-context.js'));
  const {editPlan}=await import(file('src-cm6/edit-plan.js'));
  const {createContainerContextReader}=await import(file('src-cm6/container-presentation.js'));
  const main=fs.readFileSync(path.join(editor,'src-cm6/main.js'),'utf8');
  const start=main.indexOf('function insertionMathContexts('), end=main.indexOf('const regionSessionField =',start);
  assert(start>=0 && end>start);
  const source=main.slice(start,end)+';return regionIndexField;';
  const produce=cb=>StateField.define({create:cb,update:(old,tr)=>tr.docChanged?cb(tr.state):old});
  const maths=produce(state=>({spans:[...state.doc.toString().matchAll(/\$([a-zA-Z]+)\$/g)].map(m=>({
    from:m.index,to:m.index+m[0].length,tex:m[1],texFrom:m.index+1,display:false,
  }))}));
  const marks=produce(state=>[...state.doc.toString().matchAll(/!\[i\]\(p\.png\)/g)].map(m=>({
    from:m.index,to:m.index+m[0].length,form:'md',image:{src:'p.png',alt:'i'},hides:[],
  })));
  const empty=StateField.define({create:()=>[],update:v=>v});
  const base=StateField.define({create:()=>0,update:v=>v});
  const dependencies={markdownContext,blockAt,editPlan,createContainerContextReader,
    mathSpansField:maths,inlineMarksField:marks,imgBaseField:base,
    tableDataField:empty,mermaidBlocksField:empty,markdownFenceBlocksField:empty};
  function index(incremental){
    const factory=incremental?createRegionIndex:(reader,deps)=>createRegionIndex(s=>reader(s),deps);
    return new Function('createRegionIndex',...Object.keys(dependencies),source)(factory,...Object.values(dependencies));
  }
  const reference=index(false),candidate=index(true);
  let state=EditorState.create({doc:'outside $p$\n\n> existing $a$ ![i](p.png) and $b$\n> > next $d$\n> last $z$',extensions:[
    markdownContext,editPlan,maths,marks,empty,base,reference,candidate]});
  const ident=id=>id.slice(id.indexOf(':')+1);
  function compare(){
    const left=state.field(reference),right=state.field(candidate);
    const shape=idx=>idx.regions.map(r=>({id:ident(r.id),revision:r.revision,cv:r.contextVersion,from:r.from,to:r.to,
      context:r.context,kind:r.kind,content:r.content,form:r.form}));
    assert.deepEqual(shape(right),shape(left));
    assert.deepEqual([...right.invalidated].map(ident),[...left.invalidated].map(ident));
    for(let i=0;i<right.regions.length;i++){
      const a=left.regions[i],b=right.regions[i];
      assert.equal(b.data,a.data,'fresh authoritative producer result');
      assert.equal(right.byId.get(b.id),b);
      for(let j=0;j<i;j++){
        assert.equal(b.context===right.regions[j].context,a.context===left.regions[j].context);
        assert.equal(b.context.path===right.regions[j].context.path,a.context.path===left.regions[j].context.path);
      }
    }
  }
  compare();
  const insert=()=>state.doc.toString().indexOf('$a')+2;
  for(const input of ['x','y','z']){
    state=state.update({changes:{from:insert(),insert:input}}).state;
    compare();
  }
  const prefix=state.doc.line(3).from;
  state=state.update({changes:{from:prefix,insert:'> '}}).state;
  compare();
  state=state.update({changes:[{from:1,insert:'Q'},{from:insert(),insert:'W'}]}).state;
  compare();
});

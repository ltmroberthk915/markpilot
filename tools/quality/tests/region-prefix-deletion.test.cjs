'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const test = require('node:test');

// From tools/quality/tests the checkout is automatic. An extracted candidate
// can also be checked without changing a worktree.
const root = process.env.MP_C10_TEST_ROOT || path.resolve(__dirname, '../../..');
const editor = path.join(root, 'dsh-markpilot');
const source = fs.readFileSync(process.env.MP_C10_REGION_SOURCE || path.join(editor, 'src-cm6/region-index.js'), 'utf8');
const modules = Promise.all(['state', 'commands'].map(name =>
  import(pathToFileURL(path.join(editor, 'node_modules', '@codemirror', name, 'dist/index.js')).href)));

// Each test uses independent copies of the actual module, with identical epochs.
// One uses its normal matching decision. The oracle always uses keyedPriors.
// The recorder only observes which route actually handled a published state.
function buildModule(StateField, forceKeyed) {
  let code = source.replace(/^import \{ StateField \} from '@codemirror\/state';\r?\n/m, '').replace(/^export /gm, '');
  const decision = /^(\s*)const matched = (?:shiftedPriors|insertionPriors)\(previous,rawRegions,changes\);$/m;
  assert.match(code, decision, 'production matching decision present');
  code = code.replace(decision, (line, indent) =>
    (forceKeyed ? indent+'const matched = null;' : line) + '\n' + indent+'notify(!!matched);');
  const calls = [];
  const api = new Function('StateField', 'notify', code+'\nreturn {createRegionIndex,regionAt,regionsBetween};')(StateField, x=>calls.push(x));
  return {api, calls};
}

function region(kind, from, to, extra = {}) {
  return {kind, from, to, form:kind==='code'?'literal':'inline', sourceOwned:kind==='code',
    context:{key:'flat'}, content:kind==='code'?null:['original'], data:{owner:kind}, ...extra};
}
const clone = rows=>structuredClone(rows);
const move = (rows, n)=>clone(rows).map(r=>({...r,from:r.from+n,to:r.to+n}));

function projection(index, api) {
  return {
    epoch:index.epoch, nextId:index.nextId, version:index.version, uniqueKeys:index.uniqueKeys,
    regions:index.regions, invalidated:[...index.invalidated],
    byId:[...index.byId].map(([id,r])=>[id,index.regions.indexOf(r)]),
    byKind:[...index.byKind].map(([k,rows])=>[k,rows.map(r=>r.id)]),
    maxEnds:index.maxEnds && [...index.maxEnds],
    lookups:[...index.byKind.keys()].map(k=>[k,...[0,5,10,19,28,47].map(pos=>[
      api.regionAt(index,pos,k)?.id ?? null, api.regionsBetween(index,pos,pos+6,k).map(r=>r.id)
    ])])
  };
}

test('prefix deletion uses the translated priors only for an exact unambiguous match; all remaining rows agree with the keyed oracle', async()=>{
  const [{EditorState, StateField, StateEffect}] = await modules;
  const raw = [region('math',20,35),region('code',9,18),region('math',23,25),region('math',41,41)];
  const change = {from:1,to:4};
  const ambiguous = [region('math',11,16),region('math',11,16)];
  const single = [region('code',9,17)];
  const cases = [
    ['strict prefix deletion', raw, change, move(raw,-3), true],
    ['producer changed context and content', raw, change, move(raw,-3).map((r,i)=>i===0?{...r,content:['changed'],context:{key:'new'}}:r), true],
    ['source ownership changed',single,change,[region('code',6,14,{sourceOwned:false,content:'literal'})],false],
    ['producer changed kind',single,change,[region('math',6,14)],false],
    ['producer changed form',single,change,[region('code',6,14,{form:'other'})],false],
    ['producer changed one endpoint',single,change,[region('code',6,15)],false],
    ['kind returned in a different order',raw,change,move(raw,-3).reverse(),false],
    ['new region count',raw,change,move(raw.slice(1),-3),false],
    ['duplicate previous keys',ambiguous,change,[region('math',8,13),region('math',11,16)],false],
    ['same duplicates remain ambiguous',ambiguous,change,move(ambiguous,-3),false],
    ['duplicate current keys',[region('math',11,16),region('math',14,19)],change,move(ambiguous,-3),false],
    ['empty previous and next',[],change,[],false],
    ['deletion ending on zero-length region',[region('math',4,4),region('code',4,12)],change,[region('math',1,1),region('code',1,9)],false],
    ['deletion ending exactly on real region',single,{from:4,to:9},[region('code',4,12)],false],
    ['partial overlap with source owner',single,{from:6,to:12},[region('code',6,11)],false],
    ['complete deletion of source owner',single,{from:9,to:17},[region('code',9,9)],false],
    ['prefix replacement',single,{from:1,to:4,insert:'x'},move(single,-2),false],
    ['overlapping replacement',single,{from:11,to:14,insert:'z'},[region('code',9,15)],false],
    ['two disjoint prefix deletes',single,[{from:0,to:1},{from:4,to:6}],move(single,-3),false],
    ['same-sized replacement followed by prefix delete',single,[{from:0,to:1,insert:'z'},{from:4,to:6}],move(single,-2),false],
    ['unchanged existing prefix insertion',raw,{from:1,insert:'xy'},move(raw,2),true],
    ['existing literal right boundary insertion',single,{from:17,insert:'x'},[region('code',9,18)],false],
  ];
  for (const owns of [true,false]) for (const [name,before,changes,after,expected] of cases) {
    const pair=[];
    for(const forced of [false,true]){
      const {api,calls}=buildModule(StateField,forced), replace=StateEffect.define();
      const drafts=StateField.define({create:()=>clone(before), update:(value,tr)=>tr.effects.find(e=>e.is(replace))?.value??value});
      const field=api.createRegionIndex(s=>clone(s.field(drafts)),[],owns);
      const state=EditorState.create({doc:'x'.repeat(70),extensions:[drafts,field]});
      const old=state.field(field), receipt=structuredClone(projection(old,api));
      const next=state.update({changes,effects:replace.of(after)}).state.field(field);
      assert.equal(calls.at(-1), !forced && expected, name+' matching route');
      assert.deepEqual(projection(old,api),receipt,name+' previous immutable index');
      const afterState=projection(next,api);
      if(name==='producer changed context and content'){
        const prior=old.regions.find(r=>r.from===20), updated=next.byId.get(prior.id);
        assert.equal(updated.revision,prior.revision+1);assert.equal(updated.contextVersion,prior.contextVersion+1);
        assert.ok(next.invalidated.has(prior.id));assert.equal(next.byId.get(old.byKind.get('code')[0].id).revision,0);
      }
      pair.push(afterState);
    }
    assert.deepEqual(pair[0],pair[1],name+' public identities/invalidations/queries');
  }
});

test('real CM history repeatedly restores the correct identity, version and coordinates after prefix deletion',async()=>{
  const [{EditorState,StateField},{history,undo,redo}]=await modules;
  function trace(forceKeyed) {
    const {api,calls}=buildModule(StateField,forceKeyed);
    const field=api.createRegionIndex(state=>{
      const source=state.doc.toString(), a=source.indexOf('$x$'), b=source.indexOf('code');
      return [region('code',b,b+4),region('math',a,a+3)];
    },[],true);
    let state=EditorState.create({doc:'title\n\n$x$ and code',extensions:[history(),field]});
    const view={get state(){return state},dispatch(tr){state=tr.state}};
    const rows=[], capture=()=>rows.push(structuredClone(projection(state.field(field),api)));
    capture();
    view.dispatch(state.update({changes:{from:5,insert:'y'},userEvent:'input.type'}));capture();
    for (let i=0;i<3;i++){assert.ok(undo(view));capture();assert.ok(redo(view));capture();}
    const before=state.field(field);view.dispatch(state.update({selection:{anchor:1}}));assert.strictEqual(state.field(field),before);
    assert.equal(state.doc.toString(),'titley\n\n$x$ and code');
    if(!forceKeyed)assert.deepEqual(calls,[false,true,true,true,true,true,true,true]);
    for(const s of rows)assert.deepEqual(s.invalidated,s.version===0?s.regions.map(r=>r.id).reverse():[]);
    return rows;
  }
  assert.deepEqual(trace(false),trace(true));
});

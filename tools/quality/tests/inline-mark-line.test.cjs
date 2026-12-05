'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const project=path.resolve(__dirname,'../../../dsh-markpilot');
test('ordinary local inline edits preserve stable ordering and all shifted mark coordinates',()=>{
  const source=fs.readFileSync(path.join(project,'src-cm6/main.js'),'utf8');
  const a=source.indexOf('function shiftInlineMark('),b=source.indexOf('const inlineMarksField =',a);
  assert(a>=0 && b>a);
  const replace=new Function(source.slice(a,b)+';return replaceInlineMarkLine;')();
  const first={from:0,to:7,hides:[[0,1],[6,7]]}, last={from:29,to:40,uInner:[31,37],hides:[[29,31],[37,40]]};
  const image={from:42,to:56,hides:[],payload:[47,51],editFrom:44,image:{src:'keep'}};
  const oldLocal={from:13,to:17,hides:[[13,14]]}, before={from:10,to:20}, after={from:10,to:23};
  const nextLocal={from:2,to:8,hides:[[2,3],[7,8]]};
  // The full scanner can emit a later-ranked comment before earlier source marks.
  const previous=[image,last,oldLocal,first],oldJSON=JSON.stringify(previous);
  const got=replace(previous,[nextLocal],before,after,3);
  assert.equal(got[0],first);
  assert.deepEqual(got,[first,{from:12,to:18,hides:[[12,13],[17,18]]},
    {from:32,to:43,uInner:[34,40],hides:[[32,34],[40,43]]},
    {from:45,to:59,hides:[],payload:[50,54],editFrom:47,image:{src:'keep'}}]);
  assert.equal(JSON.stringify(previous),oldJSON);
  const sameLength=replace(previous,[nextLocal],before,before,0);
  assert.strictEqual(sameLength.at(-1),image);
  assert.strictEqual(sameLength.at(-2),last);
});

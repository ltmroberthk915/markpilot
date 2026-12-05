'use strict';
const fs=require('node:fs'),path=require('node:path'),test=require('node:test'),assert=require('node:assert/strict'),{pathToFileURL}=require('node:url');
const root=path.resolve(__dirname,'../../..'),builder=require('../../vendor/build-codemirror-view.cjs');
test('maintained view is deterministic and preserves upstream selection and tall-block coverage logic',()=>{
 const generated=builder.generate().text,file=path.join(root,'dsh-markpilot/renderer/vendor/codemirror/view.js');
 assert.equal(generated,fs.readFileSync(file,'utf8'));
 const upstream=fs.readFileSync(path.join(root,'dsh-markpilot/node_modules/@codemirror/view/dist/index.js'),'utf8');
 for(const [start,end] of [['    viewportIsAppropriate(', '    mapLineGaps('],['    updateForViewport()', '    updateScaler()']]){
  const section=text=>text.slice(text.indexOf(start),text.indexOf(end,text.indexOf(start)));
  assert(section(upstream).length>100);assert.equal(section(generated),section(upstream));
 }
 assert.equal((generated.match(/const margin = this.state.facet\(viewportMargin\)/g)||[]).length,1);
});
test('public viewport budget retains upstream default and finite 300..1000 bounds',async()=>{
 const {EditorState}=await import(pathToFileURL(path.join(root,'dsh-markpilot/node_modules/@codemirror/state/dist/index.js')).href);
 const {EditorView}=await import(pathToFileURL(path.join(root,'dsh-markpilot/renderer/vendor/codemirror/view.js')).href);
 const field=EditorView.viewportMargin;
 assert.equal(EditorState.create().facet(field),1000);
 for(const [input,expected] of [[300,300],[400,400],[200,300],[-1,300],[2000,1000],[NaN,1000],[Infinity,1000]]){
  assert.equal(EditorState.create({extensions:[field.of(input)]}).facet(field),expected);
 }
});

test('a short decorated heading never sets the estimated height of ordinary lines',()=>{
 const viewSource=builder.generate().text;
 const start=viewSource.indexOf('    measureTextSize() {');
 const end=viewSource.indexOf('    computeBlockGapDeco()',start);
 assert(start>0 && end>start);
 const base={class:'cm-line'};
 const line=(attrs,height)=>({
  attrs,length:4,isLine:()=>true,dom:{getBoundingClientRect:()=>({height})},
  children:[{text:'Text',isText:()=>true,dom:{width:28,height:16}}]
 });
 const measure=new Function('lineBaseAttrs','clientRectsFor','return ({'+viewSource.slice(start,end)+'}).measureTextSize;')(base,dom=>[dom]);
 const tiles=[line({class:'cm-line mp-h1'},48),line(base,25)];
 const sample=measure.call({tile:{blockTiles(scan){for(const tile of tiles){const result=scan(tile);if(result)return result;}}}});
 assert.deepEqual(sample,{lineHeight:25,charWidth:7,textHeight:16});
});

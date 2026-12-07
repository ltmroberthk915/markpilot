'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const {pathToFileURL}=require('node:url');
const source=import(pathToFileURL(path.resolve(__dirname,'../../../dsh-markpilot/src-cm6/cell-source-map.js')).href);

test('literal table pipes have distinct DOM and source boundaries',async()=>{
 const {mappedCellSource,cellSourceOffset,cellTextOffset}=await source;
 const mapped=mappedCellSource('a\\|b');assert.equal(mapped.text,'a|b');assert.deepEqual(mapped.offsets,[0,1,3,4]);
 assert.deepEqual([0,1,2,3].map(p=>cellSourceOffset(mapped,p)),[0,1,3,4]);
 assert.deepEqual([0,1,3,4].map(p=>cellTextOffset(mapped,p)),[0,1,2,3]);
 assert.equal(cellTextOffset(mapped,2,-1),1);assert.equal(cellTextOffset(mapped,2,1),2);
 assert.equal(cellSourceOffset(mapped,999),4);assert.equal(cellTextOffset(mapped,-1),0);
});

test('display-only table text agrees with editable UTF-16 decoding', async () => {
 const {displayCellText, mappedCellSource} = await source;
 const parts = ['', '|', '\\', '\\|', '\\\\|', '\r\n', '\u0000', '<br>', '😀', 'e\u0301'];
 for (const left of parts) for (const right of parts) {
   const cell = left + right;
   assert.equal(displayCellText(cell), mappedCellSource(cell).text);
 }
});

test('a following character and selected deletion preserve the pipe escape',async()=>{
 const {cellTextChange}=await source;
 assert.deepEqual(cellTextChange('a\\|b','a|Xb'),{from:3,to:3,insert:'X',source:'a\\|Xb'});
 assert.deepEqual(cellTextChange('a\\|Xb','aXb'),{from:1,to:3,insert:'',source:'aXb'});
 assert.deepEqual(cellTextChange('ab','a|b'),{from:1,to:1,insert:'\\|',source:'a\\|b'});
 assert.equal(cellTextChange('a\\|b','a|b'),null);
});

test('visible backslashes and TeX remain literal while table escapes round trip',async()=>{
 const {mappedCellSource,encodeCellText,cellTextChange}=await source;
 const raw='a\\\\|b \\alpha \\$ <br> **bold**';
 const mapped=mappedCellSource(raw);assert.equal(mapped.text,'a\\|b \\alpha \\$ <br> **bold**');assert.equal(encodeCellText(mapped.text),raw);
 assert.deepEqual(cellTextChange('ab','a\\|b'),{from:1,to:1,insert:'\\\\|',source:'a\\\\|b'});
 assert.equal(cellTextChange(raw,mapped.text),null);
});

test('astral characters and multiple pipes use UTF-16 offsets',async()=>{
 const {mappedCellSource,cellSourceOffset,cellTextChange}=await source;
 const raw='🙂\\|甲\\|z',mapped=mappedCellSource(raw);assert.equal(mapped.text,'🙂|甲|z');assert.deepEqual(mapped.offsets,[0,1,2,4,5,7,8]);
 assert.equal(cellSourceOffset(mapped,3),4);
 assert.deepEqual(cellTextChange(raw,'🙂|X甲|z'),{from:4,to:4,insert:'X',source:'🙂\\|X甲\\|z'});
});

test('leading, trailing, and empty cell text retain exact source changes',async()=>{
 const {mappedCellSource,encodeCellText,cellTextChange}=await source;
 assert.equal(encodeCellText('|x|'),'\\|x\\|');assert.deepEqual(mappedCellSource(''),{text:'',offsets:[0]});
 assert.deepEqual(cellTextChange('\\|x\\|',''),{from:0,to:5,insert:'',source:''});
 assert.deepEqual(cellTextChange('  x  ','  y  '),{from:2,to:3,insert:'y',source:'  y  '});
});

test('adjacent HTML breaks keep both sides of each original tag in the editable projection', async () => {
 const {mappedEditableCell,cellSourceOffset,cellTextOffset,cellTextChange}=await source;
 const raw='  A\\|B<br><BR /><br/>末  ', mapped=mappedEditableCell(raw);
 assert.equal(mapped.text,'  A|B\n\n\n末  ');
 assert.deepEqual(mapped.offsets,[0,1,2,3,5,6,10,16,21,22,23,24]);
 for (const [i,offset] of mapped.offsets.entries()) {
   assert.equal(cellSourceOffset(mapped,i),offset);
   assert.equal(cellTextOffset(mapped,offset),i);
 }
 assert.equal(cellTextOffset(mapped,13,-1),6);
 assert.equal(cellTextOffset(mapped,13,1),7);
 assert.equal(cellTextChange(raw,mapped.text,mapped),null);
 assert.deepEqual(cellTextChange(raw,mapped.text.replace('\n\n','\n字\n'),mapped),
   {from:10,to:10,insert:'字',source:'  A\\|B<br>字<BR /><br/>末  '});
 assert.equal(cellTextChange(raw,'  A|B\n末  ',mapped).source,'  A\\|B<br>末  ');
 const remaining='  A|B\n\n末  ';
 for (const [caret,deleted] of [[5,'<br>'],[6,'<BR />'],[7,'<br/>']]) {
   assert.equal(cellTextChange(raw,remaining,mapped,caret).source,raw.replace(deleted,''));
 }
});

test('typing a tag, typing inside inline code, and inserting a line keep the selection in Markdown coordinates', async () => {
 const {mappedEditableCell,cellTextChange,editedCellSourceOffset,cellTextOffset}=await source;
 const tick=String.fromCharCode(96), raw=tick+'<br>'+tick+'<BR />A<br',old=mappedEditableCell(raw);
 assert.equal(old.text,tick+'<br>'+tick+'\nA<br');
 const typed=old.text+'>Z',change=cellTextChange(raw,typed,old),mapped=mappedEditableCell(change.source);
 assert.equal(change.source,raw+'>Z');
 assert.equal(mapped.text,tick+'<br>'+tick+'\nA\nZ');
 assert.equal(cellTextOffset(mapped,editedCellSourceOffset(old,typed,change,typed.length-1)),mapped.text.length-1);
 assert.equal(editedCellSourceOffset(old,typed,change,typed.length),change.source.length);
 assert.equal(cellTextChange(raw,old.text.replace('A','新|\nA'),old).source,tick+'<br>'+tick+'<BR />新\\|<br>A<br');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createEditIsolation} from '../lib/edit-isolation.js';

let loader;
globalThis.window = {__ModuleLoader__: {load: mod => { loader = mod; }}};
await import('../lib/client.js');
const {createLiveEditSource} = loader.factory(() => ({})).__test;

test('first reasoning delta reaches only its viewer before completion; reopening catches up', async () => {
  const first = Promise.withResolvers(), resume = Promise.withResolvers();
  const stored = [];
  const edit = createEditIsolation({
    ctx: {get: () => ({async *stream() {
      yield {type:'reasoning-delta',index:0,text:'One'};
      first.resolve();
      await resume.promise;
      yield {type:'reasoning-delta',index:0,text:' two'};
      yield {type:'block-end',index:0,block:{type:'reasoning',text:'One two.'}};
      yield {type:'text-delta',text:'{"replacements":["updated"]}'};
      yield {type:'finish',reason:{kind:'stop'}};
    }})},
    documents: {captureSelection:async () => ({ok:true,value:{selectionId:'sel',originRevision:'r'}}),
      readReviewBuffer:async () => ({revision:'r',text:'private original'})},
    proposals: {saveEditReceipt:async row => { stored.push(row); return {ok:true}; },
      stage:async p => ({ok:true,value:{items:[{id:p.requestId+':0'}]}})},
  });
  const sid = 'current', other = [], live = [], resumed = [];
  const leaveOther = edit.subscribeProgress('other', row => other.push(row));
  const leave = edit.subscribeProgress(sid, row => live.push(row));
  const prep = await edit.prepare({sessionId:sid,path:'note.md',intent:'edit',ranges:[{from:0,to:16,text:'private original'}]});
  const {nonce, rpcId, marker} = prep.value;
  await edit.arm({nonce,text:'sel'});
  const msg = {id:'msg',role:'user',source:{kind:'user',rpcId},content:[{type:'text',text:marker.trimEnd()}]};
  const done = edit.preStep({agent:{id:sid,session:{}},turn:1,step:1,messages:[msg],
    modelSelection:{provider:'fixture',model:'local'}}, async () => ({kind:'enter',messages:[msg]}));
  await first.promise;
  assert.equal(live.at(-1).reasoning,'One');
  assert.equal(live.at(-1).status,'running');
  assert.equal(JSON.stringify(live).includes('private original'),false);
  leave();
  const leaveResumed = edit.subscribeProgress(sid, row => resumed.push(row));
  assert.equal(resumed[0].reasoning,'One');
  resume.resolve();
  await done;
  assert.equal(resumed.at(-1).reasoning,'One two.');
  assert.equal(resumed.at(-1).status,'done');
  assert.equal(stored.at(-1).reasoning,'One two.');
  assert.deepEqual(other,[null]);
  leaveResumed();
  leaveOther();
});

test('one live connection is shared, stale session events are ignored and history takes over once', () => {
  const streams = [];
  const store = createLiveEditSource('a', url => {
    const s = {url,close(){ this.closed = true; }};
    streams.push(s); return s;
  });
  const leave = store.subscribe(() => {});
  const second = store.subscribe(() => {});
  assert.equal(streams.length,1);
  const stream = streams[0], emit = value => stream.onmessage({data:JSON.stringify(value)});
  const running = {sessionId:'a',requestId:'r',turn:1,status:'running',reasoning:'visible'};
  emit({...running,sessionId:'b'});
  assert.equal(store.getSnapshot(),null);
  emit(running);
  assert.deepEqual(store.getSnapshot(),running);
  emit({...running,status:'done'});
  assert.equal(store.getSnapshot().reasoning,'visible');
  store.handOff('r');
  emit({...running,status:'done'});
  assert.equal(store.getSnapshot(),null);
  leave();
  assert.ok(!stream.closed);
  second();
  assert.ok(stream.closed);
  emit({...running,requestId:'later'});
  assert.equal(store.getSnapshot(),null);
});

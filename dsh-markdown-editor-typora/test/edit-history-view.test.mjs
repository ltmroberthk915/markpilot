import test from 'node:test';
import assert from 'node:assert/strict';

let registered;
globalThis.window = { __ModuleLoader__: { load: mod => { registered = mod; } } };
await import('../lib/client.js');
const { editTurnReceipt } = registered.factory(() => ({})).__test;
const uuid = '12345678-abcd-1234-abcd-123456789abc';
const type = 'plugin:markpilot/edit-receipt';
const event = (seq, type, data = {}) => ({ type: 'event', event: { seq, type, data } });
const turn = {turn: 1, start: {seq: 4}, end: {seq: 9}};
const marker = {role: 'user', source: {kind: 'user', rpcId: 'mp-edit:' + uuid},
  content: [{type: 'text', text: '[[mp-edit:' + uuid + ']]\n'}]};

test('reopening an isolated first turn reads the same durable request id', () => {
  const events = [event(3,'agent/inbox/spliced',{inserted:[marker]}),event(4,'turn/start'),
    event(5,'agent/inbox/spliced',{removedCount:1}),event(9,'turn/end')];
  const expected = {id:uuid,mixed:false};
  assert.deepEqual(editTurnReceipt(events,turn), expected);
  assert.deepEqual(editTurnReceipt(JSON.parse(JSON.stringify(events)),turn), expected);
});

test('normal DSH receipts suppress duplicate request and result but keep recorded reasoning', () => {
  const entries = [event(4,'turn/start'),event(5,'user/message',{id:'mp-edit-user-' + uuid}),
    event(6,'user/message',{id:'mp-edit-result-' + uuid}),event(9,'turn/end')];
  assert.deepEqual(editTurnReceipt(entries,turn), {id:uuid,native:true});
});

test('typed receipts from previously repaired chat logs are visible', () => {
  const receipt = (id,text) => ({id,content:[{type:'text',text}]});
  const entries = [event(4,'turn/start'),event(5,type,receipt('mp-edit-user-' + uuid,'请求')),
    event(7,type,receipt('mp-edit-result-' + uuid,'回执')),event(9,'turn/end')];
  assert.deepEqual(editTurnReceipt(entries,turn), {instruction:'请求',result:'回执'});
});

test('an empty old edit only looks up the exact waking request; an ordinary model turn is left alone', () => {
  const before = event(3,'agent/inbox/spliced',{inserted:[marker]});
  const bounds = [event(4,'turn/start'),event(5,'agent/inbox/spliced',{removedCount:1}),event(9,'turn/end')];
  assert.deepEqual(editTurnReceipt([before,...bounds],turn), {id:uuid,mixed:false});
  assert.deepEqual(editTurnReceipt([before,bounds[0],event(6,'step/start'),bounds[2]],turn), {id:uuid,mixed:true});
  assert.equal(editTurnReceipt([bounds[0],event(6,'step/start'),bounds[2]],turn), null);
  assert.equal(editTurnReceipt([event(1,'agent/inbox/spliced',{inserted:[marker]}),event(2,'turn/end'),...bounds],turn), null);
});

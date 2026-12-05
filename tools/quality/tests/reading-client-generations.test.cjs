'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createReadingClient } = require('../../../MarkPilot-CM6/shell/reading-position-client.js');
const anchor = line => ({line, ch: 0, fraction: 0});
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return {promise, resolve}; }

test('a late restore cannot alter a newly attached document', async () => {
  const oldRestore = deferred(), started = deferred(), newLoad = deferred();
  let arms = 0;
  const engine = {
    armReadingPosition() { arms++; return true; },
    onReadingPositionChange() { return () => {}; },
    applyReadingPosition() { started.resolve(); return oldRestore.promise; },
  };
  const client = createReadingClient({getEngine: () => engine,
    load: ({path}) => path === 'a' ? {anchor:anchor(16)} : newLoad.promise});
  const a = client.attach({path:'a', documentId:'1'});
  await started.promise;
  const b = client.attach({path:'b', documentId:'2'});
  oldRestore.resolve({ok:true, anchor:anchor(16)});
  assert.equal((await a).reason, 'stale');
  assert.equal(client.inspect().phase, 'loading');
  assert.equal(client.inspect().anchor, null);
  assert.equal(arms, 2);
  newLoad.resolve(null);
  await b;
  assert.equal(client.inspect().phase, 'armed');
});

test('a scroll during the initial load is saved and the final flush keeps the engine sequence', async () => {
  const initialLoad = deferred(), saved = deferred();
  let listener, arms = 0, final;
  const engine = {
    armReadingPosition() { arms++; return true; },
    onReadingPositionChange(fn) { listener = fn; return () => {}; },
    flushReadingPosition() { return {anchor:anchor(21), at:200, seq:10}; },
  };
  const client = createReadingClient({getEngine:() => engine, load:() => initialLoad.promise,
    save:payload => {saved.resolve(payload);}, flush:payload => {final = payload;}});
  const attach = client.attach({path:'m.md', documentId:'one'});
  listener({anchor:anchor(6), seq:9, at:100});
  assert.equal((await saved.promise).seq, 9);
  initialLoad.resolve(null);
  await attach;
  client.flush('close', {sync:true});
  assert.equal(arms, 1);
  assert.equal(final.seq, 10);
  assert.equal(final.sampleAt, 200);
  assert.deepEqual(final.anchor, anchor(21));
});

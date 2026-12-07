'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const test = require('node:test');

const editor = path.resolve(__dirname, '../../../dsh-markpilot');
const url = file => pathToFileURL(path.join(editor, file)).href;
const modules = Promise.all([
  import(url('node_modules/@codemirror/state/dist/index.js')),
  import(url('src-cm6/region-index.js')),
]);
const context = Object.freeze({key: 'flat'});

function math(from, to) {
  return {kind:'math', form:'inline', from, to, data:{}, content:'x', context, id:null, revision:0, contextVersion:0};
}

function code(from, to) {
  return {kind:'code', form:'`', from, to, sourceOwned:true, content:null, context, data:{}};
}

test('a prefix deletion translates later regions and retires zero-length regions consumed at its boundary', async () => {
  const f = await fixture([math(26, 31), code(9, 18)], true);
  const [codeId, mathId] = f.initial.regions.map(r => r.id);
  const shifted = f.edit([math(23, 28), code(6, 15)], {from:1, to:4});
  assert.deepEqual(shifted.regions.map(r => r.id), [codeId, mathId]);
  assert.deepEqual([...shifted.invalidated], []);
  assert.equal(shifted.byId.get(codeId).revision, 0);
  assert.equal(f.initial.byId.get(mathId).from, 26);

  const boundary = await fixture([math(4, 4), code(4, 8)], true);
  const [retained, retired] = boundary.initial.regions.map(r => r.id);
  const atEnd = boundary.edit([math(1, 1), code(1, 5)], {from:1, to:4});
  assert.equal(atEnd.byKind.get('code')[0].id, retained);
  assert.notEqual(atEnd.byKind.get('math')[0].id, retired);
  assert.ok(atEnd.invalidated.has(retired));
});

async function fixture(initialRows, ownsRows = false) {
  const [{EditorState, StateEffect, StateField}, {createRegionIndex}] = await modules;
  const replaceRows = StateEffect.define();
  const producer = StateField.define({
    create: () => initialRows,
    update: (rows, tr) => tr.effects.find(effect => effect.is(replaceRows))?.value ?? rows,
  });
  const index = ownsRows
    ? createRegionIndex(state => state.field(producer), [], true)
    : createRegionIndex(state => state.field(producer));
  let state = EditorState.create({doc:'x'.repeat(64), extensions:[producer, index]});
  return {
    initial: state.field(index),
    edit(rows, changes) {
      state = state.update({changes, effects:replaceRows.of(rows)}).state;
      return state.field(index);
    },
  };
}

test('the desktop collector transfers its array and only its unpublished drafts', async () => {
  const left = code(1, 4), right = math(20, 23), raw = [right, left];
  const f = await fixture(raw, true), initial = f.initial;
  assert.equal(initial.regions, raw);
  assert.equal(initial.regions[0], left);
  assert.equal(initial.regions[1], right);
  assert.equal(initial.byId.get(right.id), right);
  const rightId = right.id;
  Object.freeze(initial.regions);
  Object.freeze(left);
  Object.freeze(right);

  const moved = math(21, 24), nextRaw = [moved, left];
  const after = f.edit(nextRaw, {from:8, insert:'x'});
  assert.equal(after.regions, nextRaw);
  assert.equal(after.regions[0], left);
  assert.equal(after.byId.get(rightId), moved);
  assert.equal(initial.byId.get(rightId), right);
  assert.equal(initial.byId.get(rightId).from, 20);
  assert.equal(moved.from, 21);
  assert.equal(after.invalidated.size, 0);

  const second = (await fixture([right], true)).initial;
  assert.notEqual(second.regions[0], right, 'a published object can arrive in a different index');
  assert.notEqual(second.regions[0].id, rightId);
  assert.equal(right.id, rightId);
});

test('a published literal region gets a new object for an equal-length content revision', async () => {
  const f = await fixture([code(1, 9)], true), previous = f.initial.regions[0];
  Object.freeze(previous);
  const after = f.edit([previous], {from:3, to:4, insert:'z'});
  assert.notEqual(after.regions[0], previous);
  assert.equal(after.regions[0].id, previous.id);
  assert.equal(previous.revision, 0);
  assert.equal(after.regions[0].revision, 1);
  assert.equal(after.invalidated.has(previous.id), true);
});

test('a non-owning producer can share frozen input arrays and drafts across builds', async () => {
  const second = Object.freeze(math(20, 23)), first = Object.freeze(code(1, 4));
  const borrowed = Object.freeze([second, first]);
  for (let i = 0; i < 2; i++) {
    const index = (await fixture(borrowed)).initial;
    assert.notEqual(index.regions, borrowed);
    assert.notEqual(index.regions[0], first);
    assert.notEqual(index.regions[1], second);
    assert.equal(index.regions[0].data, first.data);
    assert.equal(index.regions[1].data, second.data);
    assert.equal(borrowed[0], second);
    assert.equal(second.id, null);
    assert.equal(first.id, undefined);
  }
});

test('ambiguous successor and predecessor keys keep a stable order and retire both previous identities', async () => {
  const first = math(5, 8), second = math(20, 23);
  const f = await fixture([second, first], true);
  const retired = f.initial.regions.map(row => row.id);
  f.initial.regions.forEach(Object.freeze);
  const left = math(21, 24), right = math(21, 24);
  const ambiguous = f.edit([left, right], {from:10, insert:'x'});
  assert.equal(ambiguous.uniqueKeys, false);
  const [leftRegion, rightRegion] = ambiguous.regions;
  assert.equal(leftRegion.data, left.data);
  assert.equal(rightRegion.data, right.data);
  assert.notEqual(leftRegion.id, rightRegion.id);
  assert.deepEqual([...ambiguous.invalidated], [leftRegion.id, rightRegion.id, ...retired]);
  assert(retired.every(id => !ambiguous.byId.has(id)));
  Object.freeze(leftRegion);
  Object.freeze(rightRegion);

  const row = math(22, 25), added = math(40, 43);
  const unique = f.edit([added, row], {from:1, insert:'q'});
  assert.equal(unique.uniqueKeys, true);
  const [rowRegion, addedRegion] = unique.regions;
  assert.equal(rowRegion.data, row.data);
  assert.equal(addedRegion.data, added.data);
  assert(!unique.byId.has(leftRegion.id) && !unique.byId.has(rightRegion.id));
  assert.deepEqual([...unique.invalidated], [addedRegion.id, rowRegion.id, leftRegion.id, rightRegion.id]);
  assert.equal(ambiguous.byId.get(leftRegion.id), leftRegion);
  assert.equal(ambiguous.byId.get(rightRegion.id), rightRegion);
});


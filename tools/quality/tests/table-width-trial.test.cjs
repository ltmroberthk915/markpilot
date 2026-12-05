'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '../../../dsh-markpilot/src-cm6/table-widths.js');
const source = fs.readFileSync(sourcePath, 'utf8').replace(/^export (?=function )/gm, '');

function fixture(expectedRows = 2) {
  const frames = new Map(), requests = [], writes = [], rows = [];
  const view = {requestMeasure(request) { requests.push(request); }};
  let frameId = 0, styleReads = 0;
  const env = {
    requestAnimationFrame(callback) { frames.set(++frameId, callback); return frameId; },
    cancelAnimationFrame(id) { frames.delete(id); },
    document: {fonts: {status: 'loaded'}},
    getComputedStyle() { styleReads++; throw Error('An ineligible table must not read layout'); },
  };
  const {registerTableWidths} = vm.runInNewContext(source + '\n({registerTableWidths})', env);

  function add(cells = {present: true, unsupported: false}, signature = 'one', ordinal = rows.length) {
    const table = {
      isConnected: true,
      querySelector(selector) {
        if (selector === 'th,td') return cells.present ? {} : null;
        // The browser implements this CSS match. The fixture controls the result
        // and verifies which DOM contract the scheduler asks the browser about.
        assert(selector.includes(':is(th,td).mp-cell-editing'));
        const match = selector.match(/:not\(([^()]*)\)/);
        assert(match);
        assert.deepEqual(match[1].split(',').map(s => s.trim()).sort(),
          ['a','b','code','em','i','s','span[data-mp-text-from]','strong','u'].sort());
        return cells.unsupported ? {} : null;
      },
    };
    const row = {cells, signature, active: false, valid: true};
    rows.push(row);
    row.member = registerTableWidths(view, {
      key: 'grid', signature, rowCount: expectedRows, ordinal, table,
      source: () => row.signature, generation: () => 1,
      valid: () => row.valid, active: () => row.active,
      apply(vector) { writes.push([ordinal, Array.from(vector)]); }
    });
    row.fit = () => row.member.fit(720, 1, [40,60]);
    return row;
  }

  function frame() {
    for (const [id, run] of [...frames]) if (frames.delete(id)) run();
  }
  return {add, frame, frames, requests, writes, styleReads: () => styleReads};
}

test('an unsupported row retains baseline widths without reserving a CodeMirror layout frame', () => {
  for (const invalid of [{present:true, unsupported:true}, {present:false, unsupported:false}]) {
    const f = fixture(), first = f.add(), last = f.add(invalid);
    first.fit(); last.fit(); f.frame();
    assert.equal(f.requests.length, 0);
    assert.equal(f.styleReads(), 0);
    assert.deepEqual(f.writes, [[0,[40,60]],[1,[40,60]]]);
    first.fit(); last.fit();
    assert.equal(f.frames.size, 0, 'one failed eligibility decision per unchanged input');
  }
});

test('complete supported rows still reserve a trial and revalidate live DOM before any measurement', () => {
  const f = fixture(), first = f.add();
  first.fit(); f.frame();
  assert.equal(f.requests.length, 0, 'the group is incomplete');
  const last = f.add();
  last.fit(); f.frame();
  assert.equal(f.requests.length, 1, 'a later row can complete an eligible group');
  first.cells.unsupported = true;
  const trial = f.requests[0];
  assert.equal(trial.read(), null);
  assert.equal(f.styleReads(), 0, 'the live row changed between scheduling and the read phase');
  trial.write(null);
  first.fit(); last.fit();
  assert.equal(f.frames.size, 0);
});

test('a changed source can retry after an earlier rejected width trial', () => {
  const f = fixture(1), first = f.add({present:true, unsupported:true});
  first.fit(); f.frame();
  assert.equal(f.requests.length, 0);
  first.cells.unsupported = false;
  first.signature = 'two';
  first.fit(); f.frame();
  assert.equal(f.requests.length, 1);
});

test('a replaced row cannot overwrite the current width or cancel its queued frame', () => {
  const f = fixture(), oldRow = f.add(), sibling = f.add();
  oldRow.fit(); sibling.fit();
  const replacement = f.add(undefined, 'one', 0);
  replacement.fit();
  assert.equal(oldRow.member.fit(310, 1, [25,75]), false);
  oldRow.member.dispose();
  assert.equal(f.frames.size, 1);
  f.frame();
  assert.equal(f.requests.length, 1);
});

test('replacing a row invalidates measurements that captured its old DOM', () => {
  const f = fixture(1), oldRow = f.add();
  oldRow.fit(); f.frame();
  const stale = f.requests.shift();
  const replacement = f.add(undefined, 'one', 0);
  replacement.fit(); oldRow.member.dispose();
  assert.equal(stale.read(), null);
  stale.write(null);
  f.frame();
  assert.equal(f.requests.length, 1);
  replacement.member.dispose();
  assert.equal(f.requests[0].read(), null);
});


import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createProposalReview } from '../lib/proposal-review.js';

function fixture(t, text) {
  const dir = mkdtempSync(join(tmpdir(), 'mp-proposal-')),
    path = join(dir, 'note.md');
  writeFileSync(path, text);

  let version = 0,
    writes = 0,
    svc;
  const readLive = async (p) => {
    assert.equal(p, path);
    return { canonical: path, text, revision: String(version) };
  };
  const applyLive = async (p, r, edits) => {
    assert.equal(p, path);
    assert.equal(r, String(version));
    for (const e of edits.toReversed()) text = text.slice(0, e.from) + e.insert + text.slice(e.to);
    writes++;
    version++;
    return { saved: false };
  };
  function open() {
    svc = createProposalReview({ directory: dir, readLive, applyLive });
  }
  open();
  t.after(() => {
    svc.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    path,
    get text() {
      return text;
    },
    get writes() {
      return writes;
    },
    async stage(requestId, from, to, replacement, direct = false) {
      return svc.stage({
        path,
        requestId,
        baseText: text,
        baseRevision: String(version),
        ranges: [{ from, to, text: text.slice(from, to), replacement }],
        direct,
      });
    },
    async list() {
      return (await svc.list({ path })).value.items;
    },
    lookup(requestIds) {
      return svc.lookup({ requestIds });
    },
    saveReceipt(payload) {
      return svc.saveEditReceipt(payload);
    },
    decide(id, decision) {
      return svc.decide({ path, id, decision });
    },
    save() {
      writeFileSync(path, text);
    },
    disk() {
      return readFileSync(path, 'utf8');
    },
    change(value) {
      text = value;
      version++;
    },
    reopen() {
      svc.close();
      open();
    },
    raw(p) {
      return svc.stage({ path, ...p });
    },
  };
}

test('pending and partial decisions survive reopen and ordinary saves retain original bytes', async (t) => {
  const old = '原句一。原句二。',
    f = fixture(t, old);
  const r = await f.stage('two', 0, old.length, '新句一。新句二。');
  assert.equal(r.ok, true);
  const [a, b] = r.value.items;
  assert.equal(r.value.items.length, 2);
  assert.equal(f.writes, 0);
  f.save();
  assert.equal(f.disk(), old);
  f.reopen();
  assert.deepEqual(
    (await f.list()).map((x) => x.id),
    [a.id, b.id],
  );
  assert.equal((await f.decide(a.id, 'accept')).ok, true);
  assert.equal(f.text, '新句一。原句二。');
  assert.equal(f.disk(), old);
  f.save();
  f.reopen();
  const rest = await f.list();
  assert.deepEqual(
    rest.map((x) => x.id),
    [b.id],
  );
  assert.equal(rest[0].conflict, false);
  assert.equal((await f.decide(b.id, 'reject')).ok, true);
  assert.equal(f.disk(), '新句一。原句二。');
  assert.equal((await f.list()).length, 0);
});

test('historical receipts require exact request IDs and only expose the current review count and timestamp', async (t) => {
  const id = 'e373f055-637f-47a1-98e5-9ccf0b8999d7';
  const unknown = '854d27a7-ae82-46be-999b-2404cf76a670';
  const f = fixture(t, '原文');
  assert.deepEqual(await f.lookup([id]), { ok: true, value: [] });
  assert.equal(existsSync(join(f.path, '..', 'edit-proposals.sqlite')), false);
  for (const invalid of [undefined, id, [id.slice(0, 8)], ['%'], [12], Array(65).fill(id)]) {
    assert.equal((await f.lookup(invalid)).error.code, 'MP_REVIEW_INVALID');
  }
  const stage = await f.stage(id, 0, 2, '建议');
  const [item] = stage.value.items;
  f.reopen();
  const result = await f.lookup([unknown, id, id]);
  assert.equal(result.value.length, 1);
  const [receipt] = result.value;
  assert.ok(Number.isSafeInteger(receipt.touched));
  assert.deepEqual(receipt, { requestId: id, touched: receipt.touched, pending: 1 });
  assert.equal((await f.decide(item.id, 'reject')).ok, true);
  f.reopen();
  assert.equal((await f.lookup([id])).value[0].pending, 0);
  assert.equal(f.writes, 0);
});

test('request, terminal status and standardized stream blocks survive separate connections and retries', async (t) => {
  const f = fixture(t, '原文'), requestId = 'e373f055-637f-47a1-98e5-9ccf0b8999d7';
  const save = async (phase, fields) => assert.equal((await f.saveReceipt({ requestId, phase, ...fields })).ok, true);
  await save('request', { text: '修改要求' });
  f.reopen();
  await save('result', { text: '生成失败', reasoning: 'test block', reasoningTruncated: true });
  await save('request', { text: '修改要求' });
  f.reopen();
  const [row] = (await f.lookup([requestId])).value;
  assert.deepEqual(row, { requestId, touched: row.touched, instruction: '修改要求', result: '生成失败', reasoning: 'test block', reasoningTruncated: true });
  assert.equal((await f.stage(requestId, 0, 2, '建议')).ok, true);
  assert.equal((await f.lookup([requestId])).value[0].pending, 1);
});

test('older databases can return a real review count before any new receipt is written', async (t) => {
  const f = fixture(t, '原文'), requestId = '854d27a7-ae82-46be-999b-2404cf76a670';
  const database = new DatabaseSync(join(f.path, '..', 'edit-proposals.sqlite'));
  try {
    database.exec('CREATE TABLE proposals (doc TEXT,request TEXT,signature TEXT,items TEXT,touched INTEGER,PRIMARY KEY(doc,request))');
    database.prepare('INSERT INTO proposals VALUES(?,?,?,?,?)').run(f.path, requestId, 'fixture', '[]', 100);
    assert.deepEqual((await f.lookup([requestId])).value, [{ requestId, touched: 100, pending: 0 }]);
    assert.equal(database.prepare("SELECT 1 FROM sqlite_master WHERE name='edit_receipts'").get(), undefined);
  } finally {
    database.close();
  }
  assert.equal((await f.saveReceipt({ requestId, phase: 'reasoning', reasoning: 'block' })).ok, true);
  assert.equal((await f.lookup([requestId])).value[0].reasoning, 'block');
});

test('a selected TeX token yields the complete formula as one review unit', async (t) => {
  const math = '$$\n\\begin{aligned}\nf(x)&=1.0\\\\\ng(x)&=2\n\\end{aligned}\n$$';
  const original = '引言。\n' + math + '\n尾段。',
    f = fixture(t, original);
  const start = original.indexOf('1.0');
  const r = await f.stage('math', start, start + 3, '3.14');
  const items = r.value.items;
  assert.equal(items.length, 1);
  assert.equal(items[0].original, math);
  assert.equal(items[0].suggested, math.replace('1.0', '3.14'));
  assert.equal(f.writes, 0);
  assert.equal((await f.decide(items[0].id, 'accept')).ok, true);
  assert.equal(f.text, original.replace('1.0', '3.14'));
});

test('insertion and explicit direct application target only the selected live editor buffer', async (t) => {
  const f = fixture(t, 'alpha\nomega'),
    r = await f.stage('insert', 5, 5, '\n译文', true);
  assert.equal(r.ok, true);
  assert.equal(r.value.applied, true);
  assert.deepEqual(r.value.items, []);
  assert.equal(f.text, 'alpha\n译文\nomega');
  assert.equal(f.writes, 1);
  assert.equal(f.disk(), 'alpha\nomega');
  const replay = await f.raw({
    requestId: 'insert',
    baseText: 'alpha\nomega',
    baseRevision: '0',
    ranges: [{ from: 5, to: 5, text: '', replacement: '\n译文' }],
    direct: true,
  });
  assert.equal(replay.ok, true);
  assert.equal(f.writes, 1);
});

test('changing selected original text leaves a conflict; rejected conflicts never change disk', async (t) => {
  const f = fixture(t, 'note $a+b$'),
    base = f.text;
  f.change('note $a+c$');
  const r = await f.raw({
    requestId: 'late',
    baseText: base,
    baseRevision: '0',
    ranges: [{ from: 6, to: 7, text: 'a', replacement: 'z' }],
    direct: true,
  });
  assert.equal(r.value.applied, false);
  assert.equal(r.value.items[0].conflict, true);
  const id = r.value.items[0].id;
  assert.equal((await f.decide(id, 'accept')).error.code, 'MP_REVIEW_CONFLICT');
  assert.equal(f.writes, 0);
  assert.equal((await f.decide(id, 'reject')).ok, true);
  assert.equal(f.text, 'note $a+c$');
});

test('two concurrent accept clicks cannot append the proposal twice', async (t) => {
  const f = fixture(t, 'test'),
    id = (await f.stage('one', 4, 4, '!')).value.items[0].id;
  await Promise.all([f.decide(id, 'accept'), f.decide(id, 'accept')]);
  assert.equal(f.writes, 1);
  assert.equal(f.text, 'test!');
  assert.equal((await f.list()).length, 0);
});
test('when the chosen copy changes, the remaining identical paragraph is never selected', async (t) => {
  const a = 'a'.repeat(55),
    z = 'z'.repeat(55),
    unit = a + 'target' + z,
    original = unit + '\n' + unit;
  const f = fixture(t, original),
    r = await f.stage('duplicate', a.length, a.length + 6, 'change');
  assert.equal(r.value.items[0].conflict, false);
  f.change(original.replace('target', 'edited'));
  const item = (await f.list())[0];
  assert.equal(item.conflict, true);
  assert.equal((await f.decide(item.id, 'accept')).error.code, 'MP_REVIEW_CONFLICT');
  assert.equal(f.writes, 0);
});

test('two changed inline expressions can be decided independently and show full TeX', async (t) => {
  const text = 'When $x+1$ holds, $z_2$ follows.',
    f = fixture(t, text);
  const proposed = text.replace('x+1', 'x-1').replace('z_2', 'z_3');
  const r = await f.stage('equations', 0, text.length, proposed);
  const [one, two] = r.value.items;
  assert.deepEqual([one.original, two.original], ['$x+1$', '$z_2$']);
  assert.equal((await f.decide(two.id, 'accept')).ok, true);
  assert.equal((await f.decide(one.id, 'reject')).ok, true);
  assert.equal(f.text, text.replace('z_2', 'z_3'));
});

test('nearby typing after a unique formula and sentence preserves both proposals across reopen', async (t) => {
  const formula = '$$\na=b+c\n$$';
  const original = '# Review fixture\n\nThe first claim is old.\n\n' + formula +
    '\n\nThe second claim is old.\n\nEnd of note.\n';
  const f = fixture(t, original);
  const replacement = formula.replace('b+c', 'd+e');
  await f.stage('math', original.indexOf(formula), original.indexOf(formula) + formula.length, replacement);
  const sentence = 'The second claim is old.';
  const revised = 'The second claim is revised.';
  await f.stage('prose', original.indexOf(sentence), original.indexOf(sentence) + sentence.length, revised);
  const edited = original.replace('End of note.', 'End of note. Human edit.');
  f.change(edited);
  f.save();
  f.reopen();
  const [math, prose] = await f.list();
  assert.equal(math.conflict, false);
  assert.equal(prose.conflict, false);
  assert.equal((await f.decide(prose.id, 'accept')).ok, true);
  assert.equal((await f.decide(math.id, 'accept')).ok, true);
  assert.equal(f.text, edited.replace(formula, () => replacement).replace(sentence, revised));
  assert.equal(f.disk(), edited);
});

test('typing before a unique passage can move the anchor using its unchanged suffix', async (t) => {
  const f = fixture(t, 'front\nunique\nAn unchanged and sufficiently long following sentence.');
  const item = (await f.stage('before', 6, 12, 'revised')).value.items[0];
  f.change(f.text.replace('front', 'edited front paragraph'));
  assert.equal((await f.list())[0].from, f.text.indexOf('unique'));
  assert.equal((await f.decide(item.id, 'accept')).ok, true);
  assert.match(f.text, /^edited front paragraph\nrevised\n/);
});

test('a one-sided anchor refuses a duplicate in either revision or two changed sides', async (t) => {
  const left = 'Stable left-hand paragraph ', right = ' then some additional right context.';
  for (const [base, current] of [
    [left + 'target' + right + '\nElsewhere target.', left + 'target! Changed right.'],
    [left + 'target' + right, left + 'target! New target.'],
    [left + 'target' + right, 'Different left target different right.'],
  ]) {
    const f = fixture(t, base);
    const start = base.indexOf('target');
    const item = (await f.stage('ambiguous', start, start + 6, 'revised')).value.items[0];
    f.change(current);
    assert.equal((await f.list())[0].conflict, true);
    assert.equal((await f.decide(item.id, 'accept')).error.code, 'MP_REVIEW_CONFLICT');
    assert.equal(f.text, current);
  }
});

test('cancellation before staging leaves neither a review record nor a buffer edit', async (t) => {
  const f = fixture(t, 'old');
  const r = await f.raw({
    requestId: 'cancel',
    baseText: 'old',
    baseRevision: '0',
    direct: true,
    signal: AbortSignal.abort(),
    ranges: [{ from: 0, to: 3, text: 'old', replacement: 'new' }],
  });
  assert.equal(r.error.code, 'MP_EDIT_CANCELLED');
  assert.equal(f.writes, 0);
  assert.deepEqual(await f.list(), []);
});

test('accepting a longer first paragraph and rejecting the next preserves the original separator and offset', async t => {
  const original = '原文一。\n\n原文二。', proposed = '更新一。新增一句。\n\n更新二。';
  const f = fixture(t, original);
  const result = await f.stage('paragraph-review', 0, original.length, proposed);
  assert.equal(result.ok, true);
  assert.equal(result.value.items.length, 2);
  const [first, second] = result.value.items;
  assert.equal((await f.decide(first.id, 'accept')).ok, true);
  assert.equal(f.text, '更新一。新增一句。\n\n原文二。');
  f.reopen();
  const [remaining] = await f.list();
  assert.equal(remaining.id, second.id);
  assert.equal(remaining.conflict, false);
  assert.equal(remaining.from, f.text.indexOf('原文二。'));
  assert.equal((await f.decide(second.id, 'reject')).ok, true);
  assert.equal(f.writes, 1);
  assert.equal(f.text, '更新一。新增一句。\n\n原文二。');
  assert.equal(f.disk(), original);
  assert.deepEqual(await f.list(), []);
});

test('equal sentence totals cannot move a sentence between two independent paragraphs', async t => {
  const original = '甲。乙。\n \t\n丙。', proposed = '新甲。\n \t\n新乙。新丙。';
  const f = fixture(t, original);
  const result = await f.stage('paragraph-pair', 0, original.length, proposed);
  assert.equal(result.ok, true);
  assert.equal(result.value.items.length, 2);
  const [first, second] = result.value.items;
  assert.equal((await f.decide(first.id, 'reject')).ok, true);
  assert.equal(f.writes, 0);
  assert.equal((await f.decide(second.id, 'accept')).ok, true);
  assert.equal(f.text, '甲。乙。\n \t\n新乙。新丙。');
  assert.deepEqual(await f.list(), []);
});

test('blank lines inside fenced code and display math stay in the same review unit', async t => {
  const code = '```js\nlet x = 1;\n\nx++;\n```', math = '$$\nx = 1\n\ny = 2\n$$';
  const nextCode = code.replace('x = 1', 'x = 4').replace('x++', 'x--');
  const nextMath = math.replace('x = 1', 'x = 8').replace('y = 2', 'y = 9');
  const original = [code, math].join('\n\n');
  const f = fixture(t, original);
  const result = await f.stage('protected-paragraphs', 0, original.length, [nextCode, nextMath].join('\n\n'));
  assert.equal(result.ok, true);
  assert.equal(result.value.items.length, 2);
  const [block, equation] = result.value.items;
  assert.equal(block.original.trimEnd(), code);
  assert.equal(block.suggested.trimEnd(), nextCode);
  assert.equal(equation.original, math);
  assert.equal(equation.suggested, nextMath);
  assert.equal((await f.decide(equation.id, 'accept')).ok, true);
  assert.equal((await f.decide(block.id, 'reject')).ok, true);
  assert.equal(f.text, [code, nextMath].join('\n\n'));
  assert.equal(f.writes, 1);
});

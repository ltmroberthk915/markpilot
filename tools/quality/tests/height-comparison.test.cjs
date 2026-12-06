'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {createRequire} = require('node:module');
const repo = path.resolve(__dirname, '../../..');
const packages = createRequire(path.join(repo, 'dsh-markpilot/package.json'));
const {RangeSet, ChangeSet} = packages('@codemirror/state');
const {Decoration, WidgetType} = packages('@codemirror/view');
const {heightComparisonWindows, heightComparisonGaps} = require(path.join(repo, 'tools/vendor/codemirror-height-windows.cjs'));

class Label extends WidgetType {
    constructor(id, source, height = 20) { super(); this.id = id; this.source = source; this.height = height; }
    get estimatedHeight() { return this.height; }
    eq(other) { return this.id === other.id && this.source === other.source && this.height === other.height; }
}
const box = (from, to, id, source = from) => Decoration.replace({widget: new Label(id, source), block: true}).range(from, to);
const point = (pos, id) => Decoration.widget({widget: new Label(id, pos), side: 1}).range(pos);
const mark = Decoration.mark({class: 'emphasis'});
const set = rows => Decoration.set(rows, true);
const length = 62000, at = 27031;
const common = set(Array.from({length: 2000}, (_, i) => box(i * 30 + 3, i * 30 + 9, i)));
function compare(before, after, diff) {
    const ranges = [];
    RangeSet.compare(before, after, diff, {
        compareRange() {},
        comparePoint(from, to, a, b) {
            if (!(from < to || a?.heightRelevant || b?.heightRelevant)) return;
            const end = ranges.length - 1;
            if (end >= 0 && ranges[end] + 5 >= from) ranges[end] = Math.max(ranges[end], to);
            else ranges.push(from, to);
        },
    }, 0);
    return ranges;
}
function verify(before, after, diff) {
    const windows = heightComparisonWindows(before, after, diff);
    const actual = compare(before, after, windows ? heightComparisonGaps(diff, windows) : diff);
    assert.deepEqual(actual, compare(before, after, diff));
    return {windows, actual};
}

test('unchanged positive points can be skipped while moved rows retain current absolute coordinates', () => {
    const diff = ChangeSet.of({from: at, insert: 'x'}, length);
    const oldTable = set([box(501, 562, 'head'), box(55107, 55171, 'tail')]);
    const newTable = set([box(501, 562, 'head'), box(55108, 55172, 'tail')]);
    const oldRows = [common, oldTable];
    const newRows = [common.map(diff), newTable];
    const {windows, actual} = verify(oldRows, newRows, diff);
    assert.ok(windows && windows.reduce((n, [a,b]) => n+b-a, 0) < length/2);
    assert.ok(actual.some(n => n >= 55108));
    const cursor = newTable.iter(55000);
    assert.equal(cursor.value.spec.widget.source, cursor.from);
    assert.equal(cursor.from, 55108);
});

test('touching and nested points at cut boundaries preserve the original priority and extent', () => {
    const diff = ChangeSet.of({from: at, insert: 'xx'}, length);
    const nested = set([box(2003, 28200, 'outside'), box(25000, 28200, 'nested'), point(2003, 'start'),
        point(28200, 'end'), mark.range(100, 60000)]);
    const narrow = set([box(24000, 24018, 'changed'), point(28203, 'height')]);
    const changed = set([box(24000, 24021, 'changed'), point(28204, 'height')]);
    for (const before of [[common, nested, narrow], [narrow, nested, common]]) {
        const after = before.map(s => s === narrow ? changed : s.map(diff));
        verify(before, after, diff);
        verify(before, [...after].reverse(), diff);
    }
});

test('a remote changed point enclosed by a shared block stays entirely within the comparison window', () => {
    const diff = ChangeSet.of({from: at, insert: 'x'}, length);
    const enclosure = set([box(10500, 16000, 'outer')]);
    const old = [common, enclosure, set([point(13000, 'before')])];
    const next = [common.map(diff), enclosure, set([point(13000, 'after')])];
    const {windows} = verify(old, next, diff);
    assert.ok(windows);
    const remote = windows.find(([from, to]) => from <= 13000 && 13000 <= to);
    assert.ok(remote);
    assert.ok(remote[0] < 10500 && remote[1] > 16000,
        'restarting SpanCursor is safe only beyond the entire enclosing point');
});

test('long-line EOF, start-of-document insertion, composition points and coincident widget sides', () => {
    for (const pos of [0, 3, 9, at, length - 1, length]) {
        const diff = ChangeSet.of({from: pos, insert: '字'}, length);
        const plain = set([point(0, 'head'), box(11, 68, 'one'), point(length, 'tail')]);
        const tagged = set([point(0, 'head'), box(11, 69, 'one'), point(length+1, 'tail')]);
        verify([plain, common], [tagged, common.map(diff)], diff);
    }
});

test('selection, read-only setting and multi-change transactions keep the full comparator', () => {
    const empty = ChangeSet.empty(length);
    for (const diff of [empty,
        ChangeSet.of([{from: 5, insert:'a'}, {from: 29, insert:'z'}], length)]) {
        const result = verify([common], [common.map(diff)], diff);
        assert.equal(result.windows, null);
    }
    const diff = ChangeSet.of({from: 18, insert:'x'}, length);
    assert.equal(verify([common], [common.map(diff), Decoration.none], diff).windows, null);
});

test('single splices preserve the complete height comparator across replaced points and document ends', () => {
    for (const [from, to, insert] of [
        [0, 18, ''], [1, 1500, 'xy'], [at - 40, at, ''], [at, at + 40, 'two'],
        [at, at + 3, 'new'], [length - 44, length, ''], [length - 15, length, 'end'],
    ]) {
        const diff = ChangeSet.of({from, to, insert}, length);
        const old = set([point(from, 'start'), point(to, 'end'), box(from, to, 'old'),
            box(Math.max(0, from - 2), Math.min(length, to + 3), 'outer')]);
        const next = set([point(from, 'new-start'), point(from + insert.length, 'new-end')]);
        const compared = verify([common, old], [common.map(diff), next], diff);
        assert.equal(compared.windows, null, 'replaced or deleted text uses the full height comparison');
        verify([old, common], [next, common.map(diff)], diff);
    }
});

test('an identical zero-width chunk reused at a different precedence rank preserves comparison order', () => {
    const diff = ChangeSet.of({from: at, insert: 'x'}, length), pos = 1501;
    const alias = set([point(pos, 'same')]);
    const before = [common, alias, set([point(pos, 'different')]), set([point(pos, 'same')])];
    const after = [common.map(diff), set([point(pos, 'same')]), set([point(pos, 'different')]), alias];
    const result = verify(before, after, diff);
    assert.ok(result.windows);
    assert.ok(result.actual.includes(pos));
});

test('a wholesale decoration rebuild falls back before checking widget equality twice', () => {
    const diff = ChangeSet.of({from: at, insert: 'x'}, length);
    const oldRows = set(Array.from({length: 2600}, (_, i) => box(i * 16, i * 16 + 3, i)));
    const newRows = set(Array.from({length: 2600}, (_, i) => box(i * 16, i * 16 + 3, String(i))));
    assert.equal(heightComparisonWindows([common,oldRows], [common.map(diff),newRows], diff), null);
});

test('differential edits with overlapping block replacements produce the same height ranges', () => {
    let seed = 281711;
    const random = max => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % max; };
    let optimized = 0;
    for (let trial = 0; trial < 126; trial++) {
        const pos = random(length), to = Math.min(length, pos + (trial % 3 ? random(2600) : 0));
        const diff = ChangeSet.of({from: pos, to, insert: trial % 3 === 1 ? '' : 'xx'}, length);
        const a = [], b = [];
        for(let i = 0; i < 36; i++) {
            const start = random(length-800), extent = random(600), other = Math.min(length, start+extent);
            const mode = random(7);
            a.push(extent ? box(start, other, i) : point(start, i));
            if (mode === 1) continue;
            const from = diff.mapPos(start, 1), to = Math.min(diff.newLength, diff.mapPos(other, -1)+(mode===0?15:0));
            b.push(to>from ? box(from, to, i, mode===2?from+1:start) : point(from, i));
        }
        const old = [common, set(a)], next = [common.map(diff), set(b)];
        const result = verify(old, next, diff);
        if (result.windows) optimized++;
    }
    assert.ok(optimized > 20);
});


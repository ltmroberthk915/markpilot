'use strict';

const assert = require('node:assert/strict');

// The locked RangeSet.compare intentionally does not skip shared positive-length
// points by themselves. Another set may have changed an overlapping point that
// hides or reveals them. Skip only whole document intervals certified unchanged
// across every precedence rank and layer, with no point touching either cut.
function heightComparisonWindows(before, after, changes) {
    if (changes.empty || before.length !== after.length ||
        !before.some(set => set.maxPoint > 0 && set.chunk.length > 1)) return null;
    let at, oldEnd, newEnd, count = 0;
    changes.iterChangedRanges((a, b, c, d) => {
        count++;
        at = a; oldEnd = b; newEnd = d;
    });
    if (count !== 1) return null;
    const length = changes.newLength, shift = newEnd - oldEnd;
    // Project the entire old replacement to a conservative interval. Positions
    // outside the splice translate exactly, including after a pure deletion.
    const left = pos => pos <= at ? pos : pos < oldEnd ? at : pos + shift;
    const right = pos => pos < at ? pos : pos <= oldEnd ? newEnd : pos + shift;
    const dirty = [[at, newEnd]];
    let sharedPoints = 0, inspected = 0;
    const pending = [];
    let skipped;
    function skipsChunk(chunk) {
        if (chunk.maxPoint > 0) return false;
        if (!skipped) {
            // Match the locked RangeSet.compare's cross-rank identity filter.
            // A zero-only chunk can be shared through another facet or layer.
            const starts = new Map();
            skipped = new Set();
            for (const set of before) if (set.maxPoint >= 0)
                for (let i = 0; i < set.chunk.length; i++)
                    if (set.chunk[i].maxPoint <= 0) starts.set(set.chunk[i], set.chunkPos[i]);
            for (const set of after) if (set.maxPoint >= 0)
                for (let i = 0; i < set.chunk.length; i++) {
                    const piece = set.chunk[i], old = starts.get(piece);
                    if (old != null && changes.mapPos(old) === set.chunkPos[i] &&
                        !changes.touchesRange(old, old + piece.length)) skipped.add(piece);
                }
        }
        return skipped.has(chunk);
    }
    function compareChunk(a, i, b, j) {
        const x = a.chunk[i], y = b.chunk[j], ab = a.chunkPos[i], bb = b.chunkPos[j];
        if (x.maxPoint < 0 && y.maxPoint < 0) return;
        const comparable = skipsChunk(x) === skipsChunk(y);
        for (let n = 0; n < x.value.length; n++) {
            const prev = x.value[n], next = y.value[n];
            if (!prev.point && !next.point) continue;
            const f = ab + x.from[n], t = ab + x.to[n], nf = bb + y.from[n], nt = bb + y.to[n];
            // The upstream comparator may exclude zero-only chunks by identity
            // across ranks. Independently equivalent zero-only chunks do not
            // establish that both sides participated in the same way.
            if (comparable && prev.point === next.point &&
                prev.startSide === next.startSide && prev.endSide === next.endSide &&
                (t < at || f > oldEnd) && left(f) === nf && right(t) === nt &&
                (prev === next || prev.constructor === next.constructor && prev.eq(next))) continue;
            if (prev.point) dirty.push([left(f), right(t)]);
            if (next.point) dirty.push([nf, nt]);
        }
    }
    function record(layer, index, old) {
        const chunk = layer.chunk[index];
        if (chunk.maxPoint < 0) return;
        const base = layer.chunkPos[index];
        let start = -1, end = 0;
        for (let i = 0; i < chunk.value.length; i++) {
            if (!chunk.value[i].point) continue;
            const f = base + chunk.from[i], t = base + chunk.to[i];
            const from = old ? left(f) : f, to = old ? right(t) : t;
            if (start >= 0 && from - end > 256) {
                dirty.push([start, end]);
                start = -1;
            }
            if (start < 0) start = from;
            end = Math.max(end, to);
        }
        if (start >= 0) dirty.push([start, end]);
    }
    for (let rank = 0; rank < before.length; rank++) {
        let a = before[rank], b = after[rank];
        while (!a.isEmpty || !b.isEmpty) {
            let i = 0, j = 0;
            while (i < a.chunk.length || j < b.chunk.length) {
                const oldPos = i < a.chunk.length ? a.chunkPos[i] : Infinity;
                const newPos = j < b.chunk.length ? b.chunkPos[j] : Infinity;
                const mapped = left(oldPos);
                if (mapped === newPos && a.chunk[i] === b.chunk[j] &&
                    (oldPos > oldEnd || oldPos + a.chunk[i].length < at)) {
                    if (a.chunk[i].maxPoint > 0) sharedPoints += a.chunk[i].value.length;
                    i++; j++;
                } else if (mapped === newPos && a.chunk[i].value.length === b.chunk[j].value.length) {
                    if (a.chunk[i].maxPoint >= 0 || b.chunk[j].maxPoint >= 0) {
                        pending.push([a, i, b, j]); inspected += a.chunk[i].value.length;
                    }
                    i++; j++;
                } else {
                    if (mapped <= newPos) {
                        if (a.chunk[i].maxPoint >= 0) { pending.push([a, i, null, 0]); inspected += a.chunk[i].value.length; }
                        i++;
                    }
                    if (newPos <= mapped) {
                        if (b.chunk[j].maxPoint >= 0) { pending.push([null, 0, b, j]); inspected += b.chunk[j].value.length; }
                        j++;
                    }
                }
                // Widespread rebuilds are better handled by the original stream.
                if (inspected > 2048) return null;
            }
            a = a.nextLayer;
            b = b.nextLayer;
        }
    }
    if (sharedPoints < 250) return null;
    for (const [a, i, b, j] of pending) {
        if (a && b) compareChunk(a, i, b, j);
        else if (a) record(a, i, true);
        else record(b, j, false);
    }
    // A cut in an unchanged point can expose an otherwise hidden interior
    // point when SpanCursor.goto restarts. Widen the comparison past every
    // point crossing the boundary, including zero-length and nested points.
    function fence(pos, dir) {
        for (let tries = 0; tries < 8 && pos > 0 && pos < length; tries++) {
            let next = pos;
            const update = (from, to) => {
                next = dir < 0 ? Math.min(next, from - 1) : Math.max(next, to + 1);
            };
            // At a collapsed boundary every old point in the removed span can
            // cover this cut. Search the entire preimage on the old side.
            const oldFrom = pos < at ? pos : pos <= newEnd ? at : pos - shift;
            const oldTo = pos < at ? pos : pos <= newEnd ? oldEnd : pos - shift;
            for (const set of before) if (set.maxPoint >= 0)
                set.between(oldFrom, oldTo, (f, t, value) => { if (value.point) update(left(f), right(t)); });
            for (const set of after) if (set.maxPoint >= 0)
                set.between(pos, pos, (f, t, value) => { if (value.point) update(f, t); });
            if (next === pos) return pos;
            pos = Math.max(0, Math.min(length, next));
        }
        return pos === 0 || pos === length ? pos : dir < 0 ? 0 : length;
    }
    dirty.sort((a, b) => a[0] - b[0]);
    const bands = [];
    for (const [f, t] of dirty) {
        const last = bands[bands.length - 1];
        if (last && f <= last[1] + 256) last[1] = Math.max(last[1], t);
        else bands.push([f, t]);
    }
    const windows = [];
    for (const [f, t] of bands) {
        let from = fence(Math.max(0,f-1), -1), to = fence(Math.min(length,t+1), 1);
        while (windows.length && from <= windows[windows.length - 1][1]) {
            const prior = windows.pop();
            from = Math.min(from, prior[0]);
            to = Math.max(to, prior[1]);
        }
        windows.push([from, to]);
    }
    if (windows.length === 1 && !windows[0][0] && windows[0][1] === length) return null;
    return windows;
}

function heightComparisonGaps(changes, windows) {
    const scan = Object.create(changes);
    scan.iterGaps = visit => changes.iterGaps((a, b, length) => {
        for (const [from, to] of windows) {
            const start = Math.max(from, b), end = Math.min(to, b + length);
            if (start <= end) visit(a + start - b, start, end - start);
            if (from > b + length) break;
        }
    });
    return scan;
}

function patchHeightComparison(source) {
    const anchor = 'function heightRelevantDecoChanges(a, b, diff) {\n    let comp = new DecorationComparator;\n    RangeSet.compare(a, b, diff, comp, 0);';
    assert.equal(source.split(anchor).length, 2, 'pinned height comparator');
    return source.replace(anchor, () => heightComparisonWindows.toString() + '\n' + heightComparisonGaps.toString() + '\n' +
        'function heightRelevantDecoChanges(a, b, diff) {\n    let comp = new DecorationComparator;\n' +
        '    const windows = heightComparisonWindows(a, b, diff);\n' +
        '    RangeSet.compare(a, b, windows ? heightComparisonGaps(diff, windows) : diff, comp, 0);');
}

module.exports = {heightComparisonWindows, heightComparisonGaps, patchHeightComparison};


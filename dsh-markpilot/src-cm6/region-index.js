import { StateField } from '@codemirror/state';

let nextEpoch = 0;
const keyOf = (r, from = r.from, to = r.to) => `${r.kind}:${r.form || ''}:${from}:${to}`;
const sameValue = (a, b) => a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]));
const lowerBound = (rows, pos) => {
  let lo = 0, hi = rows.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (rows[mid].from < pos) lo = mid + 1; else hi = mid; }
  return lo;
};

// Insertion shifts starts on its right and ends strictly past it. A deletion
// strictly before every region translates all endpoints equally. Each mapping
// is injective, so a complete match can retain every unambiguous identity.
function shiftedPriors(previous, rawRegions, changes) {
  if (!previous?.uniqueKeys || !changes || previous.regions.length !== rawRegions.length) return null;
  let at = -1, size = 0;
  changes.iterChangedRanges((a, b, c, d) => {
    const firstEdit = at === -1 && a === c;
    if (firstEdit && a === b) size = d - c;
    else if (firstEdit && c === d && b < previous.regions[0]?.from) size = a - b;
    else size = 0;
    at = a;
  });
  if (!size) return null;
  const matches = (raw, prior) => prior && (prior.form || '') === (raw.form || '') &&
    !!prior.sourceOwned === !!raw.sourceOwned &&
    prior.from + (prior.from >= at ? size : 0) === raw.from &&
    prior.to + (prior.to > at ? size : 0) === raw.to;
  // The last raw entry must be the final entry of its own kind. Check this
  // before walking large leading buckets when a literal's right edge grows.
  const last = rawRegions[rawRegions.length - 1];
  if (last && !matches(last, previous.byKind.get(last.kind)?.at(-1))) return null;
  const cursors = new Map();
  let kind, cursor;
  const nextPrior = raw => {
    if (!cursor || kind !== raw.kind) {
      kind = raw.kind;
      cursor = cursors.get(kind);
      if (!cursor) {
        const rows = previous.byKind.get(kind);
        if (!rows) return null;
        cursors.set(kind, cursor = { rows, next: 0 });
      }
    }
    return cursor.rows[cursor.next++];
  };
  for (const raw of rawRegions) if (!matches(raw, nextPrior(raw))) return null;
  // Replay the verified correspondence during materialization. Even a late
  // rejection allocated just one cursor per kind, never one entry per region.
  for (const c of cursors.values()) c.next = 0;
  return nextPrior;
}

// Producers own recognition. This adapter only reconciles their current ranges;
// selection and geometry transactions do not parse, clone, or map anything.
export function createRegionIndex(readRegions, dependencies = [], ownsRows = false) {
  function keyedPriors(rawRegions, previous, changes) {
    const old = new Map(), rightEnds = new Map();
    const unique = (map,key,r) => map.set(key,map.has(key) ? null : r);
    // Collect changed ranges once; prior regions are already sorted by `from`,
    // so the "wholly removed" test scans both lists with moving pointers
    // (O(R + C)) instead of iterating every range for every region (O(R × C)).
    // Same predicate: removed iff some change has a <= r.from && b >= r.to && b > a.
    const changed = [];
    if (changes) changes.iterChangedRanges((a, b) => { if (b > a) changed.push(a, b); });
    const changedCount = changed.length >> 1;
    let scanAt = 0, farthestRight = -1;
    const whollyRemoved = (from, to) => {
      if (!changedCount) return false;
      while (scanAt < changedCount && changed[scanAt * 2] <= from) {
        const b = changed[scanAt * 2 + 1];
        if (b > farthestRight) farthestRight = b;
        scanAt++;
      }
      return farthestRight >= to;
    };
    for (const r of previous?.regions || []) {
      if (whollyRemoved(r.from, r.to)) continue;
      const from = changes ? changes.mapPos(r.from, 1) : r.from;
      const to = changes ? changes.mapPos(r.to, -1) : r.to;
      const key = keyOf(r,from,to);
      // An ambiguous successor is deliberately given a fresh identity.
      unique(old,key,r);
      if (r.sourceOwned && changes) unique(rightEnds,keyOf(r,from,changes.mapPos(r.to,1)),r);
    }
    const rawKeys = rawRegions.map(r=>keyOf(r)), counts = new Map();
    for (const key of rawKeys) counts.set(key,(counts.get(key)||0)+1);
    // Reserve every exact successor first. A boundary fallback must not borrow
    // an identity already retained by another region, or resolve an ambiguity.
    const priors = rawRegions.map((raw,i) => {
      const prior = counts.get(rawKeys[i]) === 1 && old.get(rawKeys[i]);
      return prior && !!prior.sourceOwned === !!raw.sourceOwned ? prior : null;
    }), claimed = new Set(priors.filter(Boolean));
    if (rightEnds.size && claimed.size < rawRegions.length) rawRegions.forEach((raw,i) => {
      const key = rawKeys[i];
      if (!priors[i] && raw.sourceOwned && !old.has(key) && counts.get(key) === 1) {
        const candidate = rightEnds.get(key);
        if (candidate && !claimed.has(candidate)) { priors[i]=candidate; claimed.add(candidate); }
      }
    });
    return { priors, uniqueKeys: counts.size === rawRegions.length };
  }
  function build(state, previous, changes, tr) {
    const epoch = previous?.epoch ?? ++nextEpoch;
    let nextId = previous?.nextId ?? 0;
    const rawRegions = readRegions(state, previous, tr);
    const matched = shiftedPriors(previous,rawRegions,changes);
    const {priors,uniqueKeys} = matched ? {priors:null,uniqueKeys:true} : keyedPriors(rawRegions,previous,changes);
    const invalidated = new Set();
    // An owning reader hands off a fresh array of new plain drafts and existing immutable regions.
    const regions = ownsRows ? rawRegions : new Array(rawRegions.length);
    for (let i = 0; i < rawRegions.length; i++) {
      const raw = rawRegions[i];
      const prior = matched ? matched(raw) : priors[i];
      // Large literal-source owners need no whole-range string on each key.
      // ChangeDesc uses the prior document's coordinates, including boundaries.
      const sameContent = prior && (raw.sourceOwned && prior.sourceOwned
        ? !changes?.touchesRange(prior.from,prior.to)
        : sameValue(raw.content, prior.content));
      const sameContext = prior && raw.context.key === prior.context.key;
      if (raw === prior && sameContent && sameContext) {
        regions[i] = prior;
        continue;
      }
      const id = prior?.id ?? `${epoch}:${++nextId}`;
      if (!prior || !sameContent || !sameContext) invalidated.add(id);
      const row = ownsRows && raw.id == null ? raw : {...raw};
      row.id = id;
      row.revision = prior ? prior.revision + (sameContent ? 0 : 1) : 0;
      row.contextVersion = prior ? prior.contextVersion + (sameContext ? 0 : 1) : 0;
      regions[i] = row;
    }
    regions.sort((a, b) => a.from - b.from || b.to - a.to || a.kind.localeCompare(b.kind));
    const byKind = new Map(), byId = new Map();
    let maxEnds = null;
    for (const r of regions) {
      byId.set(r.id, r);
      const rows = byKind.get(r.kind);
      if (!rows) byKind.set(r.kind, [r]);
      else {
        if (r.to < rows[rows.length - 1].to) {
          if (!maxEnds) maxEnds = new Map();
          maxEnds.set(r.kind, null);
        }
        rows.push(r);
      }
    }
    // An inline span within a display can end ahead of its outer span.
    // Only these kinds need a second bound when looking back from a cursor.
    if (maxEnds) for (const kind of maxEnds.keys()) {
      const ends = [];
      let right = -1;
      for (const r of byKind.get(kind)) {
        right = Math.max(right, r.to);
        ends.push(right);
      }
      maxEnds.set(kind, ends);
    }
    if (!matched && previous) for (const r of previous.regions) if (!byId.has(r.id)) invalidated.add(r.id);
    // Delta relative to the directly preceding index. All consumers read it;
    // selection-only reuse must never treat it as a pending/consumable queue.
    return { epoch, nextId, regions, byId, byKind, maxEnds, uniqueKeys, invalidated, version: (previous?.version ?? -1) + 1 };
  }
  return StateField.define({
    create: state => build(state),
    update(value, tr) {
      if (!tr.docChanged && dependencies.every(f => tr.startState.field(f, false) === tr.state.field(f, false))) return value;
      return build(tr.state, value, tr.changes, tr);
    },
  });
}

export function regionAt(index, pos, kind, inclusive = true) {
  const rows = index?.byKind.get(kind) || [];
  const ends = index?.maxEnds?.get(kind);
  let at = lowerBound(rows, pos + 1) - 1;
  // Prefer the last matching start. Strict endpoints can still belong to an outer span.
  for (; at >= 0 && (ends?.[at] ?? rows[at].to) >= pos; at--) {
    const r = rows[at];
    if (inclusive ? r.from <= pos && pos <= r.to : r.from < pos && pos < r.to) return r;
  }
  return null;
}

export function regionsBetween(index, from, to, kind) {
  const rows = index?.byKind.get(kind) || [];
  const ends = index?.maxEnds?.get(kind);
  let at = lowerBound(rows, from);
  while (at > 0 && (ends?.[at - 1] ?? rows[at - 1].to) >= from) at--;
  const out = [];
  for (; at < rows.length && rows[at].from <= to; at++) if (rows[at].to >= from) out.push(rows[at]);
  return out;
}

/* Source-display predicate shared by fence lines and the Mermaid projection.
   A collapsed cursor is on the region at either endpoint; a non-empty selection
   must overlap at least one source character (half-open [from,to) overlap).
   Deliberately independent of `editing`: a selection ending exactly at a block
   head must not reveal it, in either direction. */
export function selectionTouchesRegion(region, range) {
  if (!region || !range) return false;
  if (!range.empty) return range.from < region.to && range.to > region.from;
  return range.head >= region.from && range.head <= region.to;
}

/* Line starts whose fence must stay visually collapsed. A block is untouched
   only when every selection range misses it; the caller has the authoritative
   markdownContext.blocks (from/closeFrom), so this is O(blocks × ranges) and
   never scans the document. */
export function hiddenFenceLines(blocks, ranges) {
  const hidden = [];
  for (const block of blocks || []) {
    if ((ranges || []).some((r) => selectionTouchesRegion(block, r))) continue;
    hidden.push(block.from);
    if (block.closeFrom != null) hidden.push(block.closeFrom);
  }
  return hidden;
}

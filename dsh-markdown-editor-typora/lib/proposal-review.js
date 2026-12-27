import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const digest = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const fail = (code, message) => Object.assign(new Error(message), { code });
const badInput = () => fail('MP_REVIEW_INVALID', '修改建议与捕获的选区不符');
const contextLength = 48;
const sideContextLength = 16;
const settledRetention = 7 * 24 * 60 * 60 * 1000;
const activeWrites = new Set();
const requestUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ownerRunning(op) {
  if (op.pid === process.pid) return activeWrites.has(op.token);
  try {
    process.kill(op.pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

// Preserve complete math expressions and fenced blocks, including source selected
// inside a formula. Inline code is opaque to dollar scanning.
function protectedSpans(text) {
  const spans = [];
  const token =
    /(?:^|\n)(?:[ \t]*>[ \t]?)*[ \t]{0,3}(\x60{3,}|~{3,})[^\n]*|(\x60+)|(\$\$?|\x5c\[|\x5c\(|\x5cbegin\{(equation\*?|align\*?|aligned|alignat\*?|gather\*?|multline\*?|cases|matrix|[pbBvV]matrix)\})/g;
  for (let found; (found = token.exec(text)); ) {
    let from = found.index,
      end;
    if (found[1]) {
      if (text[from] === '\n') from++;
      const closer = new RegExp(
        '^(?:[ \\t]*>[ \\t]?)*[ \\t]{0,3}' + found[1][0] + '{' + found[1].length + ',}[ \\t]*$',
        'gm',
      );
      closer.lastIndex = token.lastIndex;
      const match = closer.exec(text);
      end = match ? closer.lastIndex : text.length;
    } else if (found[2]) {
      const closer = new RegExp('(?<!\\x60)\\x60{' + found[2].length + '}(?!\\x60)', 'g');
      closer.lastIndex = token.lastIndex;
      if (!closer.exec(text)) continue;
      end = closer.lastIndex;
    } else {
      const open = found[3];
      if (escaped(text, from) || (open === '$' && /\s/.test(text[token.lastIndex] || ' '))) continue;
      const close =
        open === '\\[' ? '\\]' : open === '\\(' ? '\\)' : found[4] ? '\\end{' + found[4] + '}' : open;
      let next = token.lastIndex;
      while ((next = text.indexOf(close, next)) >= 0) {
        if (open === '$' && text.slice(token.lastIndex, next).includes('\n')) {
          next = -1;
          break;
        }
        if (!escaped(text, next) && (open !== '$' || (text[next + 1] !== '$' && !/\s/.test(text[next - 1]))))
          break;
        next += close.length;
      }
      if (next < 0) continue;
      end = next + close.length;
    }
    spans.push({ from, to: end, ownUnit: !!found[1] || !!found[3] });
    token.lastIndex = end;
  }
  return spans;
}

function escaped(text, at) {
  let slashes = 0;
  while (at > 0 && text[--at] === '\\') slashes++;
  return (slashes & 1) === 1;
}

function chunks(text) {
  const parts = [];
  const spans = protectedSpans(text);
  let i = 0,
    cursor = 0,
    span = 0;
  function cut(to) {
    if (to > cursor) parts.push(text.slice(cursor, to));
    cursor = to;
  }
  while (i < text.length) {
    if (spans[span]?.from === i) {
      const atomic = spans[span++];
      if (atomic.ownUnit) cut(i);
      i = atomic.to;
      if (atomic.ownUnit) cut(i);
    } else if (
      text[i] === '\n' ||
      '。！？'.includes(text[i]) ||
      (/[.!?]/.test(text[i]) && /\s/.test(text[i + 1] || ' '))
    ) {
      i++;
      while (i < text.length && /\s/.test(text[i])) i++;
      cut(i);
    } else {
      i++;
    }
  }
  cut(text.length);
  return parts;
}

// Keep separators on the preceding paragraph so every subset of decisions
// preserves the Markdown boundary. A blank line inside a fence is content.
function paragraphs(text) {
  const spans = protectedSpans(text);
  const parts = [];
  let start = 0, span = 0;
  for (const match of text.matchAll(/\r?\n(?:[ \t]*\r?\n)+/g)) {
    while (spans[span]?.to <= match.index) span++;
    const end = match.index + match[0].length;
    if (spans[span]?.from < end || end === text.length) continue;
    parts.push(text.slice(start, end));
    start = end;
  }
  parts.push(text.slice(start));
  return parts;
}

function rewrite(text, edits) {
  let pos = 0,
    out = '';
  for (const edit of edits) {
    out += text.slice(pos, edit.from) + edit.insert;
    pos = edit.to;
  }
  return out + text.slice(pos);
}

function plan(text, ranges) {
  if (typeof text !== 'string' || !Array.isArray(ranges) || ranges.length === 0 || ranges.length > 64)
    throw badInput();
  const spans = protectedSpans(text);
  const groups = [];
  let last = -1;
  for (const r of ranges) {
    if (
      !Number.isSafeInteger(r.from) ||
      !Number.isSafeInteger(r.to) ||
      r.from < 0 ||
      r.from < last ||
      r.to < r.from ||
      r.to > text.length ||
      typeof r.replacement !== 'string' ||
      typeof r.text !== 'string' ||
      text.slice(r.from, r.to) !== r.text
    )
      throw badInput();
    last = r.to;
    if (r.text === r.replacement) continue;
    const from = spans.find((s) => s.from < r.from && r.from < s.to)?.from ?? r.from;
    const to = spans.find((s) => s.from < r.to && r.to < s.to)?.to ?? r.to;
    if (groups.length && from < groups.at(-1).to) {
      const g = groups.at(-1);
      g.to = Math.max(g.to, to);
      g.ranges.push(r);
    } else groups.push({ from, to, ranges: [r] });
  }
  const edits = [];
  for (const g of groups) {
    const before = text.slice(g.from, g.to);
    const after = rewrite(
      before,
      g.ranges.map((r) => ({ from: r.from - g.from, to: r.to - g.from, insert: r.replacement })),
    );
    const paragraphsA = paragraphs(before), paragraphsB = paragraphs(after);
    // Avoid pairing sentences from different paragraphs even when both
    // paragraphs change sentence counts in opposite directions.
    const multi = paragraphsA.length > 1 || paragraphsB.length > 1;
    const a = multi ? paragraphsA : chunks(before),
      b = multi ? paragraphsB : chunks(after);
    let prefix = 0;
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
    let ae = a.length,
      be = b.length;
    while (ae > prefix && be > prefix && a[ae - 1] === b[be - 1]) {
      ae--;
      be--;
    }
    let from = g.from + a.slice(0, prefix).join('').length;
    if (ae - prefix === be - prefix) {
      for (let i = prefix; i < ae; i++) {
        const to = from + a[i].length;
        if (a[i] !== b[i]) edits.push({ from, to, original: a[i], suggested: b[i] });
        from = to;
      }
    } else {
      edits.push({
        from,
        to: from + a.slice(prefix, ae).join('').length,
        original: a.slice(prefix, ae).join(''),
        suggested: b.slice(prefix, be).join(''),
      });
    }
  }
  return edits;
}

function anchor(item, text, hash, from) {
  const to = from + item.original.length;
  const left = text.slice(Math.max(0, from - contextLength), from),
    right = text.slice(to, to + contextLength);
  const needle = left + item.original + right,
    start = from - left.length;
  // Rebinding is safe only when this context was unique both before AND
  // after an outside edit. A changed first copy must not target a second one.
  const unique = needle.length > 0 && text.indexOf(needle) === start && text.indexOf(needle, start + 1) < 0;
  const originalUnique = item.original.length > 0
    && text.indexOf(item.original) === from
    && text.indexOf(item.original, from + 1) < 0;
  return { ...item, from, to, base: hash, left, right, unique, originalUnique, baseLength: text.length };
}

function position(item, text, hash) {
  if (item.uncertain) return -1;
  if (item.base === hash && text.slice(item.from, item.to) === item.original) return item.from;
  const needle = item.left + item.original + item.right;
  if (!needle || !item.unique) return -1;
  const at = text.indexOf(needle);
  if (at >= 0) {
    return text.indexOf(needle, at + 1) < 0 ? at + item.left.length : -1;
  }
  // Nearby typing may change one flank. Require the original passage to
  // occur exactly once in each revision and evidence on at least one side.
  // An exact document boundary also pins a short prefix or suffix.
  if (!item.originalUnique) return -1;
  const start = text.indexOf(item.original);
  if (start < 0 || text.indexOf(item.original, start + 1) >= 0) return -1;
  const end = start + item.original.length;
  const prefix = item.left.slice(-sideContextLength);
  const suffix = item.right.slice(0, sideContextLength);
  const pinnedLeft = prefix.length === sideContextLength || (item.from === prefix.length && start === prefix.length);
  const pinnedRight = suffix.length === sideContextLength ||
    (item.baseLength - item.to === suffix.length && text.length - end === suffix.length);
  if (pinnedLeft && start >= prefix.length && text.startsWith(prefix, start - prefix.length)) return start;
  if (pinnedRight && text.startsWith(suffix, end)) return start;
  return -1;
}

// Review metadata lives exclusively in the plugin data directory. One SQLite
// connection is opened lazily. A durable intent fences uncertain appends: after
// a crash an exact resulting buffer can be recognized; it is never applied twice.
export function createProposalReview({ directory, readLive, applyLive }) {
  let db;
  const databasePath = join(directory, 'edit-proposals.sqlite');
  function store() {
    if (db) return db;
    mkdirSync(directory, { recursive: true });
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(databasePath);
    db.exec(
      'PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS proposals (doc TEXT NOT NULL, request TEXT NOT NULL, signature TEXT NOT NULL, items TEXT NOT NULL, touched INTEGER NOT NULL, PRIMARY KEY(doc,request)); CREATE TABLE IF NOT EXISTS review_writes (doc TEXT PRIMARY KEY, intent TEXT NOT NULL)',
    );
    db.exec('CREATE TABLE IF NOT EXISTS edit_receipts (request TEXT PRIMARY KEY, instruction TEXT, result TEXT, reasoning TEXT, truncated INTEGER, touched INTEGER NOT NULL)');
    return db;
  }
  function transaction(fn) {
    store().exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  const readRows = (doc) =>
    store()
      .prepare('SELECT request,items FROM proposals WHERE doc=? AND items!=? ORDER BY rowid')
      .all(doc, '[]')
      .map((r) => ({ ...r, items: JSON.parse(r.items) }));
  const update = (doc, row) =>
    store()
      .prepare('UPDATE proposals SET items=?,touched=? WHERE doc=? AND request=?')
      .run(JSON.stringify(row.items), Date.now(), doc, row.request);
  const flight = (doc) => {
    const r = store().prepare('SELECT intent FROM review_writes WHERE doc=?').get(doc);
    return r && JSON.parse(r.intent);
  };
  function finish(doc, op) {
    if (flight(doc)?.token !== op.token) return;
    const ids = new Set(op.ids);
    const moved = new Map(op.moved.map((x) => [x.id, x]));
    for (const row of readRows(doc)) {
      row.items = row.items.filter((x) => !ids.has(x.id)).map((x) => moved.get(x.id) ?? x);
      update(doc, row);
    }
    db.prepare('DELETE FROM review_writes WHERE doc=?').run(doc);
  }
  async function snapshot(path) {
    const live = await readLive(path);
    if (!live?.canonical || typeof live.text !== 'string' || typeof live.revision !== 'string')
      throw fail('MP_REVIEW_CLOSED', '请先打开要审阅的文档');
    const hash = digest(live.text),
      doc = live.canonical;
    if (flight(doc))
      transaction(() => {
        const op = flight(doc);
        if (!op) return;
        if (op.after === hash) {
          finish(doc, op);
          return;
        }
        if (ownerRunning(op)) return;
        // No exact post-write receipt survived. A fresh read of the original
        // bytes permits retry; a third revision requires explicit dismissal.
        if (op.before !== hash) {
          for (const row of readRows(doc)) {
            row.items = row.items.map((item) =>
              op.ids.includes(item.id) ? { ...item, uncertain: true } : item,
            );
            update(doc, row);
          }
        }
        db.prepare('DELETE FROM review_writes WHERE doc=?').run(doc);
      });
    return { ...live, doc, hash };
  }
  function view(live) {
    const unresolved = new Set(flight(live.doc)?.ids || []);
    const items = readRows(live.doc).flatMap((r) =>
      r.items.map((item) => {
        const from = position(item, live.text, live.hash);
        return {
          id: item.id,
          from: from < 0 ? Math.min(item.from, live.text.length) : from,
          to: from < 0 ? Math.min(item.to, live.text.length) : from + item.original.length,
          original: item.original,
          suggested: item.suggested,
          conflict: from < 0 || unresolved.has(item.id),
        };
      }),
    );
    return { items };
  }
  async function accept(path, ids, live, signal, editorClient) {
    if (signal?.aborted) throw fail('MP_EDIT_CANCELLED', '已停止修改');
    const op = transaction(() => {
      if (flight(live.doc)) throw fail('MP_REVIEW_BUSY', '上一次采纳状态待核对，请重新打开审阅');
      const rows = readRows(live.doc),
        items = rows.flatMap((r) => r.items),
        target = items.filter((x) => ids.includes(x.id));
      if (target.length !== ids.length) throw fail('MP_REVIEW_GONE', '该项修订已经处理');
      const edits = target
        .map((item) => {
          const from = position(item, live.text, live.hash);
          if (from < 0) throw fail('MP_REVIEW_CONFLICT', '原段已经变化，请重新生成建议');
          return { from, to: from + item.original.length, insert: item.suggested };
        })
        .sort((a, b) => a.from - b.from);
      const afterText = rewrite(live.text, edits),
        after = digest(afterText);
      const moved = [];
      for (const item of items) {
        if (ids.includes(item.id)) continue;
        const start = position(item, live.text, live.hash),
          end = start + item.original.length;
        if (start < 0 || edits.some((e) => e.from < end && e.to > start)) continue;
        const delta = edits
          .filter((e) => e.to <= start)
          .reduce((n, e) => n + e.insert.length - (e.to - e.from), 0);
        if (afterText.slice(start + delta, end + delta) === item.original)
          moved.push(anchor(item, afterText, after, start + delta));
      }
      const intent = { ids, before: live.hash, after, moved, pid: process.pid, token: randomUUID(), edits };
      store().prepare('INSERT INTO review_writes VALUES(?,?)').run(live.doc, JSON.stringify(intent));
      return intent;
    });
    activeWrites.add(op.token);
    try {
      const result = await applyLive(path, live.revision, op.edits, signal, editorClient);
      if (result?.ok === false)
        throw Object.assign(new Error(result.error?.message || '采纳失败'), result.error);
    } catch (error) {
      // Only clear the fence if the exact pre-write state is still visible.
      const current = await snapshot(path);
      if (current.hash === op.before)
        transaction(() => {
          if (flight(live.doc)?.token === op.token)
            db.prepare('DELETE FROM review_writes WHERE doc=?').run(live.doc);
        });
      throw error;
    } finally {
      activeWrites.delete(op.token);
    }
    transaction(() => finish(live.doc, op));
  }
  async function stage({ path, requestId, baseText, baseRevision, ranges, direct = false, signal, editorClient }) {
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 256) throw badInput();
    const live = await snapshot(path),
      hash = digest(baseText);
    const signature = digest(JSON.stringify([hash, baseRevision ?? null, ranges]));
    const prepared = plan(baseText, ranges).map((item, i) =>
      anchor({ ...item, id: requestId + ':' + i }, baseText, hash, item.from),
    );
    const inserted = transaction(() => {
      if (signal?.aborted) throw fail('MP_EDIT_CANCELLED', '已停止修改');
      const old = db
        .prepare('SELECT signature FROM proposals WHERE doc=? AND request=?')
        .get(live.doc, requestId);
      if (old) {
        if (old.signature !== signature) throw badInput();
        return false;
      }
      db.prepare("DELETE FROM proposals WHERE items='[]' AND touched<?").run(Date.now() - settledRetention);
      db.prepare('INSERT INTO proposals VALUES(?,?,?,?,?)').run(
        live.doc,
        requestId,
        signature,
        JSON.stringify(prepared),
        Date.now(),
      );
      return true;
    });
    if (direct && inserted && prepared.length && live.hash === hash && live.revision === baseRevision) {
      try {
        await accept(
          path,
          prepared.map((x) => x.id),
          live,
          signal,
          editorClient,
        );
      } catch (error) {
        // An intervening edit invalidated the direct-apply revision. The
        // saved proposal remains available for a fresh, explicit decision.
        if (['MP_DOC_STALE', 'MP_REVIEW_CHANGED', 'MP_REVIEW_CONFLICT'].includes(error.code)) {
          return { ...view(await snapshot(path)), applied: false };
        }
        throw error;
      }
      return { ...view(await snapshot(path)), applied: true };
    }
    return { ...view(live), applied: false };
  }
  async function decide({ path, id, decision, editorClient }) {
    const live = await snapshot(path);
    if (decision === 'accept') await accept(path, [id], live, undefined, editorClient);
    else if (decision === 'reject') {
      transaction(() => {
        const current = flight(live.doc);
        if (current?.ids.includes(id)) throw fail('MP_REVIEW_BUSY', '该建议正在应用');
        for (const row of readRows(live.doc)) {
          if (!row.items.some((x) => x.id === id)) continue;
          row.items = row.items.filter((x) => x.id !== id);
          update(live.doc, row);
          return;
        }
      });
    } else throw badInput();
    return view(await snapshot(path));
  }
  function saveEditReceipt({ requestId, phase, text, reasoning, reasoningTruncated }) {
    if (typeof requestId !== 'string' || !requestUuid.test(requestId) ||
        !['request', 'result', 'reasoning'].includes(phase) ||
        (phase !== 'reasoning' && (typeof text !== 'string' || !text)) ||
        (phase === 'reasoning' && !reasoning) ||
        (reasoning !== undefined && typeof reasoning !== 'string'))
      throw fail('MP_REVIEW_INVALID', '无效的修改回执');
    store().prepare(`
      INSERT INTO edit_receipts (request,instruction,result,reasoning,truncated,touched)
      VALUES (?,?,?,?,?,?)
      ON CONFLICT(request) DO UPDATE SET
        instruction=coalesce(excluded.instruction,instruction),
        result=coalesce(excluded.result,result),
        reasoning=coalesce(excluded.reasoning,reasoning),
        truncated=coalesce(excluded.truncated,truncated),
        touched=excluded.touched`).run(
      requestId, phase === 'request' ? text : null, phase === 'result' ? text : null,
      reasoning ?? null, reasoning === undefined ? null : Number(!!reasoningTruncated), Date.now(),
    );
  }
  function lookup({ requestIds } = {}) {
    if (!Array.isArray(requestIds) || requestIds.length > 64 ||
        requestIds.some(id => typeof id !== 'string' || !requestUuid.test(id)))
      throw fail('MP_REVIEW_INVALID', '无效的修改请求编号');
    const ids = [...new Set(requestIds)];
    if (!ids.length || (!db && !existsSync(databasePath))) return [];
    const connection = db ?? new (require('node:sqlite').DatabaseSync)(databasePath, { readOnly: true });
    try {
      const placeholders = ids.map(() => '?').join(',');
      const proposals = connection.prepare(
        'SELECT request AS requestId, json_array_length(items) AS pending, touched ' +
        'FROM proposals WHERE request IN (' + placeholders + ') GROUP BY request HAVING count(*)=1',
      ).all(...ids);
      const rows = new Map(proposals.map(({ requestId, pending, touched }) => [requestId, { requestId, pending, touched }]));
      // A read-only lookup can be the first operation after an upgrade.
      if (connection.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='edit_receipts'").get()) {
        const receipts = connection.prepare('SELECT request AS requestId,instruction,result,reasoning,truncated,touched FROM edit_receipts WHERE request IN (' + placeholders + ')').all(...ids);
        for (const receipt of receipts) {
          const row = rows.get(receipt.requestId) || { requestId: receipt.requestId };
          row.touched = Math.max(row.touched || 0, receipt.touched);
          if (receipt.instruction !== null) row.instruction = receipt.instruction;
          if (receipt.result !== null) row.result = receipt.result;
          if (receipt.reasoning !== null) {
            row.reasoning = receipt.reasoning;
            row.reasoningTruncated = !!receipt.truncated;
          }
          rows.set(receipt.requestId, row);
        }
      }
      return ids.filter(id => rows.has(id)).map(id => rows.get(id));
    } finally {
      if (connection !== db) connection.close();
    }
  }
  function safe(fn) {
    return async (p) => {
      try {
        return { ok: true, value: await fn(p) };
      } catch (e) {
        return { ok: false, error: { code: e.code || 'MP_REVIEW_FAILED', message: String(e.message || e) } };
      }
    };
  }
  return {
    stage: safe(stage),
    lookup: safe(lookup),
    saveEditReceipt: safe(saveEditReceipt),
    list: safe(async ({ path }) => view(await snapshot(path))),
    decide: safe(decide),
    close() {
      db?.close();
      db = undefined;
    },
  };
}

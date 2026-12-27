import test from 'node:test';
import assert from 'node:assert/strict';
import { createEditIsolation } from '../lib/edit-isolation.js';

// Pause on the model side of each yield: a newly attached viewer must see the
// current decoded prefix even if notifications to existing viewers coalesce.
async function runStream({ chunks, append = false, cancel = false }) {
  const sessionId = 'current';
  const originals = append ? ['secret-one'] : ['secret-one', 'secret-two'];
  const text = originals.join('\n');
  const ranges = originals.map(part => {
    const from = text.indexOf(part);
    return { from, to: from + part.length, text: part };
  });
  const staged = [], live = [], other = [], snapshots = [];
  const edit = createEditIsolation({
    ctx: { get: () => ({
      async *stream() {
        for (const part of chunks) {
          yield { type: 'text-delta', text: part };
          const leave = edit.subscribeProgress(sessionId, row => snapshots.push({ row, writes: staged.length }));
          leave();
        }
        if (cancel) edit.abort({ nonce });
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    }) },
    documents: {
      captureSelection: async () => ({ ok: true, value: {
        selectionId: 'sel', originRevision: 'r',
        destination: append ? { position: 'end', title: '文末' } : undefined,
      } }),
      readReviewBuffer: async () => ({ revision: 'r', text }),
    },
    proposals: {
      saveEditReceipt: async () => ({ ok: true }),
      stage: async proposal => {
        staged.push(proposal);
        return { ok: true, value: { items: [{ id: proposal.requestId + ':0' }] } };
      },
    },
  });
  const leave = edit.subscribeProgress(sessionId, row => live.push(row));
  const leaveOther = edit.subscribeProgress('other', row => other.push(row));
  const prepared = await edit.prepare({ sessionId, path: 'same-note.md', intent: 'revise', ranges });
  assert.equal(prepared.ok, true);
  const { nonce, rpcId, marker } = prepared.value;
  assert.equal((await edit.arm({ nonce, text: 'sel' })).ok, true);
  const message = { id: 'user', role: 'user', source: { kind: 'user', rpcId },
    content: [{ type: 'text', text: marker.trimEnd() }] };
  try {
    await edit.preStep({
      agent: { id: sessionId, session: {} }, turn: 1, step: 1, messages: [message],
      modelSelection: { provider: 'fixture', model: 'offline' },
    }, async () => ({ kind: 'enter', messages: [message] }));
  } finally {
    leave();
    leaveOther();
  }
  assert.equal(snapshots.length, chunks.length);
  assert.deepEqual(other, [null]);
  for (const { row, writes } of snapshots) {
    assert.equal(writes, 0, 'partial JSON must never stage a change');
    assert.equal(row.sessionId, sessionId);
    assert.equal(row.requestId, nonce);
    assert.equal(row.status, 'running');
    assert.equal(typeof row.preview, 'string');
  }
  assert.ok(live.some(row => row?.status === 'running' && row.preview),
    'a viewer attached before the first chunk sees a preview without reasoning tokens');
  assert.doesNotMatch(JSON.stringify(live), /secret-one|secret-two/);
  const outcome = edit.status({ nonce }).value;
  assert.equal(live.at(-1).status, outcome.status);
  assert.equal(live.at(-1).preview, '');
  return { outcome, staged, previews: snapshots.map(({ row }) => row.preview),
    clipped: snapshots.at(-1).row.previewClipped };
}

test('selection preview decodes split quotes, slashes, newlines and Unicode across multiple ranges', async () => {
  const replacements = ['你好，"标题"\nC:\\notes', '第二段\t<x>🌊'];
  const wire = JSON.stringify({ replacements }).replace('好', '\\u597d').replace('🌊', '\\ud83c\\udf0a');
  const { previews, staged, outcome } = await runStream({ chunks: [...wire] });
  assert.equal(outcome.status, 'done');
  const expected = replacements.join('\n\n');
  for (const value of previews) {
    assert.ok(expected.startsWith(value), JSON.stringify(value));
    assert.doesNotMatch(value, /[\ud800-\udbff]$/);
  }
  assert.equal(previews[wire.indexOf('你')], '你');
  assert.equal(previews.at(-1), expected);
  assert.equal(staged.length, 1);
  assert.deepEqual(staged[0].ranges.map(row => row.replacement), replacements);
});

test('append preview shows decoded Markdown before the JSON string closes', async () => {
  const { previews, staged, outcome } = await runStream({
    append: true, chunks: ['{"app', 'end":"新增', '\\n正文', '"}'],
  });
  assert.equal(outcome.status, 'done');
  assert.equal(previews[1], '新增');
  assert.equal(previews[2], '新增\n正文');
  assert.equal(staged.length, 1);
  assert.equal(staged[0].ranges[0].from, 'secret-one'.length);
  assert.equal(staged[0].ranges[0].replacement.trim(), '新增\n正文');
});

test('an incomplete rewrite clears the preview and cannot stage partial JSON', async () => {
  const { previews, outcome, staged } = await runStream({ chunks: ['{"replacements":["未写完'] });
  assert.equal(previews.at(-1), '未写完');
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.error.code, 'MP_EDIT_FORMAT');
  assert.deepEqual(staged, []);
});

test('a bounded live preview does not truncate the validated rewrite', async () => {
  const append = '文字'.repeat(10000) + '完整结尾';
  const { previews, clipped, staged, outcome } = await runStream({
    append: true, chunks: ['{"append":"', append, '"}'],
  });
  assert.equal(outcome.status, 'done');
  assert.equal(clipped, true);
  assert.ok(previews.at(-1).length > 0 && previews.at(-1).length <= 16384);
  assert.ok(append.startsWith(previews.at(-1)));
  assert.equal(staged[0].ranges[0].replacement.trim(), append);
});

test('cancelling after a delta clears the preview even if a valid final answer arrives', async () => {
  const { previews, outcome, staged } = await runStream({
    append: true, chunks: ['{"append":"不要落盘"}'], cancel: true,
  });
  assert.equal(previews.at(-1), '不要落盘');
  assert.equal(outcome.status, 'cancelled');
  assert.deepEqual(staged, []);
});

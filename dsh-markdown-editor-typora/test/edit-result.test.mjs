import test from 'node:test';
import assert from 'node:assert/strict';
import { createEditIsolation } from '../lib/edit-isolation.js';

for (const hasSystemHead of [false, true]) {
  const title = hasSystemHead
    ? 'a session with a protected head receives the edit request and result in chat'
    : 'editing before the first model step reports the result without taking the system head';
  test(title, async () => {
    const events = [];
    const receipts = [];
    const services = {
      llm: { async *stream() { yield { type: 'finish', reason: { kind: 'stop' } }; } },
      tools: { resolve: async () => ({}), execute: () => assert.fail('no edit should execute') },
    };
    const edit = createEditIsolation({
      proposals: { saveEditReceipt(data) { receipts.push(data); return {ok:true}; } },
      ctx: { get: name => services[name] },
      documents: { readReviewBuffer: async () => ({text:'x', revision:'r'}), captureSelection: async () => ({ ok: true, value: { selectionId: 'selection-a',originRevision:'r' } }) },
    });
    const agent = { id: 'chat', session: {
      surface: { nodes: hasSystemHead ? [0] : [] },
      eventAt: n => n === 0 && hasSystemHead ? { type: 'system/message' } : undefined,
      append: (...event) => events.push(event),
    } };
    const held = await edit.prepare({ sessionId: agent.id, path: '/project/a.md', intent: '修改选区' });
    assert.equal(held.ok, true);
    const { nonce, rpcId, selectionId } = held.value;
    const text = '修改目标 ' + selectionId;
    assert.equal((await edit.arm({ nonce, text })).ok, true);
    const marker = { id: 'submission', role: 'user', source: { kind: 'user', rpcId },
      content: [{ type: 'text', text: '[[mp-edit:' + nonce + ']]\n' + text }] };
    const next = await edit.preStep({ agent, signal: new AbortController().signal, turn: 36, step: 1,
      messages: [marker], modelSelection: { provider: 'offline', model: 'test' } },
      async () => ({ kind: 'enter', messages: [marker] }));
    assert.deepEqual(next.messages, []);
    assert.equal(edit.status({ nonce }).value.error.code, 'MP_EDIT_FORMAT');
    if (!hasSystemHead) {
      assert.deepEqual(events, []);
      assert.deepEqual(receipts.map(data => [data.requestId, data.phase]), [[nonce,'request'],[nonce,'result']]);
      assert.equal(receipts[0].text, '修改选区');
      assert.match(receipts[1].text, /模型没有返回可审阅的修改建议/);
      return;
    }
    assert.deepEqual(events.map(([type]) => type), ['user/message', 'user/message']);
    const [, receipt, surface] = events[1];
    assert.equal(receipt.source.kind, 'markpilot-edit-result');
    assert.equal(receipt.source.form, 'notice');
    assert.match(receipt.content[0].text, /模型没有返回可审阅的修改建议/);
    assert.deepEqual(surface, { surfaceOp: 'append' });
  });
}

test('an editor submission requests only text and never dispatches a model tool', async () => {
  const selected = 'original $x$';
  const intent = 'revise the selected symbol';
  const ranges = [{ from: 0, to: selected.length, text: selected }];
  const path = '/project/note.md';
  for (const attemptedTool of [false, true]) {
    const requests = [];
    const staged = [];
    const edit = createEditIsolation({
      ctx: { get(name) {
        assert.equal(name, 'llm');
        return { async *stream(request) {
          requests.push(request);
          if (attemptedTool) yield { type: 'block-end', block: { type: 'tool-call', name: 'edit' } };
          yield { type: 'text-delta', text: JSON.stringify({ replacements: ['changed $y$'] }) };
          yield { type: 'finish', reason: { kind: 'stop' } };
        } };
      } },
      documents: {
        captureSelection: async () => ({ ok: true, value: { selectionId: 'selection-a', originRevision: 'r' } }),
        readReviewBuffer: async () => ({ text: selected, revision: 'r' }),
      },
      proposals: { saveEditReceipt: () => ({ok:true}), stage: async (proposal) => {
        staged.push(proposal);
        return { ok: true, value: { items: [{ id: proposal.requestId + ':0' }] } };
      } },
    });
    const agent = { id: 'chat', session: { append() {} } };
    const prepared = await edit.prepare({ sessionId: agent.id, path, intent, ranges });
    const { nonce, marker, selectionId } = prepared.value;
    await edit.arm({ nonce, text: 'selection ' + selectionId });
    const message = { id: 'marker', role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: marker.trimEnd() }] };
    const next = await edit.preStep({
      agent, messages: [message], step: 1, modelSelection: { provider: 'offline', model: 'test' },
    }, async () => ({ kind: 'enter', messages: [message] }));
    assert.deepEqual(next.messages, []);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].tools, []);
    assert.deepEqual(JSON.parse(requests[0].messages[0].content[0].text).selectedMarkdown, [selected]);
    const outcome = edit.status({ nonce }).value;
    if (attemptedTool) {
      assert.equal(outcome.error.code, 'MP_EDIT_FORMAT');
      assert.equal(staged.length, 0);
    } else {
      assert.equal(outcome.status, 'done');
      assert.equal(staged.length, 1);
      assert.equal(staged[0].direct, false);
      assert.deepEqual(staged[0].ranges, [{ ...ranges[0], replacement: 'changed $y$' }]);
    }
  }
});

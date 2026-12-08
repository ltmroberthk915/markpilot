import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createEditIsolation } from '../../lib/edit-isolation.js';
import { createProposalReview } from '../../lib/proposal-review.js';

// Run with node --test against an installed DSH (DSH_PACKAGE_ROOT points to its package directory).
const host = createRequire(resolve(process.env.DSH_PACKAGE_ROOT || '.', 'package.json'));
const load = name => import(pathToFileURL(host.resolve('@deepseek-ai/' + name)));
const { Session, KNOWN_SESSION_EVENT_TYPES } = await load('dsh-session');
const { restoreReleasedV4Artifact } = await load('dsh-session-format-v3-to-v4');

function reviews(t) {
  const directory = mkdtempSync(resolve(tmpdir(), 'mp-history-'));
  const open = () => createProposalReview({
    directory,
    readLive: async () => ({ canonical: 'note.md', text: 'x', revision: 'r' }),
    applyLive: () => assert.fail('pending edit touched the document'),
  });
  let store = open();
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return {
    get store() { return store; },
    async reopenAndRead(id) {
      store.close();
      store = open();
      const receipt = await store.lookup({ requestIds: [id] });
      assert.equal(receipt.ok, true);
      assert.equal(receipt.value.length, 1);
      return receipt.value[0];
    },
  };
}

function regularTurn(session, turn) {
  session.append('turn/start', { turn });
  session.append('step/start', { turn, step: 1 });
  if (!session.deriveMessages().some(m => m.role === 'system')) session.append('system/message', {
    turn, step: 1, message: {
      id: 'system', role: 'system', source: { kind: 'system-prompt' },
      content: [{ type: 'text', text: 'synthetic prompt' }],
    },
  }, { surfaceOp: 'append' });
  session.append('user/message', {
    id: 'prompt-' + turn, role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: 'prompt ' + turn }],
  }, { surfaceOp: 'append' });
  session.append('assistant/message', {
    turn, step: 1, stream: [], message: {
      id: 'reply-' + turn, role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'fixture' },
      content: [{ type: 'reasoning', text: 'ordinary fixture ' + turn }, { type: 'text', text: 'reply ' + turn }],
    },
  }, { surfaceOp: 'append' });
  session.append('step/end', { turn, step: 1 });
  session.append('turn/end', { turn, reason: { kind: 'completed' } });
}

async function editTurn(session, turn, proposals) {
  const isolation = createEditIsolation({
    proposals,
    ctx: { get: name => name === 'llm' ? { async *stream() {
      yield { type: 'reasoning-delta', index: 0, text: 'edit ' };
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'edit fixture ' + turn } };
      yield { type: 'block-end', index: 1, block: { type: 'text', text: '{"replacements":["updated"]}' } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    } } : undefined },
    documents: {
      readReviewBuffer: async () => ({ text: 'x', revision: 'r' }),
      captureSelection: async () => ({ ok: true, value: { selectionId: 'selection-a', originRevision: 'r' } }),
    },
  });
  const { value: { nonce, rpcId, marker, selectionId } } = await isolation.prepare({
    sessionId: session.id, path: 'note.md', intent: 'edit', ranges: [{ from: 0, to: 1, text: 'x' }],
  });
  await isolation.arm({ nonce, text: selectionId });
  const message = {
    id: 'submit', role: 'user', source: { kind: 'user', rpcId },
    content: [{ type: 'text', text: marker.trimEnd() }],
  };
  session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] });
  session.append('turn/start', { turn });
  session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] });
  await isolation.preStep({
    agent: { id: session.id, session }, turn, step: 1, messages: [message],
    modelSelection: { provider: 'fixture', model: 'test' },
  }, async () => ({ kind: 'enter', messages: [message] }));
  const status = isolation.status({ nonce }).value;
  assert.equal(status.status, 'done', status.error?.message);
  assert.ok(!status.persistError, status.persistError);
  session.append('turn/end', { turn, reason: { kind: 'completed' } });
  return nonce;
}

function reopen(session) {
  const header = { ...session.header, delegationDepth: 0 };
  const events = JSON.parse(JSON.stringify(session.snapshotEvents()));
  const artifact = restoreReleasedV4Artifact({ header, events, inheritedEventCount: 0 }, KNOWN_SESSION_EVENT_TYPES);
  const replay = Session.create(session.id, artifact.events, artifact.header, 0);
  const log = replay.snapshotEvents();
  assert.deepEqual(log.slice(0, events.length), session.snapshotEvents());
  assert.ok(log.slice(events.length).every(event => event.type === 'session/end-seed'));
  assert.deepEqual(replay.deriveMessages(), session.deriveMessages());
  return replay;
}

test('an isolated first edit survives V4 restore along with its review, followed by ordinary chat', async t => {
  const journal = reviews(t);
  let session = Session.create('edit-first');
  const nonce = await editTurn(session, 1, journal.store);
  session = reopen(session);
  assert.deepEqual(session.snapshotEvents().slice(0, 4).map(e => e.type), ['agent/inbox/spliced','turn/start','agent/inbox/spliced','turn/end']);
  assert.equal(session.deriveMessages().length, 0);
  assert.equal(session.snapshotEvents()[0].data.inserted[0].source.rpcId, 'mp-edit:' + nonce);
  const receipt = await journal.reopenAndRead(nonce);
  assert.match(receipt.instruction, /edit/);
  assert.match(receipt.result, /正文中逐项审阅/);
  assert.equal(receipt.reasoning, 'edit fixture 1');
  assert.equal(receipt.pending, 1);
  regularTurn(session, 2);
  const restored = reopen(session);
  assert.deepEqual(restored.deriveMessages().map(m => m.id), ['system', 'prompt-2', 'reply-2']);
  assert.equal(restored.deriveMessages()[2].content[0].text, 'ordinary fixture 2');
  assert.deepEqual(await journal.reopenAndRead(nonce), receipt);
});

test('ordinary turns surrounding an isolated edit retain both replies and the edit receipt in order', async t => {
  const journal = reviews(t);
  let session = Session.create('regular-first');
  regularTurn(session, 1);
  session = reopen(session);
  const nonce = await editTurn(session, 2, journal.store);
  session = reopen(session);
  regularTurn(session, 3);
  const messages = reopen(session).deriveMessages();
  assert.deepEqual(messages.map(m => m.id), ['system','prompt-1','reply-1','mp-edit-user-' + nonce,'mp-edit-result-' + nonce,'prompt-3','reply-3']);
  assert.deepEqual(messages.filter(m => m.role === 'assistant').map(m => m.content[0].text), ['ordinary fixture 1','ordinary fixture 3']);
  const receipt = await journal.reopenAndRead(nonce);
  assert.equal(receipt.reasoning, 'edit fixture 2');
  assert.equal(receipt.pending, 1);
});

test('the released verifier rejects a user receipt ahead of the first system node', () => {
  const session = Session.create('legacy-order');
  session.append('user/message', {
    id: 'early', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'receipt' }],
  }, { surfaceOp: 'append' });
  regularTurn(session, 1);
  assert.throws(() => reopen(session), /requires a protected first surface head/);
});

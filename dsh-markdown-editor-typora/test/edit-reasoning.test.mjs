import test from 'node:test';
import assert from 'node:assert/strict';
import { createEditReasoning } from '../lib/edit-reasoning.js';

test('uses DSH reasoning blocks in order and does not duplicate streamed deltas', () => {
  const capture = createEditReasoning();
  capture.read({ type: 'reasoning-delta', index: 2, text: 'second' });
  capture.read({ type: 'reasoning-delta', index: 0, text: 'fir' });
  capture.read({ type: 'block-end', index: 0, block: { type: 'reasoning', text: 'first' } });
  assert.equal(capture.read({ type: 'finish', replayState: { text: 'opaque' } }), false);
  assert.deepEqual(capture.finish(), { reasoning: 'first\n\nsecond', reasoningTruncated: false });
});

test('caps a long edit without clipping the replacement field or storing private metadata', () => {
  const capture = createEditReasoning(4);
  capture.read({ type: 'reasoning-delta', text: '123456' });
  assert.equal(capture.read({ type: 'text-delta', text: 'replacement' }), false);
  assert.deepEqual(capture.finish(), { reasoning: '1234', reasoningTruncated: true });
});

test('counts paragraph separators toward the display limit', () => {
  const capture = createEditReasoning(5);
  capture.read({ type: 'reasoning-delta', index: 0, text: 'ab' });
  capture.read({ type: 'reasoning-delta', index: 1, text: 'cd' });
  assert.deepEqual(capture.finish(), { reasoning: 'ab\n\nc', reasoningTruncated: true });
});

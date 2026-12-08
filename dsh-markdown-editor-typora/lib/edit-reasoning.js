/** Capture only the standardized blocks rendered by the DSH chat reasoning view. */
export function createEditReasoning(limit = 64000) {
  const blocks = new Map();
  let length = 0;
  let truncated = false;

  function read(chunk) {
    const complete = chunk.type === 'block-end' && chunk.block?.type === 'reasoning';
    if (!complete && chunk.type !== 'reasoning-delta') return false;
    const value = complete ? chunk.block.text : chunk.text;
    if (typeof value !== 'string' || !value) return true;
    const index = chunk.index ?? 0;
    if (!blocks.has(index) && blocks.size >= 64) {
      truncated = true;
      return true;
    }
    const previous = blocks.get(index) || '';
    if (complete) length -= previous.length;
    const keep = value.slice(0, limit - length);
    truncated ||= keep.length < value.length;
    blocks.set(index, complete ? keep : previous + keep);
    length += keep.length;
    return true;
  }

  function finish() {
    const reasoning = [...blocks.entries()].sort(([a], [b]) => a - b)
      .map(([, value]) => value).join('\n\n');
    return { reasoning: reasoning.slice(0, limit), reasoningTruncated: truncated || reasoning.length > limit };
  }
  return { read, finish };
}

'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const source = import('../../../dsh-markpilot/src-cm6/scroll-fonts.js');
const index = (tables, math) => ({ byKind: new Map([['table', tables], ['math', math]]) });

const doc = text => ({
  length: text.length,
  sliceString(from, to) {
    assert.ok(to - from <= 4096);
    return text.slice(from, to);
  },
});

test('uses the existing formula-table spans and only passes upcoming plain-text symbols', async () => {
  const { upcomingTextSymbols } = await source;
  const text = 'heading\n| math | $⟸$ | ⚠ |\n⚠️ ⟹\n`⟺`\n⟷\n';
  const insideMath = text.indexOf('$');
  const firstBreak = text.indexOf('\n');
  const tables = [{from: firstBreak + 1, to: text.indexOf('\n', firstBreak + 1)}];
  const math = [{from: insideMath, to: insideMath + 3}];
  const code = [{from: text.indexOf('⟷'), to: text.length}];
  assert.deepEqual(upcomingTextSymbols(doc(text), firstBreak, index(tables, math), code), ['⚠', '⟹']);
  assert.deepEqual(upcomingTextSymbols(doc(text), firstBreak, index([], math), code), []);
  assert.deepEqual(upcomingTextSymbols(doc(text), firstBreak, index(tables, []), code), []);
  assert.deepEqual(upcomingTextSymbols(doc(text), firstBreak - 1, index(tables, math), code), []);
});

test('bounded lookahead avoids partial giant lines and later symbols beyond its line budget', async () => {
  const { upcomingTextSymbols } = await source;
  for (const tail of ['⟹' + 'x'.repeat(100000), '\n'.repeat(12) + '⟹', '⚠︎ ⚠️ 😀']) {
    const text = '$x$\n' + tail;
    const ranges = [{from: 0, to: 3}];
    assert.deepEqual(upcomingTextSymbols(doc(text), 3, index(ranges, ranges), []), []);
  }
});

test('an outer display still owns symbols following an inner math span', async () => {
  const { upcomingTextSymbols } = await source;
  const text = 'T\n| $x$ |\n$$a $p$ ⟸ b $q$ ⟺ $$ ⟹';
  const range = s => ({from: text.indexOf(s), to: text.indexOf(s) + s.length});
  const outer = range('$$a $p$ ⟸ b $q$ ⟺ $$');
  const regions = index([range('| $x$ |')], [range('$x$'), outer, range('$p$'), range('$q$')]);
  assert.deepEqual(upcomingTextSymbols(doc(text), 1, regions, []), ['⟹']);
});

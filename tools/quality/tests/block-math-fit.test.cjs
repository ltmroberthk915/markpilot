'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const source = import('../../../dsh-markpilot/src-cm6/block-math-fit.js');

test('block fitting uses visible pixels and the actual smallest script', async () => {
  const { fitRatio } = await source;
  assert.equal(fitRatio(795, 867, 42, [29.4], false), 791 / 867);
  assert.equal(fitRatio(795, 165, 42, [29.4], true), 1);
  assert.equal(fitRatio(600, 2400, 50, [], false), 17 / 50);
  assert.equal(fitRatio(600, 2400, 50, [35], false), 12 / 35);
  assert.equal(fitRatio(600, 2400, 50, [35, 25], false), 9 / 25);
  assert.equal(fitRatio(600, 2400, 50, [35, 25], true), 596 / 2400);
});

test('existing small fonts and unmeasured or hidden blocks are never enlarged', async () => {
  const { fitRatio } = await source;
  assert.equal(fitRatio(400, 1600, 14, [7], false), 1);
  assert.equal(fitRatio(0, 1600, 42, [29], true), 1);
  assert.equal(fitRatio(400, 0, 42, [], true), 1);
  assert.equal(fitRatio(400, 400, 42, [], false), 1);
  for (let size = 10; size <= 90; size++) {
    const natural = size * 80;
    const scripts = [size * .7, size * .5];
    const scale = fitRatio(515, natural, size, scripts, false);
    assert.ok(scale > 0 && scale <= 1);
    assert.ok(size * scale >= Math.min(18, size) - 1e-6);
    assert.ok(natural * fitRatio(515, natural, size, scripts, true) <= 515);
  }
});

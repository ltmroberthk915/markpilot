'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname,'../../..');
const engine = createRequire(path.join(root,'dsh-markpilot/package.json'));
test('completed mixed prefixes preserve nested languages, viewport skips and worker fragments', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'markpilot-completed-prefix-'));
  try {
    const out = path.join(dir,'probe.cjs');
    await engine('esbuild').build({entryPoints:[path.join(__dirname,'fixtures/completed-mixed-prefix.mjs')],
      bundle:true, platform:'node', format:'cjs', outfile:out, logLevel:'error', nodePaths:[path.join(root,'dsh-markpilot/node_modules')]});
    assert.equal(require(out).run(), 23);
  } finally {
    const real = fs.realpathSync(dir);
    assert.equal(path.dirname(real),fs.realpathSync(os.tmpdir()));
    assert(path.basename(real).startsWith('markpilot-completed-prefix-'));
    fs.rmSync(real,{recursive:true,force:true});
  }
});

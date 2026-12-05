'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const shell = path.resolve(__dirname, '../../../MarkPilot-CM6/shell');

test('desktop JSON accepts legacy errors verbatim and emits no unsolicited reply', {skip:process.platform!=='win32'}, () => {
  const {spawnSync} = require('node:child_process');
  const program = path.join(shell,'native/file-worker.exe');
  const input = ['{"request":"17","id":"missing","action":"abort"}',
    '{"request":[1],"id":"missing","action":"abort"}', '{', ''].join('\n');
  function run(args, text) {
    const result = spawnSync(program,args,{input:text,encoding:'utf8',windowsHide:true,timeout:12000});
    assert.ifError(result.error);
    assert.equal(result.status,0);
    assert.equal(result.stderr,'');
    return result.stdout;
  }
  assert.equal(run(['--fast-json'],''),'');
  const direct = run([],input);
  assert.equal(direct.trimEnd().split(/\r?\n/).length,3);
  assert.equal(run(['--fast-json'],input),direct);
});

test('desktop worker qualification agrees with the classic backend on both live snapshots', {skip:process.platform!=='win32'}, async () => {
  const {qualifyWorkerDirectory} = require(path.join(shell,'native/opening-wheel.node'));
  const powershell = path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
  const script = await fs.readFile(path.join(shell,'native-worker-path.ps1'),'utf8');
  async function compare(dir) {
    const observed = await qualifyWorkerDirectory(dir);
    const {stdout} = await promisify(execFile)(powershell,['-NoProfile','-NonInteractive','-EncodedCommand',
      Buffer.from(script,'utf16le').toString('base64')], {windowsHide:true,encoding:'utf8',timeout:12000,
      env:{...process.env,MP_NATIVE_LEASE_HANDSHAKE:'',MP_NATIVE_LEASE_PATH:dir}});
    const classic = JSON.parse(stdout.trim());
    // Unsupported ACL shapes deliberately use the classic backend.
    if (observed === null) return null;
    assert.ok(observed);
    assert.equal(observed.sid,classic.sid);
    assert.equal(observed.base.toLowerCase(),classic.base.toLowerCase());
    // .NET canonicalizes the order of explicit ACEs when formatting SDDL.
    // These predicates check each allow entry independently. Compare every
    // ACE including multiplicity, the ACL flags, owner and full directory chain.
    function entries(checks) {
      return checks.map(({path,owner,sddl})=>{
        const aces=sddl.match(/\([^()]*\)/g) || [];
        const flags=sddl.slice(0,sddl.indexOf('('));
        assert.equal(flags+aces.join(''),sddl);
        return {path,owner,flags,aces:aces.sort()};
      });
    }
    assert.deepEqual(entries(observed.checks),entries(classic.checks));
    return observed;
  }
  const first = await compare('');
  if (first) {
    const dir = await fs.mkdtemp(path.join(first.base,'MarkPilot-file-'+process.pid+'-'));
    try { assert.ok(await compare(dir)); } finally { await fs.rmdir(dir); }
  }
});

test('an undecidable second native snapshot discards the empty lease and repeats classic qualification', {skip:process.platform!=='win32'}, async () => {
  const mod = path.join(shell,'native-worker-lease.js');
  delete require.cache[require.resolve(mod)];
  const {createNativeWorkerLease,setWorkerDirectoryQualifier} = require(mod);
  const {qualifyWorkerDirectory} = require(path.join(shell,'native/opening-wheel.node'));
  const first = await qualifyWorkerDirectory('');
  if (!first) return;
  let abandoned;
  setWorkerDirectoryQualifier(async dir=>{
    if (!dir) return first;
    abandoned=dir;
    return null;
  });
  const lease = await createNativeWorkerLease();
  try {
    assert.notEqual(lease.directory,abandoned);
    await assert.rejects(fs.stat(abandoned),{code:'ENOENT'});
    assert.equal(lease.qualification.sid,first.sid);
  } finally { await lease.cleanup(); }
  setWorkerDirectoryQualifier(async dir=>dir ? false : first);
  await assert.rejects(createNativeWorkerLease(),{code:'MP_NATIVE_WORKER_PATH'});
  delete require.cache[require.resolve(mod)];
});

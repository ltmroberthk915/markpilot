'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {execFileSync} = require('node:child_process');

const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
// The first shipped PE was linked with a real COFF timestamp. Retain it for
// that source so a clean rebuild can reproduce the accepted binary byte for byte.
const firstSource = '2372edbed875338d608de75f4a6ef5da246d824c40bd5bf92c858418a0d0a82e';
const firstTimestamp = 1796456264;
function timestamp(file) {
  const bytes=fs.readFileSync(file);
  const offset=bytes.readUInt32LE(0x3c);
  if (bytes.readUInt32LE(offset)!==0x00004550) throw new Error('Invalid Windows native input module');
  return bytes.readUInt32LE(offset+8);
}

function buildOpeningWheel(root, options={}) {
  if (process.platform!=='win32') return;
  const source=path.join(root,'native','opening-wheel.cc');
  const directorySource=path.join(root,'native','worker-directory.cc');
  const output=path.join(root,'shell','native','opening-wheel.node');
  const proof=output+'.build.json';
  let prior;
  if (fs.existsSync(proof)) prior=JSON.parse(fs.readFileSync(proof,'utf8'));
  const sourceHash=hash(source);
  const directoryHash=hash(directorySource);
  const current=prior && fs.existsSync(output) && prior.source===sourceHash && prior.directorySource===directoryHash && prior.binary===hash(output);
  if (current && !options.verify) return {reused:true,sha256:prior.binary};
  const enginePath=options.engine || process.env.MARKPILOT_ELECTRON_SOURCE;
  if (!enginePath) throw new Error('Rebuilding the Windows opening-input module requires MARKPILOT_ELECTRON_SOURCE pointing to the configured Electron source tree.');
  const engine=fs.realpathSync(enginePath);
  const release=path.join(engine,'out','Release');
  const llvm=path.join(engine,'third_party','llvm-build','Release+Asserts','bin');
  const node=path.join(engine,'third_party','electron_node');
  const nodeHeaders=path.join(node,'src','node_api.h');
  const hook=path.join(node,'deps','npm','node_modules','node-gyp','src','win_delay_load_hook.cc');
  const cc=path.join(llvm,'clang-cl.exe'),link=path.join(llvm,'lld-link.exe');
  const rawEnvironment=fs.readFileSync(path.join(release,'environment.x64'),'utf8');
  const environment={...process.env};
  for (const entry of rawEnvironment.split('\0')) {
    const pos=entry.indexOf('=');
    if (pos>0) {
      const name=entry.slice(0,pos);
      for (const old of Object.keys(environment)) if (old!==name && old.toLowerCase()===name.toLowerCase()) delete environment[old];
      environment[name]=entry.slice(pos+1);
    }
  }
  const scratch=fs.mkdtempSync(path.join(release,'mp-opening-'));
  environment.TEMP=environment.TMP=scratch;
  const nativeSource=[source,directorySource].map(file=>fs.readFileSync(file,'utf8')).join('\n');
  const api=[...new Set([...nativeSource.matchAll(/\b(napi_[a-z0-9_]+)\s*\(/g)].map(match=>match[1]))].sort();
  let fixedTime=0;
  if (sourceHash===firstSource) fixedTime=firstTimestamp;
  else if (current) fixedTime=timestamp(output);
  else if (prior?.source===sourceHash) fixedTime=prior.coffTimestamp || 0;
  const run=(program,args)=>execFileSync(program,args,{cwd:scratch,env:environment,windowsHide:true,stdio:'inherit'});
  try {
    fs.writeFileSync(path.join(scratch,'node.def'),'LIBRARY node.exe\nEXPORTS\n'+api.join('\n')+'\n','ascii');
    run(link,['/lib','/nologo','/machine:x64','/def:node.def','/out:node.lib']);
    const compile=['/nologo','/c','/O2','/MT','/W4','/WX','/std:c++17','/EHsc','/DBUILDING_NODE_EXTENSION',
      '/DNAPI_VERSION=8','/I'+path.join(node,'src')];
    run(cc,[...compile,'/Fo:opening-wheel.obj',source]);
    run(cc,[...compile,'/Fo:worker-directory.obj',directorySource]);
    run(cc,['/nologo','/c','/O2','/MT','/std:c++17','/DHOST_BINARY="node.exe"','/Fo:host-hook.obj',hook]);
    run(link,['/nologo','/dll','/machine:x64','/incremental:no','/opt:ref','/opt:icf','/dynamicbase','/nxcompat',
      '/timestamp:'+fixedTime,'/delayload:node.exe','/out:opening-wheel.node','opening-wheel.obj','host-hook.obj',
      'worker-directory.obj','node.lib','user32.lib','comctl32.lib','delayimp.lib','kernel32.lib',
      'advapi32.lib','shell32.lib','ole32.lib','uuid.lib']);
    const built=path.join(scratch,'opening-wheel.node'), digest=hash(built);
    if (options.verify) {
      if (!current || digest!==prior.binary) throw new Error('The rebuilt module differs from the pinned Windows input module');
      return {verified:true,sha256:digest};
    }
    const record={binary:digest,source:sourceHash,directorySource:directoryHash,compiler:hash(cc),linker:hash(link),nodeHeaders:hash(nodeHeaders),
      delayHook:hash(hook),api,coffTimestamp:fixedTime};
    fs.mkdirSync(path.dirname(output),{recursive:true});
    const pending=fs.mkdtempSync(path.join(path.dirname(output),'.opening-wheel-'));
    try {
      const staged=path.join(pending,'opening-wheel.node');
      fs.copyFileSync(built,staged);
      fs.renameSync(staged,output);
      if (prior?.source!==sourceHash || prior.directorySource!==directoryHash || prior.binary!==digest) {
        const stagedProof=path.join(pending,'receipt.json');
        fs.writeFileSync(stagedProof,JSON.stringify(record,null,2)+'\n');
        fs.renameSync(stagedProof,proof);
      }
    } finally {
      if (path.dirname(pending)===path.dirname(output) && path.basename(pending).startsWith('.opening-wheel-')) {
        fs.rmSync(pending,{recursive:true,force:true});
      }
    }
    return {built:true,sha256:digest};
  } finally {
    if (path.dirname(scratch)===release && path.basename(scratch).startsWith('mp-opening-')) fs.rmSync(scratch,{recursive:true,force:true});
  }
}

module.exports={buildOpeningWheel};
if (require.main===module) console.log(buildOpeningWheel(path.resolve(__dirname,'..'),{verify:process.argv.includes('--verify')}));

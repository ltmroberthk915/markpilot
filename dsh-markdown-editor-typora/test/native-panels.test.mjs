import test from 'node:test';
import assert from 'node:assert/strict';
import fixture from './fixtures/workspace-navigation.cjs';

let loader;
globalThis.window = {__ModuleLoader__:{load: value => {loader=value;}}};
await import('../lib/client.js');
const {panelAddress,nativePanels,closingMarkdown} = loader.factory(()=>({})).__test;

function withPanels(t,settings={},mounted='A') {
  const f=fixture.make({settings});
  t.after(f.dispose);
  const sr=f.ctx.get('sidebarRight');
  Object.assign(sr,{
    mounted:{getSnapshot:()=>mounted}, split(){}, float(){}, dock(){}, focus(){},
    openResource(address,options){f.opens.push({address,options});}
  });
  return f;
}

test('new hosts default to retained panes and never build the center workbench on explicit open',async t=>{
  const f=withPanels(t);
  f.setFetch(()=>({ok:true,value:{items:['D:/A/notes/样本.md']}}));
  await f.W.openWorkspace(f.context());
  assert.equal(f.W.state().docsModeOn,false);
  assert.equal(f.opens.length,1);
  assert.equal(f.opens[0].address,'dsh-resource://file/session/A/D:/A/notes/%E6%A0%B7%E6%9C%AC.md');
  assert.equal(f.opens[0].options.kind,'markdown-editor');
  assert.equal(f.opens[0].options.revealIfOpened,true);
  assert.equal(f.opens[0].options.destination,undefined);
  await f.W.openWorkspace(f.context(),{auto:true});
  assert.equal(f.opens.length,1);
});

test('older hosts and explicit workbench preferences keep existing behavior',async t=>{
  const f=withPanels(t,{passiveOpenMode:'workbench'});
  assert.equal(nativePanels(f.ctx.get('sidebarRight')),true);
  await f.W.openWorkspace(f.context());
  assert.equal(f.W.state().docsModeOn,true);
  assert.equal(f.opens.length,0);
  const legacy=fixture.make({settings:{passiveOpenMode:'dock'}});
  t.after(legacy.dispose);
  assert.equal(nativePanels(legacy.ctx.get('sidebarRight')),false);
  await legacy.W.openWorkspace(legacy.context());
  assert.equal(legacy.W.state().docsModeOn,true);
});

test('cross-directory open uses absolute identity and a stale mounted session cannot receive it',t=>{
  const f=withPanels(t);
  assert.equal(f.W.openLocalDoc('D:/A2/notes/sample.md'),true);
  assert.match(f.opens[0].address,/^dsh-resource:\/\/file\/absolute\//);
  assert.equal(f.W.openLocalDoc('D:/A2/notes/sample.txt'),false);
  f.setActive('B');
  assert.equal(f.W.openLocalDoc('D:/A2/notes/sample.md'),false);
  assert.equal(f.opens.length,1);
  assert.match(panelAddress({cwd:'D:/A',sessionId:'A'},'D:/A/../A2/test.md'),/\/absolute\//);
});

test('first-save draft remains recoverable when its native tab is opened again',async t=>{
  const f=withPanels(t,{workspaceOpenMode:'blank'});
  await f.W.openWorkspace(f.context());
  const draft=f.W.pendingWorkspaceDraft(f.context());
  assert.ok(draft.draft.id);
  await f.W.openWorkspace(f.context());
  assert.equal(f.opens[0].address,f.opens[1].address);
  assert.ok(f.opens[0].address.endsWith(draft.draft.id+'.md'));
  assert.equal(f.requests.length,0);
});

test('only the final Markdown body is eligible for chat export',()=>{
  const tail={turn:3,closing:{finalNode:{seq:5},blocks:[
    {kind:'reasoning',text:'private'},{kind:'tool-result',text:'tool'},
    {kind:'text',text:'~~~markdown\n# 研究\n\n正文。\n~~~'}]}};
  assert.equal(closingMarkdown(tail),'# 研究\n\n正文。');
  assert.equal(closingMarkdown({...tail,branchUnavailable:true}),'');
  assert.equal(closingMarkdown({closing:{blocks:tail.closing.blocks}}),'');
  tail.closing.blocks.push({kind:'text',text:'补充'});
  assert.match(closingMarkdown(tail),/正文。\n~~~\n\n补充$/);
  assert.doesNotMatch(closingMarkdown(tail),/private|tool/);
});

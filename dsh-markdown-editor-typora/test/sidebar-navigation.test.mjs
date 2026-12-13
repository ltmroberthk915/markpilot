import {test} from 'node:test';
import assert from 'node:assert/strict';
import fixture from './fixtures/workspace-navigation.cjs';

const {make,drain}=fixture;
function host(settings = {}) {
  const f=make({settings}), layout=f.ctx.get('layout'), panels=new Set(), signals=[];
  let activePanelId=null, controller;
  layout.panelInfo={
    getSnapshot:()=>({activePanelId}),
    subscribe(fn){ panels.add(fn); return ()=>panels.delete(fn); },
  };
  layout.beginNavigation=()=>{
    controller?.abort();
    controller=new AbortController();
    signals.push(controller.signal);
    return controller.signal;
  };
  layout.selectPanel=id=>{
    controller?.abort();
    activePanelId=id;
    for (const fn of panels) fn();
  };
  return {...f,layout,signals,panels};
}
function entry(file='first',sessionId='A') {
  return {sessionId,path:'D:/A/'+file+'.md',workspace:'D:/A',address:'dsh-resource://file/session/'+sessionId+'/'+file+'.md'};
}
function native(f,revision=1) {
  const closed=[], controller=new AbortController();
  let tab={id:'right',contentId:entry('second').address,visible:true,signal:controller.signal,
    navigation:{revision},actions:{close(){closed.push('tab')}}};
  const props={sessionId:'A',useTabInfo:()=>({tab})};
  const render=patch=>{tab={...tab,...patch};return f.render(f.W.EditorTabRedirect,props);};
  return {closed,controller,props,render};
}

test('real layout navigation cancels a delayed recent request even after returning to chat',async()=>{
  const f=host(), stop=f.W.installWorkspaceNavigation(f.ctx);
  let release;
  f.setFetch(()=>new Promise(r=>release=r));
  const pending=f.W.openWorkspace(f.context());
  await drain();
  f.layout.selectPanel('plugins');f.layout.selectPanel(null);
  release({ok:true,value:{items:['D:/A/late.md']}});await pending;
  assert.equal(f.W.state().docsModeOn,false);
  assert.equal(f.signals.length,1);assert(f.signals[0].aborted);
  stop();f.dispose();assert.equal(f.panels.size,0);
});
test('background restore never starts a host navigation or overrides a new panel',async()=>{
  const f=host(), stop=f.W.installWorkspaceNavigation(f.ctx);
  let release;
  f.setFetch(()=>new Promise(r=>release=r));
  const pending=f.W.openWorkspace(f.context(),{auto:true});await drain();
  f.layout.selectPanel('plugins');f.layout.selectPanel(null);
  release({ok:true,value:{items:['D:/A/late.md']}});await pending;
  assert.equal(f.W.state().docsModeOn,false);assert.equal(f.signals.length,0);
  stop();f.dispose();
});
test('explicit navigation cancels stale work across awaits without cancelling draft protection',async()=>{
  const f=host();
  await f.W.chooseWorkbenchDoc(entry());
  const guard=Promise.withResolvers();
  f.W.editorLeaveGuards.set('dirty',()=>guard.promise);
  const pending=f.W.chooseWorkbenchDoc(entry('second'));
  f.layout.beginNavigation();guard.resolve(()=>true);
  assert.equal(await pending,false);
  assert.equal(f.W.state().workbenchDoc.path,entry().path);
  f.dispose();
});

test('changing the future handler keeps the reopen action of an existing workbench tab',async()=>{
  const f=host(),n=native(f,0);
  f.W.setWorkspaceAutoOpenSuppressed(f.context().key,true);
  const placeholder=n.render();await drain();
  assert.equal(f.W.state().docsModeOn,false);
  f.storage.set('dsh.markpilot.settings.v1',JSON.stringify({enabled:true,passiveOpenMode:'sidebar'}));
  placeholder.props.onReopen();await drain();
  assert.equal(f.W.state().workbenchDoc?.path,entry('second').path);
  assert.deepEqual(n.closed,['tab']);
  f.dispose();
});
test('Files targets that are no longer current cannot open a tab',async()=>{
  const f=host({workspaceOpenMode:'files'}),sr=f.ctx.get('sidebarRight');
  sr.isTargetCurrent=()=>false;
  await f.W.openWorkspace(f.context());
  assert.equal(f.opens.length,0);f.dispose();
});
for (const change of ['refusal','abort','hide','session','panel','revision','success']) {
  test('native handoff waits for durable leave and a current target — '+change,async()=>{
    const f=host();await f.W.chooseWorkbenchDoc(entry());
    const guard=Promise.withResolvers(), n=native(f);
    let checks=0;
    f.W.editorLeaveGuards.set('dirty',()=>{checks++;return guard.promise});
    n.render();await drain();
    if(change==='refusal')await new Promise(r=>setTimeout(r,370));
    assert.deepEqual(n.closed,[]);
    if(change==='abort')n.controller.abort();
    if(change==='hide')n.render({visible:false});
    if(change==='session')f.setActive('A2',false);
    if(change==='panel')f.layout.selectPanel('plugins');
    if(change==='revision')n.render({navigation:{revision:2},contentId:entry('third').address});
    guard.resolve(change==='refusal'?null:()=>true);await drain();
    const accepted=change==='success'||change==='revision';
    assert.equal(f.W.state().workbenchDoc.path,entry(accepted?(change==='revision'?'third':'second'):'first').path);
    assert.deepEqual(n.closed,accepted?['tab']:[]);
    assert.equal(checks,change==='revision'?2:1);
    f.dispose();
  });
}
test('restored or hidden native tabs never start host navigation or take over an active workbench',async()=>{
  const f=host();await f.W.chooseWorkbenchDoc(entry());const count=f.signals.length;
  const n=native(f,0);
  n.render();await drain();
  assert.equal(f.W.state().workbenchDoc.path,entry().path);assert.deepEqual(n.closed,[]);
  n.render({visible:false,navigation:{revision:1}});await drain();
  assert.equal(f.signals.length,count);f.dispose();
});
test('sidebar mode claims Markdown, keeps the native tab, and routes explicit local links to that session',async()=>{
  const f=host({passiveOpenMode:'sidebar'}),n=native(f),sr=f.ctx.get('sidebarRight'),calls=[];
  sr.mounted={getSnapshot:()=> 'A'};
  sr.openResource=(...args)=>calls.push(args);
  assert.equal(f.W.readSettings({getItem:k=>f.storage.get(k)}).passiveOpenMode,'sidebar');
  assert.equal(f.W.buildTabDefinition().keepMounted,true);
  assert.equal(f.W.buildTabDefinition().canOpen(entry().address),true);
  assert.notEqual(f.render(f.W.EditorTabBody,n.props).type,f.W.EditorTabRedirect);
  assert.equal(f.W.openLocalDoc(entry().path),true);
  await drain();
  assert.equal(calls.length,1);assert.match(calls[0][0],/first\.md$/);assert.equal(calls[0][1].destination,'sidebar');
  assert.equal(f.W.state().docsModeOn,false);
  assert.deepEqual(n.closed,[]);f.dispose();
});

test('restoration considers only the active, expanded, current native tab',async()=>{
  const f=host(),sr=f.ctx.get('sidebarRight');
  f.setOpenTabs([{sessionId:'A',kind:'text',contentId:entry('hidden').address}]);
  sr.mounted={getSnapshot:()=> 'A'};
  sr.commandTarget=()=>({sessionId:'A',tabId:'active'});
  sr.active=()=>({id:'active',kind:'text',contentId:entry('active').address});
  sr.isExpanded=()=>false;
  assert.equal(f.W.adoptOpenNativeDocs(),false);
  sr.isExpanded=()=>true;
  sr.isTargetCurrent=()=>false;
  assert.equal(f.W.adoptOpenNativeDocs(),false);
  sr.isTargetCurrent=()=>true;
  assert.equal(f.W.adoptOpenNativeDocs(),true);await drain();
  assert.equal(f.W.state().workbenchDoc.path,entry('active').path);
  assert.equal(f.signals.length,0);
  f.dispose();
});

test('the original panel-only layout service still cancels on exit, not on sidebar resize',async()=>{
  const f=host();
  delete f.layout.beginNavigation;
  const stop=f.W.installWorkspaceNavigation(f.ctx);
  const first=Promise.withResolvers(),second=Promise.withResolvers();
  f.setFetch(()=>first.promise);
  const a=f.W.openWorkspace(f.context());
  for (const notify of f.panels) notify();
  first.resolve({ok:true,value:{items:[entry().path]}});await a;
  assert.equal(f.W.state().workbenchDoc.path,entry().path);
  f.setFetch(()=>second.promise);
  const b=f.W.openWorkspace(f.context());
  f.layout.selectPanel('plugins');f.layout.selectPanel(null);
  second.resolve({ok:true,value:{items:[entry('late').path]}});await b;
  assert.equal(f.W.state().workbenchDoc.path,entry().path);
  stop();f.dispose();
});

test('sidebar preference leaves a background session alone and still allows manual workbench opening',async()=>{
  const f=host({passiveOpenMode:'sidebar'}),sr=f.ctx.get('sidebarRight');
  sr.mounted={getSnapshot:()=> 'B'};
  sr.openResource=()=>assert.fail('no file may be sent to the wrong session');
  assert.equal(f.W.openLocalDoc(entry().path),false);
  f.setFetch(()=>({ok:true,value:{items:[entry().path]}}));
  await f.W.openWorkspace(f.context(),{auto:true});
  assert.equal(f.requests.length,0);assert.equal(f.W.state().docsModeOn,false);
  await f.W.openWorkspace(f.context());
  assert.equal(f.W.state().workbenchDoc.path,entry().path);
  f.dispose();
});

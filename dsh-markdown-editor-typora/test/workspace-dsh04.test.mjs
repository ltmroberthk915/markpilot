import {test} from 'node:test';
import assert from 'node:assert/strict';
import fixture from './fixtures/workspace-navigation.cjs';
import {createHost, MODEL_TOOL} from '../lib/index.js';

const {make, drain} = fixture;
function store(value) {
  const listeners = new Set();
  return {
    getSnapshot: () => value,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    emit(next) { value = next; for (const fn of listeners) fn(); },
    listeners
  };
}

function setup(t, options = {}) {
  const f = make(options);
  const original = f.ctx.get;
  const sessions = original('sessions');
  const projects = {list:store({items:[]}), environments:store([])};
  const current = store({});
  const services = {workspaces:projects, uiSession:{adapter:{current}}};
  f.ctx.get = n => Object.hasOwn(services,n) ? services[n] : original(n);
  const listen = () => {
    const stop = f.W.installWorkspaceNavigation(f.ctx);
    t.after(stop);
    return stop;
  };
  t.after(f.dispose);
  return {...f, sessions, projects, current, services, listen};
}

test('0.4 main view beats a retained recent view and stale persisted selection', async t => {
  const f = setup(t);
  const {byId} = f.sessions.list.getSnapshot();
  byId.A.retainedBy = {recentView:1};
  byId.B.retainedBy = {mainView:1};
  byId.B.projectionValues = {workingDirectory:'D:/moved'};
  assert.equal(f.context().sessionId,'B');
  assert.equal(f.context().cwd,'D:/moved');
  await f.W.openWorkspace(f.context());
  assert.equal(f.requests[0].payload.workspace,'D:/moved');
  byId.C.retainedBy = {mainView:1};
  assert.equal(f.context().sessionId,'');
  f.setActive('C');
  assert.equal(f.context().sessionId,'C');
});

test('0.4 missing private selection and missing list row still resolve a live binding', t => {
  const f = setup(t);
  f.services.uiWorkspace = undefined;
  f.W.bind(f.ctx);
  f.current.emit({key:'waiting'});
  f.sessions.binding = id => ({sessionId:id,session:{workingDirectory:()=>'/project'}});
  assert.equal(f.context().cwd,'/project');
  f.sessions.binding = () => ({sessionId:'different',session:{workingDirectory:()=>'/wrong'}});
  assert.equal(f.context().cwd,'');
});

test('0.4 unavailable session resolves only its own environment, even when binding throws', async t => {
  const f = setup(t);
  f.setActive('unknown');
  f.sessions.binding = () => { throw Error('unavailable'); };
  const other = {sessionIds:['B'],path:'D:/not-this-one'};
  const project = {sessionIds:['unknown'],defaultEnvironmentId:'env',path:'D:/legacy'};
  f.projects.list.emit({items:[other,project]});
  assert.equal(f.context().cwd,project.path);
  f.projects.environments.emit([{environmentId:'env',resources:[{kind:'dir',path:'D:/项目 + QA'}]}]);
  assert.equal(f.context().cwd,'D:/项目 + QA');
  await f.W.openWorkspace(f.context());
  assert.equal(f.requests.length,1);
  assert.equal(f.requests[0].payload.workspace,'D:/项目 + QA');
  f.projects.list.emit({items:[project,{sessionIds:['unknown'],path:'D:/ambiguous'}]});
  assert.equal(f.context().key,'');
  f.projects.list.emit({items:[other]});
  assert.equal(f.context().key,'');
});

test('late summary resumes one manual click, independently of optional uiWorkspace', async t => {
  const f = setup(t);
  f.services.uiWorkspace = undefined;
  f.current.emit({key:'late'});
  f.W.bind(f.ctx);
  let refresh = 0;
  f.sessions.refreshProjections = id => { assert.equal(id,'late'); refresh++; };
  const stop = f.listen();
  await drain();
  const open = f.W.openWorkspace(f.context());
  await drain();
  assert.equal(f.requests.length,0);
  f.projects.list.emit({items:[{sessionIds:['late'],defaultEnvironmentId:'work'}]});
  f.projects.environments.emit([{environmentId:'work',resources:[{path:'D:/late'}]}]);
  await open;
  assert.equal(refresh,1);
  assert.equal(f.requests.length,1);
  assert.match(f.W.state().workbenchDoc.path,/^D:\/late\//);
  stop();
  for (const store of [f.current,f.projects.environments,f.projects.list]) assert.equal(store.listeners.size,0);
  assert.equal(f.subs.list.size,0);
});

test('switching sessions or disposing cancels pending opens before delayed results', async t => {
  const f = setup(t);
  f.setActive('missing');
  const stop = f.listen();
  await drain();
  const open = f.W.openWorkspace(f.context());
  f.setActive('B');
  await open;
  f.setCwd('missing','D:/late');
  await drain();
  assert.equal(f.requests.length,0);
  f.setActive('second');
  await drain();
  const next = f.W.openWorkspace(f.context());
  stop();
  await next;
  f.setCwd('second','D:/late');
  await drain();
  assert.equal(f.requests.length,0);
});

test('same-session root move invalidates old navigation and releases projections', async t => {
  const f = setup(t);
  const directory = store('D:/A'), host = store(null);
  f.sessions.binding = id => id === 'A' ? {session:{projections:{faceOf:key=>key==='workingDirectory'?directory:host}}} : undefined;
  const stop = f.listen();
  await drain();
  let release;
  f.setFetch(r => r.payload.workspace==='D:/A' ? new Promise(resolve=>{release=resolve;}) :
    {ok:true,value:{items:['D:/new/next.md']}});
  const pending = f.W.openWorkspace(f.context());
  await drain();
  directory.emit('D:/new');
  directory.emit('D:/new');
  await drain();
  release({ok:true,value:{items:['D:/A/old.md']}});
  await pending;
  assert.equal(f.requests.length,2);
  assert.equal(f.W.state().workbenchDoc.path,'D:/new/next.md');
  f.setActive('B');
  await drain();
  stop();
  assert.equal(directory.listeners.size + host.listeners.size,0);
});

test('remote host resources, chips and file tree bypass the local editor', async t => {
  const f = setup(t);
  const tab = f.W.buildTabDefinition();
  const url = 'dsh-resource://file/session/A/a.md';
  assert.equal(tab.canOpen(url+'?line=8#heading'),true);
  assert.equal(tab.canOpen(url+'?line=8&host=remote'),false);
  assert.equal(tab.canOpen(url+'?%68ost=remote#heading'),false);
  const remote = store({id:'remote',cwd:'D:/A'});
  f.sessions.binding = ()=>({session:{projections:{faceOf:k=>k==='workingDirectoryHost'?remote:undefined}}});
  assert.equal(f.context().key,'');
  assert.equal(tab.canOpen(url),false);
  assert.equal(f.W.openLocalDoc('D:/A/a.md'),false);
  await f.W.openWorkspace(f.context());
  assert.match(f.W.state().workspaceNotice,/远程/);
  assert.equal(f.requests.length,0);
  assert.equal(f.opens.length,0);
});

test('same-directory draft follows the current recipient without changing its file identity',async t=>{
  const f = setup(t,{settings:{workspaceOpenMode:'blank'}});
  await f.W.openWorkspace(f.context());
  const first = f.W.state().workbenchDoc;
  await f.W.closeWorkspaceEditor();
  f.setActive('A2');
  await f.W.openWorkspace(f.context());
  const next = f.W.state().workbenchDoc;
  assert.equal(next.path,first.path);
  assert.equal(next.sessionId,'A2');
});

test('model tool follows host workingDirectory, respects policy, refuses remote execution',async t=>{
  const roots = [];
  const fs = {
    resolve(path,{cwd}) { roots.push(cwd); throw Object.assign(Error('probe'),{code:'FS_TEST'}); },
    stat(){},readText(){},writeText(){},editText(){}
  };
  const directory = {get:()=>'/moved',host:()=>undefined};
  const host = createHost({fs,getService:name=>name==='workingDirectory'?directory:undefined,
    sandboxPolicy:()=>({resolve:()=>({mode:'workspace-write',workspaceRoot:'/policy'})})});
  t.after(()=>host.close());
  const execution = {agent:{session:{header:{cwd:'/old'}}}};
  const open = () => host.dispatch('open',{path:'note.md'},MODEL_TOOL,execution);
  await open();
  fs.sandboxMode = 'workspace-write';
  await host.dispatch('edit',{path:'note.md',oldString:'a',newString:'b'},MODEL_TOOL,execution);
  directory.host = () => ({id:'remote'});
  assert.equal((await open()).error.code,'FS_REMOTE_HOST');
  assert.deepEqual(roots,['/moved','/policy']);
});

function textOf(node) {
  if (!node || typeof node !== 'object') return String(node ?? '');
  return (node.children || []).map(textOf).join(' ');
}

test('workbench reuses the initial recent query and applies push receipts in order',async t=>{
  const f = setup(t);
  const pending = [];
  f.setFetch(req => req.payload.op==='list' ? {ok:true,value:{items:['D:/A/a.md']}}
    : new Promise(resolve=>pending.push(resolve)));
  await f.W.openWorkspace(f.context());
  f.render();
  assert.match(textOf(f.render()),/a\.md/);
  assert.equal(f.requests.length,1);
  for(const path of ['D:/A/b.md','D:/A/c.md']) f.W.recordRecentDoc({path,scope:'absolute'},'A','D:/A');
  pending[1]({ok:true,value:{items:['D:/A/c.md']}});
  await drain();
  pending[0]({ok:true,value:{items:['D:/A/b.md']}});
  await drain();
  const text = textOf(f.render());
  assert.match(text,/c\.md/);
  assert.doesNotMatch(text,/b\.md/);
  assert.equal(f.requests.length,3);
});

test('unresolved workspace does not request unscoped recent documents',async t=>{
  const f = setup(t);
  f.setActive('missing');
  f.render();
  await drain();
  assert.equal(f.requests.length,0);
});

test('a stale picker tree cannot open another root before the store callback runs',async t=>{
  let click;
  const document = {addEventListener(name,handler){if(name==='click')click=handler;},removeEventListener(){}};
  const f = setup(t,{document,settings:{workspaceOpenMode:'files'}});
  const tree={getAttribute:()=>'D:/A'};
  const button={closest:()=>({getAttribute:()=>'a.md'})};
  const target={closest:q=>q.startsWith('[data-files-navigator]')?tree:q.startsWith('li[')?button:null};
  t.after(f.W.installFileLinkInterceptor());
  await f.W.openWorkspace(f.context());
  f.setCwd('A','D:/moved',false);
  click({target,preventDefault(){assert.fail('stale picker consumed the click');}});
  await drain();
  assert.equal(f.W.state().workbenchDoc,null);
});

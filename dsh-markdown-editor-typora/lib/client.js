// dsh-markdown-editor-typora 客户端半边（DSH 0.2–0.4）：右侧栏 tab 类型 + iframe 编辑面壳。
//
// 架构（见 README.md）：引擎在 iframe 里跑构建好的 CM6 核心，
// 本文件只做 DSH 皮/桥：
//   · 一个 tab 类型（*.md / *.markdown，priority=extension）吃下 dsh-resource://file/ 资源；
//   · 一个 tab body（sidebar.right.pane.tab, key=dsh-markdown-editor-typora/editor）承载 iframe；
//   · iframe 生命周期：bridge-ready/init 后先发 theme 再 open；文档身份=sessionId+path+generation，
//     过期回执直接丢弃；切 tab / 关 tab / path 变化时 abort 或置 dead；
//   · 保存：引擎回执确认文档版本，连续增量在父窗口保留，防抖后按基准版本串行写盘。
//     关闭时将最后编辑保存在恢复日志。FS_STALE_VERSION 只给
//     冲突横幅（重载磁盘版本 / 复制我的内容），绝不覆盖；
//   · 手动保存：iframe 内 Ctrl+S（引擎 keymap）经 dsh-bridge 的 mpHost.__save 上行
//     manual-save；焦点在本 tab 的壳上时由父窗口 keydown 兜住（同时 preventDefault，
//     避免浏览器弹出“保存网页/HTML”）。两者都走同一个 runSave，立即拉全文、立即落盘，
//     并给出“已保存/保存失败/无改动”反馈；不排队盲写、不绕过版本守卫；
//   · SSE 外部变更：干净缓冲才 setValue 静默重载；脏/冲突只提示；SSE 断开降级 2s→6s 轮询，
//     页面隐藏/后台 tab 暂停轮询；
//   · 选中文段插入：只用 props.inputActions（captureInsertion + insertText，失败重 capture 一次），
//     不可用时 navigator.clipboard.writeText 兜底并提示 —— 不直接改 composer DOM（单权威）。
//
// 形态（dsh-client-modules 装载契约）：window.__ModuleLoader__.load({id, factory(require)})，
// factory 体是普通 CJS；require 只解析冻结平台表（本插件只用 react）与 dsh.client 申报过的包。
// 防御纪律：一个抛错的工厂会把整个 web shell 带崩（"entries did not activate" → 白屏），
// 所以每个服务种子独立 try，绝不上抛。
window.__ModuleLoader__.load({
  id: "dsh-markdown-editor-typora",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    var React = null;
    try { React = require("react"); } catch (e) { React = null; }



    /* ───────────────────────── 常量 ───────────────────────── */
    const TAB_TYPE_ID = "dsh-markdown-editor-typora/editor";
    const TAB_KIND = "markdown-editor";
    const FILE_ADDRESS_PREFIX = "dsh-resource://file/";
    const API_BASE = "/dsh-markdown-editor-typora/api/";
    const FRAME_SRC = "/dsh-markdown-editor-typora/renderer-cm6/index.html";
    const SAVE_DEBOUNCE_MS = 1500;   // 与桌面壳 _autoSaveTimer 同拍
  const SAVE_RECONCILE_GRACE_MS = 1200; // 保存成功后忽略自身写入触发的 mtime/ctime 事件
    /* 镜像分段（单窗口回落态）：第一笔立即写保护，之后同一时刻最多一个全文请求，
       持续打字按 interval 合流，停打后 trailing 补齐尾字；清理先等在途请求落地，
       迟到的回执只能补偿删除自己的行，不能把已清理的行复活。 */
    const MIRROR_MIN_INTERVAL_MS = 600;
    const MIRROR_TRAILING_MS = 400;
    const MIRROR_RETRY_MS = 1500;
    const MIRROR_CLEAR_WAIT_MS = 3000;
    const MIRROR_PUSH_TIMEOUT_MS = 5000;
    const PULL_TIMEOUT_MS = 2000;    // requestText 超时：超时就不保存，绝不拿旧缓存盖新内容
    const FLUSH_WAIT_MS = 120;       // 关闭后接收已排队输入消息的宽限期
    const RECOVERY_PREFIX = "dsh-markdown-editor-typora:recovery:";
    const POLL_FAST_MS = 2000;       // SSE 断开后的首档轮询
    const POLL_SLOW_MS = 6000;       // 连续失败后的降频档
    const MAX_TEXT_CHARS = 512 * 1024; // 恢复槽上限：localStorage 5MB 配额，超限不写并告警
    const LIVE_FLUSH_TIMEOUT_MS = 4000; // live flush（引擎 facade 拉齐未确认编辑）的等待上限

    /** 当前打开的文档登记表（@mp 候选源用）。key = sessionId + '\n' + absPath */
    const openDocs = new Map();

// Browser-only recovery: IndexedDB owns large checkpoints and ordered deltas;
// Web Storage owns only the bounded tail not yet acknowledged by IndexedDB.
function createDraftStore(options = {}) {
  const idb = options.indexedDB ?? globalThis.indexedDB;
  let storage = options.storage;
  if (storage === undefined) { try { storage = globalThis.localStorage; } catch {} }
  const onError = typeof options.onError === 'function' ? options.onError : () => {};
  const dbName = options.dbName || 'dsh-markdown-editor-typora-drafts-v2';
  const prefix = options.prefix || 'dsh-markdown-editor-typora:journal:v2:';
  const maxSyncChars = options.maxSyncChars ?? 512 * 1024;
  const states = new Map(), jobs = new Map();
  let database, opening, serial = 0;
  const pathKey = value => /^[a-z]:[\\/]/i.test(value) || /^[/\\]{2}/.test(value)
    ? String(value).replace(/\\/g, '/').toLowerCase() : String(value);
  const sessionOK = s => !!s && Number.isSafeInteger(s.epoch) && Number.isSafeInteger(s.sourceRevision) && s.sourceRevision >= 0;
  const same = (a,b) => sessionOK(a) && sessionOK(b) && a.epoch === b.epoch && a.sourceRevision === b.sourceRevision;
  const failure = (code, message) => Object.assign(new Error(message), {code});
  const cloneSession = s => ({epoch:s.epoch,sourceRevision:s.sourceRevision});
  const slotKey = token => prefix + encodeURIComponent(token);
  function notify(state, error) {
    const code=error?.code || error?.name || 'RECOVERY_STORAGE';
    if(state)state.error={code,message:String(error?.message||error)};
    try {onError({path:state?.path,docToken:state?.docToken,code,message:String(error?.message||error)});} catch {}
    return {ok:false,durable:false,code,error:String(error?.message||error)};
  }
  function open() {
    if(database)return Promise.resolve(database);
    if(opening)return opening;
    opening=new Promise((resolve,reject)=>{
      if(!idb?.open){reject(failure('RECOVERY_UNAVAILABLE','IndexedDB is unavailable'));return;}
      let ended=false,request;
      const done=(error,db)=>{if(ended){db?.close();return;}ended=true;clearTimeout(timer);error?reject(error):resolve(database=db);};
      const timer=setTimeout(()=>done(failure('RECOVERY_OPEN_TIMEOUT','Recovery database open timed out')),5000);
      try {request=idb.open(dbName,1);}catch(error){done(error);return;}
      request.onupgradeneeded=()=>{
        const db=request.result;
        if(!db.objectStoreNames.contains('records')){
          const records=db.createObjectStore('records',{keyPath:'id'});
          records.createIndex('token','docToken',{unique:false});
          records.createIndex('path','pathKey',{unique:false});
        }
      };
      request.onerror=()=>done(request.error||failure('RECOVERY_OPEN','Recovery database failed to open'));
      request.onsuccess=()=>{
        const db=request.result;db.onversionchange=()=>{db.close();if(database===db)database=null;};
        done(null,db);
      };
      request.onblocked=()=>done(failure('RECOVERY_BLOCKED','Another page is blocking recovery storage'));
    }).finally(()=>{opening=null;});
    return opening;
  }
  async function transaction(mode,body) {
    const db=await open();
    return new Promise((resolve,reject)=>{
      let tx,value,explicitError,timer;
      try {
        tx=db.transaction('records',mode);
        timer=setTimeout(()=>{explicitError=failure('RECOVERY_TRANSACTION_TIMEOUT','Recovery storage transaction timed out');try{tx.abort();}catch{reject(explicitError);}},options.transactionTimeoutMs??10000);
        tx.oncomplete=()=>{clearTimeout(timer);resolve(value);};
        tx.onerror=()=>{};
        tx.onabort=()=>{clearTimeout(timer);reject(explicitError||tx.error||failure('RECOVERY_TRANSACTION','Recovery transaction aborted'));};
        body(tx.objectStore('records'),v=>{value=v;},error=>{explicitError=error;tx.abort();});
      } catch(error){clearTimeout(timer);try{tx?.abort();}catch{}reject(error);}
    });
  }
  function enqueue(token,action,state) {
    const task=(jobs.get(token)||Promise.resolve()).catch(()=>{}).then(action).catch(error=>notify(state,error));
    jobs.set(token,task);
    task.then(()=>{if(jobs.get(token)===task)jobs.delete(token);});
    return task;
  }
  function metadata(state,session=state.session) {
    return {id:'m:'+state.docToken,type:'meta',path:state.path,pathKey:state.pathKey,
      docToken:state.docToken,checkpointId:state.checkpointId,checkpointOrder:state.checkpointOrder,session:cloneSession(session),
      baseVersion:state.baseVersion,dirty:state.dirty,composing:state.composing,ts:state.ts};
  }
  function addPiece(out,piece) {
    if(piece.from===piece.to)return;
    const prev=out.at(-1);
    if(prev&&prev.text===piece.text&&prev.to===piece.from)prev.to=piece.to;
    else out.push(piece);
  }
  function patchPieces(state,event) {
    if(!same(state.session,event.before)||!sessionOK(event.after)||event.after.epoch!==event.before.epoch||event.after.sourceRevision!==event.before.sourceRevision+1||event.beforeLength!==state.length||!Array.isArray(event.changes))throw failure('RECOVERY_GAP','Recovery delta is not continuous');
    let end=0,length=state.length;
    for(const c of event.changes){
      if(!c||!Number.isSafeInteger(c.from)||!Number.isSafeInteger(c.to)||c.from<end||c.to<c.from||c.to>state.length||typeof c.insert!=='string')throw failure('RECOVERY_DELTA','Invalid recovery delta');
      end=c.to;length+=c.insert.length-(c.to-c.from);
    }
    if(length!==event.afterLength)throw failure('RECOVERY_LENGTH','Recovery delta length mismatch');
    const out=[];let position=0,index=0,offset=0;
    function walk(to,keep){while(position<to){const p=state.pieces[index];if(!p)throw failure('RECOVERY_PIECES','Recovery pieces are incomplete');const count=Math.min(to-position,p.to-p.from-offset);if(keep)addPiece(out,{text:p.text,from:p.from+offset,to:p.from+offset+count});position+=count;offset+=count;if(offset===p.to-p.from){index++;offset=0;}}}
    for(const c of event.changes){walk(c.from,true);walk(c.to,false);addPiece(out,{text:c.insert,from:0,to:c.insert.length});}
    walk(state.length,true);
    return {...state,pieces:out,length,session:cloneSession(event.after)};
  }
  const materialize = state => state.pieces.map(p=>p.text.slice(p.from,p.to)).join('');
  function flush({docToken,path}={}) {
    const state=states.get(docToken);
    if(!state||pathKey(path||state.path)!==state.pathKey)return {ok:false,durable:false,code:'RECOVERY_OWNER'};
    if(!state.dirty){try{storage?.removeItem(slotKey(docToken));}catch{}return {ok:true,durable:state.checkpointDurable&&state.pending.length===0,synchronous:true,pending:0};}
    const durable=state.checkpointDurable&&state.pending.length===0;
    if(durable){try{storage?.removeItem(slotKey(docToken));}catch{}return {ok:true,durable:true,synchronous:true,pending:0};}
    const size=state.pendingChars+1024+(state.checkpointDurable?0:state.checkpointText.length);
    if(size>maxSyncChars)return {ok:false,durable:false,synchronous:false,pending:state.pending.length,code:'RECOVERY_TAIL_TOO_LARGE'};
    const value={schema:2,...metadata(state),baseSession:cloneSession(state.durableSession||state.checkpointSession),
      events:state.pending,...(!state.checkpointDurable?{checkpoint:{text:state.checkpointText,session:state.checkpointSession}}:{})};
    try {
      if(!storage?.setItem)throw failure('RECOVERY_SYNC_UNAVAILABLE','Synchronous recovery storage is unavailable');
      const json=JSON.stringify(value);
      if(json.length>maxSyncChars)throw failure('RECOVERY_TAIL_TOO_LARGE','Recovery tail exceeds synchronous storage budget');
      storage.setItem(slotKey(docToken),json);
      return {ok:true,durable:false,synchronous:true,pending:state.pending.length,checkpointDurable:state.checkpointDurable};
    } catch(error){return {...notify(state,error),synchronous:false,pending:state.pending.length};}
  }
  function checkpoint(slot) {
    if(!slot||typeof slot.path!=='string'||!slot.path||typeof slot.docToken!=='string'||!slot.docToken||typeof slot.text!=='string'||!sessionOK(slot.session))return Promise.resolve({ok:false,durable:false,code:'RECOVERY_CHECKPOINT'});
    const old=states.get(slot.docToken);if(old?.compactTimer)clearTimeout(old.compactTimer);
    const state={...slot,pathKey:pathKey(slot.path),session:cloneSession(slot.session),dirty:!!slot.dirty,composing:!!slot.composing,ts:slot.ts||Date.now(),
      checkpointId:Date.now().toString(36)+'-'+(++serial).toString(36)+'-'+Math.random().toString(36).slice(2),
      checkpointOrder:(old?.checkpointOrder||0)+1,
      checkpointText:slot.text,checkpointSession:cloneSession(slot.session),checkpointDurable:false,durableSession:null,
      pieces:slot.text.length?[{text:slot.text,from:0,to:slot.text.length}]:[],length:slot.text.length,pending:[],pendingChars:0,events:0,error:null};
    states.set(slot.docToken,state);flush({docToken:slot.docToken});
    const meta=metadata(state),record={...meta,id:'c:'+state.docToken+':'+state.checkpointId,type:'checkpoint',text:slot.text};
    return enqueue(state.docToken,async()=>{
      await transaction('readwrite',(records,done)=>{
        const keys=records.index('token').getAllKeys(state.docToken);
        keys.onsuccess=()=>{for(const key of keys.result)records.delete(key);records.put(record);records.put(meta);done({ok:true});};
      });
      state.checkpointDurable=true;state.durableSession=cloneSession(state.checkpointSession);
      if(states.get(state.docToken)===state)flush({docToken:state.docToken});
      return {ok:true,durable:true,session:cloneSession(state.checkpointSession)};
    },state);
  }
  function append(event) {
    const state=states.get(event?.docToken);
    if(!state||event.path&&pathKey(event.path)!==state.pathKey)return {ok:false,durable:Promise.resolve({ok:false}),code:'RECOVERY_OWNER'};
    try {
      const next=patchPieces(state,event);
      const delta={before:cloneSession(event.before),after:cloneSession(event.after),beforeLength:event.beforeLength,afterLength:event.afterLength,
        changes:event.changes.map(c=>({from:c.from,to:c.to,insert:c.insert})),composing:!!event.composing,ts:Date.now()};
      Object.assign(state,{pieces:next.pieces,length:next.length,session:next.session,dirty:true,composing:delta.composing,ts:delta.ts});
      if(typeof event.baseVersion==='string')state.baseVersion=event.baseVersion;
      const cost=delta.changes.reduce((n,c)=>n+c.insert.length+128,256);
      state.pending.push(delta);state.pendingChars+=cost;state.events++;
      const meta=metadata(state),record={...meta,id:'d:'+state.docToken+':'+state.checkpointId+':'+delta.after.sourceRevision,type:'delta',delta};
      const synchronous=flush({docToken:state.docToken});
      const durable=enqueue(state.docToken,async()=>{
        await transaction('readwrite',(records,done,abort)=>{
          const get=records.get('m:'+state.docToken);
          get.onsuccess=()=>{
            const old=get.result;
            if(!old||old.checkpointId!==record.checkpointId){abort(failure('RECOVERY_GAP','Stored recovery journal is not continuous'));return;}
            let head=old.session;
            // Retry an earlier failed write with the next delta, without ever
            // skipping the missing revision or serializing the full document.
            for(const pending of state.pending){
              if(pending.after.sourceRevision>delta.after.sourceRevision)break;
              if(pending.after.sourceRevision<=head.sourceRevision)continue;
              if(!same(head,pending.before)){abort(failure('RECOVERY_GAP','Stored recovery journal has a missing revision'));return;}
              records.put({...record,id:'d:'+state.docToken+':'+state.checkpointId+':'+pending.after.sourceRevision,delta:pending});head=pending.after;
            }
            if(!same(head,delta.after)){abort(failure('RECOVERY_GAP','Stored recovery head does not match the delta'));return;}
            records.put(meta);done({ok:true});
          };
        });
        state.pending=state.pending.filter(p=>p.after.sourceRevision>delta.after.sourceRevision);
        state.pendingChars=state.pending.reduce((sum,p)=>sum+p.changes.reduce((n,c)=>n+c.insert.length+128,256),0);
        state.durableSession=cloneSession(delta.after);
        if(states.get(state.docToken)===state)flush({docToken:state.docToken});
        return {ok:true,durable:true,session:cloneSession(delta.after)};
      },state);
      if(state.events>=128&&!state.compactTimer&&!state.releaseRequested){
        state.compactTimer=setTimeout(()=>{
          state.compactTimer=null;if(states.get(state.docToken)!==state||state.releaseRequested)return;
          void checkpoint({...metadata(state),text:materialize(state)});
        },1000);
      }
      return {ok:true,synchronous:synchronous.synchronous===true,durable};
    } catch(error){const answer=notify(state,error);return {...answer,durable:Promise.resolve(answer)};}
  }
  function markSaved(slot) {
    const state=states.get(slot?.docToken);
    if(!state||pathKey(slot.path)!==state.pathKey||!sessionOK(slot.session)||slot.session.epoch!==state.session.epoch||slot.session.sourceRevision>state.session.sourceRevision)return Promise.resolve({ok:false,code:'RECOVERY_OWNER'});
    state.baseVersion=slot.baseVersion;state.dirty=!same(slot.session,state.session);state.ts=Date.now();
    flush({docToken:state.docToken});
    return enqueue(state.docToken,()=>transaction('readwrite',(records,done,abort)=>{
      const request=records.get('m:'+state.docToken);
      request.onsuccess=()=>{
        const old=request.result;
        if(!old||old.checkpointId!==state.checkpointId||old.session.epoch!==slot.session.epoch||old.session.sourceRevision<slot.session.sourceRevision){abort(failure('RECOVERY_OWNER','Save does not belong to the recovery checkpoint'));return;}
        records.put({...old,baseVersion:slot.baseVersion,dirty:!same(old.session,slot.session),ts:state.ts});done({ok:true,durable:true});
      };
    }),state);
  }
  function clear(path,docToken,expectedSession) {
    // A missing token must never reach IndexedDB: getAllKeys(undefined) is
    // equivalent to selecting every key and would wipe unrelated documents'
    // recovery records (legacy slots carry no docToken).
    if (typeof docToken !== 'string' || docToken.length === 0) return Promise.resolve({ok:false,code:'RECOVERY_OWNER'});
    const state=states.get(docToken);
    if(state&&(state.pathKey!==pathKey(path)||expectedSession&&!same(state.session,expectedSession)))return Promise.resolve({ok:false,code:'RECOVERY_NEWER'});
    // Another page may already own a newer synchronous tail on this baseline.
    try {const raw=storage?.getItem(slotKey(docToken));if(raw){const tail=JSON.parse(raw);if(tail.pathKey!==pathKey(path)||expectedSession&&!same(tail.session,expectedSession))return Promise.resolve({ok:false,code:'RECOVERY_NEWER'});}}catch{}
    if(state){states.delete(docToken);clearTimeout(state.compactTimer);}
    try {const raw=storage?.getItem(slotKey(docToken));if(raw){const old=JSON.parse(raw);if(old.pathKey===pathKey(path)&&(!expectedSession||same(old.session,expectedSession)))storage.removeItem(slotKey(docToken));}}catch{}
    return enqueue(docToken,()=>transaction('readwrite',(records,done)=>{
      const get=records.get('m:'+docToken);
      get.onsuccess=()=>{
        const old=get.result;
        if(old&&(old.pathKey!==pathKey(path)||expectedSession&&!same(old.session,expectedSession))){done({ok:false,code:'RECOVERY_NEWER'});return;}
        const keys=records.index('token').getAllKeys(docToken);keys.onsuccess=()=>{for(const key of keys.result)records.delete(key);done({ok:true});};
      };
    }),state);
  }
  function replay(base,events) {
    let result={session:cloneSession(base.session),length:base.text.length,pieces:base.text.length?[{text:base.text,from:0,to:base.text.length}]:[]};
    for(const event of events){if(event.after.epoch===result.session.epoch&&event.after.sourceRevision<=result.session.sourceRevision)continue;result=patchPieces(result,event);}
    return {...result,text:materialize(result)};
  }
  async function readLatest(path) {
    const key=pathKey(path),candidates=new Map(),errors=[];
    let rows=[];
    try {rows=await transaction('readonly',(records,done)=>{const request=records.index('path').getAll(key);request.onsuccess=()=>done(request.result);});}
    catch(error){errors.push(notify(null,error));}
    for(const meta of rows.filter(r=>r.type==='meta')){
      const base=rows.find(r=>r.type==='checkpoint'&&r.docToken===meta.docToken&&r.checkpointId===meta.checkpointId);
      if(!base)continue;
      try {
        const events=rows.filter(r=>r.type==='delta'&&r.docToken===meta.docToken&&r.checkpointId===meta.checkpointId).map(r=>r.delta).sort((a,b)=>a.after.sourceRevision-b.after.sourceRevision);
        const value=replay(base,events);if(!same(value.session,meta.session))throw failure('RECOVERY_GAP','Stored recovery metadata has a journal gap');
        candidates.set(meta.docToken,{...meta,text:value.text,durable:true});
      }catch(error){errors.push(notify(null,error));}
    }
    try {
      for(let i=0;i<(storage?.length||0);i++){
        const k=storage.key(i);if(!k?.startsWith(prefix))continue;
        try {
        const tail=JSON.parse(storage.getItem(k));if(tail?.schema!==2||tail.pathKey!==key||!Array.isArray(tail.events))continue;
        const stored=candidates.get(tail.docToken);
        const base=stored?.checkpointId===tail.checkpointId?stored:tail.checkpoint&&typeof tail.checkpoint.text==='string'?tail.checkpoint:null;
        if(!base)continue;
        const value=replay(base,tail.events);
        if(!same(value.session,tail.session))continue;
        // A stale synchronous tail never replaces a later IndexedDB checkpoint.
        if(stored&&stored.checkpointId!==tail.checkpointId&&stored.checkpointOrder>=tail.checkpointOrder)continue;
        candidates.set(tail.docToken,{...tail,text:value.text,durable:true,synchronous:true});
        }catch(error){errors.push(notify(null,error));}
      }
    }catch(error){errors.push(notify(null,error));}
    for(const state of states.values())if(state.pathKey===key){
      candidates.set(state.docToken,{...metadata(state),text:materialize(state),durable:state.checkpointDurable&&state.pending.length===0,error:state.error});
    }
    const dirty=[...candidates.values()].filter(r=>r.dirty).sort((a,b)=>b.ts-a.ts);
    return dirty.length?{...dirty[0],alternatives:dirty.slice(1).map(r=>({docToken:r.docToken,session:r.session,ts:r.ts})),storageErrors:errors}:null;
  }
  function status(docToken) {
    const state=states.get(docToken);
    return state?{docToken,path:state.path,session:cloneSession(state.session),dirty:state.dirty,pending:state.pending.length,
      durable:state.checkpointDurable&&state.pending.length===0,checkpointDurable:state.checkpointDurable,retained:!!state.releaseRequested,error:state.error}:null;
  }
  async function release(value) {
    const docToken=typeof value==='string'?value:value?.docToken,path=typeof value==='object'?value.path:null;
    let state=states.get(docToken);
    if(!state)return {ok:true,released:true};
    if(path&&pathKey(path)!==state.pathKey)return {ok:false,released:false,code:'RECOVERY_OWNER'};
    state.releaseRequested=true;clearTimeout(state.compactTimer);state.compactTimer=null;
    // Close grace finishes message admission before calling release. Still
    // follow any already-enqueued checkpoint/delta, including its replacement.
    for(;;){const job=jobs.get(docToken);if(!job)break;await job;}
    state=states.get(docToken);
    if(!state)return {ok:true,released:true};
    clearTimeout(state.compactTimer);
    if(!state.checkpointDurable||state.pending.length){
      const sync=flush({docToken});
      return {...notify(state,failure('RECOVERY_RETAINED','Recovery storage is incomplete; the closed draft remains in memory')),
        released:false,retained:true,synchronous:!!sync.synchronous};
    }
    if(!state.dirty){
      const result=await clear(state.path,docToken,state.session);
      return {...result,released:!states.has(docToken),durable:true};
    }
    states.delete(docToken);
    return {ok:true,durable:true,released:true};
  }
  function close() {for(const state of states.values()){clearTimeout(state.compactTimer);flush({docToken:state.docToken});}database?.close();database=null;}
  return {checkpoint,append,flush,readLatest,markSaved,clear,status,release,close};
}

    const recoveryStore = window.__dshDraftStore || createDraftStore({onError(error) {
      for (const document of openDocs.values()) document.storageError?.(error);
    }});
    window.__dshDraftStore = recoveryStore;


// The parent keeps a delta mirror for recovery; editor revisions remain authoritative.
// Session truth always comes from mpEngine.documentSession(); these functions
// never create a second editor revision counter.
function sameSession(a,b){return !!a&&!!b&&a.epoch===b.epoch&&a.sourceRevision===b.sourceRevision;}
function validSession(s){return !!s&&Number.isSafeInteger(s.epoch)&&Number.isSafeInteger(s.sourceRevision)&&s.sourceRevision>=0;}
function mirrorOf(text,session,token){
 if(typeof text!=='string'||!validSession(session))throw Error('Invalid mirror checkpoint');
 return{token,session:{...session},length:text.length,pieces:text.length?[{text,from:0,to:text.length}]:[],continuous:true};
}
function materialize(mirror){return mirror.pieces.map(p=>p.text.slice(p.from,p.to)).join('');}
function appendPiece(out,piece){
 if(piece.from===piece.to)return;
 const prev=out[out.length-1];
 if(prev&&prev.text===piece.text&&prev.to===piece.from)prev.to=piece.to;
 else out.push(piece);
}
function applyMirrorDelta(mirror,event){
 if(!mirror.continuous||event.docToken!==mirror.token||!sameSession(mirror.session,event.before)||!validSession(event.after)||event.after.epoch!==event.before.epoch||event.after.sourceRevision!==event.before.sourceRevision+1)return{ok:false,reason:'gap-or-owner'};
 if(event.beforeLength!==mirror.length||!Array.isArray(event.changes))return{ok:false,reason:'shape'};
 let previousEnd=0,length=mirror.length;
 for(const c of event.changes){
  if(!c||!Number.isSafeInteger(c.from)||!Number.isSafeInteger(c.to)||c.from<previousEnd||c.to<c.from||c.to>mirror.length||typeof c.insert!=='string')return{ok:false,reason:'ranges'};
  previousEnd=c.to;length+=c.insert.length-(c.to-c.from);
 }
 if(length!==event.afterLength)return{ok:false,reason:'length'};
 // Walk existing piece boundaries. Unchanged source text stays shared; only the
 // inserted strings and a small piece array are retained. No full text clone.
 const pieces=[];let sourcePos=0,pieceIndex=0,pieceOffset=0;
 function walkTo(target,keep){
  while(sourcePos<target){
   const p=mirror.pieces[pieceIndex];if(!p)throw Error('Corrupt mirror pieces');
   const count=Math.min(target-sourcePos,p.to-p.from-pieceOffset);
   if(keep)appendPiece(pieces,{text:p.text,from:p.from+pieceOffset,to:p.from+pieceOffset+count});
   sourcePos+=count;pieceOffset+=count;
   if(pieceOffset===p.to-p.from){pieceIndex++;pieceOffset=0;}
  }
 }
 for(const c of event.changes){walkTo(c.from,true);walkTo(c.to,false);appendPiece(pieces,{text:c.insert,from:0,to:c.insert.length});}
 walkTo(mirror.length,true);
 return{ok:true,mirror:{...mirror,session:{...event.after},length,pieces}};
}


    /** sessions 服务旁路：apply 里写入取值器（每次 boot 现取，服务晚到也能拿到 cwd；不进 cordis inject） */
    const SessionsBridge = { getSessions: null };

    /**
     * Optional host interfaces for busy-time delivery. Both are captured with
     * ctx.inject so a missing service can never block this plugin's apply();
     * every reader below degrades to the host default ("queue") when absent.
     */
    let hostConfigForms = null;
    let hostUiSession = null;

    let generationCounter = 0;

    /* ───────────────────────── 纯函数（可测） ───────────────────────── */

    /** 解析 dsh-resource://file/…（session / absolute 两种 scope，与官方 workspace-path 同形）。 */
    function parseFileAddress(address) {
      try {
        if (typeof address !== "string" || !address.startsWith(FILE_ADDRESS_PREFIX)) return undefined;
        const end = address.search(/[?#]/);
        // Host-qualified files belong to the native remote provider.
        if (address[end] === "?" && address.slice(end + 1).split("#", 1)[0].split("&")
          .some(pair => decodeURIComponent(pair.split("=", 1)[0]) === "host")) return undefined;
        const body = address.slice(FILE_ADDRESS_PREFIX.length, end === -1 ? undefined : end);
        const segments = body.split("/");
        const scope = segments.shift();
        if (scope === "session") {
          const id = segments.shift();
          if (!id || segments.length === 0) return undefined;
          return { scope: scope, sessionId: decodeURIComponent(id), path: segments.map(decodeURIComponent).join("/") };
        }
        if (scope === "absolute") {
          const unc = segments[0] === "" && segments.length > 1;
          const parts = (unc ? segments.slice(1) : segments).map(decodeURIComponent);
          if (parts.length === 0 || parts[0] === "") return undefined;
          const path = unc
            ? "//" + parts.join("/")
            : (/^[A-Za-z]:$/.test(parts[0]) ? parts.join("/") : "/" + parts.join("/"));
          return { scope: scope, path: path };
        }
        return undefined;
      } catch {
        return undefined;
      }
    }

    function basenameOf(p) {
      const parts = String(p == null ? "" : p).split(/[\\/]/).filter(Boolean);
      return parts.length > 0 ? parts[parts.length - 1] : String(p == null ? "" : p);
    }

    function directoryOf(p) {
      const s = String(p == null ? "" : p).replace(/[\\/]+$/, "");
      const cut = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
      return cut > 0 ? s.slice(0, cut) : ".";
    }

    function isAbsolutePath(p) {
      return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);
    }

    /** 用 session cwd 把相对路径并成绝对路径（纯字符串运算，不碰 fs 服务）。 */
    function absolutePath(path, cwd) {
      if (isAbsolutePath(path) || path.startsWith("\\\\") || !cwd) return String(path).replace(/\\/g, "/");
      const c = String(cwd).replace(/[\\/]+$/, "");
      return (c + "/" + path).replace(/\\/g, "/");
    }

    function encodeFileAddress(sessionId, path) {
      const enc = String(path == null ? "" : path).split("/").map((seg) => encodeURIComponent(seg)).join("/");
      return FILE_ADDRESS_PREFIX + "session/" + encodeURIComponent(sessionId) + "/" + enc;
    }

    function normalizePathKey(p) {
      return String(p == null ? "" : p).replace(/\\/g, "/");
    }

    /** Windows 盘符路径大小写不敏感；POSIX 路径保持大小写敏感。 */
    function samePath(a, b) {
      const na = normalizePathKey(a);
      const nb = normalizePathKey(b);
      if (/^[A-Za-z]:/.test(na) || /^[A-Za-z]:/.test(nb)) return na.toLowerCase() === nb.toLowerCase();
      return na === nb;
    }

    /**
     * A recovery slot is only safe to apply on the disk version it was based on.
     * Untitled drafts have no disk version on either side (null/undefined == null);
     * every other pair must be two non-empty strings that match exactly.
     */
    function sameRecoveryBase(slot, currentVersion) {
      const a = slot && slot.baseVersion;
      if (a == null && currentVersion == null) return true;
      return typeof a === 'string' && a.length > 0 && typeof currentVersion === 'string' && currentVersion.length > 0 && a === currentVersion;
    }

    /** 恢复槽键（要求口径）：dsh-markdown-editor-typora:recovery:<path>。 */
    function recoveryKey(path) {
      return RECOVERY_PREFIX + String(path == null ? "" : path);
    }

    function storageOf(storage) {
      if (storage) return storage;
      try { return window.localStorage; } catch (e) { return null; }
    }

    function readRecoverySlot(storage, path) {
      const store = storageOf(storage);
      if (!store || typeof store.getItem !== "function") return null;
      try {
        const raw = store.getItem(recoveryKey(path));
        if (!raw) return null;
        const value = JSON.parse(raw);
        if (!value || typeof value.text !== "string" || value.path !== path) return null;
        return value;
      } catch (e) {
        return null;
      }
    }

    function writeRecoverySlot(storage, slot) {
      const store = storageOf(storage);
      if (!store || typeof store.setItem !== "function") return false;
      if (!slot || typeof slot.path !== "string" || typeof slot.text !== "string") return false;
      if (slot.text.length > MAX_TEXT_CHARS) return false;
      try {
        store.setItem(recoveryKey(slot.path), JSON.stringify(slot));
        return true;
      } catch (e) {
        return false;
      }
    }

    function clearRecoverySlot(storage, path) {
      const store = storageOf(storage);
      if (!store || typeof store.removeItem !== "function") return;
      try { store.removeItem(recoveryKey(path)); } catch (e) { /* 配额/权限失败忽略 */ }
    }

    /** 文档代际票：sessionId + path + generation。 */
    function ticketOf(sessionId, path, generation) {
      return {
        sessionId: String(sessionId == null ? "" : sessionId),
        path: String(path == null ? "" : path),
        generation: Number.isFinite(Number(generation)) ? Number(generation) : 0,
      };
    }

    function isCurrentTicket(ticket, current) {
      if (!ticket || !current) return false;
      return ticket.generation === current.generation
        && ticket.sessionId === current.sessionId
        && samePath(ticket.path, current.path);
    }

    /**
     * 保存闸门（纯函数）：
     *   skip  = dead / 未打开 / 干净；
     *   queue = 已有保存飞行（串行，不并发）；
     *   block = 缺 baseVersion —— 拒绝盲写，交给 UI 报错；
     *   save  = 可以发请求。
     */
    function saveGate(state) {
      const s = state || {};
      if (s.dead) return { action: "skip", reason: "dead" };
      if (!s.opened) return { action: "skip", reason: "not-open" };
      if (!s.dirty) return { action: "skip", reason: "clean" };
      if (s.saving) return { action: "queue", reason: "saving" };
      if (typeof s.baseVersion !== "string" || s.baseVersion.length === 0) {
        return { action: "block", reason: "missing-base-version", code: "missing-base-version" };
      }
      return { action: "save", reason: "dirty" };
    }

    /**
     * 手动保存闸门（纯函数）：Ctrl+S 与自动保存共用版本守卫，但“干净/冲突/无基准版本”
     * 要在 UI 上给出明确反馈，而不是静默跳过。
     *   skip  = dead / 未打开；clean = 无改动；block = 冲突或缺 baseVersion；
     *   queue = 已有保存飞行；save = 立即保存。
     */
    function manualSaveGate(state) {
      const s = state || {};
      if (s.conflict) return { action: "block", reason: "conflict", code: "FS_STALE_VERSION" };
      const base = saveGate(s);
      if (base.action === "skip" && base.reason === "clean") return { action: "clean", reason: "clean" };
      return base;
    }

    /** 保存请求体：path/text/baseVersion 三者齐全才放行（baseVersion 永不省略）。
     *  live 会话激活时附带守卫票 {client, epoch, version}（房间版本来自 flush 回执）；
     *  票不完整按拒绝处理，绝不降级成无票盲写。 */
    function buildSaveRequest(payload) {
      const p = payload || {};
      if (typeof p.path !== "string" || p.path.length === 0) return { ok: false, reason: "missing-path" };
      if (typeof p.text !== "string") return { ok: false, reason: "missing-text" };
      if (typeof p.baseVersion !== "string" || p.baseVersion.length === 0) return { ok: false, reason: "missing-base-version" };
      const body = { path: p.path, text: p.text, baseVersion: p.baseVersion };
      const ticket = p.live;
      if (ticket !== undefined && ticket !== null) {
        // 房间 epoch 是 LiveDocuments rooms.epoch 的 UUID 字符串；version/savedVersion 才是整数。
        // 引擎 documentSession 的数字 epoch 是另一条契约，两者不得混用。
        if (!ticket || typeof ticket !== "object" || typeof ticket.client !== "string" || !ticket.client
          || typeof ticket.epoch !== "string" || !ticket.epoch
          || !Number.isSafeInteger(ticket.version)) {
          return { ok: false, reason: "malformed-live-ticket" };
        }
        body.live = { client: ticket.client, epoch: ticket.epoch, version: ticket.version };
      }
      return { ok: true, body: body };
    }

    /** live 保存回执并入本地会话状态（纯函数）：房间侧字段缺失时保留 flush 对齐值。 */
    function applyLiveReceipt(live, value) {
      if (!live || !value || typeof value !== "object") return live;
      const next = { ...live };
      if (Number.isSafeInteger(value.savedVersion)) next.savedVersion = value.savedVersion;
      if (typeof value.diskHash === "string" && value.diskHash) next.diskHash = value.diskHash;
      if (typeof value.epoch === "string" && value.epoch) next.epoch = value.epoch;   // UUID 字符串
      if (Number.isSafeInteger(value.liveVersion)) next.version = value.liveVersion;
      return next;
    }

    /** live 错误分类（纯函数）：unsupported=引擎无 facade（回落单窗口）；conflict=会话已死
     *  （保留草稿 + 冲突横幅，API.md §4 halt 集）；notice=瞬态（facade 自行退避重试）。 */
    function liveErrorAction(code) {
      const c = String(code || "");
      if (c === "MP_LIVE_FACADE_MISSING") return "unsupported";
      if (["MP_LIVE_LEASE", "MP_LIVE_SESSION", "MP_LIVE_CLOSED", "MP_LIVE_CONFLICT",
        "MP_LIVE_CHANGE", "MP_LIVE_UNREACHABLE", "MP_DOC_MISMATCH", "MP_FILE_CONFLICT",
        "MP_LIVE_STALE"].indexOf(c) !== -1) return "conflict";
      return "notice";
    }

    /** MP_LIVE_STALE 保存路径决策（纯函数；runSave 与真实客户端测试共用同一实现）：
     *  · 该码只表示「同一房间对端还在写」的版本竞争（API.md §4：保存路径、不 halt）；
     *  · 快重试 3 轮（0ms）→ 退避 ≤3 轮（2000ms，与输入 1500ms 防抖自然合并）→
     *    有界停止（blocked：不再自动发请求，保草稿等显式 Ctrl+S）；
     *  · 显式保存（manual）立即重试并重置预算；保存成功同样重置；
     *  · 其它冲突码（换代/歧义替换/外盘冲突）不走此函数，仍由 liveErrorAction 明确停。 */
    function liveStaleAction(state) {
      const s = state || {};
      const attempt = Number(s.attempt) || 1;
      const rounds = Number(s.rounds) || 0;
      if (s.manual) return { action: "retry-now", rounds: 0, blocked: false };       // 显式保存：重置预算
      if (s.blocked) return { action: "stopped", rounds };                           // 已停：自动路径不得再发请求
      if (attempt < 3) return { action: "retry-immediate", rounds };
      if (rounds < 3) return { action: "retry-delayed", rounds: rounds + 1, delayMs: 2000 };
      return { action: "stopped", rounds, blocked: true };
    }

    /** join 票 recovered 字段的展示投影（纯函数）：只保留带字符串 recoveryPath 的条目，
     *  截前 5 条、其余字段原样透传（sha256/at 供定位与时间显示）；宿主与插件都**不读**这些文件。
     *  提示按票（client）去重：同一 client 只提示一次。 */
    function liveRecoveredItems(ticket) {
      const raw = ticket && Array.isArray(ticket.recovered) ? ticket.recovered : [];
      const items = [];
      for (const entry of raw) {
        if (!entry || typeof entry !== "object" || typeof entry.recoveryPath !== "string" || !entry.recoveryPath) continue;
        items.push({
          recoveryPath: entry.recoveryPath,
          ...(typeof entry.sha256 === "string" && entry.sha256 ? { sha256: entry.sha256 } : {}),
          ...(Number.isFinite(Number(entry.at)) ? { at: Number(entry.at) } : {}),
        });
        if (items.length >= 5) break;
      }
      return items;
    }

    function normalizeSavedText(text) {
      return String(text == null ? "" : text).replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
    }
    // A post-save stat version can differ merely because the provider's version
    // string includes ctime/mtime nanoseconds. Only keep the conflict when the
    // disk text really differs from the text we just saved.
    function shouldAdoptSavedVersion(opened, savedText) {
      return !!(opened && opened.ok === true && opened.value
        && typeof opened.value.version === 'string' && opened.value.version
        && normalizeSavedText(opened.value.text) === normalizeSavedText(savedText));
    }
    function shouldVerifyExternalEvent(state, now) {
      const s = state || {};
      const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
      return !!(s.dirty && s.savedAt && at - Number(s.savedAt) < SAVE_RECONCILE_GRACE_MS);
    }
    function externalDiskVerdict(diskText, currentText, lastSavedText) {
      const disk = normalizeSavedText(diskText);
      if (disk === normalizeSavedText(currentText)) return 'same';
      if (lastSavedText && disk === normalizeSavedText(lastSavedText)) return 'own-save';
      return 'conflict';
    }

    // Pure review-state helpers: shared by the editor and the portable client tests.
    function mergeReviewGroup(review, groupId, changeCount) {
      const groups = review && Array.isArray(review.groups) ? review.groups.slice() : [];
      const exists = !!(groupId && groups.includes(groupId));
      if (groupId && !exists) groups.push(groupId);
      const previous = review && Number.isFinite(Number(review.count)) ? Number(review.count) : 0;
      const added = Number.isFinite(Number(changeCount)) && Number(changeCount) > 0 ? Number(changeCount) : 1;
      // Optimistic conflict-resolve review and the later live remote group are
      // the same group; merging it twice must not double the change count.
      return { groups, count: exists ? Math.max(previous, groups.length) : previous + added };
    }
    // Pure conflict-panel helpers: no DOM, no side effects. The host keeps the
    // full base/ours/theirs texts; the client only receives hunks.
    function conflictDefaultChoices(session) {
      const hunks = session && Array.isArray(session.hunks) ? session.hunks : [];
      return hunks.map((hunk, index) => ({ index, choice: 'ours', text: '' }));
    }
    function conflictResolutionsFromChoices(choices) {
      return (Array.isArray(choices) ? choices : []).map((choice) => ({
        choice: choice.choice,
        ...(choice.choice === 'manual' ? { text: String(choice.text == null ? '' : choice.text) } : {}),
      }));
    }
    function conflictApplyEnabled(session, choices, busy) {
      if (busy || !session || !Array.isArray(session.hunks)) return false;
      if (!Array.isArray(choices) || choices.length !== session.hunks.length) return false;
      return choices.every((choice, index) => choice && choice.index === index
        && ['ours', 'theirs', 'both', 'manual'].includes(choice.choice)
        && (choice.choice !== 'manual' || String(choice.text == null ? '' : choice.text).length > 0));
    }
    function conflictChoiceLabel(choice) {
      if (choice === 'ours') return '用我的';
      if (choice === 'theirs') return '用磁盘';
      if (choice === 'both') return '两边保留';
      if (choice === 'manual') return '手动编辑';
      return String(choice == null ? '' : choice);
    }
    function conflictTruncatedNotice(session) {
      return session && session.truncated ? '文档较大，仅显示冲突块摘要；应用仍按完整正文计算。' : '';
    }
    // A live join whose seed equals the room text can still be dirty when the
    // room has unsaved versions (e.g. conflict-resolve appends). Use the room
    // savedVersion/version pair, not only the initial text comparison.
    function liveTicketDirty(ticket) {
      if (!ticket || typeof ticket !== 'object') return false;
      if (ticket.dirty === true) return true;
      return Number.isSafeInteger(ticket.version) && Number.isSafeInteger(ticket.savedVersion)
        && ticket.version !== ticket.savedVersion;
    }
    function reviewUndoGroup(review) {
      return review && Array.isArray(review.groups) && review.groups.length
        ? review.groups[review.groups.length - 1] : null;
    }
    function reviewIsMulti(review) {
      return !!(review && Array.isArray(review.groups) && review.groups.length > 1);
    }
    function reviewSuppressesSave(state) {
      return !!(state && (state.review || state.pendingReview));
    }
    // Host-authoritative review retention. chainOk answers "are these groups
    // still exactly the current text?"; reviewRestorable answers "may the
    // editor show this persisted review again?" They differ when later user
    // input makes a single group safely selectively undoable. Old hosts omit
    // reviewRestorable, so fall back to their chainOk-only behavior. This never
    // turns a stored diff into current-coordinate edits; undo is still planned
    // and applied by the host against the current authority.
    function reviewRestorableFromHost(value) {
      if (!value || typeof value !== "object") return false;
      if (typeof value.reviewRestorable === "boolean") return value.reviewRestorable;
      return value.chainOk !== false;
    }
    function reviewRestoreKeeps(value, restoring, validIds) {
      if (!reviewRestorableFromHost(value)) return false;
      if (!Array.isArray(restoring) || restoring.length === 0) return false;
      const valid = validIds && typeof validIds[Symbol.iterator] === "function" ? new Set(validIds) : new Set();
      return restoring.every((id) => valid.has(id));
    }
    const UNDO_REASON_HINTS = {
      "intervening-overlap": "后续用户修改与要撤销的 AI 修改重叠，不能自动保留用户文字",
      "not-latest": "后面还有更新的 AI 修改，请先撤销更新的组",
      "later-agent-group": "后面还有更新的 AI 修改，不能越过它撤销",
      "history-gap": "共享历史不完整，无法证明可安全撤销",
      "history-unavailable": "共享历史不可用，无法证明可安全撤销",
      "history-api-unavailable": "当前宿主不支持共享历史，无法选择性撤销",
      "history-read-failed": "共享历史读取失败，无法证明可安全撤销",
      "epoch-changed": "编辑器会话已更换，旧审阅不能安全恢复",
      "result-mismatch": "审阅记录与当前正文不一致",
      "no-live-history": "当前不是可撤销的共享缓冲区",
      "version-unavailable": "共享历史版本不可用",
      "multi-group-selective": "多组审阅不能选择性撤销",
      "no-inverse": "这组修改没有可撤销的内容",
    };
    function undoFailureNotice(error) {
      const reason = String(error && error.reason || "");
      const hint = UNDO_REASON_HINTS[reason] || "";
      const detail = String(error && (error.message || error.code) || "unknown");
      return "撤销失败：" + (hint || detail) + (hint ? "（" + detail + "）" : "") + "；当前内容未变，可继续保留或重读";
    }
    function undoResultNotice(result, groupCount) {
      const count = Number.isSafeInteger(groupCount) && groupCount > 0 ? groupCount : 0;
      const pending = result && Array.isArray(result.undoMarkPending) ? result.undoMarkPending.length : 0;
      const selective = !!(result && result.selective === true);
      const changed = !(result && result.changed === false);
      const source = result && result.source;
      const saved = result && result.saved;
      const knownDiskState = source === "disk" || source === "buffer" || typeof saved === "boolean";
      const disk = source === "disk" || saved === true;
      let message;
      if (!changed) {
        // undoGroups' no-op path only marks the audit group; it never writes
        // text, so do not claim either a buffer or a disk change here.
        message = "没有需要撤回的正文改动" + (selective ? "（保留后续用户输入）" : "")
          + "（" + count + " 组审阅记录已标记）";
      } else {
        message = "已撤销本次 AI 修改" + (selective ? "（保留后续用户输入）" : "") + "（" + count + " 组）；"
          + (!knownDiskState ? "保存状态请以文档为准" : disk ? "已写盘" : "仅撤销编辑器缓冲区，磁盘未改变");
      }
      if (pending > 0) message += "；但审阅标记未完全写入（" + pending + " 组），重新打开后可能再次出现审阅提示";
      return message;
    }
    const REVIEW_STORE_PREFIX = "dsh-markdown-editor-typora:review:v1:";
    function reviewPathKey(path) {
      return String(path == null ? "" : path).replace(/\\/g, "/").toLowerCase();
    }
    function reviewStoreKey(path) {
      return REVIEW_STORE_PREFIX + encodeURIComponent(reviewPathKey(path));
    }
    // 打开时的只读定位：只取出归属本文件、结构完整的组 id。
    // 它不授予任何权限，宿主会对每个组自行复核。

    /** Pure validation for a persisted review record; never trust localStorage. */
    function normalizeReviewRecord(raw, path, baseVersion) {
      let value = raw;
      if (typeof raw === "string") { try { value = JSON.parse(raw); } catch { return null; } }
      if (!value || ![1, 2, 3].includes(value.v)) return null;
      if (String(value.pathKey || "") !== reviewPathKey(path)) return null;
      if (typeof baseVersion !== "string" || !baseVersion || value.baseVersion !== baseVersion) return null;
      if (!Array.isArray(value.groups) || value.groups.length === 0 || value.groups.length > 20) return null;
      const groups = [];
      for (const id of value.groups) {
        if (typeof id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) || groups.includes(id)) return null;
        groups.push(id);
      }
      const count = Number(value.count);
      if (!Number.isSafeInteger(count) || count < groups.length || count > 100000) return null;
      const at = Number(value.at);
      return { v: value.v, pathKey: reviewPathKey(path), baseVersion, groups, count, at: Number.isFinite(at) ? at : 0 };
    }

    function legacyReviewVerdict(record, result) {
      if (result?.ok !== true) return "retry";
      const value = result.value;
      if (typeof value?.providerVersion !== "string" || !value.providerVersion) return "retry";
      if (value.providerVersion !== record.baseVersion) return "invalid";
      if (!Array.isArray(value.groups)) return "retry";
      if (value.groups.length !== record.groups.length || value.groups.some((g, i) =>
        !g || g.groupId !== record.groups[i] || g.undoneAt != null)) return "invalid";
      // v3 records were paired with an explicit save receipt for this disk
      // version. They can display historical differences even when automatic
      // undo is ambiguous. The host still validates every undo separately.
      if (record.v === 3) return "verified";
      if (value.reviewRestorable === true || (value.reviewRestorable == null && value.chainOk === true)) return "verified";
      if (value.reviewRestorable !== false && value.chainOk !== false) return "retry";
      const reason = value.reviewRestorableReason || value.chainReason;
      return ["undone", "broken-chain", "intervening-overlap", "epoch-changed", "result-mismatch",
        "not-latest", "later-agent-group"].includes(reason) ? "invalid" : "retry";
    }

    /** 轮询档位：SSE 健康/页面隐藏/后台 tab 时返回 null（不调度）；断开首档 2s，三次后 6s。 */
    function nextPollDelay(state) {
      const s = state || {};
      if (s.hidden) return null;
      if (s.healthy) return null;
      return Number(s.failures) >= 3 ? POLL_SLOW_MS : POLL_FAST_MS;
    }

    function saveAsCandidate(file, now = Date.now()) {
      const source = String(file || "");
      if (!source) return "";
      const stem = source.replace(/\.md$/i, "");
      const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
      return stem + "-恢复-" + stamp + ".md";
    }

    function saveErrorKind(error) {
      if (!error) return "error";
      if (error.reason === "missing" || error.code === "MP_FILE_MISSING") return "missing";
      if (["EACCES", "EPERM", "EBUSY", "EROFS", "FS_PERMISSION_DENIED", "MP_FILE_LINKED"].includes(error.code)) return "readonly";
      if (error.code === "FS_STALE_VERSION") return "conflict";
      return "error";
    }

    function sqlitePrimaryCode(error) {
      const raw = Number(error && (error.sqliteCode ?? error.errcode ?? error.cause?.errcode));
      if (!isFinite(raw) || raw <= 0) return null;
      return Math.trunc(raw) & 0xff;
    }

    /**
     * Only explicit SQLITE_CORRUPT(11) / SQLITE_NOTADB(26) enter this path.
     * `prewrite` comes from the host; absent/false means the writer may already
     * have touched the disk, so never claim the file was left untouched.
     */
    function storageCorruptionFailure(error) {
      const primary = sqlitePrimaryCode(error);
      if (primary !== 11 && primary !== 26) return null;
      if (!error || error.storageFamily !== "local-live") return null;
      const prewrite = !!(error && error.prewrite === true);
      return {
        prewrite,
        text: prewrite
          ? "本次未保存：协同存储暂不可用。修改仍在当前窗口，请保留窗口并重试。"
          : "保存结果未确认：协同存储不可用，请核对磁盘。修改仍在当前窗口，请保留窗口并重试。",
      };
    }

    /** Only surface a path the host actually returned; never invent one. */
    function saveRecoveryPath(error) {
      if (!error) return "";
      if (typeof error.recoveryPath === "string" && error.recoveryPath) return error.recoveryPath;
      if (typeof error.recoveryBackup === "string" && error.recoveryBackup) return error.recoveryBackup;
      return "";
    }

    function saveRecoveryNotice(error) {
      const path = saveRecoveryPath(error);
      return path ? { text: "保存失败；恢复副本已保留", path } : null;
    }

    /** 外部变更能否直接覆盖编辑面：只有干净、非冲突、无保存飞行、可见且页面在前台才行。 */
    function shouldAcceptExternal(state) {
      const s = state || {};
      if (s.dirty || s.conflict || s.saving) return false;
      if (s.hidden) return false;
      if (s.visible === false) return false;
      return true;
    }

    /**
     * 选中文段 → 对话时的载荷：开头永远先给文档绝对路径，再空一行接选区源码。
     * 这样对话里能直接看出这段内容来自哪个文件；路径为空时退回原文，不插入空行。
     */
    function composeInsertionText(path, text) {
      const source = typeof path === "string" ? path.trim() : "";
      const body = typeof text === "string" ? text : "";
      if (!source) return body;
      if (!body) return source;
      return source + "\n\n" + body;
    }

    /**
     * 选中文段插入（纯逻辑，副作用全部通过参数注入）：
     *   1) inputActions 存在 → captureInsertion() + insertText(text, span)；
     *   2) 失败/版本变了 → 重新 capture 再试一次；
     *   3) 仍失败或 props 缺失 → clipboard.writeText(text) 兜底并通知。
     * 不直接改 composer DOM（单权威：输入框内容归 inputActions）。
     */
    async function insertSelectionToChat(inputActions, text, options) {
      const opts = options || {};
      const content = typeof text === "string" ? text : "";
      if (content.length === 0) return { ok: false, method: "none", reason: "empty-text" };
      let reason = "missing-input-actions";
      const canInsert = inputActions
        && typeof inputActions.captureInsertion === "function"
        && typeof inputActions.insertText === "function";
      if (canInsert) {
        reason = "insert-rejected";
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          let span;
          try { span = inputActions.captureInsertion(); } catch (e) { span = undefined; }
          if (span === undefined || span === null) continue;
          let inserted = false;
          try { inserted = inputActions.insertText(content, span) === true; } catch (e) { inserted = false; }
          if (inserted) return { ok: true, method: "insert", attempts: attempt };
        }
      }
      let copied = false;
      let error;
      try {
        if (opts.clipboard && typeof opts.clipboard.writeText === "function") {
          await opts.clipboard.writeText(content);
          copied = true;
        }
      } catch (e) {
        error = String(e && e.message ? e.message : e);
      }
      if (typeof opts.notify === "function") {
        try { opts.notify(copied ? "copied" : "copy-failed", { reason: reason, error: error }); } catch (e) { /* 通知失败不影响结果 */ }
      }
      return {
        ok: false,
        method: copied ? "clipboard" : "clipboard-failed",
        reason: reason,
        ...(error ? { error: error } : {}),
      };
    }

    /**
     * MP208-UI: read-only quote + restricted edit target.
     *
     * The native DSH 0.2.2 composer exposes `inputActions.insertQuote(text,
     * summary)`: it inserts a quote node, focuses the composer, keeps the
     * existing draft, and sends `> line` Markdown only when the user submits.
     * The summary is a display label and is not part of the message. A normal
     * quote never grants write access.
     *
     * These pure helpers live in the client factory so node:test can exercise
     * them without a host. Renderer-side equivalents live in
     * renderer-cm6/mp208-core.js; both consume the same CM6 snapshot fields.
     */
    const MP208_MAX_QUOTE = 262144;
    const MP208_MAX_EDIT_INLINE = 16384;   // UTF-8 BYTES, not UTF-16 chars
    const MP208_MAX_EDIT_BYTES = 32768;   // host readSelection budget / UI hard stop
    const MP208_MAX_EDIT_INTENT = 2000;

    function mp208ByteLength(text) {
      try {
        if (typeof TextEncoder === "function") return new TextEncoder().encode(String(text)).length;
      } catch (e) { /* fall through */ }
      return String(text).length * 2;
    }

    function mp208NormalizeSelection(content) {
      const input = content && typeof content === "object" ? content : {};
      const ranges = Array.isArray(input.ranges) ? input.ranges : [];
      if (!ranges.length) return { ok: false, code: "NO_SELECTION", message: "没有可引用的选区" };
      if (ranges.length > 64) return { ok: false, code: "TOO_MANY_RANGES", message: "选区段数过多" };
      const docLength = Number.isSafeInteger(input.docLength) ? input.docLength : null;
      const out = [];
      for (let i = 0; i < ranges.length; i += 1) {
        const item = ranges[i] || {};
        const from = Number(item.from);
        const to = Number(item.to);
        const text = typeof item.text === "string" ? item.text : "";
        if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from) {
          return { ok: false, code: "BAD_RANGE", message: "选区位置无效" };
        }
        if (docLength !== null && to > docLength) return { ok: false, code: "RANGE_OUT_OF_DOC", message: "选区超出当前快照" };
        if (text.length !== to - from) return { ok: false, code: "RANGE_TEXT_MISMATCH", message: "选区文本与位置长度不一致" };
        if (out.length && from < out[out.length - 1].to) return { ok: false, code: "RANGE_OVERLAP", message: "选区段重叠" };
        out.push({ from: from, to: to, text: text });
      }
      const lineStart = Number.isSafeInteger(input.lineStart) ? input.lineStart : 1;
      const lineEnd = Number.isSafeInteger(input.lineEnd) && input.lineEnd >= lineStart ? input.lineEnd : lineStart;
      return {
        ok: true,
        ranges: out,
        text: typeof input.text === "string" ? input.text : out.map((r) => r.text).join("\n\n"),
        docLength: docLength,
        lineStart: lineStart,
        lineEnd: lineEnd,
        capturedAt: Number.isFinite(input.capturedAt) ? input.capturedAt : Date.now(),
        nonce: typeof input.nonce === "string" ? input.nonce : null,
      };
    }

    function mp208QuoteSummary(path, text, ranges, lineStart, lineEnd) {
      const base = basenameOf(path) || "(未命名文档)";
      const parent = path && basenameOf(directoryOf(path));
      const firstLine = String(text || "").split(/\r?\n/).find((line) => line.trim() !== "") || base;
      return {
        label: (parent ? parent + "/" : "") + base + " · 第 " + lineStart + (lineEnd !== lineStart ? "–" + lineEnd : "") + " 行",
        title: firstLine.length > 120 ? firstLine.slice(0, 117) + "…" : firstLine,
        detail: String(text || "").length + " 字符 · " + ranges.length + " 段" + (path ? " · " + path : ""),
      };
    }

    function mp208BuildQuote(input) {
      const sel = mp208NormalizeSelection(input);
      if (!sel.ok) return sel;
      const path = typeof input.path === "string" ? input.path.trim() : "";
      const text = sel.ranges.length > 1
        ? sel.ranges.map((r, i) => (i ? "\n\n---\n\n" : "") + r.text).join("")
        : sel.text;
      const sourceLine = "只读引用：" + (path || "(未命名文档)") + " · 第 " + sel.lineStart
        + (sel.lineEnd !== sel.lineStart ? "–" + sel.lineEnd : "") + " 行" + referenceSuffix(input.signature);
      const full = sourceLine + "\n\n" + text;
      if (full.length > MP208_MAX_QUOTE) {
        return { ok: false, code: "QUOTE_TOO_LARGE", message: "选区过大（" + Math.ceil(full.length / 1024) + " KB），请缩小范围后再引用" };
      }
      return {
        ok: true,
        text: full,
        summary: mp208QuoteSummary(path, text, sel.ranges, sel.lineStart, sel.lineEnd),
        meta: {
          kind: "readonly-quote", path: path, lineStart: sel.lineStart, lineEnd: sel.lineEnd,
          rangeCount: sel.ranges.length, chars: full.length, bytes: mp208ByteLength(full),
        },
      };
    }

    /**
     * 2.0.18 payload contract for the restricted edit target.
     *
     * The user's own modification request is the first line, so it is read
     * before any editor metadata. The selection body is sent exactly once:
     * short ranges inline it and name one executable editSelection call;
     * longer ranges are read once through readSelection. The read-only quote
     * path never calls this builder, so a quote stays material and never
     * authorizes a write.
     */
    function mp208EditSelectionBody(sel) {
      const ranges = sel && Array.isArray(sel.ranges) ? sel.ranges : [];
      if (ranges.length > 1) {
        return ranges.map((r, i) => "[第" + (i + 1) + "段]\n" + r.text).join("\n\n");
      }
      if (ranges.length) return ranges[0].text;
      return sel && typeof sel.text === "string" ? sel.text : "";
    }

    function mp208ReplacementsHint(count) {
      return "replacements=[每段替换后的文本]（按原文段序，共 " + count + " 项）";
    }

    function mp208BuildEditPayload(input) {
      const intent = typeof input.intent === "string" ? input.intent.trim() : "";
      if (!intent) return { ok: false, code: "EDIT_INTENT_REQUIRED", message: "请先填写修改意图" };
      if (intent.length > MP208_MAX_EDIT_INTENT) return { ok: false, code: "EDIT_INTENT_TOO_LARGE", message: "修改意图过长" };
      const sel = mp208NormalizeSelection(input);
      if (!sel.ok) return sel;
      if (mp208ByteLength(sel.text) > MP208_MAX_EDIT_BYTES) {
        return { ok: false, code: "EDIT_SELECTION_TOO_LARGE", message: "选区超过 32 KiB，请缩小范围后再修改（模型单次按需读取上限为 32 KiB）" };
      }
      const path = typeof input.path === "string" ? input.path.trim() : "";
      const selectionId = typeof input.selectionId === "string" ? input.selectionId.trim() : "";
      if (!path || !selectionId) return { ok: false, code: "EDIT_TARGET_MISSING", message: "修改目标缺少文件或选择标识" };
      const span = "第 " + sel.lineStart + (sel.lineEnd !== sel.lineStart ? "–" + sel.lineEnd : "") + " 行";
      const inlineBudget = Number.isSafeInteger(input.inlineBudget) ? input.inlineBudget : MP208_MAX_EDIT_INLINE;
      const inline = mp208ByteLength(sel.text) <= inlineBudget;
      if (!inline && input.readSelection !== true) {
        return { ok: false, code: "EDIT_SELECTION_TOO_LARGE", message: "选区过大（" + sel.text.length + " 字符），当前宿主不支持按需读取；请缩小范围后再修改" };
      }
      const multi = sel.ranges.length > 1;
      const pathArg = "path=" + JSON.stringify(path);
      const idArg = "selectionId=" + JSON.stringify(selectionId);
      const action = input.destination ? "newString=\"要增加的正文\"" : multi
        ? mp208ReplacementsHint(sel.ranges.length)
        : "newString=\"修改后的完整选区\"";
      const intentShort = intent.length > 24 ? intent.slice(0, 24) + "…" : intent;
      const lines = [intent];
      const toolHint = input.destination ? 'markdown：action="insert",' + action : 'markdown：action="editSelection",' + pathArg + ',' + idArg + ',' + action;
      if (input.destination) lines.push("资料选区 " + selectionId + "；补写位置：" + input.destination.title);
      if (inline) {
        lines.push(
          "选区已读，直接调用 markdown。",
          toolHint,
          "原文（" + span + (multi ? "，" + sel.ranges.length + " 段，按段序" : "") + "）：",
          mp208EditSelectionBody(sel),
        );
      } else {
        lines.push(
          "先读取：markdown：action=\"readSelection\"," + pathArg + "," + idArg,
          "再修改：" + toolHint,
          "原文未内联（" + sel.text.length + " 字符）。",
        );
      }
      const text = lines.join("\n");
      const summary = {
        label: "修改 · " + basenameOf(path) + " · " + span + " · " + intentShort,
        title: intent,
        detail: inline
          ? ("原文一次 · " + sel.text.length + " 字符")
          : ("按需读取 · " + sel.text.length + " 字符"),
      };
      return {
        ok: true,
        mode: inline ? "inline" : "read-on-demand",
        text: text,
        message: text,
        path: path,
        selectionId: selectionId,
        lineStart: sel.lineStart,
        lineEnd: sel.lineEnd,
        summary: summary,
        meta: {
          kind: "restricted-edit", mode: inline ? "inline" : "read-on-demand",
          promptVersion: "2.0.18",
          chars: text.length, bytes: mp208ByteLength(text), selectionChars: sel.text.length,
          rangeCount: sel.ranges.length, multi: multi,
          toolCalls: inline ? 1 : 2,
        },
      };
    }

    // Compatibility aliases: both the native quote path and the plain fallback
    // consume exactly the same payload.
    const mp208BuildEditRequest = mp208BuildEditPayload;
    const mp208BuildEditQuote = mp208BuildEditPayload;

    /**
     * Whether the user explicitly asked to reuse the recent discussion.
     *
     * This is intentionally narrow: only an unnegated reference phrase such as
     * "参考刚才的讨论" / "按前面的约定" / "沿用上文" counts. "不要参考上文"
     * (and its variants) stays on the isolated path — a negated reference is
     * never a request to include history.
     */
    const MP208_REFERENCE_PATTERNS = [
      /参考(?:一下)?(?:刚才|之前|前面|上文|前文|以上|上一轮|上一条|上一段|前述|此前|刚刚)(?:的)?(?:讨论|对话|交流|约定|要求|说明|评审|意见|结论|上下文|内容|方案|安排|说法|回复|答复)/g,
      /(?:按|按照|依照|根据|依据)(?:刚才|之前|前面|上文|前文|以上|上一轮|上一条|前述|此前)(?:的)?(?:讨论|约定|要求|说明|方案|结论|意见|安排|说法|回复|答复)/g,
      /(?:刚才|之前|前面|上文|前文|上一轮|上一条|前述|此前)(?:的)?(?:讨论|约定|要求|说明|评审|意见|结论|方案|安排)/g,
      /(?:沿用|延续|接续|继续|接着|结合)(?:一下)?(?:刚才|之前|前面|上文|前文|以上|上一轮|上一条|前述|此前)(?:的)?(?:讨论|约定|要求|说明|方案|结论|意见|安排)?/g,
      /参考(?:一下)?(?:上文|前文|以上内容)/g,
    ];
    const MP208_REFERENCE_NEGATION = /(?:不要|不用|不必|无需|不需要|别|勿|禁止|忽略|抛开|无视|跳过|不要管|不用管|别管)(?:再|去|要)?(?:参考|参照|依据|根据|结合|沿用|延续|接续|看|管|考虑|理会)?/;
    // Quoted text directly after "改成/替换为/..." is the *content* to write,
    // not an instruction to reuse the discussion. "把这句话改成'参考刚才的
    // 讨论'" must stay isolated. Quotes used as a reference marker ("按「前面
    // 的约定」改") are kept because no change-to verb precedes them.
    const MP208_CONTENT_QUOTE = /"[^"]*"|'[^']*'|“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|`[^`]*`/g;
    const MP208_CONTENT_VERB = /(?:改成|改为|写成|替换为|换成|变为|输入|插入|填入|填成|写作)\s*[：:，,\s]*$/;
    function mp208StripContentQuotes(intent) {
      return String(intent || "").replace(MP208_CONTENT_QUOTE, (match, offset, whole) => {
        const before = whole.slice(Math.max(0, offset - 16), offset);
        return MP208_CONTENT_VERB.test(before) ? " " : match;
      });
    }
    function mp208ExplicitReference(intent) {
      const text = mp208StripContentQuotes(intent);
      if (!text.trim()) return false;
      for (const pattern of MP208_REFERENCE_PATTERNS) {
        const scan = new RegExp(pattern.source, "g");
        let match;
        while ((match = scan.exec(text))) {
          const before = text.slice(Math.max(0, match.index - 12), match.index);
          if (MP208_REFERENCE_NEGATION.test(before)) continue;
          return true;
        }
      }
      return false;
    }

    const MP208_QUOTE_CHOICE_BYTES = 16384;
    function mp208QuoteCost(text) {
      const value = String(text || "");
      const bytes = mp208ByteLength(value);
      return {
        chars: value.length,
        bytes: bytes,
        kib: Math.ceil(bytes / 1024),
        tokens: Math.ceil(bytes / 4),
        tokenMethod: "UTF-8 bytes / 4 (no tokenizer available)",
      };
    }
    function mp208NeedsQuoteChoice(text) {
      return mp208ByteLength(text) > MP208_QUOTE_CHOICE_BYTES;
    }


    function mp208Capability(actions) {
      return {
        nativeQuote: !!(actions && typeof actions.insertQuote === "function"),
        textInsert: !!(actions && typeof actions.captureInsertion === "function" && typeof actions.insertText === "function"),
        readOnly: !!(actions && (typeof actions.insertQuote === "function"
          || (typeof actions.captureInsertion === "function" && typeof actions.insertText === "function"))),
      };
    }

    /**
     * 「修改此处」提交目标（纯逻辑）：
     *   - 点开弹窗时有可见会话，且现在仍是同一个 → 直接提交；
     *   - 点开时有会话，现在换成了别的/没了 → 拒绝（用户切换，绝不串会话）；
     *   - 点开时在空首页（没有会话）：
     *       · 现在仍没有 → 由本次操作走正常新会话流程创建；
     *       · 现在已有会话 → 说明用户中途手动选了会话，拒绝（不能把请求投给用户切换后的会话）。
     *     “本次操作创建的目标”由调用方在 create 分支创建后直接使用，不再拿新 id 回灌本函数。
     */
    function mp208EditSubmitTarget(input) {
      const value = input && typeof input === "object" ? input : {};
      const current = String(value.currentSessionId || "");
      const captured = String(value.capturedSessionId || "");
      if (current) {
        if (!captured) return { ok: false, code: "SESSION_SWITCHED_BY_USER", message: "你已切换到其他对话，未发送" };
        if (current !== captured) return { ok: false, code: "SESSION_SWITCHED", message: "对话已切换，未发送" };
        return { ok: true, sessionId: current, create: false };
      }
      if (captured) return { ok: false, code: "SESSION_GONE", message: "对话已关闭，未发送" };
      return { ok: true, sessionId: "", create: true };
    }

    /**
     * 只读引用的目标会话（纯逻辑）：只认可见的当前输入框。
     * 绝不用文档历史 owner（doc.sessionId）兜底 —— 新首页引用的正文属于新文件，
     * 旧文件原会话可能仍在后台；把引用送过去就是串会话。可见会话为空时返回 "",
     * 调用方再走宿主正常新会话流程。
     */
    function mp208QuoteRecipient(input) {
      const value = input && typeof input === "object" ? input : {};
      const current = String(value.currentSessionId || "");
      if (current) return current;
      return String(value.selectedSessionId || "");
    }

    function mp208InsertNativeQuote(actions, quote) {
      if (!actions || typeof actions.insertQuote !== "function") return { ok: false, method: "none", reason: "native-quote-unavailable" };
      try {
        const ok = actions.insertQuote(quote.text, quote.summary) === true;
        return { ok: ok, method: "insertQuote", reason: ok ? null : "host-refused" };
      } catch (error) {
        return { ok: false, method: "insertQuote", reason: String(error && error.message ? error.message : error) };
      }
    }

    /** Short read-only fallback for hosts without insertQuote. Never sends. */
    function mp208InsertReadOnlyText(actions, quote) {
      if (!actions || typeof actions.captureInsertion !== "function" || typeof actions.insertText !== "function") {
        return { ok: false, method: "none", reason: "no-input-face" };
      }
      if (quote.text.length > 4096) return { ok: false, method: "none", reason: "too-large-for-readonly-fallback" };
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        let span;
        try { span = actions.captureInsertion(); } catch (error) { span = undefined; }
        if (span === undefined || span === null) continue;
        try {
          if (actions.insertText(quote.text, span) === true) return { ok: true, method: "insertText", attempts: attempt };
        } catch (error) { /* retry once */ }
      }
      return { ok: false, method: "insertText", reason: "insert-rejected" };
    }

    function mp208InsertTextPreservingDraft(actions, text) {
      const content = typeof text === "string" ? text : "";
      if (!content) return { ok: false, reason: "empty-text" };
      if (!actions || typeof actions.captureInsertion !== "function" || typeof actions.insertText !== "function") {
        return { ok: false, reason: "no-input-face" };
      }
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        let span;
        try { span = actions.captureInsertion(); } catch (error) { span = undefined; }
        if (span === undefined || span === null) continue;
        try {
          if (actions.insertText(content, span) === true) return { ok: true, attempts: attempt };
        } catch (error) { /* retry once */ }
      }
      return { ok: false, reason: "insert-rejected" };
    }

    function mp208RecordCost(kind, meta) {
      try {
        const store = window.__MP208_COST || (window.__MP208_COST = { quote: 0, edit: 0, chars: 0, bytes: 0, last: null });
        if (kind === "quote") store.quote += 1;
        else if (kind === "edit") store.edit += 1;
        store.chars += Number(meta && meta.chars) || 0;
        store.bytes += Number(meta && meta.bytes) || 0;
        store.last = { kind: kind, at: Date.now(), meta: meta || null };
      } catch (e) { /* diagnostics only */ }
    }

    function mp208DigestMatches(clickDigest, freshDigest) {
      const a = String(clickDigest || "").toLowerCase();
      const b = String(freshDigest || "").toLowerCase();
      return /^[0-9a-f]{64}$/.test(a) && a === b;
    }

    /**
     * Rebase a historical audit change into current coordinates ONLY when the
     * host proved this group chain is still the current document (chainOk).
     * Otherwise there is no proof and the caller must not jump.
     */
    function mp208PlanHistoricalLocate(meta, index) {
      if (!meta || meta.chainOk !== true || !Array.isArray(meta.groups) || !Number.isSafeInteger(index)) {
        return { ok: false, reason: "not-current" };
      }
      // Cross-group rebasing needs a per-position proof we do not have; the
      // safe product behaviour is to refuse instead of adding a group delta
      // that may have happened after the target. Single, current groups are
      // mapped within their own change list only.
      if (meta.groups.length !== 1) return { ok: false, reason: "multi-group-unproven" };
      const changes = Array.isArray(meta.groups[0].changes) ? meta.groups[0].changes : [];
      let within = 0;
      for (let i = 0; i < changes.length; i += 1) {
        const item = changes[i] || {};
        const from = Number(item.from);
        const to = Number(item.to);
        const insert = String(item.insert || "");
        if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return { ok: false, reason: "bad-change" };
        if (i === index) {
          if (from + within < 0) return { ok: false, reason: "no-proof" };
          return { ok: true, from: from + within, to: from + within + insert.length };
        }
        within += insert.length - (to - from);
      }
      return { ok: false, reason: "no-proof" };
    }

    /**
     * Bind a renderer envelope to the live document/session at message time.
     * Called synchronously from the bridge handler, before any await, so a tab
     * switch or focus change cannot re-parent the capture to another document.
     */
    function mp208Snapshot(doc, content, sessionId) {
      if (!doc || !doc.opened || doc.dead || !doc.absPath) return { ok: false, code: "NO_DOC", message: "当前文档不可用，引用已取消" };
      const sel = mp208NormalizeSelection(content);
      if (!sel.ok) return sel;
      const contentDocDigest = content && /^[0-9a-f]{64}$/i.test(String(content.docDigest || ""))
        ? String(content.docDigest).toLowerCase() : null;
      const live = doc.live || null;
      const origin = {
        docToken: doc.token || null,
        baseVersion: doc.lastVersion || null,
        liveEpoch: live && typeof live.epoch === "string" ? live.epoch : null,
        liveVersion: live && Number.isSafeInteger(live.version) ? live.version : null,
        savedVersion: live && Number.isSafeInteger(live.savedVersion) ? live.savedVersion : null,
        navigationRevision: doc.tab && doc.tab.navigation && Number.isSafeInteger(doc.tab.navigation.revision) ? doc.tab.navigation.revision : null,
        docLength: sel.docLength,
      };
      const originRevision = live && origin.liveEpoch && origin.liveVersion !== null
        ? "rev1:live:" + origin.liveEpoch + ":" + origin.liveVersion
        : (origin.baseVersion || "");
      return {
        ok: true,
        path: doc.referencePath || doc.absPath,
        displayPath: doc.displayPath || doc.absPath,
        sessionId: sessionId || doc.sessionId || null,
        ranges: sel.ranges,
        text: sel.text,
        docLength: sel.docLength,
        lineStart: sel.lineStart,
        lineEnd: sel.lineEnd,
        capturedAt: sel.capturedAt,
        nonce: sel.nonce,
        docDigest: contentDocDigest,
        origin: origin,
        originRevision: originRevision,
      };
    }

    function mp208SelectionBody(snapshot) {
      return {
        protocol: 1,
        path: snapshot.path,
        docToken: snapshot.origin.docToken,
        baseVersion: snapshot.origin.baseVersion,
        live: snapshot.origin.liveEpoch
          ? { epoch: snapshot.origin.liveEpoch, version: snapshot.origin.liveVersion, savedVersion: snapshot.origin.savedVersion }
          : null,
        originRevision: snapshot.originRevision,
        origin: snapshot.origin,
        docLength: snapshot.docLength,
        lineStart: snapshot.lineStart,
        lineEnd: snapshot.lineEnd,
        capturedAt: snapshot.capturedAt,
        ranges: snapshot.ranges.map((r) => ({
          from: r.from, to: r.to, text: r.text,
          ...(typeof r.before === "string" ? { before: r.before } : {}),
          ...(typeof r.after === "string" ? { after: r.after } : {}),
        })),
      };
    }

    /**
     * Prepare payload for the isolated edit host route: the same selection
     * snapshot as captureSelection, plus the target Session, intent, and the
     * explicit-reference decision. The host captures the selection itself and
     * returns the nonce/rpcId/selectionId used by the isolated pre-step path.
     */
    function mp208EditPrepareBody(snapshot, sessionId, intent, explicitReference) {
      return Object.assign(mp208SelectionBody(snapshot), {
        protocol: 2,
        sessionId: sessionId,
        displayPath: snapshot.displayPath || snapshot.path,
        intent: intent,
        explicitReference: explicitReference === true,
      });
    }

    async function mp208CaptureHostSelection(snapshot) {
      const body = Object.assign(mp208SelectionBody(snapshot), { sessionId: snapshot.sessionId });
      try {
        const result = await api("documents.captureSelection", body);
        if (!result || result.ok !== true) {
          return { ok: false, reason: String((result && result.error && (result.error.code || result.error.message)) || "capture-rejected") };
        }
        const value = result.value || result;
        // The host ID is the only accepted identity. Never fall back to the
        // temporary client-side id: the model tool validates only host state.
        if (typeof value.selectionId !== "string" || !value.selectionId) {
          return { ok: false, reason: "capture-missing-id" };
        }
        return { ok: true, selectionId: value.selectionId, value: value, readSelection: value.readSelection === true };
      } catch (error) {
        return { ok: false, reason: String(error && error.message ? error.message : error) };
      }
    }

    async function mp208Sha256Hex(text) {
      try {
        const norm = String(text).replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "");
        if (typeof crypto === "undefined" || !crypto.subtle || typeof TextEncoder !== "function") return null;
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(norm));
        return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
      } catch (error) {
        return null;
      }
    }

    function mp208OpenIntentDialog(options) {
      const opts = options || {};
      if (!document || !document.body) return Promise.resolve(null);
      const existing = document.querySelector("[data-mp208-intent]");
      if (existing) {
        existing.querySelector("[data-mp208-edit-resume]")?.click();
        return Promise.resolve({ alreadyOpen: true });
      }
      const previous = document.activeElement;
      return new Promise((resolve) => {
        let done = false;
        let submitting = false;
        const control = { stop: null, stopped: false };
        const overlay = document.createElement("div");
        overlay.setAttribute("data-mp208-intent", "1");
        overlay.style.cssText = "position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;font:13px/1.5 system-ui,-apple-system,'Segoe UI','Microsoft YaHei',sans-serif";
        const card = document.createElement("div");
        card.setAttribute("role", "dialog");
        card.setAttribute("aria-modal", "true");
        card.setAttribute("aria-labelledby", "mp208-edit-title");
        card.style.cssText = "width:min(360px,calc(100vw - 32px));box-sizing:border-box;max-height:80vh;overflow:auto;border-radius:12px;padding:16px;";
        styleReferenceDialog(overlay);
        const title = document.createElement("div");
        title.id = "mp208-edit-title";
        title.textContent = "修改此处";
        title.style.cssText = "font-weight:650;font-size:15px;margin-bottom:6px";
        const meta = document.createElement("div");
        meta.textContent = String(opts.path || "").split(/[\\/]/).pop() + " · 第 " + opts.lineStart + (opts.lineEnd !== opts.lineStart ? "–" + opts.lineEnd : "") + " 行";
        meta.className = "mp-reference-secondary";
        meta.style.cssText = "font-size:12px;margin-bottom:8px;overflow-wrap:anywhere";
        const input = document.createElement("textarea");
        input.placeholder = "想怎么修改？";
        input.maxLength = MP208_MAX_EDIT_INTENT;
        input.setAttribute("aria-label", "说明要怎么改");
        input.style.cssText = "width:100%;height:60px;min-height:44px;box-sizing:border-box;resize:vertical;padding:8px;border-radius:8px;font:inherit";
        const errorLine = document.createElement("div");
        errorLine.setAttribute("role", "alert");
        errorLine.style.cssText = "font-size:12px;line-height:1.5;margin-top:8px;min-height:0;display:none";
        const actions = document.createElement("div");
        actions.style.cssText = "display:flex;justify-content:flex-end;gap:8px;margin-top:12px";
        let destinationSelect;
        function showDestinations(details) {
          if (destinationSelect) destinationSelect.remove();
          control.destinationChoice = null;
          const select = destinationSelect = document.createElement("select");
          select.setAttribute("aria-label", "目标章节");
          select.style.cssText = "width:100%;margin-top:8px;padding:7px;border:1px solid currentColor;border-radius:6px;color:inherit;background:var(--mp-inset,Canvas);color-scheme:inherit";
          select.add(new Option("请选择目标章节", ""));
          for (const choice of details.choices) select.add(new Option(choice.label, choice.id));
          select.addEventListener("change", () => {
            control.destinationChoice = select.value ? {id: select.value, revision: details.revision} : null;
            setError(select.value ? "" : "请选择要补写的章节。");
            setBusy(false);
          });
          card.insertBefore(select, errorLine);
          if (!collapsed) select.focus();
        }
        const cancel = document.createElement("button");
        cancel.type = "button"; cancel.textContent = "取消";
        cancel.setAttribute("data-mp208-edit-cancel", "1");
        const submit = document.createElement("button");
        submit.type = "button"; submit.textContent = opts.direct ? "直接应用" : "生成建议";
        submit.setAttribute("data-mp208-edit-submit", "1");
        submit.setAttribute("aria-label", opts.direct ? "直接应用" : "生成建议");
        submit.title = "Enter 提交，Shift+Enter 换行";
        submit.disabled = true;
        submit.setAttribute("data-mp-dialog-primary", "");
        let collapsed = false;
        let attempted = false;
        const resume = document.createElement("button");
        resume.type = "button";
        resume.hidden = true;
        resume.setAttribute("data-mp208-edit-resume", "");
        resume.setAttribute("aria-live", "polite");
        resume.style.cssText = "position:fixed;right:16px;bottom:16px;pointer-events:auto";
        const hide = document.createElement("button");
        hide.type = "button";
        hide.textContent = "收起";
        hide.style.cssText = "float:right";
        hide.addEventListener("click", () => collapse(true));
        function syncResume() {
          resume.textContent = submitting ? "修改中…" : errorLine.textContent ? "修改待处理" : "继续修改";
          resume.title = meta.textContent;
        }
        function collapse(focusButton) {
          if (collapsed || done) return;
          collapsed = true;
          card.hidden = true;
          resume.hidden = false;
          overlay.style.pointerEvents = "none";
          overlay.style.backgroundColor = "transparent";
          syncResume();
          if (focusButton) resume.focus({preventScroll:true});
        }
        resume.addEventListener("click", () => {
          if (done) return;
          collapsed = false;
          card.hidden = false;
          resume.hidden = true;
          overlay.style.pointerEvents = "";
          overlay.style.backgroundColor = "";
          (submitting ? hide : input).focus({preventScroll:true});
        });
        function setError(message) {
          errorLine.textContent = message || "";
          errorLine.style.display = message ? "block" : "none";
          syncResume();
        }
        function setBusy(busy) {
          submitting = busy === true;
          syncResume();
          input.disabled = submitting;
          // The edit now runs as an isolated model call, so the dialog stays
          // open while it works and "停止" is a real cancellation channel.
          cancel.disabled = false;
          cancel.textContent = submitting ? "停止" : "取消";
          if (destinationSelect) destinationSelect.disabled = submitting;
          submit.disabled = submitting || input.value.trim().length === 0 || (!!destinationSelect && !control.destinationChoice);
          submit.textContent = submitting ? "生成中…" : opts.direct ? "直接应用" : "生成建议";
          submit.setAttribute("aria-busy", submitting ? "true" : "false");
        }
        function cleanup(result) {
          if (done) return;
          const restoreFocus = overlay.contains(document.activeElement);
          done = true;
          try { window.removeEventListener("keydown", onKey, true); } catch (e) { /* ignore */ }
          try { overlay.remove(); } catch (e) { /* ignore */ }
          try { if (restoreFocus && previous?.isConnected && typeof previous.focus === "function") previous.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
          resolve(result);
        }
        function onKey(event) {
          if (event.key === "Escape" && !event.isComposing && !collapsed) { event.preventDefault(); event.stopPropagation(); collapse(true); }
        }
        input.addEventListener("keydown", (event) => {
          if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey ||
              event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat && !submit.disabled) submit.click();
        });
        input.addEventListener("input", () => {
          if (destinationSelect) { destinationSelect.remove(); destinationSelect = null; control.destinationChoice = null; }
          const ok = input.value.trim().length > 0;
          submit.disabled = submitting || !ok;
          if (errorLine.style.display !== "none") setError("");
        });
        cancel.addEventListener("click", () => {
          if (!submitting) { cleanup(attempted ? { dismissed: true } : null); return; }
          if (control.stopped) return;
          control.stopped = true;
          try { if (typeof control.stop === "function") control.stop(); } catch (e) { /* 停止失败仍等待结果 */ }
          cancel.textContent = "正在停止…";
          cancel.disabled = true;
        });
        submit.addEventListener("click", () => {
          const value = input.value.trim();
          if (!value || submitting) return;
          setError("");
          control.stopped = false;
          control.stop = null;
          attempted = true;
          setBusy(true);
          collapse(true);
          Promise.resolve()
            .then(() => (typeof opts.onSubmit === "function" ? opts.onSubmit(value, control) : { ok: true }))
            .then((result) => {
              if (done) return;
              control.stopped = false;
              control.stop = null;
              if (result && result.ok === true) {
                cleanup({ ok: true, intent: value, result: result });
                return;
              }
              if (result?.destinations) showDestinations(result.destinations);
              setBusy(false);
              setError((result && result.message) || "提交失败；指令已保留，可重试。");
            })
            .catch((error) => {
              if (done) return;
              control.stopped = false;
              control.stop = null;
              setBusy(false);
              setError("提交失败：" + String(error && error.message ? error.message : error) + "；指令已保留，可重试。");
            });
        });
        overlay.addEventListener("mousedown", (event) => { if (event.target === overlay) collapse(true); });
        card.appendChild(hide); card.appendChild(title); card.appendChild(meta);
        card.appendChild(input);
        card.appendChild(errorLine); card.appendChild(actions);
        actions.appendChild(cancel); actions.appendChild(submit);
        overlay.appendChild(card);
        overlay.appendChild(resume);
        document.body.appendChild(overlay);
        window.addEventListener("keydown", onKey, true);
        try { input.focus(); } catch (e) { /* ignore */ }
      });
    }


    function mp208OpenQuoteChoiceDialog(options) {
      const opts = options || {};
      const cost = opts.cost || { chars: 0, bytes: 0, kib: 0, tokens: 0, tokenMethod: "" };
      if (!document || !document.body) return Promise.resolve(false);
      const previous = document.activeElement;
      return new Promise((resolve) => {
        let done = false;
        const overlay = document.createElement("div");
        overlay.setAttribute("data-mp208-quote-choice", "1");
        overlay.style.cssText = "position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;font:13px/1.5 system-ui,-apple-system,'Segoe UI','Microsoft YaHei',sans-serif";
        const card = document.createElement("div");
        card.setAttribute("role", "dialog");
        card.setAttribute("aria-modal", "true");
        card.setAttribute("aria-labelledby", "mp208-quote-title");
        card.style.cssText = "width:min(480px,88vw);max-height:80vh;overflow:auto;border-radius:12px;padding:16px;";
        styleReferenceDialog(overlay);
        const title = document.createElement("div");
        title.id = "mp208-quote-title";
        title.textContent = "这段引用较长";
        title.style.cssText = "font-weight:650;font-size:15px;margin-bottom:6px";
        const info = document.createElement("div");
        info.textContent = opts.path ? (opts.path + " · 第 " + opts.lineStart + (opts.lineEnd !== opts.lineStart ? "–" + opts.lineEnd : "") + " 行") : "";
        info.className = "mp-reference-secondary";
        info.style.cssText = "font-size:12px;margin-bottom:8px;overflow-wrap:anywhere";
        const costLine = document.createElement("div");
        costLine.textContent = "实际载荷：" + cost.chars + " 字符 / " + cost.kib + " KiB，约 " + cost.tokens + " tokens（" + cost.tokenMethod + "）";
        costLine.style.cssText = "margin-bottom:8px;font-size:12.5px";
        const note = document.createElement("div");
        note.textContent = "普通引用没有按需读取通道，不会截断，也不会授予写权限。可以引用全文，或取消后缩小范围再试。";
        note.className = "mp-reference-secondary";
        note.style.cssText = "font-size:12px;margin-bottom:12px;line-height:1.55";
        const actions = document.createElement("div");
        actions.style.cssText = "display:flex;justify-content:flex-end;gap:8px";
        const cancel = document.createElement("button");
        cancel.type = "button"; cancel.textContent = "取消，缩小范围";
        const full = document.createElement("button");
        full.type = "button"; full.textContent = "引用全文";
        full.setAttribute("data-mp-dialog-primary", "");
        function cleanup(value) {
          if (done) return;
          done = true;
          try { window.removeEventListener("keydown", onKey, true); } catch (e) { /* ignore */ }
          try { overlay.remove(); } catch (e) { /* ignore */ }
          try { if (previous && typeof previous.focus === "function") previous.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
          resolve(value);
        }
        function onKey(event) {
          if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cleanup(false); }
        }
        cancel.addEventListener("click", () => cleanup(false));
        full.addEventListener("click", () => cleanup(true));
        overlay.addEventListener("mousedown", (event) => { if (event.target === overlay) cleanup(false); });
        card.appendChild(title); card.appendChild(info); card.appendChild(costLine); card.appendChild(note);
        card.appendChild(actions); actions.appendChild(cancel); actions.appendChild(full);
        overlay.appendChild(card); document.body.appendChild(overlay);
        window.addEventListener("keydown", onKey, true);
        try { full.focus(); } catch (e) { /* ignore */ }
      });
    }

    const MP208_BUSY_ENTER_DEFAULT = "queue";

    function mp208NormalizeBusyEnter(value) {
      return value === "steer" ? "steer" : MP208_BUSY_ENTER_DEFAULT;
    }

    /**
     * Mirror of the host composer's busy-Enter policy:
     *   - idle: queue a normal next-turn prompt;
     *   - running: use the user's `ui-conversation` `busyEnter` preference
     *     ("queue" by default, "steer" only when the user selected it and the
     *     session can steer).
     * The plan never cancels another task and never retries a failed send.
     * DSH Stop uses `agent.cancel({ kind: "user" }, { keepInbox: true })`, so a
     * request accepted while busy belongs to the host inbox; sending it again
     * here would replay the same question. A turn stopped between planning and
     * the prompt call is no longer running, so this plan falls back to queue
     * and cannot steer into the cancelled turn.
     */
    function mp208DeliveryPlan(input) {
      const value = input && typeof input === "object" ? input : {};
      const running = value.running === true;
      const preferred = mp208NormalizeBusyEnter(value.preferred);
      const steeringAvailable = value.steeringAvailable !== false;
      const explicit = value.mode === "steer" || value.mode === "queue" ? value.mode : null;
      const mode = explicit || (running && steeringAvailable ? preferred : MP208_BUSY_ENTER_DEFAULT);
      return {
        mode: mode,
        running: running,
        preferred: preferred,
        cancel: false,
        retry: false,
      };
    }

    /**
     * Actual host shape (dsh-client-ui-conversation):
     *   ctx.configForms.get('ui-conversation').getSnapshot().value.busyEnter
     * is the accepted `ui-conversation.busyEnter`, exactly what
     * ComposerSubmissionPolicy adopts. A missing or unmounted form falls back
     * to the host default ("queue"); this code never fabricates a settings
     * object and never writes the preference.
     */
    function mp208HostBusyEnter() {
      try {
        const forms = hostConfigForms
          || (docsCtx && typeof docsCtx.get === "function" ? docsCtx.get("configForms") : null);
        const form = forms && typeof forms.get === "function" ? forms.get("ui-conversation") : null;
        const snapshot = form && typeof form.getSnapshot === "function" ? form.getSnapshot() : null;
        const section = snapshot && snapshot.value;
        return mp208NormalizeBusyEnter(section && section.busyEnter);
      } catch (e) {
        return MP208_BUSY_ENTER_DEFAULT;
      }
    }

    /**
     * Actual host shape (dsh-client-ui-session):
     *   uiSession.sessionStatus.getSnapshot() is a Map<sessionId,
     *   { running, pendingInteraction, completionUnread }>.
     * dsh-client-ui-conversation also derives its `steeringAvailable` as
     * `subagent === null || subagent.address.mode === 'continuable'`; this
     * plugin only targets a normal visible Session, where that is true. If
     * the status is absent, queue is the safe host default.
     */
    function mp208SessionRunning(sessionId) {
      try {
        const ui = hostUiSession
          || (docsCtx && typeof docsCtx.get === "function" ? docsCtx.get("uiSession") : null);
        const status = ui && ui.sessionStatus && typeof ui.sessionStatus.getSnapshot === "function"
          ? ui.sessionStatus.getSnapshot() : null;
        if (status && typeof status.get === "function" && sessionId) {
          const entry = status.get(sessionId);
          if (entry && typeof entry.running === "boolean") return entry.running;
        }
      } catch (e) { /* fall through to the list projection */ }
      try {
        const sessions = SessionsBridge.getSessions ? SessionsBridge.getSessions() : null;
        const list = sessions && sessions.list && typeof sessions.list.getSnapshot === "function"
          ? sessions.list.getSnapshot() : null;
        const row = list && list.byId && sessionId ? list.byId[sessionId] : null;
        return !!(row && row.running === true);
      } catch (e) {
        return false;
      }
    }

    function mp208DeliveryFor(sessionId) {
      const plan = mp208DeliveryPlan({
        running: mp208SessionRunning(sessionId),
        preferred: mp208HostBusyEnter(),
      });
      try {
        window.__MP208_LAST_DELIVERY = {
          at: Date.now(), sessionId: sessionId,
          running: plan.running, preferred: plan.preferred, mode: plan.mode,
        };
      } catch (e) { /* diagnostics only */ }
      return plan;
    }

    /**
     * 直接让宿主会话发一条消息（照抄 dsh-worktable 的 sendHostSession）：
     * 浮层里的编辑器拿不到右侧栏 tab 才有的 inputActions，所以不能用 composer 那条路；
     * worktable 的做法是走 sessions 服务——临时持有 → 等 ready → session.prompt(…, mode)。
     * mode 来自 mp208DeliveryPlan：忙时尊重宿主 ui-conversation 的 busyEnter，
     * 空闲时一律 queue；绝不 cancel，也绝不换第二条通路重发。
     * 只选一条通路，拒绝/超时只报失败（第一条可能已经到宿主了）。
     */
    async function sendViaHostSession(sessionId, text, options, requestId, stillCurrent) {
      const content = typeof text === "string" ? text : "";
      if (!content) return { ok: false, reason: "empty-text" };
      const plan = mp208DeliveryPlan(options);
      const sessions = SessionsBridge.getSessions ? SessionsBridge.getSessions() : null;
      if (!sessions) return { ok: false, reason: "no-sessions-service", mode: plan.mode, running: plan.running };
      const check = (result) => {
        if (result && (result.kind === "error" || result.ok === false)) {
          const err = result.error || {};
          throw new Error(result.text || err.message || err.code || "session rejected");
        }
      };
      const send = async (session) => {
        if (stillCurrent && !stillCurrent()) throw new Error("文档或对话已切换");
        if (session && typeof session.prompt === "function") {
          // The fourth argument is the durable prompt identity. DSH 0.2.2+
          // records it as source.rpcId, which is how the host's pre-step
          // listener recognizes (and consumes) exactly this submission. Older
          // hosts ignore it; the text marker in the payload still identifies it.
          check(await session.prompt([{ type: "text", text: content }], plan.mode, undefined, requestId));
          return true;
        }
        let conv = null;
        try {
          const scoped = typeof sessions.scope === "function" ? sessions.scope(sessionId) : null;
          conv = scoped && typeof scoped.get === "function" ? scoped.get("conversation") : null;
        } catch (e) { conv = null; }
        if (!requestId && conv && typeof conv.send === "function") {
          check(await conv.send(content));
          return true;
        }
        return false;
      };
      try {
        if (typeof sessions.using === "function") {
          let sent = false;
          await sessions.using(sessionId, { source: "dshMarkdownTypora" }, async (ref) => {
            const binding = await (ref && ref.ready);
            sent = await send(binding && binding.session);
          });
          return sent
            ? { ok: true, method: "session", mode: plan.mode, running: plan.running }
            : { ok: false, reason: "no-send-path", mode: plan.mode, running: plan.running };
        }
        let face = null;
        for (let i = 0; i < 10 && !face; i += 1) {
          try { const b = sessions.binding(sessionId); face = b && b.session; } catch (e) { face = null; }
          if (!face) await new Promise((resolve) => setTimeout(resolve, 200));
        }
        const sent = await send(face);
        return sent
          ? { ok: true, method: "session", mode: plan.mode, running: plan.running }
          : { ok: false, reason: "no-send-path", mode: plan.mode, running: plan.running };
      } catch (error) {
        return {
          ok: false,
          reason: String(error && error.message ? error.message : error),
          mode: plan.mode, running: plan.running,
        };
      }
    }

    /* ── 浮层编辑器的兜底通道：宿主输入框（composer）──
     * 背景：右侧栏 tab 的 body 能拿到 props.inputActions，浮层（文档工作台）拿不到，
     * 所以工具栏“插入对话/发给 AI”在浮层里必须另走一条真能到达输入框的路：
     *   ① 直接把文本写到宿主的 Lexical 输入框（派发原生 paste，交给宿主自己处理草稿）；
     *   ② 发送 = 先试回车，再退到点宿主的发送按钮。
     * 只动“把用户想发的内容送进输入框”这一步，不改宿主其它状态。
     */
    function composerEl() {
      try {
        return document.querySelector("[data-composer-input][data-lexical-editor]")
          || document.querySelector("[data-composer-input]")
          || null;
      } catch (e) { return null; }
    }

    async function writeIntoComposer(text) {
      const el = composerEl();
      if (!el) return false;
      const before = String(el.innerText || el.textContent || "");
      const content = typeof text === "string" ? text : "";
      if (!content) return false;
      try { el.focus(); } catch (e) { /* 聚焦失败也继续试 paste */ }
      try {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        if (sel) { sel.removeAllRanges(); sel.addRange(range); }
      } catch (e) { /* 光标定位失败就让宿主决定插入点 */ }
      try {
        const dt = new DataTransfer();
        dt.setData("text/plain", content);
        const ev = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
        el.dispatchEvent(ev);
      } catch (e) {
        // ClipboardEvent 构造器不可用时的最后手段（execCommand 已废弃但仍广泛可用）
        try { document.execCommand("insertText", false, content); } catch (e2) { return false; }
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      const after = String(el.innerText || el.textContent || "");
      return composerEl() === el && after !== before && after.replace(/\s+/g, " ").includes(content.trim().replace(/\s+/g, " "));
    }

    function composerText() {
      const el = composerEl();
      if (!el) return "";
      try { return String(el.innerText || el.textContent || "").trim(); } catch (e) { return ""; }
    }

    async function submitComposer() {
      const el = composerEl();
      if (!el || !composerText()) return false;
      try {
        const card = el.closest("[data-composer-card]");
        const buttons = card ? Array.from(card.querySelectorAll("button")) : [];
        const send = buttons.find((b) => {
          const label = String(b.getAttribute("aria-label") || b.title || "");
          return /^(发送消息|Send message)$/i.test(label) && !b.disabled && b.offsetParent !== null;
        });
        if (send) { send.click(); return true; }
      } catch (e) { /* 忽略 */ }
      return false;
    }

    /* ── 手柄极限最短宽度（外壳层接管）─────────────────────────────────
     * 先查清了宿主能给的接口（不是猜的）：
     *   · layout store：setSidebar → clampWidth(px, 264, 420)；setRightbar → clampWidth(px, 300, viewport*0.7)
     *   · LayoutController 公开方法只有 selectPanel / toggleSidebar / openRightbar / closeRightbar
     *   · ui-layout 包里 264 / 300 / 0.45 / 0.7 全是模块常量，没有设置项、没有服务、没有 CSS 变量
     *   · 手柄本体是 .pI_x6G_handle（cursor:col-resize，宽 8px，挂在 frame 上）
     * 结论：**宿主的钳位下限无法通过任何官方接口改**。所以这两条手柄的拖动改由外壳层接管：
     *   · 捕获阶段拦下 pointerdown/move/up（stopPropagation），宿主就拿不到这次拖动、也就不会立刻弹回；
     *   · 自己写 frame 的 grid-template-columns 和两条手柄的 left；
     *   · 用 MutationObserver 盯 frame 的 style，宿主重渲染后把我们的值补回去；
     *   · 侧栏折叠/展开（data-sidebar-collapsed 变化）时放弃接管，交还宿主。
     * 只在拖动时生效，不改宿主状态机、不改内核。
     */
    var HANDLE_FLOOR_SIDEBAR = 180;
    var HANDLE_FLOOR_RIGHTBAR = 200;
    var HANDLE_CEIL_SIDEBAR = 420;
    var handleFloorInstalled = false;
    var handleGeneration = 0;
    var nativeHandleLeft = new Map();
    var handleLifecycleStop = null;
    var handleState = { dragging: false, side: null, startX: 0, startW: 0, sb: 0, rb: 0, frame: null, mo: null, hostGrid: "", lastWritten: "", sbMax: 0, rbMax: 0, sbUser: false, rbUser: false, parentMo: null, parentMoTarget: null, committing: false };
    /** 上次拖动保存的左右侧栏位置（宿主每次重排都会写回自己的列宽，重开会话后要补回去）。 */
    function readSavedHandles() {
      try {
        var raw = window.localStorage.getItem("dsh.markpilot.handles.v1");
        if (!raw) return null;
        var parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object") return null;
        var sb = Number(parsed.sb), rb = Number(parsed.rb);
        var out = { sb: 0, rb: 0 };
        if (isFinite(sb) && sb >= HANDLE_FLOOR_SIDEBAR && sb <= HANDLE_CEIL_SIDEBAR) out.sb = Math.round(sb);
        if (isFinite(rb) && rb >= HANDLE_FLOOR_RIGHTBAR && rb <= Math.round(window.innerWidth * 0.7)) out.rb = Math.round(rb);
        return (out.sb > 0 || out.rb > 0) ? out : null;
      } catch (e) { return null; }
    }

    /** 会话切换/重排后把用户拖过的宽度重新钉回去。 */
    function reapplySavedHandles() {
      if (!handleFloorInstalled) return;
      var saved = readSavedHandles();
      if (!saved) return;
      if (saved.sb > 0 && handleState.sbUser !== true) { handleState.sb = saved.sb; handleState.sbUser = true; }
      if (saved.rb > 0 && handleState.rbUser !== true) { handleState.rb = saved.rb; handleState.rbUser = true; }
      try { paintHandles(); } catch (e) { /* 忽略 */ }
    }

    /**
     * 取 frame 上那两根真正的手柄。
     * 不能用裸的 `[class*="_handle"]` —— 页面里任何 class 含 _handle 的元素都会被捞进来，
     * 我们随后会把 list[0]/list[last] 的 left 挪走（等于乱动别人的元素），测量也被污染。
     * 判定：父元素的 class 含 _frame，且该元素至少有 8px 宽、cursor 是 col-resize。
     */
    function handleEls() {
      try {
        // AppFrame owns its handles directly. Its other descendants include the
        // entire conversation, which can be thousands of nodes long.
        var frame = handleState.frame;
        if (frame?.isConnected && typeof frame.className === "string" && frame.className.includes("_frame")) {
          var handles = Array.from(frame.children).filter(el =>
            typeof el.className === "string" && el.className.includes("_handle"));
          if (handles.length) return handles;
        }
        var all = document.querySelectorAll('[class*="_handle"]');
        var out = [];
        for (var i = 0; i < all.length; i += 1) {
          var el = all[i];
          var parent = el.parentElement;
          if (!parent) continue;
          var pcls = typeof parent.className === "string" ? parent.className : "";
          if (pcls.indexOf("_frame") < 0) continue;
          out.push(el);
        }
        if (out.length) return out;
        // 兜底：只接受**看起来真是宿主手柄**的节点。裸 `_handle` 选择器会把
        // 第三方装饰元素也捞进来，随后 handleFrame() 会把它的父节点当成
        // AppFrame，pin 被写到错误节点、真正的空列却一直留着。
        var fallback = [];
        for (var j = 0; j < all.length; j += 1) {
          var cand = all[j];
          try {
            var side = cand.getAttribute ? cand.getAttribute("data-side") : null;
            if (side !== "sidebar" && side !== "rightbar") continue;
            var r = cand.getBoundingClientRect ? cand.getBoundingClientRect() : null;
            if (!r || !(r.width > 0) || r.width > 20) continue;
            if (getComputedStyle(cand).cursor !== "col-resize") continue;
            fallback.push(cand);
          } catch (e2) { /* 单个候选不可用就跳过 */ }
        }
        return fallback;
      } catch (e) { return []; }
    }

    function handleFrame(fallback) {
      if (fallback && fallback.isConnected) return fallback;
      var list = handleEls();
      return list.length ? list[0].parentElement : null;
    }

    /**
     * 选"要还原/重钉"的 frame。
     * 宿主折叠左侧栏时会卸载 sidebar DragHandle；此时只看手柄就找不到
     * 仍然带着 data-mp-grid 的 frame，旧 pin 会留在屏幕上变成一条空列。
     * 顺序：本次 pin 记住的节点 → 页面上唯一仍在 pin 态的 frame → 手柄父节点。
     */
    function pickFrameForRelease(cached, pinned, fromHandle) {
      if (cached && cached.isConnected) return cached;
      if (pinned) return pinned;
      return fromHandle || null;
    }

    function locateFrame() {
      var cached = handleState.frame;
      // 热路径：正常拖拽/apply 每帧都会进来，缓存的 frame 还连着就直接返回，
      // 不做全局 querySelector，也不摸手柄。
      if (cached && cached.isConnected) return cached;
      var pinned = null;
      try { pinned = document.querySelector('[' + MP_GRID_ATTR + ']'); } catch (e) { /* 忽略 */ }
      if (pinned) return pinned;
      return pickFrameForRelease(cached, null, handleFrame(cached));
    }

    /** 按类名找 frame 的三列（frame 里还有 overlay/bottom 等兄弟，不能靠 children[0]/[last] 猜）。 */
    function frameCol(kind) {
      var frame = handleFrame(handleState.frame);
      if (!frame || typeof frame.querySelector !== "function") return null;
      try { return frame.querySelector('[class*="_' + kind + 'Col"]'); } catch (e) { return null; }
    }

    /**
     * 左栏变窄后内容不要被裁掉，而是整体等比缩小：
     * zoom = 实际宽度 / 280（宿主的设计基准宽），内容按 280 逻辑像素排版、再缩到目标宽度。
     * 只在我们把手柄拖到 264 以下（宿主本来不允许的区间）时启用；
     * 回到正常区间或折叠时立即清掉，不留副作用。
     */
    var sidebarFit = null;
    function restoreSidebarFit() {
      if (!sidebarFit) return;
      var saved = sidebarFit;
      sidebarFit = null;
      Object.keys(saved.styles).forEach(function (name) {
        var before = saved.styles[name];
        // Only restore values still owned by this fit pass.
        if (saved.el.style.getPropertyValue(name) === saved.written[name]) {
          if (before.value) saved.el.style.setProperty(name, before.value, before.priority);
          else saved.el.style.removeProperty(name);
        }
      });
      saved.el.removeAttribute("data-mp-sidebar-fit");
    }
    function measureSidebarFit() {
      if (handleState.sbUser !== true) return null;
      // 已经在缩放同一元素：base 是首帧量到的逻辑宽，直接复用。
      // 每帧再 getComputedStyle 会强制布局，而拖拽帧真正变化的只有目标宽。
      if (sidebarFit && sidebarFit.el && sidebarFit.el.isConnected) {
        return { content: sidebarFit.el, base: sidebarFit.base };
      }
      var col = frameCol("sidebar");
      var content = col && col.firstElementChild;
      var depth = 0;
      while (content && content.children && content.children.length === 1 && depth++ < 12 && getComputedStyle(content).display === "contents") content = content.firstElementChild;
      if (!content || !content.style) return null;
      var base = sidebarFit && sidebarFit.el === content ? sidebarFit.base : Math.max(280, parseFloat(getComputedStyle(content).width) || content.offsetWidth || 280);
      return { content: content, base: base };
    }
    function fitSidebarContent(measurement) {
      var measured = arguments.length ? measurement : measureSidebarFit();
      var content = measured && measured.content;
      var sb = Number(handleState.sb);
      if (!content || !content.style || handleState.sbUser !== true || !(sb >= 100)) { restoreSidebarFit(); return; }
      if (sidebarFit && sidebarFit.el !== content) restoreSidebarFit();
      var base = measured.base;
      if (sb === base) { restoreSidebarFit(); return; }
      if (!sidebarFit) {
        var styles = {};
        ["zoom", "width", "height"].forEach(function (name) { styles[name] = { value: content.style.getPropertyValue(name), priority: content.style.getPropertyPriority(name) }; });
        sidebarFit = { el: content, base: base, styles: styles, written: {} };
      }
      var ratio = Math.min(1, sb / base);
      // Percentage heights already resolve against the physical track under
      // CSS zoom. Multiplying 100% by 1/ratio pushes the footer off screen.
      var next = { zoom: String(ratio), width: Math.max(base, sb) + "px", height: "100%" };
      Object.keys(next).forEach(function (name) {
        if (content.style.getPropertyValue(name) !== next[name]) content.style.setProperty(name, next[name]);
        sidebarFit.written[name] = content.style.getPropertyValue(name);
      });
      markOwned(content, "data-mp-sidebar-fit");
    }

    /**
     * 右栏同理：宿主的设计基准宽是 300，拖到 300 以下时内容会溢出/压到对话上，
     * 所以按 rb/300 等比缩小内容（和左栏同一套做法）。
     */
    var rightbarFit = null;
    function releaseRightbarFits(col) {
      var saved = rightbarFit;
      if (!saved || (col && col !== saved.el && saved.el.isConnected !== false)) return;
      rightbarFit = null;
      if (saved.el.isConnected === false || !saved.el.style) return;
      for (var name of Object.keys(saved.styles)) {
        var old = saved.styles[name];
        if (saved.el.style.getPropertyValue(name) !== saved.written[name]
            || saved.el.style.getPropertyPriority(name) !== "") continue;
        if (old.value) saved.el.style.setProperty(name, old.value, old.priority);
        else saved.el.style.removeProperty(name);
      }
      saved.el.removeAttribute("data-mp-rightbar-fit");
    }
    function fitRightbarContent() {
      var col = frameCol("rightbar");
      if (rightbarFit && rightbarFit.el !== col) releaseRightbarFits();
      var rb = Number(handleState.rb);
      if (col && col.style && rb >= 80) {
        // The stable column owns the fit. A newly mounted session panel gets
        // the same CSS immediately, without another observer or DOM mutation.
        var names = ["--mp-rightbar-fit-width", "--mp-rightbar-fit-zoom"];
        if (!rightbarFit) {
          rightbarFit = { el: col, styles: {}, written: {} };
          for (var name of names) rightbarFit.styles[name] = { value: col.style.getPropertyValue(name), priority: col.style.getPropertyPriority(name) };
        }
        var logicalWidth = Math.max(300, rb);
        var next = { "--mp-rightbar-fit-width": logicalWidth + "px", "--mp-rightbar-fit-zoom": String(rb / logicalWidth) };
        for (var name of names) {
          setOwnedStyle(col, name, next[name]); rightbarFit.written[name] = next[name];
        }
        markOwned(col, "data-mp-rightbar-fit");
      }
      // At zero track keep the previous width for the native closing transform.
      // Fullscreen does not match the push-only CSS, even before this runs.
      if (col && col.querySelector && col.querySelector('[data-sidebar-right-panel]')) return;
      // Legacy host without a panel marker: retain the previous fallback.
      var col = frameCol("rightbar");
      // 注意：右栏手柄本身渲染在这一列**内部**，所以 zoom 不能加在列上（会把手柄一起缩），
      // 只能加在列的第一个内容子元素上。
      var content = col && col.firstElementChild ? col.firstElementChild : null;
      if (!content || !content.style) return;
      var rb = handleState.rb;
      if (!(rb >= 80) || rb >= 300) {
        try { if (content.style.zoom) content.style.zoom = ""; } catch (e) { /* 忽略 */ }
        try { if (content.hasAttribute("data-mp-zoom")) content.removeAttribute("data-mp-zoom"); } catch (e) { /* 忽略 */ }
        return;
      }
      var ratio = Math.max(0.55, Math.min(1, rb / 300));
      try { setOwnedStyle(content, "zoom", String(Math.round(ratio * 1000) / 1000)); } catch (e) { /* 忽略 */ }
      try { markOwned(content, "data-mp-zoom"); } catch (e) { /* 忽略 */ }
    }

    /** 按标记清掉所有残留 zoom（不依赖 firstElementChild 是谁）。 */
    function clearColZoom(col) {
      releaseRightbarFits(col);
      if (sidebarFit && (!col || col === sidebarFit.el || (col.contains && col.contains(sidebarFit.el)))) restoreSidebarFit();
      if (!col) return;
      try { if (col.style) col.style.zoom = ""; } catch (e) { /* 忽略 */ }
      try { col.removeAttribute("data-mp-zoom"); } catch (e) { /* 忽略 */ }
      try {
        var nodes = col.querySelectorAll ? col.querySelectorAll("[data-mp-zoom]") : [];
        for (var i = 0; i < nodes.length; i += 1) {
          try { nodes[i].style.zoom = ""; } catch (e2) { /* 忽略 */ }
          try { nodes[i].removeAttribute("data-mp-zoom"); } catch (e3) { /* 忽略 */ }
        }
      } catch (e4) { /* 忽略 */ }
    }

    /* 中间那道：对话列边界。宿主没有给可拖手柄（挤压是我自己写的 margin），
     * 所以在编辑区右沿画一根 10px 的拖条，拖动直接改对话宽度（下限 LAYOUT_MIN_CHAT=220）。 */
    function watchChatResizeReading(onStop) {
      const scroll = document.querySelector('[data-mp-layout="on"] [data-content-phase="active"] [data-conversation-scroll]');
      if (!scroll || typeof ResizeObserver !== "function") return null;
      const flow = scroll.querySelector("[data-chat-flow]");
      const followingTail = () => !!flow?.closest("[data-chat-following-tail]");
      if (!flow || followingTail() || scroll.scrollHeight <= scroll.clientHeight) return null;
      const box = scroll.getBoundingClientRect();
      const seat = scroll.querySelector("[data-composer-seat]");
      const bottom = Math.min(box.bottom, seat?.getBoundingClientRect().top ?? box.bottom, window.innerHeight);
      const top = Math.max(0, box.top);
      if (bottom <= top) return null;
      let point = null;
      for (const fraction of [.45, .36, .55]) {
        const x = box.left + box.width * .5, y = top + (bottom - top) * fraction;
        const hit = document.elementFromPoint(x, y);
        const row = hit?.closest("[data-chat-anchor-key]");
        if (!row || !flow.contains(row)) continue;
        const caret = document.caretRangeFromPoint?.(x, y);
        const node = caret?.startContainer;
        if (node?.nodeType === 3 && node.length && row.contains(node)) {
          const offset = Math.min(caret.startOffset, node.length - 1);
          caret.setStart(node, offset);
          caret.setEnd(node, offset + 1);
          const glyph = caret.getBoundingClientRect();
          if (glyph.height && glyph.top >= top && glyph.top < bottom) {
            point = { node, rect: () => caret.getBoundingClientRect() };
            break;
          }
        }
        point = { node: row, rect: () => row.getBoundingClientRect() };
        break;
      }
      if (!point) return null;
      const offsetY = point.rect().top - box.top;
      let width = scroll.clientWidth;
      const listeners = new AbortController();
      const observer = new ResizeObserver(adjust);
      function stop() {
        if (listeners.signal.aborted) return;
        observer.disconnect();
        listeners.abort();
        onStop();
      }
      function adjust() {
        if (listeners.signal.aborted) return;
        if (!flow.contains(point.node) || !scroll.isConnected || followingTail()) { stop(); return; }
        const nextWidth = scroll.clientWidth;
        if (!nextWidth || width === nextWidth) return;
        width = nextWidth;
        const viewport = scroll.getBoundingClientRect(), glyph = point.rect();
        const scale = scroll.offsetHeight && viewport.height / scroll.offsetHeight;
        if (glyph.height && scale > 0) {
          const delta = (glyph.top - viewport.top - offsetY) / scale;
          if (Math.abs(delta) >= 1) scroll.scrollTop += delta;
        }
      }
      const opts = {capture:true, passive:true, signal:listeners.signal};
      scroll.ownerDocument.addEventListener("wheel", stop, opts);
      scroll.addEventListener("touchstart", stop, opts);
      scroll.ownerDocument.addEventListener("keydown", stop, opts);
      observer.observe(scroll);
      return { stop, finish() { requestAnimationFrame(() => { adjust(); stop(); }); } };
    }
    var dragReading = null;
    var chatHandleState = { el: null, dragging: false, startX: 0, startW: 0, onLeft: false };
    var handleMoveFrame = null;
    var handlePaintPending = false;

    // Raw pointer events may outnumber display frames. Commit the latest
    // geometry once, and always drain the final position before persisting.
    function flushHandleMove(commitGeo) {
      if (handleMoveFrame !== null) {
        try { cancelAnimationFrame(handleMoveFrame); } catch (e) { /* no RAF */ }
        handleMoveFrame = null;
      }
      if (!handleFloorInstalled) { handlePaintPending = false; return; }
      if (handlePaintPending) {
        handlePaintPending = false;
        // paintHandles() 里的 scheduleLayout() 看到这个标记就不再排下一帧：
        // 下面紧接着的 layoutReapply() 会用同一帧的最新几何 apply 一次。
        handleState.committing = true;
        try { paintHandles(); } finally { handleState.committing = false; }
      }
      // Some host adapters forward commitGeo, some call engine.flush() with no
      // argument. Stash a strictly one-shot immediate copy for the latter; an
      // explicit apply(commitGeo) clears it and a later no-arg apply validates
      // identity/rect before use.
      if (commitGeo && handleState.engine && typeof handleState.engine.setCommitGeo === "function") {
        handleState.engine.setCommitGeo(commitGeo, true);
      }
      if (typeof layoutReapply === "function") layoutReapply(commitGeo);
      else if (handleState.engine) handleState.engine.apply(commitGeo);
      if (handleState.engine && typeof handleState.engine.releaseHeaderDirty === "function") handleState.engine.releaseHeaderDirty();
    }

    function queueHandleMove(paint) {
      handlePaintPending = handlePaintPending || paint === true;
      // ResizeObserver may have queued first. The drag commit owns that frame
      // and flushes the same engine after applying its latest grid widths.
      if (handleState.engine && handleState.engine.cancelPendingApply) handleState.engine.cancelPendingApply();
      if (handleMoveFrame !== null) return;
      if (typeof requestAnimationFrame !== "function") { flushHandleMove(); return; }
      var generation = handleGeneration;
      handleMoveFrame = requestAnimationFrame(function () {
        handleMoveFrame = null;
        if (handleGeneration === generation) flushHandleMove();
      });
    }

    function scheduleLayout() {
      // 拖拽 commit 同一帧会同步 apply；这里再排一帧只会重复读布局。
      if (handleState.committing) return;
      if (typeof layoutReapply !== "function") return;
      if (layoutReapply.schedule) layoutReapply.schedule();
      else layoutReapply();
    }

    function setOwnedStyle(el, name, value) {
      if (el && el.style && el.style.getPropertyValue(name) !== value) el.style.setProperty(name, value);
    }

    // Lease only the native handle offset we actually replace. React may
    // publish a new offset while pinned; that becomes the restore baseline.
    function setNativeHandleLeft(el, value) {
      if (!el || !el.style) return;
      for (var stale of nativeHandleLeft.keys()) if (stale.isConnected === false) nativeHandleLeft.delete(stale);
      var style = el.style;
      var current = style.getPropertyValue("left");
      var priority = style.getPropertyPriority ? style.getPropertyPriority("left") : "";
      var lease = nativeHandleLeft.get(el);
      if (!lease) {
        lease = { value: current, priority: priority, written: current, writtenPriority: priority };
        nativeHandleLeft.set(el, lease);
      } else if (current !== lease.written || priority !== lease.writtenPriority) {
        lease.value = current; lease.priority = priority;
      }
      if (current !== value || priority !== "") style.setProperty("left", value);
      lease.written = value; lease.writtenPriority = "";
    }

    function restoreNativeHandleLeft() {
      for (var pair of nativeHandleLeft) {
        var el = pair[0], lease = pair[1], style = el && el.style;
        if (!style || el.isConnected === false) continue;
        var priority = style.getPropertyPriority ? style.getPropertyPriority("left") : "";
        if (style.getPropertyValue("left") !== lease.written || priority !== lease.writtenPriority) continue;
        if (lease.value) style.setProperty("left", lease.value, lease.priority);
        else style.removeProperty("left");
      }
      nativeHandleLeft.clear();
    }

    function markOwned(el, name) {
      if (el && el.getAttribute(name) !== "") el.setAttribute(name, "");
    }

    function captureHandlePointer(el, pointerId) {
      handleState.captureTarget = el;
      handleState.captureId = pointerId;
      // lostpointercapture 在目标元素上可能不冒泡到 document；直接挂在
      // 捕获目标上，确保捕获被外部释放/目标卸载时一定收到终止信号。
      try { if (el && el.addEventListener) el.addEventListener("lostpointercapture", onHandleAbort); } catch (e0) { /* 忽略 */ }
      try { if (el && el.setPointerCapture) el.setPointerCapture(pointerId); } catch (e) { /* 忽略 */ }
    }

    function releaseHandlePointer() {
      var el = handleState.captureTarget;
      var pointerId = handleState.captureId;
      handleState.captureTarget = null;
      handleState.captureId = null;
      // 先摘目标监听再显式释放：正常收尾不应再触发一次 abort 收尾。
      try { if (el && el.removeEventListener) el.removeEventListener("lostpointercapture", onHandleAbort); } catch (e0) { /* 忽略 */ }
      try { if (el && el.releasePointerCapture) el.releasePointerCapture(pointerId); } catch (e) { /* 忽略 */ }
    }

    function ensureChatHandle() {
      if (!handleFloorInstalled) return null;
      if (chatHandleState.el && chatHandleState.el.isConnected) return chatHandleState.el;
      if (typeof document === "undefined" || !document.body) return null;
      try {
        // A retired factory must not leave duplicate fixed hit targets behind.
        var stale = document.querySelectorAll('[id="mp-chat-handle"]');
        for (var si = 0; si < stale.length; si += 1) stale[si].remove();
        var el = document.createElement("div");
        el.id = "mp-chat-handle";
        el.setAttribute("aria-hidden", "true");
        // 只占边界右侧 8px。滚动条在各列右缘（边界左侧），旧版 22px 居中
        // 热区把编辑区滚动条整条盖住，拖页变成拖宽。
        el.style.cssText = "position:fixed;width:" + HANDLE_HOT_WIDTH + "px;margin-left:0;cursor:col-resize;"
          + "z-index:2147483647;display:none;background:transparent;touch-action:none";
        document.body.appendChild(el);
        chatHandleState.el = el;
        return el;
      } catch (e) { return null; }
    }

    /**
     * 左右边界的**浮层热区**（父文档层）。
     * 为什么必须有：docs 模式下编辑器的 iframe 正好盖住左侧边界线，
     * 在 iframe 上按下的 pointerdown 只会派发给 iframe 文档，父页面的
     * document 监听根本收不到 —— 表现就是"左侧手柄拖不动"（实测）。
     * 所以像中间那根一样，自己画一根浮在最上层（z-index 最高）的热区。
     */
    var frameEdge = { left: null, right: null };

    function ensureEdgeHandle(id) {
      if (!handleFloorInstalled) return null;
      if (typeof document === "undefined" || !document.body) return null;
      var el = document.getElementById(id);
      if (el && el.__mpHandleOwner === handleState) return el;
      if (el) { try { el.remove(); } catch (e) { return null; } }
      try {
        el = document.createElement("div");
        el.id = id;
        el.__mpHandleOwner = handleState;
        el.setAttribute("aria-hidden", "true");
        // 与中间那道同一规则：8px 全落在边界右侧，边界左侧留给列滚动条。
        el.style.cssText = "position:fixed;width:" + HANDLE_HOT_WIDTH + "px;margin-left:0;cursor:col-resize;"
          + "z-index:2147483600;display:none;background:transparent;touch-action:none";
        document.body.appendChild(el);
        frameEdge[id === "mp-edge-left" ? "left" : "right"] = el;
        return el;
      } catch (e) { return null; }
    }

    /** 摆位（visible=false 时隐藏）。 */
    function positionEdgeHandles(leftX, rightX, top, height, visible) {
      var L = ensureEdgeHandle("mp-edge-left");
      var R = ensureEdgeHandle("mp-edge-right");
      // 折叠的那一侧没有可拖的边界：留着透明热区会变成"假手柄"
      // （光标还是 col-resize，拖了却没反应）。收起时一并隐藏。
      var f = locateFrame();
      var leftCollapsed = !!(f && stateOn(f, "data-sidebar-collapsed"));
      var rightCollapsed = !!(f && stateOn(f, "data-rightbar-collapsed"));
      if (L) {
        setOwnedStyle(L, "display", visible && !leftCollapsed ? "block" : "none");
        if (visible && !leftCollapsed) { setOwnedStyle(L, "left", Math.round(leftX) + "px"); setOwnedStyle(L, "top", Math.round(top) + "px"); setOwnedStyle(L, "height", Math.round(height) + "px"); }
      }
      if (R) {
        setOwnedStyle(R, "display", visible && rightX > 0 && !rightCollapsed ? "block" : "none");
        if (visible && rightX > 0 && !rightCollapsed) { setOwnedStyle(R, "left", Math.round(rightX) + "px"); setOwnedStyle(R, "top", Math.round(top) + "px"); setOwnedStyle(R, "height", Math.round(height) + "px"); }
      }
    }

    /** 浮层热区的按下：直接喂给现有 document 级的 move/up 逻辑。 */
    function bindEdgeHandles() {
      var styles = [["mp-edge-left", "sidebar"], ["mp-edge-right", "rightbar"]];
      for (var i = 0; i < styles.length; i += 1) {
        (function (id, side) {
          var el = ensureEdgeHandle(id);
          if (!el || el.__mpBound) return;
          el.__mpBound = true;
          el.addEventListener("pointerdown", function (e) {
            if (!handleFloorInstalled || e.button !== 0) return;
            try { e.preventDefault(); e.stopPropagation(); } catch (e0) { /* 忽略 */ }
            var now = null;
            try { now = readHandleWidths(); } catch (e1) { now = null; }
            if (!now) return;
            // 只拦"被拖的那一侧"折叠
            if (side === "sidebar" && stateOn(now.frame, "data-sidebar-collapsed")) return;
            if (side === "rightbar" && stateOn(now.frame, "data-rightbar-collapsed")) return;
            handleState.frame = now.frame;
            handleState.side = side;
            handleState.startX = e.clientX;
            handleState.startW = side === "rightbar" ? now.rb : now.sb;
            handleState.sb = now.sb;
            handleState.rb = now.rb;
            if (side === "rightbar") handleState.rbUser = true; else handleState.sbUser = true;
            handleState.dragging = true;
            captureHandlePointer(el, e.pointerId);
            traceHandle("edge-down", { side: side, x: e.clientX, sb: now.sb, rb: now.rb, vw: now.vw });
          });
        })(styles[i][0], styles[i][1]);
      }
    }

    function positionChatHandle(x, top, height, visible) {
      var el = ensureChatHandle();
      if (!el) return;
      setOwnedStyle(el, "display", visible ? "block" : "none");
      if (!visible) return;
      setOwnedStyle(el, "left", Math.round(x) + "px");
      setOwnedStyle(el, "top", Math.round(top) + "px");
      setOwnedStyle(el, "height", Math.round(height) + "px");
      // Replaying captured coordinates next frame can overwrite a newer apply.
    }

    /**
     * 侧栏/右栏是否处于宿主折叠态。
     * 注意：属性**存在**不等于折叠 —— 宿主可能写成 data-sidebar-collapsed="false"，
     * 或者干脆常驻这个属性只改值。用「属性存在」判定会把正常态误判成折叠，
     * 于是 onHandleDown 一律早退、手柄彻底拖不动（用户实测：点一下之后就不能拖了）。
     */
    function attrOn(frame, name) {
      if (!frame || !frame.getAttribute) return false;
      var v = frame.getAttribute(name);
      if (v === null) return false;
      var s = String(v).trim().toLowerCase();
      return !(s === "" || s === "false" || s === "0" || s === "off" || s === "null");
    }

    /**
     * 折叠态可能挂在 frame 自己或它最近的祖先上（宿主版本/外壳不同）。
     * 只看 frame 会把"祖先已折叠"读成展开，于是重新钉回旧宽度；
     * 只看祖先又可能被无关外壳属性误伤，所以逐层向上但限深。
     */
    function stateOn(frame, name) {
      var el = frame;
      for (var depth = 0; el && depth < 4; depth += 1, el = el.parentElement) {
        if (attrOn(el, name)) return true;
      }
      return false;
    }

    function frameCollapsed(frame) {
      return !!(frame && (stateOn(frame, "data-sidebar-collapsed") || stateOn(frame, "data-rightbar-collapsed")));
    }

    /* ═══════════════════════════════════════════════════════════════════════
     * P1：pin 写路径（方案 A）
     *   不再改写宿主的 inline grid-template-columns（那是 React 的），改成
     *   「注入样式表 + CSS 变量 + data-mp-grid 属性」：
     *     · 折叠/隐藏/禁用 = 摘属性，宿主的 inline 从来没被改过 → 不需要"还原成什么"
     *     · !important 压过 React 的内联 style（inline 永不产生 !important）
     *     · transition:none 避免拖拽时被宿主的网格过渡平滑成橡皮筋
     *     · pin 期隐藏宿主自己的 frame 手柄（它按旧 store 摆位，会变成"假手柄"）
     * ═══════════════════════════════════════════════════════════════════════ */
    var USE_NEW_LAYOUT = true;                       // 总闸：任何异常可整体回退
    var MP_GRID_ATTR = "data-mp-grid";
    var MP_GRID_STYLE_ID = "dsh-markdown-editor-typora-grid-style";
    /*
     * 注意两件事（第五轮审查 B1/#4）：
     * 1) **绝不能**在这里把宿主手柄 display:none —— 我们的命中判定仍靠量它的矩形，
     *    display:none 会让矩形变 0，第一次拖完手柄就永久"哑"掉。
     *    pin 期间手柄位置由 paintHandles 按模型重摆，不是"假手柄"。
     * 2) 属性选择器写两遍把特异性抬到 (0,2,0)，这样即使宿主也有同名的
     *    author-!important 规则（如全屏态），我们也不会因为"源顺序"而静默输。
     */
    // These values are consumed on the frame itself; do not propagate every
    // drag update into descendants. Defaults match the grid var() fallbacks.
    var MP_GRID_CSS = ""
      + "@property --mp-sidebar{syntax:\"<length>\";inherits:false;initial-value:264px;}"
      + "@property --mp-rightbar{syntax:\"<length>\";inherits:false;initial-value:0px;}"
      + "@property --mp-center-min{syntax:\"<length>\";inherits:false;initial-value:400px;}"
      + "[" + MP_GRID_ATTR + "][" + MP_GRID_ATTR + "]{"
      + "grid-template-columns:var(--mp-sidebar,264px) minmax(var(--mp-center-min,400px),1fr) var(--mp-rightbar,0px)!important;"
      + "transition:none!important;}"
      // 右栏卡片被窗口右边缘切掉（实测：右栏列起点比视口右界多出 ~209 CSS）。
      // 根因是列的 min-width:auto 不肯收缩，把后面的列整体推出视口。
      + "[" + MP_GRID_ATTR + "] [data-mp-rightbar-fit] [data-sidebar-right-panel=\"push\"]{width:var(--mp-rightbar-fit-width)!important;zoom:var(--mp-rightbar-fit-zoom)!important;--dsh-sidebar-width:var(--mp-rightbar-fit-width)!important;}"
      + "[" + MP_GRID_ATTR + "] > [class*=\"Col\"]{min-width:0!important;}"
      + "[" + MP_GRID_ATTR + "] > [class*=\"Col\"] > *{min-width:0!important;}"
      // 原生 .handle 是 8px、靠 margin-left:-4px 骑在边界上。引脚期把手柄
      // 整体挪到边界右侧：左半边的边界左侧是列滚动条，不能被手柄盖住。
      + "[" + MP_GRID_ATTR + "] > [class*=\"_handle\"]{margin-left:0!important;}";

    /** 注入 pin 样式表（幂等；doc 缺 head 时挂到 documentElement）。 */
    function ensureGridStyle(doc) {
      try {
        var d = doc || (typeof document !== "undefined" ? document : null);
        if (!d) return null;
        var found = d.getElementById ? d.getElementById(MP_GRID_STYLE_ID) : null;
        if (found) {
          if (String(found.tagName || "").toLowerCase() !== "style") return null;
          // Upgrade a previous factory's stylesheet once after hot reload.
          if (found.textContent !== MP_GRID_CSS) found.textContent = MP_GRID_CSS;
          return found;
        }
        if (!d.createElement) return null;
        var style = d.createElement("style");
        style.id = MP_GRID_STYLE_ID;
        style.textContent = MP_GRID_CSS;
        (d.head || d.documentElement).appendChild(style);
        return style;
      } catch (e) { return null; }
    }

    /** 上钉：**先写变量、后挂属性**（否则会有一帧 264 的假宽度）。 */
    function pinGrid(frame, sb, rb, centerMin) {
      if (!frame || !frame.style || !frame.setAttribute) return false;
      try { ensureGridStyle(document); } catch (e0) { /* 忽略 */ }
      try {
        setOwnedStyle(frame, "--mp-sidebar", Math.round(pureClamp(sb, 0, 9999)) + "px");
        setOwnedStyle(frame, "--mp-rightbar", Math.round(pureClamp(rb, 0, 9999)) + "px");
        if (isFinite(centerMin)) setOwnedStyle(frame, "--mp-center-min", Math.round(centerMin) + "px");
        markOwned(frame, MP_GRID_ATTR);
        return true;
      } catch (e) { return false; }
    }

    /** 下钉：**先摘属性、后清变量**（同上，避免一帧假宽度）。 */
    function unpinGrid(frame) {
      if (!frame) return;
      try { if (frame.removeAttribute) frame.removeAttribute(MP_GRID_ATTR); } catch (e0) { /* 忽略 */ }
      try {
        if (frame.style) {
          frame.style.removeProperty("--mp-sidebar");
          frame.style.removeProperty("--mp-rightbar");
          frame.style.removeProperty("--mp-center-min");
        }
      } catch (e) { /* 忽略 */ }
    }

    /** 当前是否处于 pin 态。 */
    function isPinned(frame) {
      try { return !!(frame && frame.getAttribute && frame.getAttribute(MP_GRID_ATTR) !== null); } catch (e) { return false; }
    }

    /**
     * 诊断追踪（只在页面 URL 带 ?mpdiag=1 时生效，生产零开销）。
     * 每次手柄按下/抬起时把缓冲区发给宿主，落到 %TEMP%\mp-diag.json —— 用来回答
     * "为什么这一刻手柄拖不动"这类只能在真机上定位的问题。
     */
    var traceBuf = [];
    function traceHandle(kind, data) {
      // 临时诊断已下线：保留空壳，避免改动所有调用点（零副作用）。
      return;
    }

    /**
     * P1 主路径：按模型把 pin 应用到 frame。
     * 数据来源全部走 P0 纯函数（parseHostGrid / clampModel），这里只做 DOM 写。
     */
    function applyPinnedModel(frame) {
      if (!frame) return { ok: false, reason: "no-frame" };
      var hostStr = "";
      try { hostStr = String(frame.style.gridTemplateColumns || ""); } catch (e0) { /* 忽略 */ }
      var host = parseHostGrid(hostStr);
      // 冷启动时宿主可能还没把 inline grid 写成三轨形态（React 尚未 commit / 只有两轨），
      // 这里若直接放弃，拖拽就会"完全没反应"（用户实测：必须先开一次 Markdown 才能拖）。
      // 兜底：解析失败时改用**手柄位置**量当前边界，照样能 pin。
      var fallbackW = null;
      if (!host.ok) {
        try { fallbackW = readHandleWidths(); } catch (eF) { fallbackW = null; }
        if (!fallbackW) { unpinGrid(frame); return { ok: false, reason: "host-grid-" + (host.reason || "unknown") }; }
      }
      // F3：视口太窄时绝不 pin —— 三列下限之和会超过视口，中列被压成 0，
      // 表现是"整页只剩右栏"。这类情况下让宿主自己排，我们完全放手。
      var vwGuard = Math.max(0, Math.round(Number(typeof window !== "undefined" ? window.innerWidth : 0) || 0));
      if (vwGuard > 0 && vwGuard < 1024) {
        unpinGrid(frame);
        try { frame.removeAttribute("data-mp-pinned"); } catch (eG) { /* 忽略 */ }
        traceHandle("pin-fail", { why: "viewport-narrow", vw: vwGuard });
        return { ok: false, reason: "viewport-narrow" };
      }
      var sbTrack = host.ok ? host.sbTrack : Math.max(0, fallbackW.sb);
      var rbTrack = host.ok ? host.rbTrack : Math.max(0, fallbackW.rb);

      var sidebarCollapsed = stateOn(frame, "data-sidebar-collapsed") || (host.ok && host.collapsedSidebar);
      var rightbarCollapsed = stateOn(frame, "data-rightbar-collapsed") || (host.ok && !host.rightbarOpen);
      var cfg = {};
      try { cfg = readSettings(window.localStorage) || {}; } catch (e1) { cfg = {}; }
      var vw = Math.max(0, Math.round(Number(typeof window !== "undefined" ? window.innerWidth : 0) || 0));

      // 宽度上限 = **宿主自己的面板宽**。
      // 宿主的面板是固定宽的（264 或用户设定的值），我们把网格轨道调得比它宽，
      // 面板不会跟着变宽 → 列右边空出一条大缝（用户实测）。
      // 所以：往窄拖是我们的功能（配 zoom 缩放内容），往宽拖没意义 —— 封死在宿主值。
      var sbCeil = HANDLE_CEIL_SIDEBAR;
      var rbCeil = (host.ok && rbTrack > 0) ? Math.min(RIGHTBAR_MAX, Math.round(rbTrack)) : RIGHTBAR_MAX;
      if (handleState.sb > sbCeil) handleState.sb = sbCeil;
      if (handleState.rb > rbCeil) handleState.rb = rbCeil;

      var input = {
        viewport: { w: vw, h: 0 },
        sidebar: {
          w: handleState.sb > 0 ? handleState.sb : sbTrack,
          min: isFinite(cfg.sidebarMin) ? Math.round(cfg.sidebarMin) : HANDLE_FLOOR_SIDEBAR,
          max: sbCeil,
          collapsed: sidebarCollapsed,
          userW: handleState.sbUser === true ? handleState.sb : null,
        },
        rightbar: {
          w: handleState.rbUser !== true && (docsModeOn === true || !!overlayDoc)
            ? cfg.rightbarWidth : (handleState.rb > 0 ? handleState.rb : rbTrack),
          min: isFinite(cfg.rightbarMin) ? Math.round(cfg.rightbarMin) : HANDLE_FLOOR_RIGHTBAR,
          max: rbCeil,
          collapsed: rightbarCollapsed,
          userW: handleState.rbUser === true ? handleState.rb : null,
        },
        chat: { w: isFinite(cfg.chatWidth) ? Math.round(cfg.chatWidth) : 420, min: LAYOUT_MIN_CHAT, max: 900, side: cfg.mode === "right" ? "right" : "left" },
        docs: { open: true, listW: 268 },
        phase: handleState.dragging ? "dragging" : "idle",
      };
      var res = clampModel(input, {
        viewportW: vw,
        sidebarMax: sbCeil,
        rightbarMax: rbCeil,
        collapsedSidebarW: sbTrack,
        editorMin: 240,
      });
      // 硬门：仍然放不下就不 pin（宁可让宿主自己排，也不横向溢出）
      if (!res.pinnable) { unpinGrid(frame); traceHandle("pin-fail", { why: "not-pinnable", sb: res.model.sidebar.w, rb: res.model.rightbar.w, reasons: res.reasons.join(",") }); return { ok: false, reason: "not-pinnable", model: res.model, reasons: res.reasons }; }

      var wasPinned = isPinned(frame);
      var beforeSb = parseFloat(frame.style.getPropertyValue("--mp-sidebar"));
      var beforeRb = parseFloat(frame.style.getPropertyValue("--mp-rightbar"));
      pinGrid(frame, res.model.sidebar.w, res.model.rightbar.w, PURE_DEFAULT_CENTER_MIN);
      handleState.frame = frame;
      // 把生效值回写进 handleState，后续拖动从当前值继续。
      // 折叠列只改 DOM 的生效值，**不覆盖用户宽度** —— 否则收起再展开时
      // 只能拿到宿主的 264/280，用户拖过的宽度就丢了。
      if (!res.model.sidebar.collapsed) handleState.sb = res.model.sidebar.w;
      if (!res.model.rightbar.collapsed) handleState.rb = res.model.rightbar.w;
      // 首次 pin 成功时记住"这是宿主实测的边界"，供后续冷启动兜底。
      if (handleState.sbMax <= 0 && sbTrack > 0) handleState.sbMax = sbTrack;
      if (handleState.rbMax <= 0 && rbTrack > 0) handleState.rbMax = rbTrack;
      try { markOwned(frame, "data-mp-pinned"); } catch (e2) { /* 旧标记：兼容现有读取方 */ }
      // 列宽真的变了 → 告调用方"舞台几何需要重算"
      var pinnedChanged = !wasPinned || (res.model.sidebar.w !== beforeSb) || (res.model.rightbar.w !== beforeRb);
      return { ok: true, model: res.model, reasons: res.reasons, host: host, pinnedChanged: pinnedChanged };
    }

    /**
     * 把 frame 的列宽交还宿主。
     * 注意：**不能删** grid-template-columns —— 那是宿主用 React 内联样式写的，
     * 删掉后 React 不会立刻补回，网格退化成单列堆叠，整页错位（用户实测"点一下崩了"）。
     * 正确做法是写回接管前记下的宿主原值；没有原值时给一个三列兜底。
     */
    function restoreHostGrid(frame) {
      if (!frame || !frame.style) return;
      // P1：新写路径下我们从不改 inline，所以"还原"就是摘掉 pin 属性/变量。
      if (USE_NEW_LAYOUT) {
        unpinGrid(frame);
        try { frame.removeAttribute("data-mp-pinned"); } catch (eN) { /* 忽略 */ }
        return;
      }
      // P0：只在"我们确实是 inline style 的最后写入者"时才还原。
      // 宿主已经自己重写过（折叠后的窄轨宽）就绝不能碰，否则会把折叠态写回全宽。
      var cur = "";
      try { cur = String(frame.style.gridTemplateColumns || ""); } catch (e) { /* 忽略 */ }
      if (handleState.lastWritten && cur !== handleState.lastWritten) {
        handleState.hostGrid = "";
        handleState.lastWritten = "";
        return;
      }
      var saved = (typeof handleState.hostGrid === "string" && handleState.hostGrid.trim()) || "";
      // 没采样到宿主原值就什么都不写：宁可保持现状，也不用兜底值把布局钉死。
      if (!saved) { handleState.lastWritten = ""; return; }
      try { frame.style.gridTemplateColumns = saved; } catch (e) { /* 忽略 */ }
      // 还原过一次就作废记录：下次接管必须重新采样宿主当前值。
      handleState.hostGrid = "";
      handleState.lastWritten = "";
      // 只在"被清空成空字符串"时补一次三列兜底（React 不会补，会塌成单列）。
      try {
        var restoreGeneration = handleGeneration;
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(function () {
            try {
              if (!handleFloorInstalled || handleGeneration !== restoreGeneration) return;
              if (!frame.isConnected) return;
              if (String(frame.style.gridTemplateColumns || "").trim() === "") {
                frame.style.gridTemplateColumns = saved;
              }
            } catch (e2) { /* 忽略 */ }
          });
        }
      } catch (e3) { /* 忽略 */ }
    }

    function paintHandles() {
      if (!handleFloorInstalled) return;
      var frame = locateFrame();
      if (!frame) return;
      // 记住真正被操作的 AppFrame：宿主折叠时会卸载手柄，releasePinned()
      // 不能再靠 handleEls() 反推（现场两只手柄都可能不存在）。
      handleState.frame = frame;
      // ── P1 新写路径 ──────────────────────────────────────────────────
      if (USE_NEW_LAYOUT) {
        var sidebarMeasurement = measureSidebarFit();
        var out = applyPinnedModel(frame);
        // 新路径成功：摆热区 + 内容缩放，收工。
        if (out.ok && out.model) {
          var vwN = Math.max(0, Math.round(Number(window.innerWidth) || 0));
          var listN = handleEls();
          for (var hi = 0; hi < listN.length; hi += 1) {
            var sideN = listN[hi].getAttribute("data-side");
            // 原生手柄的 margin-left 被 MP_GRID_CSS 归零，left=边界即 8px
            // 全在边界右侧；边界左侧留给列滚动条。
            if (sideN === "sidebar") setNativeHandleLeft(listN[hi], out.model.sidebar.w + "px");
            else if (sideN === "rightbar") setNativeHandleLeft(listN[hi], (vwN - out.model.rightbar.w) + "px");
          }
          fitSidebarContent(sidebarMeasurement);
          fitRightbarContent();
          // pin 改变了中列宽度 → 舞台几何（编辑器位置/宽度）必须跟着重算，
          // 否则编辑器会停在旧几何上、甚至被算成 0 宽而"消失"（用户实测）。
          if (out.pinnedChanged) scheduleLayout();
          return;
        }
        // 失败路径（not-pinnable / 解析失败）：必须先清残留，否则
        //   · 列上还挂着我们的 zoom（宿主自己排版、内容凭空变小）
        //   · data-mp-pinned 还在（语义撒谎）
        try { frame.removeAttribute("data-mp-pinned"); } catch (eX) { /* 忽略 */ }
        try { clearColZoom(frameCol("sidebar")); clearColZoom(frameCol("rightbar")); } catch (eY) { /* 忽略 */ }
        // 宿主窄屏/折叠布局拥有几何；不可再落入旧路径改写其 grid。
        return;
      }
      // ── 旧写路径（总闸关掉、或新路径失败时走这里）──────────────────────
      // 折叠态下不能把列宽写死：否则图标收成一条、右边却留一大块空白。
      if (frameCollapsed(frame)) {
        restoreHostGrid(frame);
        try { frame.removeAttribute("data-mp-pinned"); } catch (e) { /* 忽略 */ }
        return;
      }
      // P0：sb/rb 初值是 0，若在"从未拖过手柄"时就接管，会把
      // "0px minmax(0px,1fr) 0px" 写进去 —— 两侧列直接归零、整页塌掉。
      // 规则：没量到的值先按宿主当前布局补一次；一旦有值就以用户的为准（不会被宿主覆盖）。
      var pinnedFrame = false;
      try { pinnedFrame = frame.getAttribute("data-mp-pinned") === ""; } catch (eP) { pinnedFrame = false; }
      var nowP = null;
      try { nowP = readHandleWidths(); } catch (e5) { nowP = null; }
      if (!(handleState.sb > 0) && nowP && nowP.sb > 0) handleState.sb = nowP.sb;
      if (!(handleState.rb > 0) && nowP && nowP.rb > 0) handleState.rb = nowP.rb;
      if (!(handleState.sb > 0)) return;   // 手柄还没渲染出来，别接管
      // 侧栏/右栏最宽上限：宿主自己的面板宽度。超过它，面板不会跟着变宽，
      // 列右边就会空出一条（用户实测的"缝隙"）。左右同一套规则。
      try {
        if (!(handleState.sbMax > 0)) {
          var sbColM = frameCol("sidebar");
          if (sbColM && !pinnedFrame) {
            var wM = Math.round(sbColM.getBoundingClientRect().width);
            if (wM > 0) handleState.sbMax = wM;
          }
        }
        if (!(handleState.rbMax > 0)) {
          var rbColM = frameCol("rightbar");
          if (rbColM && !pinnedFrame) {
            var wrM = Math.round(rbColM.getBoundingClientRect().width);
            if (wrM > 0) handleState.rbMax = wrM;
          }
        }
      } catch (e6) { /* 忽略 */ }
      var sbCeil = HANDLE_CEIL_SIDEBAR;
      if (handleState.sbMax > 0) sbCeil = Math.min(sbCeil, handleState.sbMax);
      // 兜底夹紧：历史上被污染过的值（比如 452）不能写回 DOM。
      handleState.sb = Math.max(HANDLE_FLOOR_SIDEBAR, Math.min(handleState.sb, sbCeil));
      var list = handleEls();
      var vw = window.innerWidth;
      // 右栏同样按"面板宽度"封顶 + 视口比例上限
      var rbCeil = Math.round(vw * 0.7);
      if (handleState.rbMax > 0) rbCeil = Math.min(rbCeil, handleState.rbMax);
      try {
        if (handleState.rb > 0) {
          handleState.rb = Math.max(HANDLE_FLOOR_RIGHTBAR, Math.min(handleState.rb, rbCeil));
        } else {
          handleState.rb = 0;
        }
      } catch (e4) { /* 忽略 */ }
      // 每次接管前都重新采样宿主自己的列宽 —— 但必须排除"我自己写进去的值"，
      // 否则记下来的是我们的宽度，还原时等于没还原，展开后就填不回来。
      var cur = String(frame.style.gridTemplateColumns || "");
      if (cur && cur !== handleState.lastWritten) handleState.hostGrid = cur;
      var mine = handleState.sb + "px minmax(0px, 1fr) " + handleState.rb + "px";
      handleState.lastWritten = mine;
      frame.style.gridTemplateColumns = mine;
      // 只有两根手柄都在时才摆位置，否则单根会被摆到错误一侧
      if (list.length >= 2) {
        if (list[0]) list[0].style.left = (handleState.sb - 4) + "px";
        list[list.length - 1].style.left = (vw - handleState.rb) + "px";
      }
      frame.setAttribute("data-mp-pinned", "");
      fitSidebarContent();
      fitRightbarContent();
    }

    function readHandleWidths() {
      var frame = handleFrame(handleState.frame);
      if (!frame) return null;
      var vw = window.innerWidth;
      // 采样策略：
      //  · 还没接管（没有 data-mp-pinned）→ 量「列本身」。此刻列宽是宿主自己的值，
      //    用它能拿到真实宽度；而手柄位置在折叠/重排后可能已经不准。
      //  · 已经接管（我们写过列宽、可能还带 zoom）→ 用「手柄位置」反推。
      //    因为列上若挂了 zoom，getBoundingClientRect 会被缩放，量出来是错的。
      var pinned = false;
      try { pinned = frame.getAttribute("data-mp-pinned") === ""; } catch (e0) { pinned = false; }
      var sbMeasured = null;
      var rbMeasured = null;
      if (pinned && !attrOn(frame, "data-animating")) {
        // Pin lives in our CSS variables. The host inline grid intentionally
        // stays unchanged, so reading it here would resurrect the old width
        // and make the visible, narrowed edge impossible to drag back.
        try {
          var pinSb = parseFloat(frame.style.getPropertyValue("--mp-sidebar"));
          var pinRb = parseFloat(frame.style.getPropertyValue("--mp-rightbar"));
          if (isFinite(pinSb)) sbMeasured = Math.round(pinSb);
          if (isFinite(pinRb)) rbMeasured = Math.round(pinRb);
        } catch (eg) { /* 解析失败就走手柄位置 */ }
      } else {
        try {
          var sbCol = frameCol("sidebar");
          if (sbCol) sbMeasured = Math.round(sbCol.getBoundingClientRect().width);
          var rbCol = frameCol("rightbar");
          if (rbCol) rbMeasured = Math.round(rbCol.getBoundingClientRect().width);
        } catch (e) { /* 量不到就退回手柄位置 */ }
      }
      if (sbMeasured !== null && rbMeasured !== null) return { frame: frame, sb: Math.max(0, sbMeasured), rb: Math.max(0, rbMeasured), vw: vw };
      var list = handleEls();
      if (!list.length) return null;
      // 按横坐标排序：宿主 DOM 顺序不一定是从左到右，取错就会把左边界的坐标当成右边界的。
      var rects = [];
      for (var qi = 0; qi < list.length; qi += 1) {
        try { rects.push(list[qi].getBoundingClientRect()); } catch (er) { /* 忽略 */ }
      }
      rects.sort(function (a, b) { return a.left - b.left; });
      var l0 = rects[0] || null;
      var l1 = rects.length > 1 ? rects[rects.length - 1] : null;
      // 未引脚：宿主把 8px 手柄居中在边界上（margin-left:-4px），left+4 才是边界。
      // 引脚期：MP_GRID_CSS 把 margin-left 归零，left 本身就是边界。
      var handleInset = pinned ? 0 : 4;
      var sbFromHandle = l0 ? Math.round(l0.left + handleInset) : 0;
      var rbFromHandle = l1 ? Math.round(vw - (l1.left + handleInset)) : 0;
      // 还没接管时，**边界以手柄位置为准**（手柄就摆在那条缝上），列宽只作兜底。
      // 之前优先用"列宽"，一旦量到别的同名元素（或列还没渲染）就会算出错的边界，
      // 命中判定随之失效 —— 表现就是"刚打开时最左侧手柄拖不动"（用户实测）。
      var sb = sbMeasured !== null ? Math.max(0, sbMeasured) : Math.max(0, sbFromHandle);
      var rb = rbMeasured !== null ? Math.max(0, rbMeasured) : Math.max(0, rbFromHandle);
      // 注意：这里**不钳位**。测量值必须如实返回 ——
      // 折叠窄轨只有 ~48px，若在测量阶段就抬到 180，调用方会把 180 写进 grid，
      // 等于"把折叠的侧栏硬撑开"。钳位只在真正写 DOM 之前做（paintHandles / onHandleMove）。
      return {
        frame: frame,
        sb: sb,
        rb: rb,
        vw: vw,
      };
    }

    function watchPinned() {
      if (!handleFloorInstalled) return;
      // Existing observer already owns recovery; do not run locateFrame()'s
      // querySelectorAll/getComputedStyle on every pointerup.
      if (handleState.mo) return;
      var watchGeneration = handleGeneration;
      var frame = locateFrame();
      if (!frame) return;
      handleState.frame = frame;
      var MO = window.MutationObserver;
      if (!MO) return;
      try {
        handleState.mo = new MO(function () {
          if (!handleFloorInstalled || handleGeneration !== watchGeneration) return;
          if (handleState.dragging) return;
          // frame 被宿主重挂（主区切换等）时会变成僵尸观察器：自己摘掉、重新挂到新 frame 上。
          if (!frame.isConnected) {
            try { handleState.mo.disconnect(); } catch (e1) { /* 忽略 */ }
            handleState.mo = null;
            try { watchPinned(); } catch (e2) { /* 忽略 */ }
            return;
          }
          if (frame.getAttribute("data-mp-pinned") !== "") return;
          // P1：新写路径下我们不再写 inline，旧的"inline 是否等于 want"比较已无意义，
          // 改成"只要不在 pin 态就补钉"（幂等：pin 值没变时写 DOM 也是同值，不再触发回调）。
          if (USE_NEW_LAYOUT) { if (!isPinned(frame)) paintHandles(); return; }
          var want = handleState.sb + "px minmax(0px, 1fr) " + handleState.rb + "px";
          if (frame.style.gridTemplateColumns !== want) paintHandles();
        });
        handleState.mo.observe(frame, { attributes: true, attributeFilter: ["style", "data-sidebar-collapsed", "data-rightbar-collapsed"] });
        // P1：frame 被宿主整块重挂时，pin 属性/变量随旧节点蒸发 —— 盯父节点 childList 重新钉回去。
        try {
          if (frame.parentNode && (!handleState.parentMo || handleState.parentMoTarget !== frame.parentNode)) {
            try { if (handleState.parentMo) handleState.parentMo.disconnect(); } catch (ePD) { /* 忽略 */ }
            handleState.parentMoTarget = frame.parentNode;
            handleState.parentMo = new MO(function () {
              if (!handleFloorInstalled || handleGeneration !== watchGeneration) return;
              try {
                var f = locateFrame();
                if (!f) return;
                if (!isPinned(f)) paintHandles();
              } catch (e3) { /* 忽略 */ }
            });
            handleState.parentMo.observe(frame.parentNode, { childList: true });
          }
        } catch (e4) { /* 忽略 */ }
      } catch (e) { /* 忽略 */ }
    }

    function onHandleDown(e) {
      if (!handleFloorInstalled || e.button !== 0) return;
      // 上一个手势如果没收到 up/lost（Alt+Tab、捕获目标被卸载），先幂等收尾，
      // 否则新指针会被"正在拖拽"永久挡住。收尾只用最后一次已应用的宽度。
      if (handleState.dragging || chatHandleState.dragging) endAllDrag("new-pointer");
      var t = e.target;
      // ① 中间那根：对话列边界（我自己画的）
      if (t && t.id === "mp-chat-handle") {
        chatHandleState.dragging = true;
        dragReading?.stop();
        dragReading = watchChatResizeReading(function () { dragReading = null; });
        chatHandleState.startX = e.clientX;
        var snap = handleState.engine && handleState.engine.snapshot ? handleState.engine.snapshot() : null;
        chatHandleState.startW = (snap && snap.chatW) || 420;
        // 聊天在左（mode=right）时 marginLeft 为空、marginRight 有值；
        // 方向在按下这一刻定下来，后续 resize/apply 不会改变本次拖拽语义。
        chatHandleState.onLeft = !!(snap && !snap.marginLeft && snap.marginRight);
        // mp-chat-handle 的指针捕获：往左拖时指针会越过编辑器 iframe，
        // 不捕获的话后续 pointermove 全进 iframe 文档，父窗口收不到 → 往左拖永远没反应。
        captureHandlePointer(t, e.pointerId);
        try { e.preventDefault(); e.stopPropagation(); } catch (err) { /* 忽略 */ }
        return;
      }
      // ② 左右两条：宿主的 frame 手柄 / 我们贴边界右侧的浮层热区。
      //    命中判定按「边界右侧 8px」而不是类名：边界左侧是各列滚动条，
      //    任何跨到左侧的兜底都会把滚动条滑块的按下吞成拖宽。
      var now0 = readHandleWidths();
      if (!now0) return;
      var vwNow = now0.vw;
      var midX = vwNow / 2;
      // F1：侧栏列在窄列时会挂 zoom，手柄的**可视**位置 ≈ sb × zoom，
      // 而 sb 是逻辑宽度 → 只比 sb 会差出几十像素，永远命中不了（实测"拖窄后拖不回来"）。
      var sbZoom = 1;
      try {
        var sbColZ = frameCol("sidebar");
        if (sbColZ && sbColZ.style && sbColZ.style.zoom) sbZoom = parseFloat(sbColZ.style.zoom) || 1;
      } catch (eZ) { sbZoom = 1; }
      var sbVisual = Math.round(now0.sb * sbZoom);
      var nearLeft = inHandleHotBand(e.clientX, now0.sb)
        || inHandleHotBand(e.clientX, sbVisual);
      var nearRight = now0.rb > 0 && inHandleHotBand(e.clientX, vwNow - now0.rb);
      if (!nearLeft && !nearRight) return;
      // 只拦"被拖的那一侧"折叠：左栏折叠不影响拖右栏，右栏收起也不该让左栏拖不动。
      // 传值是 "false"/"" 之类的都不算折叠（见 attrOn）。
      var wantLeft = nearLeft || (!nearRight && e.clientX < midX);
      if (wantLeft && stateOn(now0.frame, "data-sidebar-collapsed")) return;
      if (!wantLeft && stateOn(now0.frame, "data-rightbar-collapsed")) return;
      var now = now0;
      // 下限每次拖动现读设置（改完立刻生效，不需要重启页面）
      try {
        var cfgS = readSettings(window.localStorage);
        if (cfgS && isFinite(cfgS.sidebarMin)) HANDLE_FLOOR_SIDEBAR = Math.round(cfgS.sidebarMin);
        if (cfgS && isFinite(cfgS.rightbarMin)) HANDLE_FLOOR_RIGHTBAR = Math.round(cfgS.rightbarMin);
      } catch (err) { /* 用默认值 */ }
      var list = handleEls();
      // 优先按位置判断（右侧边界在视口中线右边）；位置也判不出来时才退回类名比较。
      var isRight = nearRight || (!nearLeft && e.clientX > now.vw * 0.5 && now.rb > 0
        && Math.abs(e.clientX - (now.vw - now.rb)) < Math.abs(e.clientX - now.sb));
      handleState.frame = now.frame;
      handleState.side = isRight ? "rightbar" : "sidebar";
      handleState.startX = e.clientX;
      handleState.startW = isRight ? now.rb : now.sb;
      handleState.sb = now.sb;
      handleState.rb = now.rb;
      // 用户主动拖过这一侧 → 之后的重排必须保留他的宽度，不能被宿主值覆盖。
      if (isRight) handleState.rbUser = true; else handleState.sbUser = true;
      handleState.dragging = true;
      // 同理：左右两条手柄也捕获指针，拖出窗口/越过 iframe 时仍能收到 move/up。
      captureHandlePointer(t, e.pointerId);
      try { e.preventDefault(); e.stopPropagation(); } catch (err) { /* 忽略 */ }
    }

    function onHandleMove(e) {
      if (!handleFloorInstalled) return;
      // 只认本次捕获的那个指针；别的指针/合成事件不能改我们的宽度。
      var activeId = handleState.captureId;
      if (activeId !== null && activeId !== undefined && e && typeof e.pointerId === "number" && e.pointerId !== activeId) return;
      // 兜底：按钮已经抬起但没收到 pointerup/lost（捕获目标被宿主换掉等）。
      // 下一次 pointermove 的 buttons===0 就是可信的"手势结束"，不采信坐标。
      if (e && e.type === "pointermove" && (chatHandleState.dragging || handleState.dragging)
          && typeof e.buttons === "number" && e.buttons === 0) {
        endAllDrag("buttons-released");
        return;
      }
      // 中间那根：改对话宽度（下限 220，上限 900）
      if (chatHandleState.dragging) {
        try { e.preventDefault(); e.stopPropagation(); } catch (err) { /* 忽略 */ }
        var dx0 = e.clientX - chatHandleState.startX;
        var v0 = chatWidthFromDrag(chatHandleState.startW, dx0, chatHandleState.onLeft, LAYOUT_MIN_CHAT, 900);
        var eng = handleState.engine;
        if (eng && typeof eng.updateCfg === "function") {
          eng.updateCfg({ chatWidth: v0 });
          queueHandleMove(false);
        }
        return;
      }
      if (!handleState.dragging) return;
      try { e.preventDefault(); e.stopPropagation(); } catch (err) { /* 忽略 */ }
      var dx = e.clientX - handleState.startX;
      if (handleState.side === "rightbar") {
        var maxR = Math.round(window.innerWidth * 0.7);
        handleState.rb = Math.min(maxR, Math.max(HANDLE_FLOOR_RIGHTBAR, Math.round(handleState.startW - dx)));
      } else {
        handleState.sb = Math.min(HANDLE_CEIL_SIDEBAR, Math.max(HANDLE_FLOOR_SIDEBAR, Math.round(handleState.startW + dx)));
      }
      queueHandleMove(true);
    }

    function onHandleUp(e) {
      if (!handleFloorInstalled) return;
      var activeId = handleState.captureId;
      if (activeId !== null && activeId !== undefined && e && typeof e.pointerId === "number" && e.pointerId !== activeId) return;
      var wasChat = chatHandleState.dragging === true;
      var wasSide = handleState.dragging === true;
      if (!wasChat && !wasSide) return;
      // pointercancel 不把取消点当成最后一次移动；pointerup 才采信终点坐标。
      if (e && e.type !== "pointercancel" && isFinite(e.clientX)) onHandleMove(e);
      try { e.preventDefault(); e.stopPropagation(); } catch (err) { /* 忽略 */ }
      // Measure once before the commit writes. The single final apply then uses
      // this exact geometry and never reads layout back after painting the pin.
      var commitGeo = null;
      try {
        if (!wasChat && handleState.engine && typeof handleState.engine.measureCommit === "function") {
          commitGeo = handleState.engine.measureCommit();
        }
      } catch (errM) { commitGeo = null; }
      // Clear the drag state BEFORE the commit so the single final apply takes
      // the fresh final geometry. The old code flushed a cached/derived pass
      // here and then flushed a second fresh pass after clearing; the second
      // pass forced another layout/commit from pointerup. One measured pass is
      // enough and keeps the final width exact.
      chatHandleState.dragging = false;
      handleState.dragging = false;
      releaseHandlePointer();
      try { flushHandleMove(commitGeo); } catch (err0) { /* 忽略 */ }
      try { if (handleState.engine && handleState.engine.suppressResizeEcho) handleState.engine.suppressResizeEcho(); } catch (errE) { /* 忽略 */ }
      if (wasChat) {
        if (e?.type === "pointercancel") dragReading?.stop();
        else dragReading?.finish();
        try {
          var snap = handleState.engine && handleState.engine.snapshot ? handleState.engine.snapshot() : null;
          if (snap && snap.chatW) writeSettings(window.localStorage, { chatWidth: snap.chatW });
        } catch (err) { /* 无存储 */ }
        return;
      }
      traceHandle("up", { sb: handleState.sb, rb: handleState.rb });
      try {
        window.localStorage.setItem("dsh.markpilot.handles.v1", JSON.stringify({ sb: handleState.sb, rb: handleState.rb }));
      } catch (err) { /* 无存储 */ }
      watchPinned();
    }

    /**
     * 拖拽的幂等终止：Alt+Tab 失焦、pointer capture 丢失、捕获目标被宿主卸载、
     * 或新指针按下接管。绝不采信 abort 事件里的坐标（可能是 0）：
     * 只用最后一次已应用的宽度收尾，再强制一次 fresh 几何。
     * 显式 pointerup 已先清 dragging，因此随后的 lostpointercapture 不会重入。
     */
    function endAllDrag(reason) {
      if (!handleFloorInstalled) return false;
      var wasChat = chatHandleState.dragging === true;
      var wasSide = handleState.dragging === true;
      if (!wasChat && !wasSide) return false;
      var commitGeo = null;
      try {
        if (!wasChat && handleState.engine && typeof handleState.engine.measureCommit === "function") {
          commitGeo = handleState.engine.measureCommit();
        }
      } catch (eM) { commitGeo = null; }
      chatHandleState.dragging = false;
      handleState.dragging = false;
      releaseHandlePointer();
      try { flushHandleMove(commitGeo); } catch (e0) { /* 忽略 */ }
      try { if (handleState.engine && handleState.engine.suppressResizeEcho) handleState.engine.suppressResizeEcho(); } catch (eE) { /* 忽略 */ }
      if (wasChat) {
        dragReading?.stop();
        try {
          var snap = handleState.engine && handleState.engine.snapshot ? handleState.engine.snapshot() : null;
          if (snap && snap.chatW) writeSettings(window.localStorage, { chatWidth: snap.chatW });
        } catch (e1) { /* 无存储 */ }
      } else {
        try {
          window.localStorage.setItem("dsh.markpilot.handles.v1", JSON.stringify({ sb: handleState.sb, rb: handleState.rb }));
        } catch (e2) { /* 无存储 */ }
        try { watchPinned(); } catch (e3) { /* 忽略 */ }
      }
      traceHandle("abort", { reason: reason, chat: wasChat, side: wasSide, sb: handleState.sb, rb: handleState.rb });
      return true;
    }

    function onHandleAbort(e) {
      if (!handleFloorInstalled) return;
      var activeId = handleState.captureId;
      if (activeId !== null && activeId !== undefined && e && typeof e.pointerId === "number" && e.pointerId !== activeId) return;
      endAllDrag(e && e.type === "lostpointercapture" ? "lost-capture" : "blur");
    }

    function onWindowBlur() {
      if (handleFloorInstalled) endAllDrag("blur");
    }

    function onVisibilityChange() {
      if (!handleFloorInstalled) return;
      try { if (document.visibilityState === "hidden") endAllDrag("hidden"); } catch (e) { /* 忽略 */ }
    }

    /** 侧栏折叠/展开时把手柄交还宿主：清掉接管标记与观察器。 */
    function releasePinned() {
      var frame = locateFrame();
      if (handleState.mo) { try { handleState.mo.disconnect(); } catch (e) { /* 忽略 */ } handleState.mo = null; }
      if (handleState.parentMo) { try { handleState.parentMo.disconnect(); } catch (e2) { /* 忽略 */ } handleState.parentMo = null; }
      if (frame) {
        try { frame.removeAttribute("data-mp-pinned"); } catch (e) { /* 忽略 */ }
        // 关键：还原宿主自己的列宽（不能删，见 restoreHostGrid 注释）。
        restoreHostGrid(frame);
        // 交还宿主前把内容缩放清掉，否则宿主自己排版后字号会偏小。
        // 按 data-mp-zoom 标记清，宿主换过 firstElementChild 也能清干净。
        try {
          clearColZoom(frameCol("sidebar"));
          clearColZoom(frameCol("rightbar"));
        } catch (e) { /* 忽略 */ }
      }
      restoreNativeHandleLeft();
      handleState.hostGrid = "";
      handleState.lastWritten = "";
    }

    function installHandleFloor() {
      if (handleFloorInstalled) return window.__mpHandleFloorDispose;
      if (typeof window !== "undefined" && window.__mpHandleFloorInstalled) return null;
      if (typeof document === "undefined" || !document.addEventListener) return;
      handleFloorInstalled = true;
      handleGeneration += 1;
      try { window.__mpHandleFloorInstalled = true; } catch (e) { /* 忽略 */ }
      try { window.__mpReapplyHandles = reapplySavedHandles; } catch (eH) { /* 忽略 */ }
      var release = null;
      var disposed = false;
      function disposeHandles() {
        if (disposed) return;
        disposed = true;
        dragReading?.stop();
        dragReading = null;
        handleFloorInstalled = false;
        handleGeneration += 1;
        chatHandleState.dragging = false;
        handleState.dragging = false;
        releaseHandlePointer();
        try { if (handleMoveFrame !== null) cancelAnimationFrame(handleMoveFrame); } catch (e0) { /* 忽略 */ }
        handleMoveFrame = null;
        handlePaintPending = false;
        try { releasePinned(); } catch (e0) { /* 忽略 */ }
        try { if (release) release.disconnect(); } catch (e0) { /* 忽略 */ }
        release = null;
        try { document.removeEventListener("pointerdown", onHandleDown, true); } catch (e0) { /* 忽略 */ }
        try { document.removeEventListener("pointermove", onHandleMove, true); } catch (e0) { /* 忽略 */ }
        try { document.removeEventListener("pointerup", onHandleUp, true); } catch (e0) { /* 忽略 */ }
        try { document.removeEventListener("pointercancel", onHandleUp, true); } catch (e0) { /* 忽略 */ }
        try { window.removeEventListener("lostpointercapture", onHandleAbort, true); } catch (e0) { /* 忽略 */ }
        try { window.removeEventListener("visibilitychange", onVisibilityChange, true); } catch (e0) { /* 忽略 */ }
        try { window.removeEventListener("blur", onWindowBlur); } catch (e0) { /* 忽略 */ }
        var owned = [chatHandleState.el, frameEdge.left, frameEdge.right];
        for (var i = 0; i < owned.length; i += 1) {
          try { if (owned[i]) owned[i].remove(); } catch (e1) { /* 忽略 */ }
        }
        chatHandleState.el = null;
        frameEdge.left = frameEdge.right = null;
        // 旧版伪元素热区不属于本 factory，但继续留着会压住滚动条。
        try { removeStageHandleStyle(document); } catch (eSH) { /* 忽略 */ }
        try {
          if (window.__mpHandleFloorDispose === disposeHandles) {
            // releasePinned() ran above. Only the active factory may remove
            // its unchanged sheet; a late old disposer cannot unregister it.
            var gridStyle = document.getElementById(MP_GRID_STYLE_ID);
            if (gridStyle && String(gridStyle.tagName || "").toLowerCase() === "style"
                && gridStyle.textContent === MP_GRID_CSS) gridStyle.remove();
            delete window.__mpHandleFloorDispose;
            window.__mpHandleFloorInstalled = false;
          }
        } catch (e2) { /* 忽略 */ }
      }
      try { window.__mpHandleFloorDispose = disposeHandles; } catch (e) { /* 忽略 */ }
      // The plugin lifecycle owns this disposer; opening the workbench does
      // not append another ctx.effect registration.
      document.addEventListener("pointerdown", onHandleDown, true);
      document.addEventListener("pointermove", onHandleMove, true);
      document.addEventListener("pointerup", onHandleUp, true);
      // 冷启动/切会话回来：宿主列宽是它自己的值，按上次拖动补回（多次重试等宿主 frame 就绪）。
      try {
        var restoreTimers = [0, 400, 1400];
        for (var rt = 0; rt < restoreTimers.length; rt += 1) {
          setTimeout(function () { try { reapplySavedHandles(); } catch (eR) { /* 忽略 */ } }, restoreTimers[rt]);
        }
      } catch (eS) { /* 忽略 */ }
      document.addEventListener("pointercancel", onHandleUp, true);
      // 终止兜底：Alt+Tab 失焦、pointer capture 丢失、页面隐藏。
      // 这些事件不带可信坐标，收尾只用最后一次已应用的宽度（见 endAllDrag）。
      // 挂在 window 上：document 级监听数量是既有生命周期测试的契约，不额外增加。
      try { window.addEventListener("lostpointercapture", onHandleAbort, true); } catch (eL) { /* 忽略 */ }
      try { window.addEventListener("visibilitychange", onVisibilityChange, true); } catch (eV) { /* 忽略 */ }
      try { window.addEventListener("blur", onWindowBlur); } catch (eB) { /* 忽略 */ }
      // 侧栏折叠/展开、右栏开关：宿主会自己重排，我们放手（否则会和它的动画打架）。
      // 注意：不能只在安装这一刻解析 frame —— 插件可能比宿主布局先跑，
      // 那时 frame 还不存在，观察器就永远装不上。改成挂在 document 上、回调里现找。
      try {
        var MO = window.MutationObserver;
        if (MO) {
          release = new MO(function (records) {
            if (disposed) return;
            var f = locateFrame();
            if (!f) return;
            // 只看"本次真正变化的那个属性"：右栏关闭时 data-rightbar-collapsed
            // 会常驻，用 frameCollapsed() 一刀切会把"左栏重新展开"也当成折叠，
            // 于是刚恢复的 pin 又被摘掉、用户宽度永远回不来。
            var sidebarChanged = false, rightbarChanged = false;
            for (var ri = 0; ri < (records ? records.length : 0); ri += 1) {
              var an = records[ri] && records[ri].attributeName;
              if (an === "data-sidebar-collapsed") sidebarChanged = true;
              else if (an === "data-rightbar-collapsed") rightbarChanged = true;
            }
            if (sidebarChanged && stateOn(f, "data-sidebar-collapsed")) {
              releasePinned();
              scheduleLayout();   // 同一帧把舞台重算，别等 250ms 宽看门
              return;
            }
            if (rightbarChanged && stateOn(f, "data-rightbar-collapsed")) {
              releasePinned();
              scheduleLayout();
              return;
            }
            // 重新展开：把用户自己拉过的宽度接回来
            try { paintHandles(); } catch (e) { /* 忽略 */ }
            try { watchPinned(); } catch (e) { /* 忽略 */ }
          });
          release.observe(document.documentElement || document.body, {
            attributes: true,
            subtree: true,
            attributeFilter: ["data-sidebar-collapsed", "data-rightbar-collapsed"],
          });
        }
      } catch (e) { /* 忽略 */ }
      return disposeHandles;
    }

    function installHandleLifecycle(ctx) {
      if (handleLifecycleStop) return handleLifecycleStop;
      var disposed = false, current = null;
      var sync = function () {
        if (disposed) return;
        var storage = null;
        try { storage = window.localStorage; } catch (e) { /* defaults */ }
        var settings = readSettings(storage);
        var active = docsModeOn === true || !!overlayDoc;
        var wanted = !workbenchParked && (active || settings.keepResizeHandlesAfterClose === true);
        if (wanted) {
          if (!current) current = installHandleFloor();
          return;
        }
        if (!current) return;
        // Restore the document geometry before releasing its frame handles.
        try { if (typeof layoutReapply === "function") layoutReapply(); } catch (e) { /* still release handles */ }
        current(); current = null;
        handleState.sb = handleState.rb = handleState.sbMax = handleState.rbMax = 0;
        handleState.sbUser = handleState.rbUser = false;
        handleState.side = null; handleState.frame = null;
      };
      var offSettings = watchSettingsChanges(sync);
      var offOverlay = subscribeOverlayDoc(sync);
      var stop = function () {
        if (disposed) return;
        disposed = true;
        offSettings(); offOverlay();
        if (current) { current(); current = null; }
        if (handleLifecycleStop === stop) handleLifecycleStop = null;
        if (window.__mpHandleLifecycleDispose === stop) delete window.__mpHandleLifecycleDispose;
      };
      handleLifecycleStop = stop;
      window.__mpHandleLifecycleDispose = stop;
      sync();
      if (ctx && typeof ctx.effect === "function") ctx.effect(function () { return stop; }, "dsh-markdown-editor-typora: handle lifecycle");
      return stop;
    }

    /** tab 类型定义（纯函数，便于测试 id/patterns/priority/keepMounted）。 */
    function buildTabDefinition() {
      return {
        id: TAB_TYPE_ID,
        kind: TAB_KIND,
        // The host ranks matching URI patterns by length. Scope patterns also
        // cover encoded extensions and addresses with a line or fragment.
        patterns: ["**/*.md", "**/*.markdown"].map(glob => FILE_ADDRESS_PREFIX + glob)
          .concat(FILE_ADDRESS_PREFIX + "session/**", FILE_ADDRESS_PREFIX + "absolute/**"),
        priority: "extension",
        canOpen: (address) => {
          const file = parseFileAddress(address);
          return !remoteIdeOpen && /\.(md|markdown)$/i.test(file?.path || "")
            && (!file.sessionId || !sessionInfo(file.sessionId).remote)
            && readSettings(window.localStorage).passiveOpenMode !== "native";
        },
        title: (address) => {
          const parsed = parseFileAddress(address);
          return parsed ? basenameOf(parsed.path) : "Markdown";
        },
        keepMounted: true,
      };
    }

    const themeViews = new Set();
    let nativeScheme = null;
    function isDarkTheme() {
      try {
        if (nativeScheme) return nativeScheme === "dark";
        return !!(typeof document !== "undefined" && document.body && document.body.hasAttribute("data-ds-dark-theme"));
      } catch (e) {
        return false;
      }
    }

    function styleReferenceDialog(overlay) {
      overlay.setAttribute("data-mp-reference-dialog", "");
      const style = document.createElement("style");
      style.textContent = `
        [data-mp-reference-dialog] {
          --mp-card: #fcfcfd; --mp-ink: #20252d; --mp-muted: #495565;
          --mp-field: #fff; --mp-inset: #edf0f4; --mp-edge: #707c8b;
          --mp-action: #244f99; --mp-action-ink: #fff; --mp-focus: #245dae; --mp-error: #9d2822;
          background-color: rgba(18, 24, 32, .45); color-scheme: light;
        }
        [data-ds-dark-theme] [data-mp-reference-dialog] {
          --mp-card: #252a32; --mp-ink: #f3f5f8; --mp-muted: #c4cdd8;
          --mp-field: #191d23; --mp-inset: #303640; --mp-edge: #939eae;
          --mp-action: #adcaff; --mp-action-ink: #122846; --mp-focus: #adcaff; --mp-error: #ffb7ae;
          background-color: rgba(0, 0, 0, .6); color-scheme: dark;
        }
        [data-mp-reference-dialog] [role=dialog] {
          color: var(--mp-ink); background: var(--mp-card); border: 1px solid var(--mp-edge);
          box-shadow: 0 18px 48px rgba(0, 0, 0, .36);
        }
        [data-mp-reference-dialog] .mp-reference-secondary { color: var(--mp-muted); }
        [data-mp-reference-dialog] pre { color: var(--mp-ink); background: var(--mp-inset); }
        [data-mp-reference-dialog] textarea, [data-mp-reference-dialog] button {
          color: var(--mp-ink); background: var(--mp-field); border: 1px solid var(--mp-edge);
        }
        [data-mp-reference-dialog] textarea::placeholder { color: var(--mp-muted); opacity: 1; }
        [data-mp-reference-dialog] button { height: 30px; padding: 0 12px; border-radius: 8px; cursor: pointer; }
        [data-mp-reference-dialog] [data-mp-dialog-primary] {
          color: var(--mp-action-ink); background: var(--mp-action); border-color: var(--mp-action);
        }
        [data-mp-reference-dialog] button:disabled, [data-mp-reference-dialog] textarea:disabled {
          color: var(--mp-muted); background: var(--mp-inset); border-color: var(--mp-edge); opacity: 1; cursor: default;
        }
        [data-mp-reference-dialog] :is(textarea,button):focus-visible { outline: 2px solid var(--mp-focus); outline-offset: 2px; }
        [data-mp-reference-dialog] [role=alert] { color: var(--mp-error); }
      `;
      overlay.appendChild(style);
    }

    function isDocumentHidden() {
      try { return typeof document !== "undefined" && document.visibilityState === "hidden"; } catch (e) { return false; }
    }

    function optional(read) {
      try { return read(); } catch { return undefined; }
    }

    function hostSnapshot(store) {
      return optional(() => store?.getSnapshot?.());
    }

    function sessionServices() {
      return optional(() => SessionsBridge.getSessions?.());
    }

    function hostService(name) {
      return optional(() => docsCtx?.get?.(name));
    }

    function localDirectory(value) {
      return typeof value === "string" && !value.includes("\0") &&
        (isAbsolutePath(value) || value.startsWith("\\\\")) ? value : undefined;
    }

    // DSH mainFolder, but only for a unique owner of this session.
    function memberDirectory(id) {
      const projects = hostService("workspaces");
      const items = hostSnapshot(projects?.list)?.items;
      if (!Array.isArray(items)) return;
      const matches = items.filter(item => Array.isArray(item?.sessionIds) && item.sessionIds.includes(id));
      if (matches.length !== 1) return;
      const project = matches[0];
      const environments = hostSnapshot(projects.environments);
      const env = project.defaultEnvironmentId && Array.isArray(environments)
        ? environments.find(row => row?.environmentId === project.defaultEnvironmentId) : null;
      const resource = env?.resources?.[0];
      if (resource?.kind && resource.kind !== "dir") return;
      return localDirectory(resource?.path ?? project.path);
    }

    function sessionInfo(id, sessions = sessionServices(), list = hostSnapshot(sessions?.list)) {
      const row = list?.byId?.[id];
      const binding = optional(() => sessions?.binding?.(id));
      const session = binding?.sessionId && binding.sessionId !== id ? null : binding?.session;
      const face = key => optional(() => session?.projections?.faceOf?.(key));
      const host = face("workingDirectoryHost"), directory = face("workingDirectory");
      const remote = !!(hostSnapshot(host) ?? row?.projectionValues?.workingDirectoryHost)?.id;
      return {row, session, host, directory, remote};
    }

    function currentCwd(id, info) {
      if (!id) return;
      const {session, row, directory, remote} = info || sessionInfo(id);
      if (remote) return;
      return localDirectory(hostSnapshot(directory)) ||
        localDirectory(row?.projectionValues?.workingDirectory) ||
        localDirectory(optional(() => session?.workingDirectory?.())) ||
        localDirectory(hostSnapshot(session)?.cwd) || localDirectory(row?.cwd) || memberDirectory(id);
    }

    async function api(endpoint, payload, options) {
      const res = await fetch(API_BASE + endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload || {}),
        ...(options && options.signal ? { signal: options.signal } : {}),
      });
      if (!res.ok) throw new Error("api " + endpoint + ": HTTP " + res.status);
      return res.json();
    }

    const INSERT_RECEIPT_CSS = `
      .mp-chat-receipt {
        display: flex; flex-wrap: wrap; align-items: center; gap: 2px 8px;
        margin-block: 8px; padding-inline-start: 9px; min-width: 0;
        border-inline-start: 2px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent));
        color: var(--dsw-alias-label-secondary, inherit); font-size: 12px; line-height: 1.5;
      }
      .mp-chat-receipt .mp-receipt-target { min-width: 0; overflow-wrap: anywhere; }
      .mp-chat-receipt .mp-receipt-filename { color: var(--dsw-alias-label-primary, inherit); font-weight: 500; }
      .mp-chat-receipt .mp-receipt-actions { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 2px; max-width: 100%; }
      .mp-chat-receipt button {
        appearance: none; border: 0; border-radius: 5px; box-shadow: none; background: transparent;
        color: inherit; font: inherit; line-height: 1.25; min-height: 26px; padding: 3px 6px;
        cursor: pointer; text-decoration: none; white-space: nowrap;
      }
      .mp-chat-receipt button:is(:hover,:focus-visible):enabled {
        color: var(--dsw-alias-label-primary, inherit);
        background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 9%, transparent));
      }
      .mp-chat-receipt button:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, currentColor); outline-offset: -2px; }
      .mp-chat-receipt button:disabled { cursor: default; }
      .mp-chat-receipt :is(pre,[role=status]) { flex-basis: 100%; min-width: 0; overflow-wrap: anywhere; }
      .mp-chat-receipt pre { margin: 2px 0; max-height: 16em; overflow: auto; white-space: pre-wrap; }
      .mp-edit-history { min-width: 0; margin-block: 8px; overflow-wrap: anywhere; }
      .mp-edit-history p { margin: 8px 0; white-space: pre-wrap; }
      .mp-edit-history details { color: var(--dsw-alias-label-secondary, inherit); }
      .mp-edit-history summary { cursor: pointer; }
      .mp-edit-history pre { font: inherit; max-height: 22em; overflow: auto; white-space: pre-wrap; }
    `;

    // Read this completed turn from the same DSH event window used on reopen.
    function editTurnReceipt(entries, turn) {
      if (!turn?.start || !turn.end || !entries?.length) return null;
      let left = 0, right = entries.length;
      while (left < right) {
        const mid = (left + right) >>> 1;
        if (entries[mid].event.seq < turn.start.seq) left = mid + 1;
        else right = mid;
      }
      const start = left;
      const receipt = {};
      let nativeId, modelStep = false;
      for (let i = start; i < entries.length; i++) {
        const {type, data, seq} = entries[i].event;
        if (seq > turn.end.seq) break;
        if (type === "step/start") modelStep = true;
        if (type === "user/message") {
          const id = /^mp-edit-(?:user|result)-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.exec(data?.id);
          if (id) nativeId = id[1];
        }
        if (type !== "plugin:markpilot/edit-receipt" || !data) continue;
        // Earlier repaired sessions retained the original receipt envelopes.
        const text = data.content?.[0]?.type === "text" && data.content[0].text;
        if (typeof text === "string") {
          if (data.id?.startsWith("mp-edit-user-")) receipt.instruction = text;
          if (data.id?.startsWith("mp-edit-result-")) receipt.result = text;
        }
      }
      if (nativeId) return {id: nativeId, native: true};
      if (Object.keys(receipt).length) return receipt;
      for (let i = start - 1; i >= 0; i--) {
        const {type, data} = entries[i].event;
        if (type === "turn/end" || type === "turn/start") break;
        if (type !== "agent/inbox/spliced" || !data?.inserted?.length) continue;
        if (data.inserted.length !== 1) return null;
        const msg = data.inserted[0];
        const match = /^mp-edit:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.exec(msg?.source?.rpcId);
        if (match && msg.role === "user" && msg.source.kind === "user" &&
            msg.content?.[0]?.text?.startsWith("[[mp-edit:" + match[1] + "]]"))
          return {id: match[1], mixed: modelStep};
        break;
      }
      return null;
    }

    function createLiveEditSource(sessionId, connect = url => new EventSource(url)) {
      const listeners = new Set();
      let source, value = null, handedOff;
      function update(next) {
        if (next === value) return;
        value = next;
        for (const listener of listeners) listener();
      }
      return {
        getSnapshot: () => value,
        subscribe(listener) {
          listeners.add(listener);
          if (!source) {
            const stream = connect(API_BASE + "edit-progress?sessionId=" + encodeURIComponent(sessionId));
            source = stream;
            stream.onmessage = event => {
              if (source !== stream) return;
              let data;
              try { data = JSON.parse(event.data); } catch { return; }
              if (data === null) { update(null); return; }
              if (data.sessionId !== sessionId || !data.requestId || data.requestId === handedOff) return;
              if (data.status !== "running" && value?.requestId !== data.requestId) return;
              update(data);
            };
          }
          return () => {
            listeners.delete(listener);
            if (!listeners.size) {
              const stream = source;
              source = undefined;
              stream?.close();
              value = null;
            }
          };
        },
        handOff(id) {
          if (value?.requestId !== id) return;
          handedOff = id;
          update(null);
        },
      };
    }

    // Only finalized assistant text is eligible. Exclude reasoning, tool data,
    // abandoned branches and incomplete generations. Remove a single outer
    // Markdown fence without consuming Markdown's own embedded code fences.
    function closingMarkdown(tail) {
      if (!tail?.closing?.finalNode || tail.branchUnavailable || !Array.isArray(tail.closing.blocks)) return "";
      const text = tail.closing.blocks.filter(b => b.kind === "text" && typeof b.text === "string")
        .map(b => b.text).join("\n\n");
      if (!text.trim()) return "";
      const fence = /^\s*(\x60{3,}|~{3,})(?:markdown|md)[ \t]*\r?\n([\s\S]*?)\r?\n\1[ \t]*\s*$/i.exec(text);
      return fence && !/^(?:\x60{3,}|~{3,})[ \t]*$/m.test(fence[2]) ? fence[2] : text;
    }

    const sourceTurns = new Map();
    function rememberTurn(sessionId,path,turn) {
      if (!Number.isSafeInteger(turn)) return;
      const key = surfaceKey(sessionId,path);
      sourceTurns.delete(key);
      sourceTurns.set(key,turn);
      if (sourceTurns.size > 128) sourceTurns.delete(sourceTurns.keys().next().value);
    }
    function openLinkedDocument(context,path) {
      if (!panelSession(hostSidebarRight,context.sessionId) || workspaceContext().key !== context.key) return false;
      if (nativePanels()) return openPanelDocument(context,path);
      return openLocalDoc(path);
    }

    async function createPanelCopy(context,text,turn,draftId=window.crypto.randomUUID()) {
      if (!text.trim() || context.remote || !context.key || !panelSession(hostSidebarRight,context.sessionId) ||
          workspaceContext().key !== context.key) throw new Error("请先打开有本地工作目录的会话。");
      const result = await api("docs/create",{dir:context.cwd,draftId,exactText:text});
      if (!result?.ok || !result.value?.path || result.value.draftId !== draftId)
        throw new Error(result?.error?.message || "未取得新文件回执。");
      const path = result.value.requestedPath || result.value.path;
      rememberTurn(context.sessionId,path,turn);
      if (!openLinkedDocument(context,path)) throw new Error("已创建 "+path+"，会话切换后未自动打开。");
      return path;
    }

    function registerInsertReceipts(ctx) {
      const h = React.createElement;
      const sources = new WeakMap();
      function liveFor(binding, id) {
        if (!binding) return null;
        let source = sources.get(binding);
        if (!source) sources.set(binding, source = createLiveEditSource(id));
        return source;
      }
      const empty = Object.freeze([]);
      const emptySource = { getSnapshot: () => empty, subscribe: () => () => {} };
      const targetLabel = path => path.split(/[\\/]/).filter(Boolean).slice(-2).join(" / ");

      // Use the host's persisted chat/tool-call projection, including nested PTC tool results.
      function receipts(roots, endSeq) {
        const found = new Map();
        function visit(block) {
          if (!block) return;
          const item = block.meta?.markPilotInsert;
          if (block.kind === "tool-result" && block.name === "markdown" && !block.isError &&
              block.seq <= endSeq && typeof item?.path === "string" && item.path &&
              typeof item.groupId === "string" && /^[0-9a-f-]{36}$/i.test(item.groupId)) {
            found.set(item.groupId, { path: item.path, groupId: item.groupId, seq: block.seq });
          }
          for (const child of block.subCalls || []) visit(child);
        }
        for (const data of roots || empty) visit(data.root);
        return Array.from(found.values()).sort((a, b) => a.seq - b.seq);
      }

      function ReceiptRow({ receipt, run, origin, turn }) {
        const [undoDone, setUndoDone] = React.useState(Boolean(receipt.undoneAt));
        const [pending, setPending] = React.useState(false);
        const [detail, setDetail] = React.useState(null);
        const [message, setMessage] = React.useState("");
        const lock = React.useRef(false);
        async function activate(undo, event) {
          // A write receipt can appear under the second click of the gesture
          // that created it. Only a fresh click or keyboard activation owns it.
          if (lock.current || event?.detail > 1) return;
          if (!undo && detail !== null) { setDetail(null); return; }
          lock.current = true;
          setPending(true);
          try {
            const result = await run(receipt, undo);
            if (!result?.ok) {
              setMessage(undo ? undoFailureNotice(result?.error) : String(result?.error?.message || "读取差异失败"));
              return;
            }
            const value = result.value;
            if (undo) {
              setUndoDone(true);
              setMessage(undoResultNotice(value, 1));
            } else {
              setUndoDone(Boolean(value.undoneAt));
              setMessage(value.undoneAt ? "已撤销这次插入" : "");
              setDetail((value.changes || []).map(change => String(change.insert || "")).join("\n"));
            }
          } catch (error) {
            setMessage(String(error?.message || "操作失败，请重试"));
          } finally {
            lock.current = false;
            setPending(false);
          }
        }
        async function locate() {
          if (lock.current) return;
          const ctx = workspaceContext();
          if (!origin || ctx.sessionId !== origin || !ctx.key || ctx.remote) return setMessage("请在原会话中打开这份文档。");
          const path = absolutePath(receipt.path,ctx.cwd);
          lock.current = true; setPending(true);
          try {
            rememberTurn(origin,path,turn);
            if (!openLinkedDocument(ctx,path)) throw new Error("文件面板暂未就绪。");
            for (let i=0;i<60 && panelSession(hostSidebarRight,origin);i++) {
              const row = openDocs.get(origin+"\n"+path);
              const ready = row || Array.from(openDocs.values()).find(r=>r.sessionId===origin && workspaceKey(r.path)===workspaceKey(path));
              if (ready?.locateGroup && await ready.locateGroup(receipt.groupId)) { setMessage(""); return; }
              await new Promise(resolve=>setTimeout(resolve,100));
            }
            setMessage("文档尚未就绪，请重新定位。");
          } catch (error) { setMessage(error.message); }
          finally { lock.current=false; setPending(false); }
        }
        const undoLabel = undoDone ? "已撤销这次插入" : "撤销这次插入";
        return h("div", { className: "mp-chat-receipt", "data-mp-insert-group": receipt.groupId },
          h("span", { className: "mp-receipt-target", title: receipt.path }, "已插入到 ",
            h("span", {className: "mp-receipt-filename"}, targetLabel(receipt.path))),
          h("span", { className: "mp-receipt-actions" },
            origin && h("button",{type:"button",disabled:pending || undoDone,onClick:locate},"打开并定位"),
            h("button", { type: "button", disabled: pending, "aria-expanded": detail !== null, onClick: event => activate(false, event) },
              detail === null ? "查看改动" : "收起改动"),
            h("button", { type: "button", title: undoLabel, "aria-label": undoLabel, disabled: pending || undoDone, onClick: event => activate(true, event) },
              undoDone ? "已撤销" : "撤销")),
          detail === null ? null : h("pre", null, detail),
          message ? h("span", { role: "status" }, message) : null);
      }

      function AnswerAction({ request, endSeq, answerSeq, turn, runReceipt, origin }) {
        const [offer, setOffer] = React.useState(null), [message, setMessage] = React.useState("");
        const busy = React.useRef(false);
        React.useEffect(() => {
          let alive = true;
          request("answerOffer", {turn, endSeq, answerSeq}).then(r => { if (alive) setOffer(r?.ok ? r.value : null); }).catch(() => {});
          return () => { alive = false; };
        }, [turn, endSeq, answerSeq, request]);
        if (!offer) return null;
        if (offer.groupId) return h(ReceiptRow, {receipt: offer, run: runReceipt, origin, turn});
        async function write() {
          if (busy.current) return;
          busy.current = true;
          try {
            const r = await request("writeAnswer", {turn, endSeq, answerSeq});
            if (r.ok) setOffer(r.value);
            else setMessage(r.error?.message || "写入未完成。");
          } catch (e) { setMessage(String(e.message || e)); }
          finally { busy.current = false; }
        }
        return h("div", { className: "mp-chat-receipt", "data-mp-answer-action": "" },
          h("button", {type: "button", title: offer.path, onClick: write}, "写入当前文件"),
          h("span", {className: "mp-receipt-target", title: offer.path}, "引用文件 ",
            h("span", {className: "mp-receipt-filename"}, targetLabel(offer.path))),
          message && h("span", {role: "status"}, message));
      }

      const lookupEdit = id => api("documents.proposalLookup", {requestIds: [id]});

      function EditHistory({receipt, mode, live}) {
        const id = receipt.id;
        const [stored, setStored] = React.useState(undefined);
        const [lookupError, setLookupError] = React.useState(false);
        const verbose = React.useSyncExternalStore(mode.subscribe, mode.expanded, mode.expanded);
        const [manual, setManual] = React.useState(null);
        const open = manual ?? verbose;
        React.useEffect(() => {
          if (!id) return;
          let active = true;
          lookupEdit(id).then(result => {
            if (!active) return;
            if (result?.ok) setStored(result.value?.find(row => row.requestId === id) || null);
            else setLookupError(true);
          }).catch(() => { if (active) setLookupError(true); });
          return () => { active = false; };
        }, [id]);
        React.useLayoutEffect(() => {
          if (id && (stored !== undefined || lookupError)) live?.handOff(id);
        }, [id, stored, lookupError, live]);
        if (lookupError) return h("small", {role:"status"}, "暂时无法读取修改记录。");
        if (id && stored === undefined) return null;
        const instruction = receipt.native ? null : stored?.instruction || receipt.instruction;
        const result = receipt.native ? null : stored?.result || receipt.result;
        const reasoning = stored?.reasoning;
        if (!instruction && !result && !reasoning) {
          if (receipt.native || receipt.mixed || !id) return null;
          const pending = stored?.pending;
          return h("div", {className: "mp-edit-history", "data-mp-edit-history": "legacy"},
            h("p", null, pending > 0 ? "修改此处 · 还有 " + pending + " 项待审" :
              pending === 0 ? "修改此处 · 已生成建议，当前无待审项" : "修改此处"),
            h("small", null, "此轮未保存思考记录。"));
        }
        return h("div", {className: "mp-edit-history", "data-mp-edit-history": "receipt"},
          instruction && h("p", null, instruction),
          reasoning && h("details", {open}, h("summary", {onClick: event => {
            event.preventDefault();
            setManual(!open);
          }}, "思考"),
            h("pre", null, reasoning), stored?.reasoningTruncated && h("small", null, "仅保存了前一部分思考。")),
          result && h("p", null, result));
      }

      function MarkdownAction({tail,origin}) {
        const [busy,setBusy] = React.useState(false), [message,setMessage] = React.useState("");
        const state = React.useRef({});
        async function open() {
          const ctx = workspaceContext(), current = state.current;
          if (current.busy) return;
          if (!origin || ctx.sessionId !== origin || !ctx.key || ctx.remote) return setMessage("请在原会话的本地工作目录中打开。");
          current.busy = true; setBusy(true); setMessage("");
          try {
            if (current.path && current.key === ctx.key) {
              if (!openLinkedDocument(ctx,current.path)) throw new Error("文件面板暂未就绪。");
            } else {
              if (current.key !== ctx.key) { current.key = ctx.key; current.id = window.crypto.randomUUID(); current.path = ""; }
              current.path = await createPanelCopy(ctx,closingMarkdown(tail),tail.turn,current.id);
            }
          } catch (error) { setMessage(error.message); }
          finally { current.busy=false; setBusy(false); }
        }
        return h("div",{className:"mp-chat-receipt","data-mp-source-turn":tail.turn},
          h("button",{type:"button",disabled:busy,onClick:open,title:"将这条回复保存为工作目录中的新 Markdown 文件并打开"},
            busy ? "正在打开…" : state.current.path ? "打开 Markdown" : "新建并打开 Markdown"),
          message && h("span",{role:"status"},message));
      }

      function InsertTail(props) {
        const roots = props.useToolCalls(String(props.turn.turn));
        const endSeq = props.turn.end?.seq ?? props.seq ?? Infinity;
        const rows = React.useMemo(() => receipts(roots, endSeq), [roots, endSeq]);
        const historyStart = React.useSyncExternalStore(props.history.subscribe, props.history.first, props.history.first);
        const edit = React.useMemo(() => editTurnReceipt(props.history.read(), props.turn),
          [props.history, historyStart, props.turn.start, props.turn.end]);
        const tail = props.turn.data?.get?.("turn-tail");
        const candidate = props.useChat(snapshot => {
          if (!tail?.closing || tail.branchUnavailable) return false;
          const keys = snapshot.locations.getTurn(props.turn.turn);
          for (let i = keys.length - 1; i >= 0; i--) {
            const node = snapshot.nodes.get(keys[i]);
            if ((node?.kind === "user" || node?.kind === "steering") && node.data?.source?.kind === "user")
              return node.data.content.some(b => b.type === "text" && b.text.includes("答案"));
          }
          return false;
        });
        const canOpen = props.originSession && !edit && !tail?.branchUnavailable && tail?.closing?.finalNode &&
          tail.closing.blocks?.some(b=>b.kind==="text" && typeof b.text==="string" && b.text.trim());
        if (!rows.length && !candidate && !edit && !canOpen) return null;
        return h("div", null,
          canOpen && h(MarkdownAction,{tail,origin:props.originSession,key:props.originSession+":"+tail.closing.finalNode.seq}),
          edit && h(EditHistory, {key: edit.id || "receipt", receipt: edit, mode: props.editMode, live: props.editLive}),
          candidate && h(AnswerAction, {turn: tail.turn, endSeq: tail.seq, answerSeq: tail.closing.finalNode.seq,
          origin:props.originSession,request: props.answerRequest, runReceipt: props.runReceipt}), rows.map(receipt => h(ReceiptRow, {
          key: receipt.groupId, receipt, run: props.runReceipt, origin:props.originSession, turn:props.turn.turn,
        })));
      }

      const bind = scope => scope.slots.inject("conversation.chat.turnTail", () => scope.slots.register({
        name: "conversation.chat.turnTail", id: "markpilot-insertion-receipts",
        inject: sessionId => {
          const binding = scope.sessions.binding(sessionId);
          const chat = binding && scope.uiConversation.binding(binding).target("chat");
          const source = binding?.eventSource;
          const read = () => source?.getSnapshot()?.entries || empty;
          let form;
          try { form = (hostConfigForms || scope.get?.("configForms"))?.get?.("ui-chat"); } catch { /* optional */ }
          return {
            originSession:sessionId, editLive: liveFor(binding, sessionId),
            history: {read, first: () => read()[0], subscribe: callback => source?.subscribe(callback) || (() => {})},
            editMode: {
              expanded: () => !form || form.getSnapshot().value?.transcriptView === "verbose",
              subscribe: callback => form?.subscribe(callback) || (() => {}),
            },
            keyedHooks: {
              toolCalls: turn => chat?.getSnapshot()?.nodes.turnDataSource(Number(turn), "tool-call") || emptySource,
            },
            answerRequest: (action, key) => api("documents." + action, {sessionId, ...key}),
            runReceipt: (receipt, undo) => api(undo ? "documents.undoGroup" : "documents.reviewGroup", {
              sessionId, path: receipt.path, groupId: receipt.groupId,
            }),
          };
        },
      }, InsertTail));
      if (typeof ctx.inject === "function") ctx.inject(["uiConversation", "slots", "sessions"], bind);

      function LiveText({value}) {
        const body = React.useRef(null);
        const follow = React.useRef(true);
        React.useLayoutEffect(() => {
          if (body.current && follow.current) body.current.scrollTop = body.current.scrollHeight;
        }, [value.reasoning, value.preview]);
        if (value.status === "running" && value.preview) {
          return h("details", {className:"mp-edit-history", open:true, "data-mp-live-edit":value.requestId},
            h("summary", null, "改写预览 · 生成中" + (value.previewClipped ? " · 已截取开头" : "")),
            h("pre", {ref:body, style:{maxHeight:"10em",overflow:"auto",whiteSpace:"pre-wrap",overflowWrap:"anywhere"},
              onScroll:event => { const el=event.currentTarget; follow.current=el.scrollHeight-el.scrollTop-el.clientHeight<8; }
            }, value.preview));
        }
        if (!value.reasoning) return value.status === "running"
          ? h("small", {"data-mp-live-edit": value.requestId}, "正在生成修改建议…") : null;
        return h("details", {className:"mp-edit-history", open:true, "data-mp-live-edit":value.requestId},
          h("summary", null, value.status === "running" ? "修改此处 · 思考中" : "修改此处 · 思考"),
          h("pre", {ref:body, style:{maxHeight:"8em"}, onScroll:event => {
            const el = event.currentTarget;
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
          }}, value.reasoning));
      }
      function LiveDock({useLiveEdit}) {
        const value = useLiveEdit(item => item);
        return value ? h(LiveText, {key:value.requestId, value}) : null;
      }
      if (typeof ctx.inject === "function") ctx.inject(["slots","sessions"], scope =>
        scope.slots.inject("conversation.input.dock", () => scope.slots.register({
          name:"conversation.input.dock", id:"markpilot-live-edit", order:50,
          inject: sessionId => ({hooks:{liveEdit:liveFor(scope.sessions.binding(sessionId),sessionId) ||
            {getSnapshot:() => null, subscribe:() => () => {}}}}),
        }, LiveDock)));
    }

    function referenceSuffix(signature) {
      return signature ? " 【MP引用 " + signature + "】" : "";
    }

    async function editorReference(path, sessionId, expectedPath, signal) {
      const response = await api("documents.reference", { path, sessionId, expectedPath, readonly: !expectedPath }, { signal });
      if (!response.ok || !(response.value?.signature || response.value?.readonly)) throw new Error(response.error?.message || "引用保护暂不可用");
      return response.value;
    }

    function quotedLines(text) {
      return String(text).split(/\r?\n/).map(line => "> " + line).join("\n");
    }

    /**
     * 上行消息判定（协议 v1 的两个信封）：
     *   __dshmd —— 插件桥 dsh-bridge.js 的 emit（init / bridge-ready / insert-to-chat …）；
     *   __dshmp —— 引擎自身的 shell 通道（change / text / openLink 直接 post 给父窗口）。
     * 两者都必须是 dir:"up" 且来自当前代 iframe；漏判 __dshmp 会让脏标与 requestText 回执全部丢失。
     */
    function isUpEnvelope(data) {
      if (!data || data.dir !== "up") return false;
      return data.__dshmd === true || data.__dshmp === true;
    }

    /* ═══════════════ 布局引擎 M0（只挤压对话，不搬 DOM）═══════════════════
 *
 * 目的：验证「把宿主的 AI 对话挤窄、在中间列空出一块」这件事在本宿主上成立。
 *       M0 不动编辑区（仍在右侧栏），只证明"挤得出来"；M1 才把编辑区搬进去。
 *
 * 边界（硬）：
 *   · 只写宿主会话内容区的 margin-left / margin-right 与一个 CSS 变量；
 *   · 不搬节点、不改宿主 grid、不碰 iframe、不动宿主 layoutInfo；
 *   · 全部写操作经 writeStyle()，值没变不碰 DOM（= 回归场景 8 的前提）；
 *   · 默认开启居中；只有显式关闭（enabled:false 且带意图标记）才回右侧栏。
 *
 * 依据：设计 draft-2 §3.3 / §3.4 / §3.6。最关键的一条是 §3.6：
 *   宽度变量必须写在 **会话内容区** 上，不能写在会话根上 —— 宿主的
 *   ConversationWidthControls 会以 ResizeObserver 观察内容区并往**根**重写该变量
 *   （含 preference===null 时的 removeProperty），写根必然被覆盖。
 */

const LAYOUT_STORAGE_KEY = "dsh.markpilot.layout.v1";
const LAYOUT_MODES = ["center", "right", "dock", "focus"];
const LAYOUT_DEFAULTS = { enabled: true, mode: "center", chatWidth: 420 };
const LAYOUT_MIN_CHAT = 220;   // 对话列下限：220 时宿主内部（composer/卡片）会塌成竖条，300 是实测稳定值
const LAYOUT_EDITOR_MIN = 420;   // 编辑区最小可读宽：右侧栏一开，中间列可能只剩几百像素
const LAYOUT_GAP = 8;
const LAYOUT_WIDTH_VAR = "--dsh-chat-user-width";
const LAYOUT_FLAG_ATTR = "data-mp-layout";
/** 测试用：绕过"必须打开工作台才挤压"的门控（生产永远走 docsModeOn/overlayDoc）。 */
var squeezeForTests = null;
/**
 * 宿主自带一个可拖的对话宽度手柄：
 *   .Dc7zOa_widthHandle{ width: min(10px, calc((100% - var(--dsh-chat-content-width))/2 - 48px)) }
 * 我们把内容宽钉到 300~900 后该 calc 可变为负 ⇒ 声明在计算值阶段失效、width 回落 auto，
 * 同时 right 的定位会把手柄推出列外。所以布局激活期间直接隐藏它。
 * 手柄有稳定属性 data-width-handle（不依赖哈希类名）。
 */
const LAYOUT_STYLE_ID = "dsh-markdown-editor-typora-layout-style";
/* Compact chrome. Every rule is scoped by data-mp-chrome, which the engine only
   writes while the workbench is open and the 紧凑工作台 setting is on; removing
   the attribute (close / setting off / restore) returns the host to its own
   layout with no residue. Selectors use substring class matching because DSH
   appends state classes (e.g. "…_treeBody …_wide"), which breaks suffix
   matching.

   Wide column, one row, reading order left to right:
     title (+ its mode marker) | 14px | view tabs + views More | flexible gap |
     session More, right-column tools.
   The title cluster keeps the host's own ellipsis, the tab row keeps a width
   that does not depend on how many tabs the host chooses to show (so DSH's
   ResizeObserver loop settles instead of oscillating), and every control keeps
   the host's resting background and border: only hover and focus states are
   added, drawn from theme tokens.

   Narrow column, two rows: title and its mode marker share the first row with
   the trailing tools; the view tabs take the second row, starting where the
   title starts. */
const LAYOUT_STYLE_CSS = `
[data-mp-layout="on"] [data-width-handle]{display:none !important}
/* dsh-ui-alt owns the header when its own compact mode is on: stand down so the
   two plugins never fight over the same rows. */
html:not([data-dcc-enabled="on"][data-dcc-compact-header="on"])
  [data-mp-chrome] [data-slot="conversation.header"] header[data-window-drag]:not([class*="_headerBlank"]):has([data-conversation-header-corner]) {
  min-height:0 !important; padding:2px 16px 2px 20px !important;
  align-items:center; border-bottom:0.5px solid var(--dsw-alias-border-l3);
  /* The slot anchor is display:contents in DSH; the header itself is the row. */
  & [class*="_titleRow"] { display:contents; }
  & [class*="_titleCluster"] {
    /* Host fade band reaches over the utilities seat; drop it and let the
       cluster clip its own title so nothing overlaps a neighbour. */
    --title-cluster-fade:0px;
    flex:0 1 auto; min-width:0; min-height:28px;
    margin:0; padding:0; gap:8px; overflow:hidden;
    mask-image:none;
  }
  & [class*="_crumbs"] { min-width:0; }
  & [class*="_crumb"] { max-width:min(34vw,420px); }
  /* Title keeps the host's own weight and colour; no new type scale. */
  & [class*="_crumbCurrent"] { font-weight:500; }
  & [class*="_headerUtilities"] {
    position:relative; z-index:1; margin-left:auto; gap:6px;
  }
  & [data-conversation-header-corner] { margin:0; }
  & div:has(> [data-conversation-tabs]) {
    margin:0; padding:0; align-items:center; gap:2px 8px; flex-wrap:nowrap;
  }
  & [data-conversation-tabs] { min-height:0; gap:2px 4px; flex-wrap:nowrap; }
  & [role="tab"] {
    --dsh-tab-hit-inline:8px;
    min-height:28px; margin:0; padding:6px 8px;
  }
  /* Resting chrome is the host's; hover and focus are the only additions. */
  & [role="tab"]:hover { color:var(--dsw-alias-label-primary); }
  & [role="tab"]:focus-visible {
    outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));
    outline-offset:-2px; border-radius:var(--dsw-radius-sm);
  }
  & [class*="_viewsMore"][aria-haspopup="menu"] {
    min-width:28px; min-height:28px; margin:0;
  }
  /* The More launcher rides an inline wrapper; make it a flex box so the row
     measures the 28px control instead of a taller line box. */
  & [class*="_viewsMoreAnchor"] { display:inline-flex; align-items:center; flex:none; }
  & [class*="_viewsMore"][aria-haspopup="menu"]:hover {
    background:var(--dsw-alias-interactive-bg-hover);
  }
  & [class*="_viewsMore"][aria-haspopup="menu"]:focus-visible {
    outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));
    outline-offset:-2px;
  }
}
/* Wide: one row. Flex order puts the tab row directly after the title group
   and pushes the trailing tools to the right edge. */
html:not([data-dcc-enabled="on"][data-dcc-compact-header="on"])
  [data-mp-chrome="wide"] [data-slot="conversation.header"] header[data-window-drag]:has([data-conversation-tabs]):has([class*="_viewsMore"][aria-haspopup="menu"]):has([data-conversation-header-corner]) {
  display:flex; flex-wrap:nowrap; column-gap:0;
  & [data-conversation-header-leading] { order:0; flex:none; }
  & [class*="_titleCluster"] { order:1; }
  & div:has(> [data-conversation-tabs]) {
    order:2; flex:0 0 auto;
    /* Width must not depend on the visible tab count, or DSH's own
       ResizeObserver loop would keep re-deciding how many tabs fit. */
    width:clamp(200px,40%,420px);
    margin-inline-start:14px; justify-content:flex-start;
  }
  & [class*="_headerUtilities"] { order:3; }
  & [data-conversation-header-corner] { order:4; }
}
/* Narrow: two rows. Title and its mode marker sit on row 1 with the trailing
   tools; the tab row starts on row 2 at the title's own start edge. */
html:not([data-dcc-enabled="on"][data-dcc-compact-header="on"])
  [data-mp-chrome="narrow"] [data-slot="conversation.header"] header[data-window-drag]:has([data-conversation-tabs]):has([data-conversation-header-corner]) {
  display:grid;
  grid-template-columns:auto minmax(0,1fr) auto auto;
  grid-template-rows:auto auto;
  column-gap:6px; row-gap:2px;
  & [data-conversation-header-leading] { grid-area:1/1; }
  & [class*="_titleCluster"] { grid-area:1/2; }
  & [class*="_headerUtilities"] { grid-area:1/3; margin-left:0; }
  & [data-conversation-header-corner] { grid-area:1/4; }
  & div:has(> [data-conversation-tabs]) {
    grid-area:2/2/3/5; width:100%; min-width:0;
    margin-inline-start:0; justify-content:flex-start;
  }
}
/* Expanded workspace sidebar only: reclaim the brand row, the new-session bar
   and the panel rows for the session list, and let a tall plugin footer scroll
   instead of pushing the list out. Brand, entry button and panel rows share one
   inline start so the column keeps a single left rhythm. The drawer, the
   collapsed rail and the Windows caption keep the host's geometry. */
[data-mp-squeezed]:not([data-sidebar-drawer]):not([data-sidebar-collapsed="true"]):has([data-mp-chrome])
  [class*="_sidebarCol"] [class*="_root"]:has(> [class*="_footArea"]):has([data-sidebar-scrollport]) {
  & > [class*="_logoRow"] { height:32px !important; margin-block:0; padding:0 0 0 12px; }
  & > [class*="_newSessionRow"] { margin:3px 0 !important; }
  & button[class*="_newSession"] { height:30px; padding-inline:12px; }
  & [data-sidebar-scrollport] > nav { gap:1px; margin-bottom:2px; }
  & [data-sidebar-scrollport] > nav button[class*="_panelRow"] { min-height:28px; padding-block:3px; }
  & > [class*="_footArea"] { max-height:32%; overflow-y:auto; overscroll-behavior:contain; }
  /* Keyboard focus stays visible against the column fill. */
  & button[class*="_newSession"]:focus-visible,
  & [data-sidebar-scrollport] > nav button[class*="_panelRow"]:focus-visible {
    outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));
    outline-offset:-2px;
  }
}`;

// A deliberate switch still has an editor on screens too narrow for two
// columns. Passive restores keep the existing narrow-screen behavior.
const SINGLE_PANE_CSS = `
#mp-stage[inert] { display:none !important }
[data-mp-narrow-controls] { display: none }
@media (max-width:1023px) {
  #mp-stage[data-mp-single-pane]:not([inert]) {
    inset: var(--dsh-windows-titlebar-height,0px) 0 0 !important;
    width:auto !important; height:auto !important; display:flex !important;
    visibility:visible !important; pointer-events:auto !important;
    background:var(--dsw-alias-bg-base,Canvas) !important;
  }
  [data-mp-single-pane] > [data-mp-narrow-controls] {
    display:flex; align-items:center; gap:8px; flex:none; padding:4px 10px;
    border-bottom:1px solid var(--dsw-alias-border-l2,GrayText);
  }
  [data-mp-narrow-controls] button {
    border:1px solid var(--dsw-alias-border-l2,#9996); border-radius:6px;
    padding:4px 10px; background:transparent; color:inherit; font:inherit; cursor:pointer;
  }
  [data-mp-narrow-controls] button:hover { background:color-mix(in srgb,currentColor 8%,transparent) }
}`;

function ensureLayoutStyle(doc) {
  try {
    if (!doc || typeof doc.createElement !== "function") return;
    if (doc.getElementById && doc.getElementById(LAYOUT_STYLE_ID)) return;
    var style = doc.createElement("style");
    style.id = LAYOUT_STYLE_ID;
    style.textContent = LAYOUT_STYLE_CSS + SINGLE_PANE_CSS;
    (doc.head || doc.documentElement).appendChild(style);
  } catch (e) { /* 样式注入失败不影响挤压本身 */ }
}

function dropLayoutStyle(doc) {
  try {
    if (!doc || typeof doc.getElementById !== "function") return;
    var el = doc.getElementById(LAYOUT_STYLE_ID);
    if (el && el.parentNode) el.parentNode.removeChild(el);
  } catch (e) { /* 忽略 */ }
}

function layoutClamp(value, lo, hi) {
  var n = Number(value);
  if (!isFinite(n)) return lo;
  return Math.min(Math.max(n, lo), hi);
}

/* ── 设置存储（官方设置页 section 的唯一数据源）──────────────────────
 * 一个键存全部：布局开关 / 对话宽 / 目标文档文件夹 / 新建模板。
 * 兼容：旧键 dsh.markpilot.layout.v1 继续被 readLayoutConfig 读取（引擎和既有测试都走它），
 * 所以写设置时把布局三字段同步回旧键 —— 两边永远一致，用户之前的配置也不会丢。
 */
const SETTINGS_KEY = "dsh.markpilot.settings.v1";
const PASSIVE_OPEN_MODES = ["dock", "workbench", "sidebar", "overlay", "native"];
const SETTINGS_CHANGED_EVENT = "dsh-markdown-editor-typora:settings-changed";
function readAppearance() {
  var storage = null;
  try { storage = window.localStorage; } catch (e) { /* use defaults */ }
  return { transparent: readSettings(storage).transparent !== false };
}
function watchSettingsChanges(callback) {
  var onStorage = function (event) {
    if (event.key === SETTINGS_KEY || event.key === null) callback();
  };
  window.addEventListener(SETTINGS_CHANGED_EVENT, callback);
  window.addEventListener("storage", onStorage);
  return function () {
    window.removeEventListener(SETTINGS_CHANGED_EVENT, callback);
    window.removeEventListener("storage", onStorage);
  };
}
const SETTINGS_DEFAULTS = {
  enabled: true,
  // 用户是否亲手改过「编辑区居中」开关。旧版（≤2.0.20）会把默认 false+center
  // 随任意设置写入；没有这个标记就无法区分「没选过」和「亲手关闭」。
  enabledExplicit: false,
  mode: "center",
  chatWidth: 420,
  docsFolder: "",
  aiEditMode: "review",
  workspaceOpenMode: "recent",
  workspaceEmptyMode: "files",
  workspaceSwitchMode: "follow",
  // 被动打开（对话里的文件链接、切会话恢复的 md）：默认与点击 Markdown 相同（文档工作台），
  // 也可选回"全宽浮层"（只有右上角关闭按钮）。没有显式设置过的存档按默认走。
  passiveOpenMode: "workbench",
  docsTemplate: "# {title}\n\n",
  transparent: true,     // 编辑区透明：让应用背景（含 dream-skin 皮肤）透上来
  compactChrome: true,
  offerIdeSwitch: true,
  keepResizeHandlesAfterClose: false,
  docsListCollapsed: false,  // 文档中心左侧列表是否折叠
  docsListWidth: 268,       // 文档中心左侧列表宽度（可拖，160..460）
  rightbarWidth: 300,    // 编辑器内的期望右栏宽度；只影响可撤回的本方网格
  sidebarMin: 180,       // 左侧栏手柄能拖到的最短宽度（宿主写死 264）
  rightbarMin: 200,      // 右侧栏手柄能拖到的最短宽度（宿主写死 300）
};

const RIGHTBAR_MIN = 300;
const RIGHTBAR_MAX = 900;

/**
 * 布局三字段的唯一合并口：旧键铺底 → 新键逐字段覆盖（纯读，不落盘）。
 * 返回**迁移前**的原值：新键缺的字段由旧键补齐，不能只看新键。
 * 归一化与实际生效判断在 readLayoutFields；迁移判断直接复用这里的合并结果。
 */
function mergeLayoutFields(storage) {
  var out = {
    enabled: LAYOUT_DEFAULTS.enabled,
    mode: LAYOUT_DEFAULTS.mode,
    chatWidth: LAYOUT_DEFAULTS.chatWidth,
    explicit: false,
  };
  if (!storage) return out;
  function merge(raw) {
    if (!raw) return;
    var s;
    try { s = JSON.parse(raw); } catch (e) { return; }
    if (!s || typeof s !== "object") return;
    if (typeof s.enabled === "boolean") out.enabled = s.enabled;
    if (LAYOUT_MODES.indexOf(s.mode) >= 0) out.mode = s.mode;
    if (typeof s.chatWidth === "number") out.chatWidth = Math.round(layoutClamp(s.chatWidth, LAYOUT_MIN_CHAT, 900));
    if (s.enabledExplicit === true) out.explicit = true;
  }
  try { merge(storage.getItem(LAYOUT_STORAGE_KEY)); } catch (e) { /* 旧键不可读 */ }
  try { merge(storage.getItem(SETTINGS_KEY)); } catch (e) { /* 新键不可读 */ }
  return out;
}

/**
 * 实际生效判断：旧版（≤2.0.20）会把默认 enabled:false + mode:"center" 随任意
 * 设置写入（拖对话宽、保存文档文件夹都会触发 writeSettings）。单看 enabled
 * 无法区分「从未选择」与「亲手关闭」，所以这里只做一处兼容解释：
 *   · 无意图标记（enabledExplicit）的 center+false ⇒ 视为从未选择，按新默认开启；
 *   · 带标记的 false，或 right/dock/focus 等非默认布局 ⇒ 原样保留。
 * 落盘由 apply 时的 migrateLayoutDefaults 一次性完成，避免读路径产生写副作用。
 */
function readLayoutFields(storage) {
  var out = mergeLayoutFields(storage);
  if (!out.explicit && out.enabled === false && out.mode === "center") out.enabled = true;
  return out;
}

/** 读设置：沿用布局三字段的统一解析，再补文档/外观字段；任何异常都回默认。 */
function readSettings(storage) {
  var out = {
    enabled: SETTINGS_DEFAULTS.enabled,
    enabledExplicit: SETTINGS_DEFAULTS.enabledExplicit,
    mode: SETTINGS_DEFAULTS.mode,
    chatWidth: SETTINGS_DEFAULTS.chatWidth,
    docsFolder: SETTINGS_DEFAULTS.docsFolder,
    aiEditMode: SETTINGS_DEFAULTS.aiEditMode,
    workspaceOpenMode: SETTINGS_DEFAULTS.workspaceOpenMode,
    workspaceEmptyMode: SETTINGS_DEFAULTS.workspaceEmptyMode,
    workspaceSwitchMode: SETTINGS_DEFAULTS.workspaceSwitchMode,
    passiveOpenMode: nativePanels() ? "dock" : SETTINGS_DEFAULTS.passiveOpenMode,
    docsTemplate: SETTINGS_DEFAULTS.docsTemplate,
    transparent: SETTINGS_DEFAULTS.transparent,
    compactChrome: SETTINGS_DEFAULTS.compactChrome,
    offerIdeSwitch: SETTINGS_DEFAULTS.offerIdeSwitch,
    docsListCollapsed: SETTINGS_DEFAULTS.docsListCollapsed,
    keepResizeHandlesAfterClose: SETTINGS_DEFAULTS.keepResizeHandlesAfterClose,
    rightbarWidth: SETTINGS_DEFAULTS.rightbarWidth,
    sidebarMin: SETTINGS_DEFAULTS.sidebarMin,
    rightbarMin: SETTINGS_DEFAULTS.rightbarMin,
  };
  var layout = readLayoutFields(storage);
  out.enabled = layout.enabled;
  out.enabledExplicit = layout.explicit;
  out.mode = layout.mode;
  out.chatWidth = layout.chatWidth;
  try {
    if (!storage) return out;
    var raw = storage.getItem(SETTINGS_KEY);
    if (!raw) return out;
    var s = JSON.parse(raw);
    if (!s || typeof s !== "object") return out;
    if (typeof s.docsFolder === "string") out.docsFolder = s.docsFolder;
    if (s.aiEditMode === "direct") out.aiEditMode = "direct";
    if (["recent", "files", "blank"].includes(s.workspaceOpenMode)) out.workspaceOpenMode=s.workspaceOpenMode;
    if (["files", "blank"].includes(s.workspaceEmptyMode)) out.workspaceEmptyMode=s.workspaceEmptyMode;
    if (["follow", "keep"].includes(s.workspaceSwitchMode)) out.workspaceSwitchMode=s.workspaceSwitchMode;
    if (PASSIVE_OPEN_MODES.includes(s.passiveOpenMode)) out.passiveOpenMode=s.passiveOpenMode;
    if (out.passiveOpenMode === "dock" && !nativePanels()) out.passiveOpenMode = "workbench";
    if (typeof s.docsTemplate === "string") out.docsTemplate = s.docsTemplate;
    if (typeof s.transparent === "boolean") out.transparent = s.transparent;
    if (typeof s.compactChrome === "boolean") out.compactChrome = s.compactChrome;
    if (typeof s.offerIdeSwitch === "boolean") out.offerIdeSwitch = s.offerIdeSwitch;
    if (typeof s.keepResizeHandlesAfterClose === "boolean") out.keepResizeHandlesAfterClose = s.keepResizeHandlesAfterClose;
    if (typeof s.docsListCollapsed === "boolean") out.docsListCollapsed = s.docsListCollapsed;
    if (typeof s.docsListWidth === "number") out.docsListWidth = Math.round(layoutClamp(s.docsListWidth, 160, 460));
    if (typeof s.rightbarWidth === "number") out.rightbarWidth = Math.round(layoutClamp(s.rightbarWidth, RIGHTBAR_MIN, RIGHTBAR_MAX));
    if (typeof s.sidebarMin === "number") out.sidebarMin = Math.round(layoutClamp(s.sidebarMin, 140, 420));
    if (typeof s.rightbarMin === "number") out.rightbarMin = Math.round(layoutClamp(s.rightbarMin, 160, 900));
  } catch (e) { /* 坏存档 = 沿用旧键 */ }
  return out;
}

/** 写设置：合并 → 落新键 → 布局三字段同步回旧键。返回写后的完整设置，失败返回 null。 */
function writeSettings(storage, patch) {
  var next = readSettings(storage);
  var choseEnabled = false;
  if (patch && typeof patch === "object") {
    choseEnabled = Object.prototype.hasOwnProperty.call(patch, "enabled");
    for (var k in patch) {
      if (Object.prototype.hasOwnProperty.call(patch, k)) next[k] = patch[k];
    }
  }
  next.chatWidth = Math.round(layoutClamp(next.chatWidth, LAYOUT_MIN_CHAT, 900));
  if (LAYOUT_MODES.indexOf(next.mode) < 0) next.mode = "center";
  next.enabled = next.enabled === true;
  // 任何显式写 enabled 的调用（设置页开关、打开工作台）都记录意图；
  // 只改其他设置时沿用已有标记，避免把「亲手关闭」冲成默认值。
  if (choseEnabled) next.enabledExplicit = true;
  else next.enabledExplicit = next.enabledExplicit === true;
  if (next.aiEditMode !== "direct") next.aiEditMode = "review";
  if (!["recent", "files", "blank"].includes(next.workspaceOpenMode)) next.workspaceOpenMode="recent";
  if (!["files", "blank"].includes(next.workspaceEmptyMode)) next.workspaceEmptyMode="files";
  if (!["follow", "keep"].includes(next.workspaceSwitchMode)) next.workspaceSwitchMode="follow";
  if (!PASSIVE_OPEN_MODES.includes(next.passiveOpenMode)) next.passiveOpenMode="workbench";
  if (typeof next.docsFolder !== "string") next.docsFolder = "";
  if (typeof next.docsTemplate !== "string") next.docsTemplate = SETTINGS_DEFAULTS.docsTemplate;
  next.transparent = next.transparent !== false;
  next.docsListCollapsed = next.docsListCollapsed === true;
  next.keepResizeHandlesAfterClose = next.keepResizeHandlesAfterClose === true;
  next.rightbarWidth = Math.round(layoutClamp(next.rightbarWidth, RIGHTBAR_MIN, RIGHTBAR_MAX));
  next.sidebarMin = Math.round(layoutClamp(next.sidebarMin, 140, 420));
  next.rightbarMin = Math.round(layoutClamp(next.rightbarMin, 160, 900));
  try {
    if (!storage) return null;
    storage.setItem(SETTINGS_KEY, JSON.stringify(next));
    saveLayoutConfig(storage, { enabled: next.enabled, mode: next.mode, chatWidth: next.chatWidth });
  } catch (e) { return null; }
  return next;
}

/** 读配置：布局三字段走同一解析口；任何异常都回默认，绝不把坏存档抛到启动路径上。 */
function readLayoutConfig(storage) {
  var fields = readLayoutFields(storage);
  return { enabled: fields.enabled, mode: fields.mode, chatWidth: fields.chatWidth };
}

function saveLayoutConfig(storage, cfg) {
  try {
    if (!storage) return false;
    storage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify({
      enabled: cfg.enabled === true,
      mode: LAYOUT_MODES.indexOf(cfg.mode) >= 0 ? cfg.mode : "center",
      chatWidth: Math.round(layoutClamp(cfg.chatWidth, LAYOUT_MIN_CHAT, 900)),
    }));
    return true;
  } catch (e) { return false; }
}

/**
 * 一次性迁移 2.0.20 及更早版本「自动物化」的 center+false。
 *
 * 旧版从未选择布局的用户也会在拖对话宽 / 保存其它设置时被写入
 * enabled:false + mode:"center"；这类记录没有意图标记，按新默认改写成开启。
 * 带标记的显式关闭、以及 right/dock/focus 等非 center 布局原样保留。
 * 只对合并后的迁移前值确实为 false+center 写一次；写后条件不再成立。
 */
function migrateLayoutDefaults(storage) {
  try {
    if (!storage) return false;
    // 新键存在但坏掉时不要迁移：writeSettings 会覆盖它，先保住原档。
    var rawNew = null;
    try { rawNew = storage.getItem(SETTINGS_KEY); } catch (e) { rawNew = null; }
    if (rawNew) {
      var parsedNew = JSON.parse(rawNew);
      if (!parsedNew || typeof parsedNew !== "object") return false;
    }
    // 用合并后的迁移前值判断：旧键 mode=right + 新键缺 mode 仍是 right，不得迁成 center。
    var fields = mergeLayoutFields(storage);
    if (fields.explicit) return false;
    if (fields.enabled !== false) return false;
    if (fields.mode !== "center") return false;
    return !!writeSettings(storage, { enabled: true });
  } catch (e) { return false; }
}

// DSH 0.3 的主会话和嵌入式会话共享 ConversationContent。
// 用 variant 区分两者，避免依赖插槽嵌套层数和宿主生成的类名。
const MAIN_CONVERSATION_CONTENT = '[data-conversation-content][data-conversation-variant="main"]';

/** 优先从主会话确定根节点，旧宿主按 active > hero > 其它 排序。 */
function findConversationRoot(doc) {
  if (!doc || typeof doc.querySelectorAll !== "function") return null;
  var mainRoot = doc.querySelector?.(MAIN_CONVERSATION_CONTENT)?.closest?.("[data-phase]");
  if (mainRoot) return mainRoot;
  var all;
  try { all = doc.querySelectorAll("[data-phase]"); } catch (e) { return null; }
  var best = null;
  var bestRank = Infinity;
  for (var i = 0; i < all.length; i += 1) {
    var el = all[i];
    if (!el || el.tagName === "TEXTAREA" || el.tagName === "INPUT") continue;
    if (!el.children || el.children.length < 1) continue;
    if (/input/i.test(String(el.className || ""))) continue;
    var phase = el.dataset ? el.dataset.phase : null;
    var rank = phase === "active" ? 0 : phase === "hero" ? 1 : 2;
    if (rank < bestRank) { bestRank = rank; best = el; }
  }
  return best;
}

/**
 * 会话内容区：语义属性优先；索引仅作兜底，且**只在有两个及以上子元素时**才用 children[1]。
 *
 * 为什么不再退到 children[0]（真实宿主验收发现的缺陷）：
 *   空会话（hero 态）的 [data-phase] 根只有 1 个子元素，且**没有** [data-conversation-content]；
 *   此时 children[0] 是头部/hero 外壳，挤压它等于把标题区挤歪。
 *   宁可不挤压（返回 null → apply 放弃），也不要挤错元素。
 */
function findConversationBody(root) {
  if (!root) return null;
  try {
    if (typeof root.querySelector === "function") {
      var main = root.querySelector(MAIN_CONVERSATION_CONTENT);
      if (main) return main;
      // DSH 0.3 工厂插槽本身没有布局框。异步挂载期间保留观察器，
      // 不把宽度写到空壳、嵌入会话或标题栏上。
      if (root.querySelector(':scope > [data-slot-factory="conversation.content"]')) return null;
      var byAttr = root.querySelector(":scope > [data-conversation-content]");
      if (byAttr) return byAttr;
    }
  } catch (e) { /* :scope 不被支持时落到索引 */ }
  if (root.children && root.children.length >= 2) return root.children[1] || null;
  return null;
}

/**
 * 解析分栏锚点（照抄 dsh-worktable split.tsx → resolveAnchor / visibleHeaderIn）。
 * 会话根 children = [头部(或零高包装), 内容滚动区]；头是否可见要用真实 rect 判断：
 * 空会话（blank）头部是 display:none，此时按「无头部」处理，上沿取根顶部。
 * 返回的 header 只用于算编辑器上沿 —— 我们**不移动**头部，也就不会把头部裁掉。
 */
function visibleHeaderIn(first) {
  if (!first || typeof first.getBoundingClientRect !== "function") return null;
  try {
    if (first.getBoundingClientRect().height > 0) return first;
  } catch (e) { return null; }
  var all = first.querySelectorAll ? first.querySelectorAll("*") : [];
  for (var i = 0; i < all.length; i += 1) {
    try {
      var r = all[i].getBoundingClientRect();
      if (r.height > 0 && r.width > 0) return all[i];
    } catch (e) { /* 单个元素取不到就跳过 */ }
  }
  return null;
}

function resolveAnchor(root) {
  if (!root || !root.children) return null;
  var first = root.children[0];
  var second = root.children[1];
  var header = (second && first) ? visibleHeaderIn(first) : null;
  return { header: header, viewArea: findConversationBody(root) };
}

/**
 * 纯几何：给列宽/列高与配置，算出要写的两个 margin 与变量值。
 * 硬性：绝不返回负数；放不下时缩到最小并如实报告 fits=false。
 */
function computeLayout(mode, cfg, width, height) {
  var w = Number(width);
  var h = Number(height);
  if (!isFinite(w) || w <= 0) {
    return { ok: false, reason: "no-width", width: 0, height: 0, chatW: 0, marginLeft: "", marginRight: "", fits: false };
  }
  var want = layoutClamp(cfg && cfg.chatWidth, LAYOUT_MIN_CHAT, 900);
  // 内容区最多占满整列（再宽也挤不出去），且至少留 60px 给 squeezed 侧
  var chatW = Math.round(Math.min(want, Math.max(LAYOUT_MIN_CHAT, w - 60)));
  var gap = Math.max(0, w - chatW);
  var side = mode === "right" ? "right" : "left";
  return {
    ok: gap >= 0,
    reason: "ok",
    width: w,
    height: isFinite(h) ? h : 0,
    chatW: chatW,
    // 对话贴右 → 左 margin；对话贴左 → 右 margin（与设计 §3.3 一致）
    marginLeft: side === "left" ? Math.max(0, gap) + "px" : "",
    marginRight: side === "left" ? "" : Math.max(0, gap) + "px",
    fits: gap > 0,
    side: side,
  };
}

/**
 * 舞台矩形：只允许落在宿主真实内容区（右侧让开侧栏、顶部让开标题栏、
 * 不越过右栏/视口）。空间不足时明确返回 ok:false，调用方必须收起舞台，
 * 绝不以 0,0/62vw 的兜底盖住侧栏或输入框。
 */
function fitStageRect(input) {
  var value = input || {};
  var contentLeft = Number(value.contentLeft);
  var contentTop = Number(value.contentTop);
  var contentRight = Number(value.contentRight);
  var contentBottom = Number(value.contentBottom);
  var sidebarRight = Number(value.sidebarRight);
  var headerBottom = Number(value.headerBottom);
  var rightbarLeft = Number(value.rightbarLeft);
  var viewportWidth = Number(value.viewportWidth);
  var viewportHeight = Number(value.viewportHeight);
  var editorWidth = Number(value.editorWidth);
  var left = Math.max(
    isFinite(contentLeft) ? contentLeft : 0,
    isFinite(sidebarRight) ? sidebarRight : 0
  );
  var stageLeft = Number(value.stageLeft);
  if (isFinite(stageLeft)) left = Math.max(left, stageLeft);
  var top = Math.max(
    isFinite(contentTop) ? contentTop : 0,
    isFinite(headerBottom) ? headerBottom : 0
  );
  var rightCandidates = [];
  if (isFinite(contentRight)) rightCandidates.push(contentRight);
  if (isFinite(rightbarLeft) && rightbarLeft > 0) rightCandidates.push(rightbarLeft);
  if (isFinite(viewportWidth) && viewportWidth > 0) rightCandidates.push(viewportWidth);
  var right = rightCandidates.length ? Math.min.apply(Math, rightCandidates) : left;
  var bottomCandidates = [];
  if (isFinite(contentBottom)) bottomCandidates.push(contentBottom);
  if (isFinite(viewportHeight) && viewportHeight > 0) bottomCandidates.push(viewportHeight);
  var bottom = bottomCandidates.length ? Math.min.apply(Math, bottomCandidates) : top;
  var width = Math.min(isFinite(editorWidth) ? Math.max(0, editorWidth) : 0, Math.max(0, right - left));
  var height = Math.max(0, bottom - top);
  if (!(width >= 240) || !(height >= 240)) {
    return { ok: false, reason: "stage-no-room", left: left, top: top, width: width, height: height };
  }
  return { ok: true, left: Math.round(left), top: Math.round(top), width: Math.round(width), height: Math.round(height) };
}

/** 两个视口矩形是否真重叠（只用于“绝不盖住输入框”这条硬边界）。 */
function rectsOverlap(a, b) {
  if (!a || !b) return false;
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/**
 * 中缝手柄的横坐标：必须始终落在「聊天 ↔ 编辑器」的边界上。
 *   · marginLeft 非空 ⇒ 聊天贴右、编辑器在左，边界 = 列左 + 编辑器宽；
 *   · marginLeft 为空 ⇒ 聊天贴左、编辑器在右，边界 = 列左 + 聊天宽。
 * 旧写法无条件再加 editorW，在聊天居左时把手柄推到整列最右边。
 */
function chatBoundaryX(rectLeft, rectWidth, chatW, marginLeft) {
  var editorW = Math.max(0, Number(rectWidth) - Number(chatW));
  // marginLeft 是 CSS 字符串（"900px"）——Number("900px") 是 NaN，
  // 不能拿它当真假判据；只判"是否写了值"。
  var chatOnRight = String(marginLeft == null ? "" : marginLeft).trim() !== "";
  return chatOnRight ? Number(rectLeft) + editorW : Number(rectLeft) + Number(chatW);
}

/**
 * 中缝拖动后的聊天宽度：聊天贴右时向左拖变宽，贴左时向右拖变宽。
 * onLeft 在 pointerdown 时确定，拖拽过程中不换边。
 */
function chatWidthFromDrag(startW, dx, onLeft, minW, maxW) {
  var next = Number(startW) + (onLeft ? Number(dx) : -Number(dx));
  return Math.round(pureClamp(next, minW, maxW));
}

/** 与宿主原生 .handle 同宽；所有竖向热区都只占边界右侧这么宽。 */
var HANDLE_HOT_WIDTH = 8;

/**
 * 竖向分隔线的命中带：[round(边界), round(边界)+8)。
 * 宿主的列滚动条永远在边界左侧；半开区间保证命中区绝不越过边界。
 */
function inHandleHotBand(clientX, boundary) {
  var x = Number(clientX);
  var b = Number(boundary);
  if (!isFinite(x) || !isFinite(b)) return false;
  var start = Math.round(b);
  return x >= start && x < start + HANDLE_HOT_WIDTH;
}

/**
 * 找出会话根里承载输入框（composer）的那个直接子元素。
 * 会话根的结构是 [头部, 内容滚动区, (可选)输入区]；我们只压内容区，
 * 输入区是**另一个孩子**，不一起压就会在窄列里飘出去/塌成竖条。
 */
function findComposerChild(root) {
  if (!root || typeof root.querySelector !== "function") return null;
  try {
    var ed = root.querySelector('[contenteditable="true"]') || root.querySelector("textarea");
    if (!ed) return null;
    var node = ed;
    while (node && node.parentElement && node.parentElement !== root) node = node.parentElement;
    return (node && node.parentElement === root) ? node : null;
  } catch (e) { return null; }
}

/**
 * 找出与「会话根」同一列的输入区（composer）容器。
 * 实测：composer 并不在会话根内部（`data-mp-narrow-chat` 盖不到它），
 * 它是列的另一个孩子；不跟着挤压，窄列里就会塌成一条竖条（输入框实测仅 43px 宽）。
 */
function findComposerInColumn(root) {
  if (!root || !root.parentElement) return null;
  var col = root.parentElement;
  var ed = null;
  try { ed = col.querySelector('[contenteditable="true"]') || col.querySelector("textarea"); } catch (e) { return null; }
  if (!ed) return null;
  var node = ed;
  var guard = 0;
  while (node && node.parentElement && node.parentElement !== col && guard < 40) {
    node = node.parentElement;
    guard += 1;
  }
  if (!node || node.parentElement !== col || node === root) return null;
  return node;
}

/** 比较再写：值没变就不碰 DOM。返回 true 表示确实写了。 */
function writeStyle(el, prop, value) {
  if (!el || !el.style) return false;
  var want = value == null ? "" : String(value);
  var current;
  try { current = el.style.getPropertyValue(prop); } catch (e) { current = ""; }
  if (current === want) return false;
  try {
    if (want === "") el.style.removeProperty(prop);
    else el.style.setProperty(prop, want);
  } catch (e) { return false; }
  return true;
}

/**
 * 引擎实例。doc/win 可注入（测试用）；observers 可注入以免依赖真实 DOM。
 * 状态：root/body/geo 只在 apply 时现取一次，平时不缓存。
 */
// Isolate platform capabilities from geometry. Only Windows has native
// verification for grouped resize observation; other hosts keep two observers.
// Both paths use the same measured geometry and frame-coalesced scheduler.
function createLayoutHostAdapter(doc, win) {
  var platform = "";
  try { platform = doc.documentElement.getAttribute("data-platform") || ""; } catch (e) { /* unknown host */ }
  if (!platform) {
    try { if (/^Win/i.test(win.navigator.platform || "")) platform = "win32"; } catch (e) { /* non-browser */ }
  }
  return {
    platform: platform || "unknown",
    groupResizeTargets: platform === "win32" || platform === "windows",
  };
}

function createLayoutEngine(options) {
  var opts = options || {};
  var doc = opts.doc || (typeof document !== "undefined" ? document : null);
  var win = opts.win || (typeof window !== "undefined" ? window : null);
  var cfg = opts.cfg || LAYOUT_DEFAULTS;
  var ResizeObserverImpl = opts.ResizeObserver || (win && win.ResizeObserver) || null;
  var MutationObserverImpl = opts.MutationObserver || (win && win.MutationObserver) || null;
  var onWarn = typeof opts.onWarn === "function" ? opts.onWarn : function () {};
  var hostAdapter = opts.hostAdapter || createLayoutHostAdapter(doc, win);

  var state = {
    disposed: false,
    active: false,
    root: null,
    body: null,
    composerCard: null,
    saved: null,      // { widthVar, marginLeft, marginRight }
    last: null,       // 上次写入值，用于让位检测
    writes: 0,        // 诊断：真正写入次数
    applies: 0,       // 诊断：apply 调用次数
    negativeMargins: 0,
    yields: 0,
    ro: null,
    mo: null,
    // 拖拽帧的几何缓存：列宽只由本次指针位移改变，拖拽期间用上一帧实测
    // 几何推导，避免每帧在写完样式后再 getBoundingClientRect 强制布局。
    // 松手后的最后一次 apply 会强制重新测量并校正端点。
    geoCache: null,
    commitEcho: 0,
    pendingCommitGeo: null,
    headerRo: null,
    headerMo: null,
    headerStructure: null,
    headerStructureTarget: null,
    headerTarget: null,
    headerHost: null,
    headerDirty: false,
    stageRetry: 0,
  };

  var applyFrame = null;
  var mutationTimer = null;
  function cancelApply() {
    if (applyFrame !== null && win && win.cancelAnimationFrame) win.cancelAnimationFrame(applyFrame);
    applyFrame = null;
  }
  function scheduleStageRetry() {
    if (state.disposed || state.stageRetry >= 3) return;
    state.stageRetry += 1;
    try {
      setTimeout(function () { if (!state.disposed) requestApply(); }, 140);
    } catch (e) { /* 非浏览器测试环境 */ }
  }
  function flush(rectOverride) {
    cancelApply();
    var ok = apply(rectOverride);
    if (ok) observe();
    return ok;
  }
  function requestApply() {
    if (state.disposed || applyFrame !== null) return;
    if (!win || !win.requestAnimationFrame) { flush(); return; }
    applyFrame = win.requestAnimationFrame(function () { applyFrame = null; flush(); });
  }

  function onObservedResize(entries) {
    if (!state.active || state.disposed) return;
    // The drag commit already applied this exact geometry synchronously. Consume
    // only the echo whose root size matches the committed geometry; a real host
    // resize with a different size still schedules a fresh apply.
    if (state.commitEcho > 0) {
      var expected = state.geoCache && state.geoCache.rect;
      var rootEntry = null;
      try {
        for (var i = 0; entries && i < entries.length; i += 1) {
          if (entries[i] && entries[i].target === state.root) { rootEntry = entries[i]; break; }
        }
      } catch (eE) { rootEntry = null; }
      if (rootEntry && expected
          && Math.round(rootEntry.contentRect.width) === expected.width
          && Math.round(rootEntry.contentRect.height) === expected.height) {
        state.commitEcho = 0;
        return;
      }
      state.commitEcho = 0;
    }
    if (handleState.dragging || chatHandleState.dragging) return;
    requestApply();
  }

  function markHeaderChange() {
    if (!state.active || state.disposed) return;
    if (handleState.dragging || chatHandleState.dragging) { state.headerDirty = true; return; }
    requestApply();
  }
  function headerHost(root) {
    if (!root || !root.children) return null;
    var body = state.body;
    var kids = [];
    for (var i = 0; i < root.children.length; i += 1) {
      var el = root.children[i];
      if (!el || el === body || (body && body.contains && body.contains(el)) || (body && el.contains && el.contains(body))) continue;
      kids.push(el);
    }
    for (var j = 0; j < kids.length; j += 1) {
      try { if (kids[j].getBoundingClientRect().height > 0) return kids[j]; } catch (e) { /* try next */ }
    }
    return kids[0] || null;
  }
  function headerGeometryTarget(host) {
    if (!host) return null;
    var body = state.body;
    var target = visibleHeaderIn(host) || host;
    if (!target || target === body || (body && body.contains && body.contains(target))) return null;
    return target;
  }
  function resolveHeader(root) {
    var host = headerHost(root);
    var target = headerGeometryTarget(host);
    var bottom = null, hostHeight = null, hostTop = null, targetHeight = null, targetTop = null;
    if (host) {
      try { var rh = host.getBoundingClientRect(); hostHeight = Math.round(rh.height); hostTop = Math.round(rh.top); } catch (eH) { /* best effort */ }
    }
    if (target) {
      try {
        var r = target.getBoundingClientRect();
        if (r.height > 0) bottom = Math.round(r.bottom);
        targetHeight = Math.round(r.height); targetTop = Math.round(r.top);
      } catch (e) { bottom = null; }
    }
    return { host: host, target: target, bottom: bottom, hostHeight: hostHeight, hostTop: hostTop, targetHeight: targetHeight, targetTop: targetTop };
  }
  function unwatchHeader() {
    if (state.headerRo && state.headerRo.disconnect) { try { state.headerRo.disconnect(); } catch (e) { /* 忽略 */ } }
    if (state.headerMo && state.headerMo.disconnect) { try { state.headerMo.disconnect(); } catch (e) { /* 忽略 */ } }
    if (state.headerStructure && state.headerStructure.disconnect) { try { state.headerStructure.disconnect(); } catch (e) { /* 忽略 */ } }
    state.headerRo = null; state.headerMo = null; state.headerStructure = null; state.headerTarget = null; state.headerHost = null; state.headerStructureTarget = null; state.headerDirty = false;
  }
  function ensureHeaderWatch(root, resolved) {
    if (!root || !root.children) return;
    var host = resolved.host, target = resolved.target;
    // Root direct children only: replacement of the header node must be visible
    // even while root/body identities stay the same. No descendant attrs/style.
    if (state.headerStructureTarget !== root) {
      if (state.headerStructure && state.headerStructure.disconnect) { try { state.headerStructure.disconnect(); } catch (e) { /* 忽略 */ } }
      state.headerStructureTarget = root;
      if (MutationObserverImpl) {
        try {
          state.headerStructure = new MutationObserverImpl(markHeaderChange);
          state.headerStructure.observe(root, { childList: true });
        } catch (e1) { state.headerStructure = null; }
      }
    }
    if (state.headerHost === host && state.headerTarget === target &&
        (state.headerRo || state.headerMo || (!ResizeObserverImpl && !MutationObserverImpl))) {
      state.headerHostHeight = resolved.hostHeight; state.headerHostTop = resolved.hostTop;
      state.headerTargetHeight = resolved.targetHeight; state.headerTargetTop = resolved.targetTop;
      return;
    }
    if (state.headerRo && state.headerRo.disconnect) { try { state.headerRo.disconnect(); } catch (e2) { /* 忽略 */ } }
    state.headerRo = null; state.headerHost = host; state.headerTarget = target;
    state.headerHostHeight = resolved.hostHeight; state.headerHostTop = resolved.hostTop;
    state.headerTargetHeight = resolved.targetHeight; state.headerTargetTop = resolved.targetTop;
    if (state.headerMo && state.headerMo.disconnect) { try { state.headerMo.disconnect(); } catch (e3) { /* 忽略 */ } }
    state.headerMo = null;
    // If the actual header is nested, observe only its direct parent's childList.
    if (target && MutationObserverImpl && target.parentElement && target.parentElement !== root) {
      try {
        state.headerMo = new MutationObserverImpl(markHeaderChange);
        state.headerMo.observe(target.parentElement, { childList: true });
      } catch (e4) { state.headerMo = null; }
    }
    if (ResizeObserverImpl && (host || target)) {
      try {
        state.headerRo = new ResizeObserverImpl(function (entries) {
          if (!state.active || state.disposed) return;
          var changed = false;
          for (var i = 0; i < (entries ? entries.length : 0); i += 1) {
            var en = entries[i], rect = en && en.contentRect;
            if (!rect) { changed = true; break; }
            if (en.target === target && Math.round(rect.height) !== state.headerTargetHeight) changed = true;
            if (en.target === host && Math.round(rect.height) !== state.headerHostHeight) changed = true;
          }
          // Width-only header resizes keep the same top/height baseline; they do
          // not force a fresh geometry read.
          if (changed) markHeaderChange();
        });
        if (host) state.headerRo.observe(host);
        if (target && target !== host) state.headerRo.observe(target);
      } catch (e5) { state.headerRo = null; }
    }
  }

  function readRect(el) {
    try {
      var r = el.getBoundingClientRect();
      return {
        width: Math.round(r.width), height: Math.round(r.height),
        top: Math.round(r.top), left: Math.round(r.left),
        right: Math.round(r.right), bottom: Math.round(r.bottom),
      };
    } catch (e) { return null; }
  }

  /** 收起浮层舞台：挤压没做成（退出文档模式 / 列太窄）时，编辑区绝不能留在屏幕上盖住对话。 */
  function hideStage() {
    try {
      var el = (doc && typeof doc.getElementById === "function") ? doc.getElementById("mp-stage") : null;
      if (el && el.style) {
        if (el.style.display !== "none") el.style.display = "none";
        // 兜底几何也必须是不可见、不可点：绝不以 0,0/62vw 盖住侧栏或顶栏。
        if (el.style.visibility !== "hidden") el.style.visibility = "hidden";
        if (el.style.pointerEvents !== "none") el.style.pointerEvents = "none";
      }
    } catch (e) { /* 拿不到舞台就算了 */ }
    try { positionChatHandle(0, 0, 0, false); } catch (e) { /* 手柄不存在就算了 */ }
    try { positionEdgeHandles(0, 0, 0, 0, false); } catch (e2) { /* 忽略 */ }
  }

  /** 记录打开前的内联原值（只记一次；同元素重锚时不刷新，避免把自写值当原值）。 */
  function rememberOriginal(body) {
    if (state.saved && state.saved.body === body) return;
    state.saved = {
      body: body,
      widthVar: body.style.getPropertyValue(LAYOUT_WIDTH_VAR),
      marginLeft: body.style.getPropertyValue("margin-left"),
      marginRight: body.style.getPropertyValue("margin-right"),
      composer: null,
      composerMarginLeft: "",
      composerMarginRight: "",
    };
  }

  // While the normal body owns a valid explicit chat width, the host column
  // width is an unused fallback. Stop its ancestor updates at this boundary.
  // Keep the root and host declarations intact; never overwrite another owner.
  var columnWidthProperty = "--dsh-conversation-column-width";
  function columnShadowEligible(body, width) {
    return !!body && body.hasAttribute && body.hasAttribute("data-conversation-content")
      && String(body.className || "").indexOf("_embeddedBody") < 0
      && /^(?:\d+(?:\.\d+)?)px$/.test(width) && parseFloat(width) > 0
      && body.style.getPropertyValue(LAYOUT_WIDTH_VAR) === width;
  }
  function releaseColumnShadow(saved) {
    var held = saved && saved.columnShadow;
    if (!held) return;
    saved.columnShadow = null;
    var style = held.body.style;
    // A same-value declaration with a new priority also belongs to its writer.
    if (style.getPropertyValue(columnWidthProperty) !== held.written
        || style.getPropertyPriority(columnWidthProperty) !== held.writtenPriority) return;
    if (held.value) style.setProperty(columnWidthProperty, held.value, held.priority);
    else style.removeProperty(columnWidthProperty);
  }
  function syncColumnShadow(body, width) {
    var saved = state.saved;
    if (!saved || saved.body !== body || saved.columnShadowBlocked) return;
    var held = saved.columnShadow;
    if (held) {
      if (!columnShadowEligible(body, width)
          || body.style.getPropertyValue(columnWidthProperty) !== held.written
          || body.style.getPropertyPriority(columnWidthProperty) !== held.writtenPriority) {
        releaseColumnShadow(saved);
        saved.columnShadowBlocked = true;
      }
      return;
    }
    if (!state.active || !columnShadowEligible(body, width)) return;
    var value = body.style.getPropertyValue(columnWidthProperty);
    var priority = body.style.getPropertyPriority(columnWidthProperty);
    if (value || priority) { saved.columnShadowBlocked = true; return; }
    body.style.setProperty(columnWidthProperty, "0px");
    saved.columnShadow = { body: body, value: value, priority: priority,
      written: "0px", writtenPriority: "" };
    state.writes += 1;
  }

  /** 记录 composer 的原值（只记一次；元素换了就重记）。 */
  function rememberComposerOriginal(el) {
    if (!state.saved || !el) return;
    if (state.saved.composer === el) return;
    state.saved.composer = el;
    state.saved.composerMarginLeft = el.style ? el.style.getPropertyValue("margin-left") : "";
    state.saved.composerMarginRight = el.style ? el.style.getPropertyValue("margin-right") : "";
  }

  function apply(rectOverride) {
    if (state.disposed) return false;
    state.applies += 1;
    // ① 只有文档工作台／浮层编辑区打开时才挤压对话；
    //    否则一进首页就把对话推到右边（用户报的"没点 Markdown 对话却跑右边了"）。
    var squeezing = squeezeForTests === true
      || (typeof docsModeOn !== "undefined" && docsModeOn === true)
      || (typeof overlayDoc !== "undefined" && !!overlayDoc);
    // 视口太窄时**完全不挤压**：实测 ~1013 CSS 下列宽不够，挤压算出来的 margin 会把
    // 对话内容整块推出可视区（页面看起来全空）。这里直接放弃挤压、交还宿主。
    try {
      var vwNow2 = Math.max(0, Math.round(Number((win && win.innerWidth) || (doc && doc.documentElement && doc.documentElement.clientWidth) || 0) || 0));
      if (squeezing && vwNow2 > 0 && vwNow2 < 1024) {
        state.reason = "viewport-narrow";
        hideStage();
        if (state.active) restore();
        return false;
      }
    } catch (eVN) { /* 忽略 */ }
    if (!squeezing || workbenchParked) { state.reason = "not-squeezing"; hideStage(); if (state.active) restore(); return false; }
    var root = findConversationRoot(doc);
    if (!root) { state.reason = "no-root"; hideStage(); if (state.active) restore(); return false; }
    var body = findConversationBody(root);
    if (!body) { state.reason = "no-body"; hideStage(); if (state.active) restore(); return false; }
    // A Files tab can already be expanded before the first Markdown opens.
    // Bootstrap its sizing lease before measuring the conversation column;
    // subsequent frames reuse the pin and never repaint handles here.
    if(handleFloorInstalled) {
      var initialFrame=handleFrame(handleState.frame);
      if(initialFrame && !isPinned(initialFrame)) { paintHandles(); watchPinned(); }
    }
    var trackNow = { sb: Math.round(Number(handleState.sb) || 0), rb: Math.round(Number(handleState.rb) || 0) };
    var dragActive = !!(handleState.dragging || chatHandleState.dragging);
    var commitOverride = rectOverride && rectOverride.rect ? rectOverride : null;
    // An explicit commit rect consumes any older one-shot cache. The cache is
    // only valid for the same root/body identity and the same root rect; a
    // remount, a size change, or a parent shift must fall back to fresh layout.
    if (commitOverride) state.pendingCommitGeo = null;
    if (!commitOverride && state.pendingCommitGeo) {
      var pending = state.pendingCommitGeo;
      state.pendingCommitGeo = null;
      var pendingGeo = pending && pending.geo ? pending.geo : pending;
      var pendingRect = pending && pending.rect ? pending.rect : (pendingGeo && pendingGeo.rect) || null;
      var immediate = !!(pending && pending.immediate === true);
      // An immediate commit was measured in this same synchronous release. Do
      // not force a read-after-write barrier for the adapter that calls
      // engine.flush() with no argument. Identity still has to match.
      var currentRect = !immediate && pending && pending.root ? readRect(root) : null;
      if (pending && pending.root === root && pending.body === body
          && (immediate || (currentRect && pendingRect
            && Math.round(currentRect.width) === Math.round(pendingRect.width)
            && Math.round(currentRect.height) === Math.round(pendingRect.height)
            && Math.round(currentRect.top) === Math.round(pendingRect.top)
            && Math.round(currentRect.left) === Math.round(pendingRect.left)))) {
        commitOverride = pendingGeo;
      }
    }
    var derivedGeo = null;
    if (!commitOverride && dragActive && state.geoCache && state.geoCache.root === root && state.geoCache.body === body) {
      var gc = state.geoCache;
      var dsb = trackNow.sb - gc.sb;
      var drb = trackNow.rb - gc.rb;
      derivedGeo = {
        rect: {
          width: gc.rect.width - dsb - drb,
          height: gc.rect.height,
          top: gc.rect.top,
          left: gc.rect.left + dsb,
          right: gc.rect.right - drb,
          bottom: gc.rect.bottom,
        },
        topEdge: gc.topEdge,
        leftEdgeX: gc.leftEdgeX + dsb,
        rightEdgeX: gc.rightEdgeX - drb,
      };
      // 推导值只在仍为正向列宽时使用；异常形状让下一次真测量兜底。
      if (!(derivedGeo.rect.width > 0)) derivedGeo = null;
    }
    var rect = commitOverride ? commitOverride.rect : (derivedGeo ? derivedGeo.rect : readRect(root));
    if (!rect || rect.width <= 0) { state.reason = "bad-rect"; hideStage(); if (state.active) restore(); return false; }

    var geo = computeLayout(cfg.mode, cfg, rect.width, rect.height);
    if (!geo.ok) return false;
    if (geo.chatW <= 0) { state.negativeMargins += 1; return false; }
    // 宿主列宽会变（右栏打开/收起、窗口缩放）。挤压必须按**当前**宽度重算并钳制，
    // 绝不沿用旧值 —— 否则 padding 大于可用宽度，对话会被挤到左边盖住编辑区。
    var ROOM_MIN_EDITOR = 240;   // 编辑区最少留 240（实测窗口 520 宽时仍要能挤压；420 会把窄窗口直接判死）
    var maxChat = rect.width - ROOM_MIN_EDITOR;
    if (maxChat < LAYOUT_MIN_CHAT) {
      state.reason = "too-narrow";
      // 关键：挤压放弃时必须把浮层舞台一起收起来，否则编辑区会浮在没被挤开的对话上面。
      hideStage();
      if (state.active) restore();
      return false;
    }   // 太窄，放弃挤压
    if (geo.chatW > maxChat) {
      // 钳位重建 geo 时必须沿用原来的 side：mode="right"（对话贴右）要写 margin-left，
      // mode 贴左则写 margin-right。以前这里硬编码 marginLeft，会把舞台翻到错误一侧。
      var gapC = Math.max(0, rect.width - maxChat);
      var sideC = geo.side || "left";
      geo = {
        ok: true,
        mode: geo.mode,
        side: sideC,
        chatW: maxChat,
        marginLeft: sideC === "left" ? gapC + "px" : "",
        marginRight: sideC === "left" ? "" : gapC + "px",
        height: rect.height,
        fits: gapC > 0,
      };
    }

    if ((state.root && state.root !== root) || (state.body && state.body !== body)) restore();
    rememberOriginal(body);
    state.root = root;
    state.body = body;
    // Set before measuring the header: both the stage and its divider must
    // start below the rendered row, including on the very first open.
    if (root.getAttribute && root.setAttribute) {
      var chrome = cfg.compactChrome === false ? null : (rect.width >= 680 ? "wide" : "narrow");
      if (root.getAttribute("data-mp-chrome") !== chrome) {
        if (chrome) root.setAttribute("data-mp-chrome", chrome);
        else root.removeAttribute("data-mp-chrome");
      }
    }
    var headerResolved = null;
    if (!commitOverride && !derivedGeo) {
      headerResolved = resolveHeader(root);
      ensureHeaderWatch(root, headerResolved);
    }

    var topEdge = rect.top;
    var leftEdgeX = rect.left;
    var rightEdgeX = rect.left + rect.width - (geo.marginLeft ? geo.chatW : 0);
    if (commitOverride) {
      if (Number.isFinite(commitOverride.topEdge)) topEdge = commitOverride.topEdge;
      if (Number.isFinite(commitOverride.leftEdgeX)) leftEdgeX = commitOverride.leftEdgeX;
      if (Number.isFinite(commitOverride.rightEdgeX)) rightEdgeX = commitOverride.rightEdgeX;
    } else if (derivedGeo) {
      topEdge = derivedGeo.topEdge;
      leftEdgeX = derivedGeo.leftEdgeX;
      rightEdgeX = derivedGeo.rightEdgeX;
    } else {
      if (headerResolved && Number.isFinite(headerResolved.bottom) && headerResolved.bottom > rect.top
          && headerResolved.bottom <= rect.bottom) topEdge = headerResolved.bottom;
      // 边界坐标优先取「宿主列元素的实测边」——比 rect.left 更贴合视觉缝隙
      try {
        var sbColE = frameCol("sidebar");
        if (sbColE) {
          var sbR = sbColE.getBoundingClientRect();
          if (sbR && sbR.width > 0) leftEdgeX = sbR.right;
        }
        var rbColE = frameCol("rightbar");
        if (rbColE) {
          var rbR = rbColE.getBoundingClientRect();
          if (rbR && rbR.width > 4) rightEdgeX = rbR.left;
        }
      } catch (eCol) { /* 用 rect 兜底 */ }
    }

    // ① 钉内容宽：写在 body 上（§3.6）。写在根上会被宿主 publishWidths 覆盖。
    if (writeStyle(body, LAYOUT_WIDTH_VAR, geo.chatW + "px")) state.writes += 1;

    // ② 挤压：照抄 dsh-worktable 的「会话内容区 margin」契约（split.tsx applyMargin）。
    //    gap = 列宽 − 对话宽，只写实际会话内容区的 margin-left/right；
    //    绝不碰会话根的 padding / 宽高 —— 宿主重渲染或换列宽时不会残留错值。
    if (writeStyle(body, "margin-left", geo.marginLeft)) state.writes += 1;
    if (writeStyle(body, "margin-right", geo.marginRight)) state.writes += 1;

    // ②-b 输入区（composer）是会话根的**另一个孩子**，不跟着挤压的话，
    //     窄列里它会飘到列外、塌成一条竖条（用户实测）。这里把它一起挤。
    // 输入区不单独挤压：实测给 composer 加 margin 会让它塌成 43px 竖条（宿主内部布局所致）。
    // ── 临时诊断（验证完即删）：把 composer 的祖先链（类名+宽度）发给宿主，落到 %TEMP%\mp-diag.json
    try {
      if (typeof window !== "undefined" && window.location && String(window.location.search).indexOf("mpdiag=1") >= 0) {
        var edEl = null;
        try { edEl = root.querySelector('[contenteditable="true"]'); } catch (eD0) { edEl = null; }
        if (!edEl) { try { edEl = doc.querySelector('[class*="_input"]'); } catch (eD1) { edEl = null; } }
        if (edEl) {
          var chain = [];
          var nEl = edEl;
          var guardD = 0;
          while (nEl && guardD < 14) {
            var rD = null;
            try { rD = nEl.getBoundingClientRect(); } catch (eD2) { rD = null; }
            chain.push({
              tag: String(nEl.tagName || ""),
              cls: String(nEl.className || "").slice(0, 80),
              w: rD ? Math.round(rD.width) : -1,
              h: rD ? Math.round(rD.height) : -1,
              x: rD ? Math.round(rD.left) : -1,
              ml: nEl.style ? nEl.style.marginLeft : "",
              disp: (function () { try { return getComputedStyle(nEl).display; } catch (e) { return ""; } })(),
              fd: (function () { try { return getComputedStyle(nEl).flexDirection; } catch (e) { return ""; } })()
            });
            nEl = nEl.parentElement;
            guardD += 1;
          }
          try {
            fetch("/dsh-markdown-editor-typora/api/diag", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ kind: "composer-chain", chatW: geo.chatW, colW: rect.width, chain: chain })
            });
          } catch (eD3) { /* 忽略 */ }
        }
      }
    } catch (eD4) { /* 忽略 */ }

    // ③ 浮层舞台几何：编辑器占对话之外的那块（与 gap 严格同宽，不抢对话的位置）
    var stageEl = null;
    try { stageEl = (doc && typeof doc.getElementById === "function") ? doc.getElementById("mp-stage") : null; } catch (e) { stageEl = null; }
    var editorW = Math.max(0, rect.width - geo.chatW);
    // F2：编辑区放不下时若继续画舞台，用户看到的是"编辑器整块变白（工具栏/正文全没）"。
    // 宁可收起舞台 + 还原挤压，让对话恢复正常排版。
    if (editorW < 240) {
      state.reason = "editor-too-small";
      hideStage();
      if (state.active) restore();
      return false;
    }
    var chatOnRight = !!geo.marginLeft;                 // 对话被推到右 ⇒ 编辑器在左
    var stageLeftWanted = chatOnRight ? rect.left : rect.left + geo.chatW;
    var viewportW = 0, viewportH = 0;
    try {
      viewportW = Math.round(Number((win && win.innerWidth) || 0) || 0);
      viewportH = Math.round(Number((win && win.innerHeight) || 0) || 0);
    } catch (eV) { /* 非浏览器测试环境 */ }
    var contentRight = isFinite(rightEdgeX) && rightEdgeX > rect.left ? rightEdgeX : rect.right;
    if (!isFinite(contentRight)) contentRight = rect.left + rect.width;
    var contentBottom = isFinite(rect.bottom) ? rect.bottom : rect.top + rect.height;
    var fitInput = {
      // 真实宿主内容区：右侧让开侧栏，顶部让开标题栏，右侧让开右栏/视口。
      contentLeft: rect.left,
      contentTop: topEdge,
      contentRight: contentRight,
      contentBottom: contentBottom,
      sidebarRight: leftEdgeX,
      headerBottom: topEdge,
      rightbarLeft: isFinite(rightEdgeX) && rightEdgeX > rect.left ? rightEdgeX : null,
      viewportWidth: viewportW,
      viewportHeight: viewportH,
      editorWidth: editorW,
      stageLeft: stageLeftWanted,
    };
    var fit = fitStageRect(fitInput);
    if (!fit.ok) {
      // 空间真的不足：明确收起舞台，保留侧栏/标题栏/输入框，绝不让 fixed 0,0
      // 的兜底盖住界面。下一次几何变化会重新尝试。
      state.reason = fit.reason;
      hideStage();
      if (state.active) restore();
      scheduleStageRetry();
      return false;
    }
    // 首页的 composer 也在内容区里。挤压成功后它应落在对话列；若宿主没有
    // 跟着移动，就绝不让编辑器盖住输入框（宁可收起并交还宿主排版）。
    var composerEl = null;
    try {
      composerEl = body.querySelector?.("[data-composer-card]") || body.querySelector?.("[data-composer-input]")
        || doc.querySelector("[data-composer-card]") || doc.querySelector("[data-composer-input]");
    } catch (eC) { composerEl = null; }
    state.composerCard = composerEl && composerEl !== root && !composerEl.contains?.(body) ? composerEl : null;
    var composerRect = composerEl ? readRect(composerEl) : null;
    var stageRect = {
      left: fit.left, top: fit.top,
      right: fit.left + fit.width, bottom: fit.top + fit.height,
    };
    if (composerRect && rectsOverlap(stageRect, composerRect)) {
      state.reason = "composer-overlap";
      hideStage();
      if (state.active) restore();
      scheduleStageRetry();
      return false;
    }
    if (stageEl) {
      if (stageEl.style) {
        if (stageEl.style.display === "none") stageEl.style.display = "flex";   // 恢复上一步收起过的舞台
        // 兜底样式是 visibility:hidden；几何确认后才允许出现。
        if (stageEl.style.visibility !== "visible") stageEl.style.visibility = "visible";
        if (stageEl.style.pointerEvents !== "auto") stageEl.style.pointerEvents = "auto";
      }
      if (writeStyle(stageEl, "left", fit.left + "px")) state.writes += 1;
      if (writeStyle(stageEl, "top", fit.top + "px")) state.writes += 1;
      if (writeStyle(stageEl, "width", fit.width + "px")) state.writes += 1;
      if (writeStyle(stageEl, "height", fit.height + "px")) state.writes += 1;
    }
    // 中间那道手柄（对话列边界）跟着编辑区右沿走
    try {
      // 中缝必须落在"聊天 ↔ 编辑器"的边界上（两种位置模式都成立）。
      var handleX = chatBoundaryX(rect.left, rect.width, geo.chatW, geo.marginLeft);
      positionChatHandle(handleX, fit.top, fit.height, !!(stageEl && fit.width > 0));
    } catch (e) { /* 手柄定位失败不影响挤压 */ }

    // 左右边界也用浮层热区（iframe 会盖住真手柄，见 ensureEdgeHandle 注释）。
    // 注意：**独立 try**，不能挂在上面那段里 —— 中间手柄一旦抛错，这段就被跳过，
    // 左边界又会"拖不动"（实测踩过）。
    try {
      bindEdgeHandles();
      // 热区与舞台是否可见无关：只要在挤压（docs 模式），左右边界就该能拖。
      positionEdgeHandles(leftEdgeX, rightEdgeX, rect.top, Math.max(0, rect.height), true);
      // The host owns the sticky composer seat and its scroll clearance.
      // Its body contains both history and composer; using that body's height
      // as padding moves the composer outside the viewport and survives close.
      // Geometry changes schedule a fresh apply; never replay stale edge positions.
      traceHandle("edge-place", { left: Math.round(leftEdgeX), right: Math.round(rightEdgeX), rootLeft: Math.round(rect.left) });
    } catch (eEdge) { /* 忽略 */ }


    // ④ 会话头：不再做"平移对齐"。
    //    之前把 Chat/Trajectory 那一条用 translateX 平移到对话列上方，
    //    结果拖中间手柄时它会跟着一路跑（用户实测：越拖越跑，还伴随抖动）。
    //    标签栏本来就属于会话头，跟着挤压自然走即可，这里只负责把历史位移清掉。
    try {
      if (state.saved && state.saved.strip) {
        try { writeStyle(state.saved.strip, "transform", state.saved.stripTransform || ""); } catch (e0) { /* 忽略 */ }
        state.saved.strip = null;
        state.saved.stripTransform = "";
      }
    } catch (e) { /* 头部对齐失败不影响挤压 */ }

    state.last = {
      marginLeft: body.style.getPropertyValue("margin-left"),
      marginRight: body.style.getPropertyValue("margin-right"),
      widthVar: geo.chatW + "px",
    };
    state.active = true;
    state.reason = "ok";
    state.stageRetry = 0;
    // 记录本帧采用的几何；拖拽帧用它 + 已知列宽增量推导，免掉每帧强制布局。
    state.geoCache = {
      root: root, body: body,
      rect: { width: rect.width, height: rect.height, top: rect.top, left: rect.left, right: rect.right, bottom: rect.bottom },
      topEdge: topEdge, leftEdgeX: leftEdgeX, rightEdgeX: rightEdgeX,
      sb: trackNow.sb, rb: trackNow.rb,
    };
    syncColumnShadow(body, geo.chatW + "px");
    // 窄列排版修正：列宽低于阈值时挂标记。会话根上挂 data-mp-narrow-chat，
    // frame 上挂 data-mp-narrow-frame —— composer 在会话根**之外**，只有 frame 上的标记盖得到它。
    try {
      ensureNarrowChatStyle(doc);
      removeStageHandleStyle(doc);
      var frameForMark = null;
      try { frameForMark = root.closest ? root.closest('[class*="_frame"]') : null; } catch (eFM) { frameForMark = null; }
      var isNarrow = geo.chatW < NARROW_CHAT_PX;
      // 只要在挤压（docs 模式）就给 frame 挂标记：输入框对齐、表头并行的 CSS 都挂在这个标记下。
      try {
        if (frameForMark) {
          if (frameForMark.getAttribute("data-mp-squeezed") === null) frameForMark.setAttribute("data-mp-squeezed", "");
        }
      } catch (eSQ) { /* 忽略 */ }
      if (isNarrow) {
        if (root.getAttribute("data-mp-narrow-chat") === null) root.setAttribute("data-mp-narrow-chat", "");
        if (frameForMark && frameForMark.getAttribute("data-mp-narrow-frame") === null) frameForMark.setAttribute("data-mp-narrow-frame", "");
      } else {
        if (root.getAttribute("data-mp-narrow-chat") !== null) root.removeAttribute("data-mp-narrow-chat");
        if (frameForMark && frameForMark.getAttribute("data-mp-narrow-frame") !== null) frameForMark.removeAttribute("data-mp-narrow-frame");
      }
    } catch (e) { /* 标记挂不上不影响挤压 */ }
    try { if (root.setAttribute) if (root.getAttribute(LAYOUT_FLAG_ATTR) !== "on") root.setAttribute(LAYOUT_FLAG_ATTR, "on"); } catch (e) { /* 忽略 */ }
    return true;
  }

  /** 还原：只还原我们自己动过的三个内联样式，其它一概不碰。 */
  function restore() {
    cancelApply();
    if (mutationTimer !== null) { clearTimeout(mutationTimer); mutationTimer = null; }
    hideStage();   // 舞台只由 apply() 亮起；还原时先收起来，杜绝"对话没挤、编辑区还压在上面"
    var body = state.body;
    var saved = state.saved;
    if (body && saved && saved.body === body) {
      releaseColumnShadow(saved);
      writeStyle(body, LAYOUT_WIDTH_VAR, saved.widthVar || "");
      writeStyle(body, "margin-left", saved.marginLeft || "");
      writeStyle(body, "margin-right", saved.marginRight || "");
    }
    // composer 的 margin 也要还原，否则退出文档模式后输入区会偏在右边
    if (saved && saved.composer) {
      try {
        writeStyle(saved.composer, "margin-left", saved.composerMarginLeft || "");
        writeStyle(saved.composer, "margin-right", saved.composerMarginRight || "");
      } catch (eC2) { /* 元素没了就算了 */ }
      saved.composer = null;
    }
    if (saved && saved.strip) {
      writeStyle(saved.strip, "transform", saved.stripTransform || "");
    }
    if (saved && saved.root) {
      writeStyle(saved.root, "padding-left", saved.paddingLeft || "");
      writeStyle(saved.root, "padding-right", saved.paddingRight || "");
    }
    if (state.root) {
      try { if (state.root.removeAttribute) state.root.removeAttribute(LAYOUT_FLAG_ATTR); } catch (e) { /* 忽略 */ }
      try { state.root.removeAttribute("data-mp-chrome"); } catch (e) { /* detached */ }
      try { if (state.root.removeAttribute) state.root.removeAttribute("data-mp-narrow-chat"); } catch (e) { /* 忽略 */ }
      try {
        var frameR = state.root.closest ? state.root.closest('[class*="_frame"]') : null;
        if (frameR && frameR.removeAttribute) frameR.removeAttribute("data-mp-narrow-frame");
        if (frameR && frameR.removeAttribute) frameR.removeAttribute("data-mp-squeezed");
      } catch (eFR) { /* 忽略 */ }
    }
    if (state.ro && state.ro.disconnect) { try { state.ro.disconnect(); } catch (e) { /* 忽略 */ } }
    if (state.mo && state.mo.disconnect) { try { state.mo.disconnect(); } catch (e) { /* 忽略 */ } }
    unwatchHeader();
    state.ro = null;
    state.mo = null;
    if (state.parentRo && state.parentRo.disconnect) { try { state.parentRo.disconnect(); } catch (e) { /* 忽略 */ } }
    state.parentRo = null;
    if (state.heal && state.heal.disconnect) { try { state.heal.disconnect(); } catch (e) { /* 忽略 */ } }
    state.heal = null;
    state.active = false;
    state.root = null;
    state.body = null;
    state.composerCard = null;
    state.saved = null;
    state.last = null;
    state.geoCache = null;
    state.pendingCommitGeo = null;
  }

  /**
   * 让位：别人改了我们写过的 margin 就自动关闭（多插件共存礼貌协议）。
   * 返回 true 表示检测到外部改写并已让位。
   */
  function checkYield() {
    if (!state.active || !state.body || !state.last) return false;
    // 挤压写在「会话内容区」的 margin 上（worktable 契约），让位协议就看这两个值。
    var ml = state.body.style.getPropertyValue("margin-left");
    var mr = state.body.style.getPropertyValue("margin-right");
    if (ml !== state.last.marginLeft || mr !== state.last.marginRight) {
      state.yields += 1;
      restore();
      return true;
    }
    return false;
  }

  /**
   * 聊天流式输出会持续往会话内容区里追加/替换文本节点；这些 mutation 不可能
   * 换掉 conversation root/body。旧观察器对每个 mutation 都唤醒 100ms tick，
   * tick 又做一次全文档 `[data-phase]` 查询 —— 长会话里这是纯放大。
   *
   * 只把"可能改变锚点"的 mutation 放行：
   *  - data-phase / data-conversation-content 属性变化（但 body 内部属性不算）；
   *  - 直接落在 root 上的 childList（body/header 被换）；
   *  - 新增/移除的节点本身是 root/body，或包含 root/body 锚点（宿主重挂载）。
   * 流式消息追加在 body 内部，target 在 body 内时直接 continue，不扫描其子树。
   *
   * 失败的输入形态（不是数组/节点无方法）按"可能相关"处理，宁可多一次 tick。
   */
  function mutationTouchesConversation(mutations) {
    if (!mutations || typeof mutations.length !== "number") return true;
    for (var i = 0; i < mutations.length; i += 1) {
      var m = mutations[i];
      if (!m) return true;
      // Attribute mutations only matter on the root/body anchors themselves.
      if (m.type === "attributes") {
        if (state.body && m.target !== state.body && state.body.contains && state.body.contains(m.target)) continue;
        return true;
      }
      if (state.root && m.target === state.root) return true;
      // Fast path: everything inside the current body is chat content. A streamed
      // message can never replace the conversation root/body from inside it, so
      // skip the added/removed-node scan entirely on the hot path.
      if (state.body && m.target && m.target !== state.root && state.body.contains && state.body.contains(m.target)) continue;
      // The composer is a sibling of the transcript on some hosts. Its draft
      // and suggestion menu cannot replace either of the outer layout anchors.
      if (state.composerCard?.contains?.(m.target)) continue;
      var lists = [m.addedNodes, m.removedNodes];
      for (var k = 0; k < lists.length; k += 1) {
        var nodes = lists[k] || [];
        for (var j = 0; j < nodes.length; j += 1) {
          var node = nodes[j];
          if (!node || node.nodeType !== 1) continue;
          if (node === state.root || node === state.body) return true;
          try {
            if (node.matches && (node.matches("[data-phase]") || node.matches("[data-conversation-content]"))) return true;
            if (node.querySelector && (node.querySelector("[data-phase]") || node.querySelector("[data-conversation-content]"))) return true;
          } catch (e) { return true; }
        }
      }
    }
    return false;
  }

  /** 挂观察器：只观察"根是否被换"，且 rAF + 100ms 合并（流式输出期不放大）。 */
  function observe() {
    if (!state.active) return;
    var parent = state.root && state.root.parentElement;
    if (state.parentRo && state.parentTarget !== parent) {
      if (state.ro && state.ro !== state.parentRo) state.ro.disconnect();
      state.parentRo.disconnect(); state.parentRo = null; state.ro = null;
    }
    // 右栏开关改的是网格列宽，会话根自身不一定触发 RO；同时观察父容器。
    if (ResizeObserverImpl && state.root && !state.ro) {
      try {
        state.ro = new ResizeObserverImpl(onObservedResize);
        state.ro.observe(state.root);
        // One Windows observer owns both targets, reducing registrations and
        // duplicate callbacks. Geometry still commits through the existing RAF.
        if (parent) {
          state.parentRo = hostAdapter.groupResizeTargets ? state.ro : new ResizeObserverImpl(onObservedResize);
          state.parentRo.observe(parent);
          state.parentTarget = parent;
        }
      } catch (e) { onWarn("layout: ResizeObserver 挂载失败", e); }
    }
    // 自愈：宿主重渲染可能抹掉我们写的 margin（右栏开关、会话重挂载都会发生）。
    // 只监听内容区自身的 style 变化，值与我们最后一次写入不一致就立刻补写回来。
    if (MutationObserverImpl && state.body && !state.heal) {
      try {
        state.heal = new MutationObserverImpl(function () {
          if (!state.active || !state.body || !state.last) return;
          if (!state.body.isConnected) { requestApply(); return; }
          // If our prerequisite or boundary is taken over, release before any
          // fallback width can be used. Do not reclaim it in this body lifetime.
          if (state.saved && state.saved.columnShadow) syncColumnShadow(state.body, state.last.widthVar);
          var ml = state.body.style.getPropertyValue("margin-left");
          var mr = state.body.style.getPropertyValue("margin-right");
          if (ml === state.last.marginLeft && mr === state.last.marginRight) return;
          requestApply();
        });
        state.heal.observe(state.body, { attributes: true, attributeFilter: ["style"] });
      } catch (e) { onWarn("layout: 自愈观察器挂载失败", e); }
    }
    if (MutationObserverImpl && doc && doc.body && !state.mo) {
      var lastRun = 0;
      try {
        state.mo = new MutationObserverImpl(function (mutations) {
          if (!state.active) return;
          if (onWarn.noop) return;
          if (!mutationTouchesConversation(mutations)) return;
          var now = (win && win.performance && win.performance.now) ? win.performance.now() : Date.now();
          if (now - lastRun < 100) {
            if (mutationTimer === null) {
              mutationTimer = setTimeout(function () {
                mutationTimer = null;
                lastRun = (win && win.performance && win.performance.now) ? win.performance.now() : Date.now();
                tick();
              }, 100 - (now - lastRun));
            }
            return;
          }
          lastRun = now;
          tick();
        });
        state.mo.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-phase", "data-conversation-content", "data-conversation-variant"] });
      } catch (e) { onWarn("layout: MutationObserver 挂载失败", e); }
      var tick = function () {
        if (!state.active) return;
        if (checkYield()) return;
        var current = findConversationRoot(doc);
        if (!current) return;
        // Never treat "old body still contains itself" as proof of identity:
        // data-conversation-content can move to a sibling while the old body
        // remains in the DOM. This tick only runs for non-stream/anchor
        // mutations now, so one identity query is cheap and required here.
        if (current !== state.root || findConversationBody(current) !== state.body) requestApply();
      };
    }
  }

  /** 根被换（切会话 / hero→active）：旧身体还原 → 新根重绑 → 重新挤压。 */
  function rebind() {
    var oldBody = state.body;
    var saved = state.saved;
    if (oldBody && saved && saved.body === oldBody) {
      releaseColumnShadow(saved);
      writeStyle(oldBody, LAYOUT_WIDTH_VAR, saved.widthVar || "");
      writeStyle(oldBody, "margin-left", saved.marginLeft || "");
      writeStyle(oldBody, "margin-right", saved.marginRight || "");
    }
    state.saved = null;
    state.last = null;
    state.body = null;
    state.root = null;
    state.composerCard = null;
    unwatchHeader();
    if (state.ro && state.ro.disconnect) { try { state.ro.disconnect(); } catch (e) { /* 忽略 */ } }
    state.ro = null;
    if (state.heal && state.heal.disconnect) { try { state.heal.disconnect(); } catch (e) { /* 忽略 */ } }
    state.heal = null;
    state.active = false;
    state.pendingCommitGeo = null;
    if (apply()) observe();
  }

  /**
   * Measure the root once BEFORE the commit writes. The returned geometry is
   * the final pin geometry derived from the fresh root rect plus the exact
   * sidebar/rightbar delta, so apply() does not have to read layout back after
   * writing the pinned grid. Returns null when there is no trustworthy cache.
   */
  function measureCommit() {
    if (state.disposed || !state.active || !state.root || !state.geoCache) return null;
    if (!state.body || !state.body.isConnected) return null;
    var currentRoot = findConversationRoot(doc);
    if (!currentRoot || currentRoot !== state.root) return null;
    var rect = readRect(state.root);
    if (!rect) return null;
    var gc = state.geoCache;
    var sb = Math.round(Number(handleState.sb) || 0);
    var rb = Math.round(Number(handleState.rb) || 0);
    var dsb = sb - gc.sb;
    var drb = rb - gc.rb;
    var width = rect.width - dsb - drb;
    if (!(width > 0)) return null;
    return {
      rect: {
        width: width, height: rect.height, top: rect.top,
        left: rect.left + dsb, right: rect.right - drb, bottom: rect.bottom,
      },
      topEdge: gc.topEdge,
      leftEdgeX: gc.leftEdgeX + dsb,
      rightEdgeX: gc.rightEdgeX - drb,
    };
  }

  function suppressResizeEcho() {
    state.commitEcho = 1;
  }

  function snapshot() {
    return {
      active: state.active,
      reason: state.reason || "",
      writes: state.writes,
      applies: state.applies,
      negativeMargins: state.negativeMargins,
      yields: state.yields,
      chatW: state.last ? parseInt(state.last.widthVar, 10) : 0,
      marginLeft: state.last ? state.last.marginLeft : "",
      marginRight: state.last ? state.last.marginRight : "",
      hasRoot: !!state.root,
      hasBody: !!state.body,
    };
  }

  return {
    apply: apply,
    requestApply: requestApply,
    cancelPendingApply: cancelApply,
    flush: flush,
    measureCommit: measureCommit,
    observedRoot: function () { return state.active && state.root?.isConnected ? state.root : null; },
    suppressResizeEcho: suppressResizeEcho,
    releaseHeaderDirty: function () {
      if (!state.headerDirty) return;
      // flushHandleMove is also called by queueHandleMove on every drag frame.
      // Only the final up/endAllDrag path (dragging already false) consumes it.
      if (handleState.dragging || chatHandleState.dragging) return;
      state.headerDirty = false;
      requestApply();
    },
    setCommitGeo: function (geo, immediate) {
      state.pendingCommitGeo = geo ? { geo: geo, root: state.root, body: state.body, rect: geo.rect || null, immediate: immediate === true } : null;
      // One event-loop turn only: a cache nobody consumed must not leak into a
      // later frame where the root/body/geometry may have moved.
      if (state.pendingCommitGeo && state.pendingCommitGeo.immediate) {
        var token = state.pendingCommitGeo;
        Promise.resolve().then(function () { if (state.pendingCommitGeo === token) state.pendingCommitGeo = null; });
      }
    },
    restore: restore,
    dispose: function () { if (!state.disposed) { state.disposed = true; restore(); } },
    observe: observe,
    checkYield: checkYield,
    snapshot: snapshot,
    /** 侧栏手柄拖动时实时改对话宽度用：只改闭包里的 cfg，下一次 apply 立刻生效。 */
    updateCfg: function (next) {
      if (next && typeof next === "object") {
        for (var k in next) {
          if (Object.prototype.hasOwnProperty.call(next, k)) cfg[k] = next[k];
        }
      }
      return cfg;
    },
    // 测试出口
    __internals: { computeLayout: computeLayout, writeStyle: writeStyle },
  };
}

/**
 * 等会话根出现再激活（一次性 MutationObserver + 单次超时，不轮询）。
 * 场景：用户先看到 onboarding / 还没有任何会话，此时 [data-phase] 根本不存在；
 * 如果只在加载瞬间尝试一次，布局永远不会激活（实测缺陷）。
 * 返回一个 stop()，调用方在卸载时用它收尾。
 */
const NARROW_CHAT_PX = 360;
// 窄列排版"修正"已停用（方案 v3 的教训）：
//   · 对话列下限提到 300 之后，宿主自己的排版是正常的（换行、卡片、输入框都没问题）；
//   · 之前那一堆 `overflow-wrap:anywhere` / `min-width:0` / `max-width:100%` 规则
//     反而把 composer 挤成 43px 的竖条、把英文拆成一字一行 —— 实测（关掉整组 CSS 即恢复正常）。
// 保留常量与注入点，方便将来某个具体控件真出问题时**单条**加回来，而不是整组。
// 窄列下**只**处理输入区那一行的控件排版：宿主按钮是固定尺寸，列一窄就换行占两行高。
// 注意作用域挂 frame（composer 在会话根之外，`[data-mp-narrow-chat]` 盖不到它）。
//
// 【2026-11-15】删掉 `@container (max-width:320px)` 那条 `flex:1 0 100%`：
// 宿主 `.row` 本身就是 `flex-wrap:wrap` + `container-type:inline-size`，宿主自己的
// `observeControlRow` 会按"各组实测宽之和 vs 行内容宽"决定模型紧凑态；再来一条固定
// 320px 阈值等于**绕过**宿主测量：只要行宽 ≤320 就把 trailing 拉成整行，即使其余宽度
// 明明放得下（实测 294px 行里 tools 76 + trailing 内容 ~145 本可同行，却被拆成两行）。
// 现在只做两件事：把控件间距压紧（紧凑外观），并允许 trailing 在极窄时按**自己的内容宽**
// 折行 —— 能不能单行由浏览器按真实可用宽度决定，不再由我们写死阈值。
// 纪律：不改控件尺寸（点击面积不变）、不覆盖 [hidden]、不改活动态/禁用态、不写 flex 比例。
const NARROW_CHAT_CSS = [
  INSERT_RECEIPT_CSS,
  // Only adapt the native input card. Composer dock slots belong to other
  // plugins (including balance-dsh), whose buttons must retain their sizing.
  '[data-mp-narrow-frame] [data-composer-card] > [class*="_row"]{gap:4px;min-width:0}',
  '[data-mp-narrow-frame] [data-composer-card] > [class*="_row"] > *{min-width:0;max-width:100%}',
  // 极窄 + 额外插槽（WorkBuddy 等）时，左侧组可能比行还宽：让它按自己的内容宽有序换行，
  // 而不是把组内按钮压到互相重叠/越界（按钮尺寸与顺序都不变）。
  '[data-mp-narrow-frame] [data-composer-card] > [class*="_row"] > [class*="_tools"]{gap:4px;flex-wrap:wrap}',
  // trailing 保持宿主给的内容宽（flex:none）与 margin-left:auto：放得下就与左侧同行并贴右，
  // 放不下时整组换到下一行并由 auto 外边距重新贴右（宿主注释里的原始设计）。
  // max-width:100% + flex-wrap 只在"这一组比整行还宽"时生效 ⇒ 组内自然折行、不溢出。
  '[data-mp-narrow-frame] [data-composer-card] > [class*="_row"] > [class*="_trailing"]{min-width:0;max-width:100%;flex-wrap:wrap;justify-content:flex-end;gap:4px}',
  '[data-mp-narrow-frame] [data-composer-card] > [class*="_row"] > [class*="_trailing"] > [class*="_standardControls"]{min-width:0;max-width:100%;gap:4px}',
  // F10：最窄列时正文会溢出到输入框/底部状态条下面（实测"the turn was closed"压住 3/7/2%）。
  // 给滚动区留出底部安全区；只在我们挤压期间生效。
  // 对话列内容顶部留白偏多（用户自检反馈）：列容器与内容顶部的 padding 都收到 0/8。
  '[data-mp-squeezed] [class*="_column"]{padding-top:0 !important}',
  // 对话列的滚动条收细；宿主左栏的 _scrollRegion/_scrollArea 也会命中，排除侧栏。
  '[data-mp-squeezed] [class*="_scroll"]:not([class*="_sidebarCol"] *){scrollbar-width:thin !important;padding-top:8px !important;padding-right:4px !important}',
  '[data-mp-squeezed] [class*="_scroll"]:not([class*="_sidebarCol"] *)::-webkit-scrollbar{width:6px !important}',
  '[data-mp-squeezed] [class*="_scroll"]:not([class*="_sidebarCol"] *)::-webkit-scrollbar-thumb{border-radius:3px !important;background:color-mix(in srgb,currentColor 22%,transparent) !important}',
  '[data-mp-squeezed] [class*="_scroll"]:not([class*="_sidebarCol"] *)::-webkit-scrollbar-track{background:transparent !important}',
  // 侧栏只保留旧版的 8px 顶部留白，不再追加水平 padding 或滚动条样式。
  '[data-mp-squeezed] [class*="_sidebarCol"] [class*="_scroll"]{padding-top:8px !important}',
  // 初开时只有外层 scrollport 能滚动：给它一条原生 thin 滚动条。
  '[data-mp-squeezed] [class*="_sidebarCol"] [data-sidebar-scrollport]{scrollbar-width:thin !important}',
  // F7：宿主表格单元格默认按字符断行（Bellm/an、Bana/ch），英文应该按词断。
  '[data-mp-narrow-frame] table,[data-mp-narrow-frame] th,[data-mp-narrow-frame] td{word-break:normal !important;overflow-wrap:break-word !important}',
  // ── 输入框位置（用户反馈"太高、位置奇怪"）──────────────────────────────
  // 挤压时宿主输入区会保持原始最大宽并贴右，导致它比对话内容宽、还悬在半空。
  // 这里让它跟对话内容同宽、水平居中、贴住底部。
  '[data-mp-squeezed] [data-composer-card]{min-width:0;box-sizing:border-box}',
  // 文档工作台左上那两个小按钮（展开/收起文件列表、关闭工作台）在收起态浮在正文上，
  // 看起来像"野字符"。给它们加底 + hover 提亮，视觉上成为一个控件而不是散字。
  '[data-mp-workbench] [data-mp-rail-action]{background:transparent !important;border-color:transparent !important;border-radius:8px !important;transition:background .12s ease,color .12s ease,border-color .12s ease}',
  '[data-mp-workbench] [data-mp-rail-action]:hover{background:color-mix(in srgb,currentColor 10%,transparent) !important;border-color:color-mix(in srgb,currentColor 20%,transparent) !important}',
  '[data-mp-workbench] [data-mp-rail-action]:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4f8ef7);outline-offset:1px;background:color-mix(in srgb,currentColor 10%,transparent) !important}',
  // Legacy split layout: compact chrome adds only scoped rules for the native header.
  '[data-mp-squeezed] [data-phase] > :first-child{padding-top:0 !important;padding-bottom:0 !important;min-height:0 !important}',
  '[data-mp-squeezed] [data-phase] > :first-child > *{min-height:0 !important}',
].join("\n");

/** 对话列被挤窄时的排版修正（外壳层 CSS；改完可整条删掉，不影响宿主）。 */
/**
 * 清掉旧版（≤2.0.6-rc.2）在 #mp-stage 上挂的 16px 伪元素热区。
 * 那个 ::after 从舞台右沿向左铺满全高，正好压住编辑器竖向滚动条；
 * 新版本的分隔线由父页面 #mp-chat-handle 独占（贴边界右侧 8px）。
 * 热更新时旧 factory 已经离开，样式仍留在 DOM 里，所以这里按 id 清。
 */
function removeStageHandleStyle(doc) {
  var d = doc || (typeof document !== "undefined" ? document : null);
  if (!d || typeof d.getElementById !== "function") return;
  try {
    var stale = d.getElementById("mp-stage-handle-style");
    if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
    else if (stale && stale.remove) stale.remove();
  } catch (e) { /* 已移除或不可访问 */ }
}

/* 窄列输入区样式表：**同 id 节点原地升级**，不是"找到 id 就跳过"。
   0.14/0.15 的这个样式没有版本标记；桌面热升级后新客户端若直接 return，已打开的宿主页面会
   继续跑旧规则（旧版把 trailing 强制整行 ⇒ 约 320px 时"上一行 +/权限、下一行靠左模型 +
   靠右发送、中间大片空白"）。做法：
     · 首次见到已存在的节点 ⇒ 按当前 CSS 文本就地更新（旧节点、无标记节点都能升级）；
     · 之后若还是同一个节点 ⇒ 直接返回（重复 apply/拖动零 DOM 写入，也不读布局）；
     · 节点被删除/重建 ⇒ getElementById 会给出新节点，重新核对文本后缓存。
   卸载不删除节点：旧版本本身也从不删除它，而且全部规则都挂在 [data-mp-narrow-*] 标记上，
   没有标记时零效果 ⇒ 从根上避免"旧 controller 卸载误删新样式"，不需要所有权代号/额外属性。 */
const NARROW_CHAT_STYLE_ID = "mp-narrow-chat-style";
let narrowChatStyleNode = null;   // 本模块已确认过的节点（模块级缓存，不跨模块共享）

function ensureNarrowChatStyle(doc) {
  if (!doc || typeof doc.createElement !== "function") return null;
  try {
    const css = (typeof NARROW_CHAT_CSS === "string" ? NARROW_CHAT_CSS : "");
    let st = null;
    try { st = doc.getElementById ? doc.getElementById(NARROW_CHAT_STYLE_ID) : null; } catch (e0) { st = null; }
    if (st) {
      if (st === narrowChatStyleNode) return st;      /* 同一节点：已确认是当前 CSS */
      let text = null;
      try { text = st.textContent; } catch (e1) { text = null; }
      if (text !== css) { try { st.textContent = css; } catch (e2) { /* 写不进去就沿用旧值 */ } }
      narrowChatStyleNode = st;
      return st;
    }
    st = doc.createElement("style");
    st.id = NARROW_CHAT_STYLE_ID;
    st.textContent = css;
    (doc.head || doc.documentElement).appendChild(st);
    narrowChatStyleNode = st;
    return st;
  } catch (e) { return null; }   /* 注入失败就退化为宿主原始排版 */
}

function waitForConversationRoot(engine, options) {
  var opts = options || {};
  var doc = opts.doc || (typeof document !== "undefined" ? document : null);
  var win = opts.win || (typeof window !== "undefined" ? window : null);
  var MO = opts.MutationObserver || (win && win.MutationObserver) || null;
  var limitMs = typeof opts.limitMs === "number" ? opts.limitMs : 300000;
  if (!doc || !doc.body || !MO) return null;

  var stopped = false;
  var timer = null;
  var observer = null;

  function stop() {
    if (stopped) return;
    stopped = true;
    if (observer && observer.disconnect) { try { observer.disconnect(); } catch (e) { /* 忽略 */ } }
    observer = null;
    if (timer != null) { try { (win && win.clearTimeout ? win.clearTimeout(timer) : clearTimeout(timer)); } catch (e) { /* 忽略 */ } }
    timer = null;
  }

  function tryActivate() {
    if (stopped) return true;
    if (!findConversationBody(findConversationRoot(doc))) return false;
    stop();
    if (engine.apply()) engine.observe();
    return true;
  }

  try {
    observer = new MO(function () { tryActivate(); });
    observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-phase", "data-conversation-content", "data-conversation-variant"] });
  } catch (e) {
    return null;
  }
  // 单次超时兜底：等太久就放弃，避免常驻观察器
  try {
    var schedule = (win && win.setTimeout) ? win.setTimeout.bind(win) : setTimeout;
    timer = schedule(function () { stop(); }, limitMs);
    // 不吊住进程/事件循环：浏览器无副作用，Node 下避免测试与宿主退出被阻塞
    try { if (timer && typeof timer.unref === "function") timer.unref(); } catch (e) { /* 忽略 */ }
  } catch (e) { timer = null; }

  // 挂上观察器后立刻再试一次，防止根在两步之间出现
  tryActivate();
  return { stop: stop };
}


/**
 * M1：把编辑区变大 —— 走宿主公开 API（ctx.layout），不搬 iframe、不重载。
 *
 *   mode = "focus" → openRightbar(false, true)：右侧栏面板按 100vw 呈现，覆盖整窗
 *   mode = "dock"  → openRightbar(true,  false)：给右侧栏一条真实轨道，按原宽度展开
 *
 * ⚠ 2026-11-04 在 0.2.1-rc.5 隔离实例上的实测结论（重要）：
 *   1. 插件默认 inject = ["slots"]，此时 ctx.get("layout") 返回 undefined、
 *      ctx.inject(["layout"]) 的回调也不触发 —— 该服务不在插件可见服务域内。
 *      把 "layout" 加进 inject 后，服务可达、openRightbar 调用返回成功（hostApplied=true）。
 *   2. **但面板并不会进入 fullscreen**：实测 panel 宽度仍为 706px、
 *      [data-rightbar-fullscreen] 未出现 —— 右侧栏组件会重新断言自己的状态，
 *      把外部对 openRightbar 的设置冲掉。
 *   ⇒ 结论：靠 openRightbar 把编辑区放大**不可靠**，不能作为 M1 的实现路径。
 *      M1 应改为把编辑器 iframe 挂到 shell.overlay（跨 React 子树，一次性重载）。
 *   本函数保留，供将来宿主支持或排查用；默认不启用（需要同时把 "layout" 加进 inject）。
 *
 * 实测前提：右侧栏**关闭时面板完全不挂载**（[data-rightbar-col] 宽 0、
 * 子节点全是 display:contents、--dsh-sidebar-width 为空），所以不存在
 * "把已有面板挪到中间"的可行路径；必须先让它有轨道或全屏。
 *
 * 边界：只调用公开 API，不改宿主 layoutInfo 的内部字段；退出时不强行关闭
 * 用户可能本来就开着的右侧栏（宁可留着，也不误关）。
 */
function applyHostMode(ctx, mode, onApplied, isActive) {
  if (mode !== "focus" && mode !== "dock") return false;
  var done = false;
  var call = function (layout) {
    try {
      if (typeof isActive === "function" && !isActive()) return;
      if (!layout || typeof layout.openRightbar !== "function") return;
      if (mode === "focus") layout.openRightbar(false, true);
      else layout.openRightbar(true, false);
      done = true;
      if (typeof onApplied === "function") { try { onApplied(true); } catch (e) { /* 忽略 */ } }
    } catch (e) { /* 宿主拒绝时保持原状 */ }
  };
  try {
    // 优先 ctx.inject：layout 服务可能在插件加载之后才就绪（实测：用 ctx.get 拿不到）
    if (ctx && typeof ctx.inject === "function") {
      ctx.inject(["layout"], function (c) { call(c && c.layout); });
      if (!done && ctx && typeof ctx.get === "function") call(ctx.get("layout"));
      return done;
    }
    if (ctx && typeof ctx.get === "function") { call(ctx.get("layout")); return done; }
  } catch (e) { /* 落到 false */ }
  return false;
}

/** apply() 开头调用：只有用户在配置里显式打开才会真的启动。 */
function mountLayout(ctx, overrides) {
  try {
    var ov = overrides || {};
    var doc = ov.doc || (typeof document !== "undefined" ? document : null);
    var win = ov.win || (typeof window !== "undefined" ? window : null);
    if (win && typeof win.__mpLayoutDispose === "function") win.__mpLayoutDispose();
    var storage = ov.storage;
    if (storage === undefined) {
      try { storage = (win && win.localStorage) || null; } catch (e) { storage = null; }
    }
    var cfg = readLayoutConfig(storage);
    if (!cfg.enabled) return null;
    ensureLayoutStyle(doc);

    // M1：focus / dock 由宿主 API 负责放大编辑区，不做文字挤压
    if (cfg.mode === "focus" || cfg.mode === "dock") {
      var hostDisposed = false;
      var hostOk = false;
      var hostEngine = {
        mode: cfg.mode,
        hostApplied: false,
        apply: function () { return hostOk; },
        restore: function () { /* 不强行关闭用户的右侧栏 */ },
        observe: function () { /* 无挤压即无需观察 */ },
        checkYield: function () { return false; },
        snapshot: function () { return { mode: cfg.mode, hostApplied: hostOk, active: !hostDisposed && hostOk, writes: 0, applies: 0, negativeMargins: 0, yields: 0, chatW: 0, marginLeft: "", marginRight: "", hasRoot: false, hasBody: false }; },
      };
      hostEngine.apply = function () {
        if (hostDisposed) return false;
        hostOk = applyHostMode(ctx, cfg.mode, function () { if (!hostDisposed) { hostOk = true; hostEngine.hostApplied = true; } }, function () { return !hostDisposed; });
        return hostOk;
      };
      var hostOkNow = hostEngine.apply();
      try {
        var svcDiag = null;
        try {
          var byGet = (typeof ctx.get === "function") ? ctx.get("layout") : undefined;
          svcDiag = { byGet: !!byGet, openRightbar: !!(byGet && typeof byGet.openRightbar === "function") };
        } catch (e) { svcDiag = { error: String(e && e.message ? e.message : e) }; }
        window.__MP_LAYOUT_DEBUG = {
          enabled: cfg.enabled, mode: cfg.mode, hostOkNow: hostOkNow,
          hostApplied: hostEngine.hostApplied, svc: svcDiag,
          hasInject: typeof ctx.inject === "function",
          injectArr: Array.isArray(inject) ? inject.slice() : null,
        };
      } catch (e) { /* 忽略 */ }
      function teardownHostLayout() {
        if (hostDisposed) return;
        hostDisposed = true;
        if (win && win.__mpLayoutDispose !== teardownHostLayout) return;
        try { dropLayoutStyle(doc); } catch (e) { /* 忽略 */ }
        if (win) delete win.__mpLayoutDispose;
      }
      if (win) win.__mpLayoutDispose = teardownHostLayout;
      try {
        if (ctx && typeof ctx.effect === "function") ctx.effect(function () { return teardownHostLayout; }, "dsh-markdown-editor-typora: layout restore");
      } catch (e) { /* 忽略 */ }
      return hostEngine;
    }
    cfg.compactChrome = readSettings(storage).compactChrome;
    var engine = createLayoutEngine({
      doc: doc,
      win: win,
      cfg: cfg,
      ResizeObserver: ov.ResizeObserver || (win && win.ResizeObserver) || null,
      MutationObserver: ov.MutationObserver || (win && win.MutationObserver) || null,
    });

      var layoutDisposed = false;
      var syncChrome = function (event) {
        if (event.type === "storage" && event.key !== null && event.key !== SETTINGS_KEY) return;
        var compact = readSettings(storage).compactChrome;
        if (cfg.compactChrome === compact) return;
        cfg.compactChrome = compact;
        engine.requestApply();
      };
      var stopPanelWatch = null;
      var onLayoutResize = function () {
        if (!layoutDisposed) engine.requestApply();
      };

      try {
        if (win && typeof win.addEventListener === "function") {
          // 窄窗右栏保护：**加载时也要跑一次**（只在 resize 里跑的话，窄窗直接打开页面时
          // 右栏仍在屏幕外 —— 实测 x=2855 而窗口右边界 1679）。
          win.addEventListener("resize", onLayoutResize);
          win.addEventListener(SETTINGS_CHANGED_EVENT, syncChrome);
          win.addEventListener("storage", syncChrome);
        }
      } catch (e) { /* 忽略 */ }

      // ── 宽度看门：只在文档模式开启时运行 ────────────────────────────
      // 实测教训：右栏开合会改网格列宽，但会话根的 ResizeObserver 并不总能接到这次变化
      // （根可能被重挂载 / 观察器在 restore 后断开）。所以这里用一个极轻的看门：
      // 每 250ms 只读一次会话根宽度，变了才重算；文档模式关闭时立刻停掉，不做无谓轮询。
      try {
        var watchLastW = -1;
        var watchTimer = null;
        const checkLayoutWidth = function () {
          try {
            if (layoutDisposed) return;
            var on = (typeof docsModeOn !== "undefined" && docsModeOn === true)
              || (typeof overlayDoc !== "undefined" && !!overlayDoc);
            if (!on || workbenchParked) { watchLastW = -1; return; }
            if (handleState.dragging || chatHandleState.dragging) return;
            var r = engine.observedRoot() || findConversationRoot(doc);
            var w = r ? Math.round(r.getBoundingClientRect().width) : -1;
            if (w !== watchLastW) {
              watchLastW = w;
              engine.requestApply();
            }
          } catch (e) { /* 忽略 */ }
        };
        const syncLayoutTimer = () => {
          if (!layoutDisposed && (docsModeOn || overlayDoc) && !workbenchParked) {
            if (!watchTimer) {
              watchTimer = setInterval(checkLayoutWidth,250);
              watchTimer?.unref?.();
            }
          } else if (watchTimer) {
            clearInterval(watchTimer);
            watchTimer = null;
            watchLastW = -1;
          }
        };
        var stopWidthWatch = subscribeOverlayDoc(syncLayoutTimer);
        syncLayoutTimer();
      } catch (e) { /* 忽略 */ }

      // 订阅宿主 layout 面板状态：右栏开合/面板切换都会改列宽 → 立刻重算
      try {
        var laySvc = ctx && typeof ctx.get === "function" ? ctx.get("layout") : null;
        if (laySvc && laySvc.panelInfo && typeof laySvc.panelInfo.subscribe === "function") {
          stopPanelWatch = laySvc.panelInfo.subscribe(function () {
            try { if (!layoutDisposed) engine.requestApply(); } catch (e) { /* 忽略 */ }
          });
        }
      } catch (e) { /* 忽略 */ }

      var reapply = function (commitGeo) {
        if (layoutDisposed) return;
        // 主区域切换会把会话根重新挂载：不仅要重算，还要把观察器重新挂上，
        // 否则后续变化（拖拽、窗口 resize）都不再触发，挤压会"卡死"在旧值上。
        try { engine.flush(commitGeo); } catch (e) { /* 忽略 */ }
      };
      reapply.schedule = engine.requestApply;
      layoutReapply = reapply;

      /* 诊断：只在 DevTools 里按需调用 window.__mpSnapshot()，返回一份只读快照。
       * 验收阶段那套「页面读数 + 1.2s 定时器 + POST 上报」已全部移除：
       * 交付版零 DOM、零定时器、零网络请求。 */
      function rectOf(el) {
        try {
          if (!el || typeof el.getBoundingClientRect !== "function") return null;
          var r = el.getBoundingClientRect();
          return { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
        } catch (e) { return null; }
      }
      engine.__snapshot = function () {
        try {
          var rootEl = findConversationRoot(doc);
          var anchorEl = rootEl ? resolveAnchor(rootEl) : null;
          var stageEl = null;
          try { stageEl = doc.getElementById("mp-stage"); } catch (e) { stageEl = null; }
          var snap = (engine && engine.snapshot) ? engine.snapshot() : null;
          return {
            docsModeOn: (typeof docsModeOn !== "undefined") ? (docsModeOn === true) : null,
            hasOverlayDoc: (typeof overlayDoc !== "undefined") ? !!overlayDoc : null,
            root: rectOf(rootEl),
            viewArea: anchorEl ? rectOf(anchorEl.viewArea) : null,
            bodyMarginLeft: (anchorEl && anchorEl.viewArea) ? anchorEl.viewArea.style.marginLeft : null,
            stage: rectOf(stageEl),
            engineActive: snap ? snap.active : null,
            engineReason: snap ? snap.reason : null,
            chatW: snap ? snap.chatW : null,
            sidebarW: handleState.sb || null,
            rightbarW: handleState.rb || null,
          };
        } catch (e) { return { error: String(e && e.message ? e.message : e) }; }
      };
      try { window.__mpSnapshot = engine.__snapshot; } catch (e) { /* 忽略 */ }
      handleState.engine = engine;   // 侧栏手柄/中间手柄共用同一个引擎实例
      var waiter = null;
    if (engine.apply()) {
      engine.observe();
    } else {
      // 根还没出现：等它出现再激活
      waiter = waitForConversationRoot(engine, { doc: doc, win: win, MutationObserver: ov.MutationObserver, limitMs: ov.limitMs });
    }

    function teardown() {
      if (layoutDisposed) return;
      layoutDisposed = true;
      try { if (waiter && waiter.stop) waiter.stop(); } catch (e) { /* 忽略 */ }
      clearInterval(watchTimer);
      stopWidthWatch?.();
      try { if (win && win.removeEventListener) win.removeEventListener("resize", onLayoutResize); } catch (e) { /* 忽略 */ }
      if (win && win.removeEventListener) {
        win.removeEventListener(SETTINGS_CHANGED_EVENT, syncChrome);
        win.removeEventListener("storage", syncChrome);
      }
      try {
        if (typeof stopPanelWatch === "function") stopPanelWatch();
        else if (stopPanelWatch && typeof stopPanelWatch.unsubscribe === "function") stopPanelWatch.unsubscribe();
      } catch (e) { /* 忽略 */ }
      stopPanelWatch = null;
      try { engine.dispose(); } catch (e) { /* 忽略 */ }
      try { dropLayoutStyle(doc); } catch (e) { /* 忽略 */ }
      if (layoutReapply === reapply) layoutReapply = null;
      if (handleState.engine === engine) handleState.engine = null;
      try {
        if (win && win.__mpLayoutDispose === teardown) delete win.__mpLayoutDispose;
        if (win && win.__mpSnapshot === engine.__snapshot) delete win.__mpSnapshot;
      } catch (e) { /* 忽略 */ }
    }
    if (win) win.__mpLayoutDispose = teardown;
    try {
      if (ctx && typeof ctx.effect === "function") ctx.effect(function () { return teardown; }, "dsh-markdown-editor-typora: layout restore");
    } catch (e) { /* 无 effect 能力时退化为不自动还原 */ }
    engine.__waiter = waiter;
    return engine;
  } catch (e) {
    try { console.warn("[dsh-markdown-editor-typora] layout mount failed:", e); } catch (ignored) { /* 无 console */ }
    return null;
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * P0 纯函数区（布局子系统升级 v3 · 第一阶段）
 *   · 无 DOM、无副作用、无状态，全部可单测
 *   · 本阶段只新增，不改变任何现有行为（旧路径仍在用）
 *   · 对应方案 §1.1（模型/不变量）、§1.3（解析文法）、§1.5（colW 推导）
 * ═══════════════════════════════════════════════════════════════════════════ */
const PURE_MIN_CHAT = 220;        // 对话列最窄（与 LAYOUT_MIN_CHAT 同步：<300 宿主内部会塌）
const PURE_DEFAULT_CENTER_MIN = 400;  // 中列最窄（宿主原本的 minmax(400px, 1fr)）
const PURE_DEFAULT_EDITOR_MIN = 240;  // 编辑区最窄
const PURE_COLLAPSED_FALLBACK = 56;   // 解析不到宿主窄轨宽时的兜底
const PURE_SIDEBAR_MAX = 420;         // 宿主 setSidebar 的硬上限（源码常量）
const PURE_RIGHTBAR_MAX_RATIO = 0.7;  // 宿主 setRightbar 的视口比例上限

/** 数值钳制；非有限数退到 min。 */
function pureClamp(v, min, max) {
  var n = Number(v);
  if (!isFinite(n)) n = min;
  if (isFinite(min) && n < min) n = min;
  if (isFinite(max) && n > max) n = max;
  return n;
}

/** 折叠属性值的语义解析（与 attrOn 一致）：'false'/''/'0'/'off'/'null'/缺失 = 未折叠。 */
function parseCollapseValue(v) {
  if (v === null || v === undefined) return false;
  var s = String(v).trim().toLowerCase();
  return !(s === "" || s === "false" || s === "0" || s === "off" || s === "null");
}

/**
 * 解析宿主的内联列宽字符串（协议 B 的真值通道）。
 * 宿主文法恒为：`Spx minmax(Mpx, 1fr) minmax(0px, Rpx)`
 *   sbTrack = S，centerMin = M（宿主把中轨 min 键挂在侧栏上，仅作数据用），rbTrack = R（第三轨的 **max**）
 * 解析失败 / 轨道数 != 3 → ok:false（调用方应走 retire，不要"猜"）。
 */
function parseHostGrid(str) {
  var s = String(str == null ? "" : str).trim();
  if (!s) return { ok: false, reason: "empty" };
  var re = /^(\d+(?:\.\d+)?)px\s+minmax\(\s*(\d+(?:\.\d+)?)px\s*,\s*(?:1fr|\d+(?:\.\d+)?px)\s*\)\s+minmax\(\s*(\d+(?:\.\d+)?)px\s*,\s*(\d+(?:\.\d+)?)px\s*\)$/i;
  var m = re.exec(s);
  if (!m) return { ok: false, reason: "grammar" };
  var sbTrack = parseFloat(m[1]);
  var centerMin = parseFloat(m[2]);
  var rbMin = parseFloat(m[3]);
  var rbTrack = parseFloat(m[4]);
  if (!isFinite(sbTrack) || !isFinite(centerMin) || !isFinite(rbTrack)) return { ok: false, reason: "nan" };
  return {
    ok: true,
    sbTrack: sbTrack,
    centerMin: centerMin,
    rbMin: isFinite(rbMin) ? rbMin : 0,
    rbTrack: rbTrack,
    // 右栏开合**只看第三轨 max**：宿主模板的中轨 min 键在侧栏上（`S>0?400:0`），
    // 不能拿来判断右栏（桌面折叠 S=0 时它也会是 0，会误判成"右栏关"）。
    rightbarOpen: rbTrack > 0,
    // 窄轨：web=56、Windows 桌面构建=0，两者都 < 120；展开下限 264、自拖下限 180 都 > 120。
    collapsedSidebar: sbTrack < 120,
  };
}

/** 中列宽 = 视口 − 两条固定轨（推导，绝不采样）。 */
function deriveColW(viewportW, sbTrack, rbTrack) {
  var vw = Number(viewportW);
  var sb = Math.max(0, Number(sbTrack) || 0);
  var rb = Math.max(0, Number(rbTrack) || 0);
  if (!isFinite(vw) || vw <= 0) return 0;
  return Math.max(0, Math.round(vw - sb - rb));
}

/**
 * 对话挤压几何：把 chatW 钳进 [MIN_CHAT, colW - editorMin]，并按 side 给出 margin。
 * 不产负 margin；放不下时给出 reason 让调用方放弃挤压（并收起舞台）。
 */
function computeChatMargins(input) {
  var src = input || {};
  var colW = Math.round(Number(src.colW) || 0);
  var want = Number(src.chatW);
  var side = src.side === "right" ? "right" : "left";
  var minEditor = isFinite(src.editorMin) ? Number(src.editorMin) : PURE_DEFAULT_EDITOR_MIN;
  var minChat = isFinite(src.minChat) ? Number(src.minChat) : PURE_MIN_CHAT;
  if (colW <= 0) return { ok: false, reason: "no-col", colW: 0, chatW: 0, gap: 0, marginLeft: "", marginRight: "" };
  var maxChat = Math.round(colW - minEditor);
  if (maxChat < minChat) {
    return { ok: false, reason: "too-narrow", colW: colW, chatW: 0, gap: 0, marginLeft: "", marginRight: "" };
  }
  var w = Math.round(pureClamp(want, minChat, maxChat));
  var gap = Math.max(0, colW - w);
  return {
    ok: true,
    reason: "ok",
    colW: colW,
    chatW: w,
    gap: gap,
    marginLeft: side === "left" ? gap + "px" : "",
    marginRight: side === "left" ? "" : gap + "px",
  };
}

/**
 * 模型钳制（不变量 I1 / I2 / I6）。
 * caps: { viewportW, sidebarMax?, rightbarMax?, collapsedSidebarW?, editorMin? }
 *
 * **返回值契约**：
 *   · `pinnable === true` 才允许直接 apply（写 pin/变量/热区）。
 *   · `pinnable === false`（reasons 含 `still-tight`）⇒ 必须走与 too-narrow 相同的降级：
 *     retire / 收起舞台 / 还原 margin / **不写网格变量**；可选产品动作是主动折叠右栏后重算。
 *   · 除 I6 的削列外，`chat.w` 也会被钳进 [min, max]（I5：任何写入都必须过 clamp）。
 */
function clampModel(model, caps) {
  var src = model || {};
  var c = caps || {};
  var reasons = [];
  var vw = Math.max(0, Math.round(Number(c.viewportW) || 0));
  var sidebar = src.sidebar || {};
  var rightbar = src.rightbar || {};
  var chat = src.chat || {};
  var chatMin = isFinite(chat.min) ? Number(chat.min) : PURE_MIN_CHAT;
  var chatMax = isFinite(chat.max) ? Number(chat.max) : 900;
  var editorMin = isFinite(c.editorMin) ? Number(c.editorMin) : PURE_DEFAULT_EDITOR_MIN;

  // I1：上限不来自几何采样 —— 优先宿主 store 常量；模型自带的 max（来自设置）只能更严
  var sbModelMax = isFinite(sidebar.max) ? Number(sidebar.max) : PURE_SIDEBAR_MAX;
  var sbCap = isFinite(c.sidebarMax) ? Number(c.sidebarMax) : PURE_SIDEBAR_MAX;
  var sbMax = pureClamp(Math.min(sbModelMax, sbCap), 0, PURE_SIDEBAR_MAX);
  var rbMaxCap = vw > 0 ? Math.round(vw * PURE_RIGHTBAR_MAX_RATIO) : 0;
  var rbModelMax = isFinite(rightbar.max) ? Number(rightbar.max) : rbMaxCap;
  var rbCap = isFinite(c.rightbarMax) ? Number(c.rightbarMax) : rbMaxCap;
  var rbMax = Math.max(0, Math.min(rbModelMax, rbCap, rbMaxCap || rbModelMax));

  var sbW = pureClamp(sidebar.w, sidebar.min, sbMax);
  var rbW = pureClamp(rightbar.w, rightbar.min, rbMax);
  if (sbW !== sidebar.w) reasons.push("sidebar-clamped");
  if (rbW !== rightbar.w) reasons.push("rightbar-clamped");

  // I5：chat.w 也必须过 clamp（以前这里是原样透传，5000 会直接穿透）
  var chatW = Math.round(pureClamp(chat.w, chatMin, chatMax));
  if (chatW !== Math.round(Number(chat.w) || 0)) reasons.push("chat-clamped");

  // I2：折叠列取宿主窄轨宽（不是"不写"，而是写窄轨值）
  var collapsedW = isFinite(c.collapsedSidebarW) && c.collapsedSidebarW >= 0
    ? Math.round(c.collapsedSidebarW)
    : PURE_COLLAPSED_FALLBACK;
  if (sidebar.collapsed) { sbW = collapsedW; reasons.push("sidebar-collapsed"); }
  if (rightbar.collapsed) { rbW = 0; reasons.push("rightbar-collapsed"); }

  // I6：sb + rb + 中列底线 <= 视口。中列底线取 max(chat.min + editor.min, CENTER_MIN)，
  // 与 pin 样式里 --mp-center-min 的 400px 下限对齐，避免"钳完仍然横向溢出"。
  var midFloor = Math.max(chatMin + editorMin, PURE_DEFAULT_CENTER_MIN);
  var need = Math.round(sbW) + Math.round(rbW) + midFloor;
  if (vw > 0 && need > vw) {
    var overflow = need - vw;
    reasons.push("viewport-tight");
    var cut = Math.min(overflow, Math.max(0, rbW - (rightbar.min || 0)));
    rbW -= cut; overflow -= cut;
    if (overflow > 0) {
      cut = Math.min(overflow, Math.max(0, sbW - (sidebar.min || 0)));
      sbW -= cut; overflow -= cut;
    }
    if (overflow > 0) reasons.push("still-tight");
  }

  return {
    // pinnable：唯一"能否直接 apply"的硬门（P1/P3 必须读它，不能只看 reasons 是否为空）
    pinnable: reasons.indexOf("still-tight") < 0,
    model: {
      viewport: { w: vw, h: Math.max(0, Math.round(Number((src.viewport || {}).h) || 0)) },
      sidebar: { w: Math.round(sbW), min: sidebar.min, max: sbMax, collapsed: !!sidebar.collapsed, userW: normUserW(sidebar.userW) },
      rightbar: { w: Math.round(rbW), min: rightbar.min, max: rbMax, collapsed: !!rightbar.collapsed, userW: normUserW(rightbar.userW) },
      chat: { w: chatW, min: chatMin, max: chatMax, side: chat.side === "right" ? "right" : "left" },
      docs: normDocs(src.docs),
      phase: src.phase === "dragging" ? "dragging" : "idle",
    },
    reasons: reasons,
  };
}

/** userW 归一：只有"用户真的拖过"才保留数字（字符串/NaN 一律 null）。 */
function normUserW(v) {
  if (v === null || v === undefined) return null;
  var n = Number(v);
  // 负宽/0 不是"用户拖过的宽度"：真实拖动必然被 min 钳过，产出不了非正数。
  if (!isFinite(n) || n <= 0) return null;
  return Math.round(n);
}

/** docs 归一（深拷，避免与入参共享引用）。 */
function normDocs(d) {
  if (!d || typeof d !== "object") return { open: false, listW: 268 };
  var w = Number(d.listW);
  return { open: d.open === true, listW: (isFinite(w) && w > 0) ? Math.round(w) : 268 };
}

function captureReadingFromWindow(win) {
  if (!win || win === window) return null;
  try {
    const engine = win.mpEngine;
    if (!engine || typeof engine.flushReadingPosition !== 'function') return null;
    const captured = engine.flushReadingPosition();
    return captured && captured.anchor ? captured : null;
  } catch { return null; }
}

const defaultReadingTimers = {
  setTimeout: (...args) => globalThis.setTimeout(...args),
  clearTimeout: (...args) => globalThis.clearTimeout(...args),
};

function createReadingLeaseKeeper({
  api, makeSessionId, alive, generation, path, isUntitled,
  now = () => Date.now(), heartbeatMs = 20000,
  timers = defaultReadingTimers,
  onLease, onLeaseLost, onRestore, onArm, onError = () => {},
}) {
  const s = {
    started: false, stopped: false, gen: null, sessionId: null, leaseLost: false,
    last: null, lastAt: 0, lastSeq: 0, dirty: false,
    recovering: false, recoverAttempts: 0, recoverTimer: null,
    heartbeatTimer: null, inFlight: null, pending: null, waiters: [], restored: false,
  };
  const retryDelay = [1000, 5000, 15000];
  const current = () => !s.stopped && alive() && s.gen === generation();
  const codeOf = result => result && (result.code || (result.error && result.error.code));
  const leaseCode = result => codeOf(result) === 'MP_READING_STALE_SESSION' || codeOf(result) === 'MP_READING_SESSION';
  const retryable = result => codeOf(result) === 'MP_READING_UNAVAILABLE' || !codeOf(result);
  const resolveWaiters = () => {
    if (s.inFlight) return;
    if (s.pending && s.stopped && (!s.sessionId || s.leaseLost)) s.pending = null;
    if (s.pending) return;
    const waiters = s.waiters; s.waiters = [];
    for (const resolve of waiters) resolve();
  };
  const clearHeartbeat = () => {
    if (s.heartbeatTimer) { timers.clearTimeout(s.heartbeatTimer); s.heartbeatTimer = null; }
  };
  const clearRecover = () => {
    if (s.recoverTimer) { timers.clearTimeout(s.recoverTimer); s.recoverTimer = null; }
  };
  const scheduleHeartbeat = () => {
    if (!current() || s.heartbeatTimer) return;
    s.heartbeatTimer = timers.setTimeout(() => { s.heartbeatTimer = null; void beat(); }, heartbeatMs);
  };
  const scheduleRecover = delay => {
    if (!current() || s.stopped || s.recoverTimer) return;
    s.recoverTimer = timers.setTimeout(() => {
      s.recoverTimer = null;
      void acquire(false);
    }, delay === undefined ? 0 : delay);
  };
  const loseLease = ({ keepPending = false } = {}) => {
    s.sessionId = null;
    s.leaseLost = true;
    clearHeartbeat();
    if (typeof onLeaseLost === 'function') onLeaseLost();
    if (!keepPending) { s.pending = null; s.dirty = false; s.last = null; }
    else if (!s.pending) s.dirty = false;
  };
  async function beat() {
    if (!current()) return;
    if (!s.sessionId || s.leaseLost) { scheduleRecover(0); return; }
    const sessionId = s.sessionId;
    let result;
    try { result = await api('touch', { path: path(), sessionId }); }
    catch { result = { ok: false, error: { code: 'MP_READING_UNAVAILABLE' } }; }
    if (!current() || s.sessionId !== sessionId) return;
    if (result && result.ok === true) { s.recoverAttempts = 0; scheduleHeartbeat(); return; }
    if (leaseCode(result)) {
      loseLease();
      scheduleRecover(0);
      return;
    }
    s.recoverAttempts += 1;
    if (s.recoverAttempts < 3) scheduleRecover(retryDelay[Math.min(s.recoverAttempts - 1, retryDelay.length - 1)]);
    else scheduleHeartbeat();
  }
  async function acquire(restore) {
    if (!current() || s.stopped || s.recovering) return;
    s.recovering = true;
    const sessionId = makeSessionId();
    let result;
    try { result = await api('register', { path: path(), sessionId }); }
    catch { result = { ok: false, error: { code: 'MP_READING_UNAVAILABLE' } }; }
    s.recovering = false;
    if (!current() || s.stopped) return;
    if (!result || result.ok !== true) {
      if (leaseCode(result) || retryable(result)) {
        s.recoverAttempts += 1;
        if (s.recoverAttempts < 3) scheduleRecover(retryDelay[Math.min(s.recoverAttempts - 1, retryDelay.length - 1)]);
        else scheduleHeartbeat();
      } else onError(result);
      return;
    }
    s.sessionId = sessionId;
    s.leaseLost = false;
    s.recoverAttempts = 0;
    if (typeof onLease === 'function') onLease(sessionId);
    if (restore && !s.restored) {
      s.restored = true;
      let got;
      try { got = await api('get', { path: path(), sessionId }); }
      catch { got = { ok: false, error: { code: 'MP_READING_UNAVAILABLE' } }; }
      if (!current() || s.sessionId !== sessionId) return;
      if (got && got.ok === true && got.value && got.value.anchor) {
        if (typeof onRestore === 'function') onRestore(got.value.anchor);
      } else if (typeof onArm === 'function') onArm();
    }
    scheduleHeartbeat();
    drain();
  }
  function drain() {
    if (s.inFlight || !s.pending || !s.sessionId || s.leaseLost) return;
    const payload = s.pending;
    s.pending = null;
    const sessionId = s.sessionId;
    s.inFlight = Promise.resolve()
      .then(() => api('save', { ...payload, path: path(), sessionId }))
      .catch(() => ({ ok: false, error: { code: 'MP_READING_UNAVAILABLE' } }))
      .then(result => {
        if (!result || result.ok !== true) {
          if (leaseCode(result)) {
            loseLease({ keepPending: !!s.pending });
            scheduleRecover(0);
          } else if (retryable(result)) {
            s.pending = s.pending || payload;
            scheduleRecover(0);
          }
        } else {
          s.leaseLost = false;
          if (!s.pending) s.dirty = false;
        }
        return result;
      })
      .finally(() => {
        s.inFlight = null;
        if (s.pending && s.sessionId && !s.leaseLost) drain();
        resolveWaiters();
      });
  }
  function whenIdle() {
    if (!s.inFlight && !s.pending) return Promise.resolve();
    if (s.stopped && !s.inFlight && (!s.sessionId || s.leaseLost)) {
      s.pending = null;
      return Promise.resolve();
    }
    return new Promise(resolve => { s.waiters.push(resolve); });
  }
  return {
    start() {
      if (s.started) return;
      s.started = true;
      s.gen = generation();
      void acquire(true);
    },
    notePosition({ anchor, seq, at, reason } = {}) {
      if (!current() || !anchor || isUntitled()) return;
      s.last = anchor;
      s.lastAt = Number.isFinite(at) && at > 0 ? at : now();
      s.lastSeq = Number.isSafeInteger(seq) ? Math.max(s.lastSeq, seq) : s.lastSeq + 1;
      s.dirty = true;
      s.pending = { op: 'save', anchor, seq: s.lastSeq, sampleAt: s.lastAt, reason: reason || 'scroll' };
      if (!s.sessionId || s.leaseLost) { scheduleRecover(0); return; }
      drain();
    },
    capturePosition({ anchor, seq, at } = {}) {
      if (!current() || !anchor || isUntitled()) return false;
      s.last = anchor;
      s.lastAt = Number.isFinite(at) && at > 0 ? at : now();
      s.lastSeq = Number.isSafeInteger(seq) ? Math.max(s.lastSeq, seq) : s.lastSeq + 1;
      s.dirty = true;
      return true;
    },
    stop(flush) {
      if (s.stopped) return whenIdle();
      s.stopped = true;
      clearHeartbeat();
      clearRecover();
      if (flush && s.dirty && s.last && s.sessionId && !s.leaseLost) {
        s.pending = { op: 'save', anchor: s.last, seq: s.lastSeq + 1, sampleAt: s.lastAt || now(), reason: 'close-flush' };
      } else if (!s.sessionId || s.leaseLost) {
        s.pending = null;
      }
      drain();
      if (!s.inFlight && !s.pending) resolveWaiters();
      return whenIdle();
    },
    whenIdle,
    currentSessionId: () => s.sessionId,
    isStopped: () => s.stopped,
    isLeaseLost: () => s.leaseLost,
  };
}

function chainReadingClose(savePromise, release) {
  return Promise.resolve(savePromise)
    .catch(() => null)
    .then(() => (typeof release === 'function' ? release() : null))
    .catch(() => null);
}

const __test = {
      panelAddress, nativePanels, closingMarkdown,
  createLiveEditSource,
  editTurnReceipt,
      createArticleForwarder,
      /* ARTICLE_METHODS 在 factory 内更后面才初始化（const）；用取值器避免 TDZ。 */
      articleMethods: () => ARTICLE_METHODS,
      createDraftStore,
      chainReadingClose,
      createReadingLeaseKeeper,
      captureReadingFromWindow,
      mergeReviewGroup, reviewUndoGroup, reviewIsMulti, reviewSuppressesSave,
      reviewRestorableFromHost, reviewRestoreKeeps, undoFailureNotice, undoResultNotice,
      conflictDefaultChoices, conflictResolutionsFromChoices, conflictApplyEnabled,
      conflictChoiceLabel, conflictTruncatedNotice, liveTicketDirty,
      reviewPathKey, reviewStoreKey, normalizeReviewRecord,
      normalizeSavedText, shouldAdoptSavedVersion, shouldVerifyExternalEvent, externalDiskVerdict, saveErrorKind, saveAsCandidate,
      saveRecoveryNotice, sqlitePrimaryCode, storageCorruptionFailure,
      selection: {
        constants: { MAX_QUOTE: MP208_MAX_QUOTE, MAX_EDIT_INLINE: MP208_MAX_EDIT_INLINE, MAX_EDIT_BYTES: MP208_MAX_EDIT_BYTES, MAX_EDIT_INTENT: MP208_MAX_EDIT_INTENT },
        normalize: mp208NormalizeSelection,
        quote: mp208BuildQuote,
        editRequest: mp208BuildEditRequest,
        editQuote: mp208BuildEditQuote,
        explicitReference: mp208ExplicitReference,
        editPrepareBody: mp208EditPrepareBody,
        editSelectionBody: mp208EditSelectionBody,
        replacementsHint: mp208ReplacementsHint,
        deliveryPlan: mp208DeliveryPlan,
        normalizeBusyEnter: mp208NormalizeBusyEnter,
        quoteCost: mp208QuoteCost,
        needsQuoteChoice: mp208NeedsQuoteChoice,
        QUOTE_CHOICE_BYTES: MP208_QUOTE_CHOICE_BYTES,
        capability: mp208Capability,
        snapshot: mp208Snapshot,
        insertNativeQuote: mp208InsertNativeQuote,
        insertReadOnlyText: mp208InsertReadOnlyText,
        insertTextPreservingDraft: mp208InsertTextPreservingDraft,
        quoteRecipient: mp208QuoteRecipient,
        editSubmitTarget: mp208EditSubmitTarget,
        byteLength: mp208ByteLength,
        digestMatches: mp208DigestMatches,
        planLocate: mp208PlanHistoricalLocate,
      },
      constants: {
        TAB_TYPE_ID: TAB_TYPE_ID,
        FILE_ADDRESS_PREFIX: FILE_ADDRESS_PREFIX,
        RECOVERY_PREFIX: RECOVERY_PREFIX,
        SAVE_DEBOUNCE_MS: SAVE_DEBOUNCE_MS,
        PULL_TIMEOUT_MS: PULL_TIMEOUT_MS,
        FLUSH_WAIT_MS: FLUSH_WAIT_MS,
      },
      layout: {
    // P0 纯函数区（升级 v3）：无 DOM、无副作用，供单测与后续 P1+ 复用
    pure: {
      clamp: pureClamp,
      parseCollapseValue: parseCollapseValue,
      parseHostGrid: parseHostGrid,
      deriveColW: deriveColW,
      computeChatMargins: computeChatMargins,
      clampModel: clampModel,
      constants: {
        MIN_CHAT: PURE_MIN_CHAT,
        CENTER_MIN: PURE_DEFAULT_CENTER_MIN,
        EDITOR_MIN: PURE_DEFAULT_EDITOR_MIN,
        COLLAPSED_FALLBACK: PURE_COLLAPSED_FALLBACK,
        SIDEBAR_MAX: PURE_SIDEBAR_MAX,
        RIGHTBAR_MAX_RATIO: PURE_RIGHTBAR_MAX_RATIO,
      },
    },
    readLayoutConfig: readLayoutConfig,
    saveLayoutConfig: saveLayoutConfig,
    migrateLayoutDefaults: migrateLayoutDefaults,
    findConversationRoot: findConversationRoot,
    findConversationBody: findConversationBody,
    computeLayout: computeLayout,
    fitStageRect: fitStageRect,
    rectsOverlap: rectsOverlap,
    writeStyle: writeStyle,
    createLayoutEngine: createLayoutEngine,
    mountLayout: mountLayout,
    waitForConversationRoot: waitForConversationRoot,
    applyHostMode: applyHostMode,
    layoutEnabled: layoutEnabled,
    readSettings: readSettings,
    setSqueezeForTests: function (v) { squeezeForTests = v === true ? true : null; },
    absoluteFileAddress: absoluteFileAddress,
    writeSettings: writeSettings,
    publishOverlayDoc: publishOverlayDoc,
    unpublishOverlayDoc: unpublishOverlayDoc,
    clearOverlayDoc: clearOverlayDoc,
    docKeyOf: docKeyOf,
    getOverlayDoc: function () { return overlayDoc; },
    // 布局取证钩子（无 DOM 入参即可单测）：折叠时选哪个 frame、状态是否在祖先上、
    // 中缝位置/方向。产品路径与测试调用同一实现。
    pickFrameForRelease: pickFrameForRelease,
    stateOn: stateOn,
    inHandleHotBand: inHandleHotBand,
    chatBoundaryX: chatBoundaryX,
    chatWidthFromDrag: chatWidthFromDrag,
    dragState: function () {
      return {
        chat: chatHandleState.dragging === true,
        side: handleState.dragging === true,
        captureId: handleState.captureId === undefined ? null : handleState.captureId,
      };
    },
    modes: LAYOUT_MODES,
    defaults: LAYOUT_DEFAULTS,
    storageKey: LAYOUT_STORAGE_KEY,
    widthVar: LAYOUT_WIDTH_VAR,
    // 窄列输入区样式：热升级/幂等/所有权释放的回归测试入口（产品路径同一实现）。
    narrowChatStyle: {
      ensure: ensureNarrowChatStyle,
      css: NARROW_CHAT_CSS,
      id: NARROW_CHAT_STYLE_ID,
      resetCache: function () { narrowChatStyleNode = null; },
    },
  },
  parseFileAddress: parseFileAddress,
      basenameOf: basenameOf,
      directoryOf: directoryOf,
      absolutePath: absolutePath,
      encodeFileAddress: encodeFileAddress,
      normalizePathKey: normalizePathKey,
      samePath: samePath,
      recoveryKey: recoveryKey,
      readRecoverySlot: readRecoverySlot,
      writeRecoverySlot: writeRecoverySlot,
      clearRecoverySlot: clearRecoverySlot,
      ticketOf: ticketOf,
      isCurrentTicket: isCurrentTicket,
      saveGate: saveGate,
      manualSaveGate: manualSaveGate,
      buildSaveRequest: buildSaveRequest,
      applyLiveReceipt: applyLiveReceipt,
      liveErrorAction: liveErrorAction,
      liveStaleAction: liveStaleAction,
      liveRecoveredItems: liveRecoveredItems,
      nextPollDelay: nextPollDelay,
      shouldAcceptExternal: shouldAcceptExternal,
      insertSelectionToChat: insertSelectionToChat,
      composeInsertionText: composeInsertionText,
      buildTabDefinition: buildTabDefinition,
      isDarkTheme: isDarkTheme,
      isUpEnvelope: isUpEnvelope,
    };

    /* ───────────────────────── 宿主能力（iframe host-invoke） ───────────────────────── */

    function clipboardOf() {
      try { return typeof navigator !== "undefined" ? navigator.clipboard : null; } catch (e) { return null; }
    }

    /* ─────────────── 文章 / AI / 公众号：iframe 上行转发（父工作台） ───────────────
     * 子层（编辑器 iframe）只认 `window.mpHost.<方法>`；父层把它转成
     * `POST /dsh-markdown-editor-typora/api/article/<方法>`。
     *
     * 纪律（每条都能被 test/article-workbench-client.test.mjs 单独盯住）：
     *  ① **cmd 就是对外公共方法名**；只转发白名单里的方法，其它 cmd 仍按原样回 null
     *     （不猜、不做通用转发）。
     *  ② **绑定只用父层的真值**：当前 docToken/代次、tabId、文档路径、当前工作台对话 sessionId。
     *     子层 payload 里若出现 ownerId / sessionId / docToken / path 之类，一律**丢弃**——
     *     子层不能自证身份（同目录换稿不会改变任何父层真值）。
     *  ③ 每次调用带父层 `binding` 快照；文档切换/关闭后**旧代次的回包一律丢弃**，只回一个
     *     MP_ARTICLE_DOC_CHANGED，绝不把旧稿的结果投到新稿。
     *  ④ 服务端要求先绑定时走 `article/bind` 拿 capability；capability 只活在内存里，
     *     代次一变立即作废（退场时 `article/unbind`，同代幂等）。
     *  ⑤ 转发不改变任何本地编辑状态：不写编辑器、不碰草稿、不改保存闸门。
     *
     * 实现放在模块作用域的 `createArticleForwarder`，产品路径与测试调用**同一份实现**。
     */

    /**
     * 造一个"iframe 上行 → 服务端 article/*"转发器。
     * 纯逻辑（只依赖注入的 `api`），产品路径与单测用同一份实现。
     *
     * **线上形状以 `.mp-verify/edition-current/plugin-server-contract.md` 为准：字段全部在顶层**
     * （`bind` 收 `{sessionId,path,docToken,tabId}`；其余方法收 `{capability,docToken,...}`），
     * 不套 `binding: {...}` 外壳。iframe 的 `{payload,requestId}` 也在这里展平成服务端字段。
     *
     * @param {{api:Function}} deps `api(endpoint, payload)`：服务端调用
     */
    function createArticleForwarder(deps) {
      const call = typeof deps?.api === "function" ? deps.api : null;
      if (!call) throw new Error("createArticleForwarder: api is required");

      /** 子层**不许自证**的字段：出现即丢弃（不是覆盖、不是合并——是彻底不看）。 */
      const UNTRUSTED_FIELDS = Object.freeze([
        "ownerId", "owner", "sessionId", "docToken", "generation", "tabId",
        "path", "docPath", "dir", "workspace", "current", "isCurrent", "binding", "capability",
      ]);
      /** 服务端"需要（重新）绑定"的信号：只有这两个码才值得再 bind 一次。
       *  `MP_ARTICLE_STALE`（docToken 变了）不算——那是文档换了，必须如实上报。 */
      const BIND_SIGNALS = new Set(["MP_ARTICLE_UNBOUND", "MP_ARTICLE_BIND_REQUIRED"]);
      /** 内存 capability：只在同代绑定内复用；代次/文档一变即作废。 */
      const capabilities = new Map();

      /** 只保留调用参数本身；子层自报的身份/位置字段一律剔除。 */
      function sanitizeArgs(args) {
        const out = {};
        if (!args || typeof args !== "object" || Array.isArray(args)) return out;
        for (const key of Object.keys(args)) {
          if (UNTRUSTED_FIELDS.includes(key)) continue;
          out[key] = args[key];
        }
        return out;
      }

      /** 父层真值 → **顶层**四个绑定字段（契约 §2；子层的任何声明都进不到这里）。 */
      function bindingPayload(binding) {
        const b = binding || {};
        return {
          sessionId: typeof b.sessionId === "string" ? b.sessionId : "",
          path: typeof b.path === "string" ? b.path : "",
          docToken: typeof b.docToken === "string" ? b.docToken : "",
          tabId: typeof b.tabId === "string" ? b.tabId : "",
        };
      }

      /** 服务端是否在说"需要（重新）绑定"。 */
      function needsBind(result) {
        if (!result || result.ok === true) return false;
        const codes = [];
        if (result.error && typeof result.error === "object") codes.push(result.error.code);
        codes.push(result.code);
        return codes.some((code) => typeof code === "string" && BIND_SIGNALS.has(code));
      }

      /** 绑定是否仍是"当前这一代"（文档切换 / 关闭 / 代次变化 ⇒ false）。 */
      function bindingAlive(binding) {
        if (!binding || typeof binding !== "object") return false;
        try {
          return typeof binding.alive === "function" ? binding.alive() === true : true;
        } catch (e) { return false; }
      }

      function bindingKey(binding) {
        const b = bindingPayload(binding);
        if (!b.tabId || !b.docToken) return null;
        return [b.tabId, b.docToken, String(binding && Number.isSafeInteger(binding.generation) ? binding.generation : "")].join("\u0000");
      }

      /**
       * iframe 的 args → 服务端 method 自己的字段。
       * 两个已知形状差异在这里一次展平（其余方法原样透传）：
       *  · aiRewrite：iframe 上行 `{payload:{selection,instruction,...}, requestId}`，
       *    服务端只收 `{requestId,text,instruction?,from?,to?}`；
       *  · wxPickCover：iframe 上行 `{name,mime,bytesBase64}`，服务端收 `{name,mime,dataUrl}`。
       */
      function flattenArgs(method, args) {
        const clean = sanitizeArgs(args);
        if (method === "aiRewrite") {
          /* 真实 iframe 形状是 `{payload:{selection,instruction,...}, requestId}`；
             也容忍"已经展平"的调用方（`selection`/`text` 直接给在顶层）。 */
          const payload = clean.payload && typeof clean.payload === "object" ? clean.payload : clean;
          const text = typeof payload.selection === "string" ? payload.selection
            : (typeof payload.text === "string" ? payload.text : "");
          const out = { requestId: clean.requestId };
          out.text = text;
          if (typeof payload.instruction === "string" && payload.instruction) out.instruction = payload.instruction;
          if (Number.isFinite(clean.from)) out.from = clean.from;
          if (Number.isFinite(clean.to)) out.to = clean.to;
          return out;
        }
        if (method === "wxPickCover" && typeof clean.bytesBase64 === "string" && clean.bytesBase64) {
          const mime = String(clean.mime || "").toLowerCase();
          const out = { name: clean.name };
          if (mime === "image/png" || mime === "image/jpeg") {
            out.mime = mime;
            out.dataUrl = "data:" + mime + ";base64," + clean.bytesBase64;
          }
          return out;
        }
        return clean;
      }

      async function bind(binding) {
        const key = bindingKey(binding);
        if (!key) return { ok: false, error: { code: "MP_ARTICLE_BINDING", message: "缺少当前文档绑定，拒绝绑定" } };
        let reply;
        try { reply = await call("article/bind", bindingPayload(binding)); }
        catch (error) { return { ok: false, error: { code: "MP_ARTICLE_TRANSPORT", message: String(error && error.message ? error.message : error) } }; }
        const capability = reply && reply.ok === true
          ? (reply.capability || (reply.value && reply.value.capability) || null)
          : null;
        if (!capability) {
          return reply && reply.ok === true
            ? { ok: false, error: { code: "MP_ARTICLE_BINDING", message: "服务端没有返回 capability" } }
            : reply;
        }
        capabilities.set(key, { capability: capability, at: Date.now() });
        return { ok: true, capability: capability };
      }

      /** 一次转发：先直连；服务端要求绑定就先 bind，再带 capability 重试**一次**。 */
      async function run(method, args, binding) {
        const key = bindingKey(binding);
        const cached = key ? capabilities.get(key) : null;
        const fields = flattenArgs(method, args);
        const docToken = String((binding && binding.docToken) || "");
        const base = Object.assign({}, fields, { docToken: docToken });
        if (cached) base.capability = cached.capability;
        let result;
        try { result = await call("article/" + method, base); }
        catch (error) { return { ok: false, error: { code: "MP_ARTICLE_TRANSPORT", message: String(error && error.message ? error.message : error) } }; }
        if (!needsBind(result)) return result;
        if (key) capabilities.delete(key);          // 过期/无效的 capability 立刻作废，不反复用
        const bound = await bind(binding);
        if (!bound || bound.ok !== true) return bound;
        const retry = Object.assign({}, base, { capability: bound.capability });
        try { return await call("article/" + method, retry); }
        catch (error) { return { ok: false, error: { code: "MP_ARTICLE_TRANSPORT", message: String(error && error.message ? error.message : error) } }; }
      }

      /**
       * 对外的一次调用：结果只有在**这一代绑定仍然有效**时才返回，
       * 否则统一回 MP_ARTICLE_DOC_CHANGED —— 旧稿的回包绝不落到新稿上。
       */
      async function callChecked(method, args, binding) {
        const result = await run(method, args, binding);
        if (bindingAlive(binding)) return result;
        return {
          ok: false,
          error: { code: "MP_ARTICLE_DOC_CHANGED", message: "文档已切换或关闭，这次结果不再投递" },
        };
      }

      /** 退场（文档切换 / 关闭 / 卸载）：作废这一代的 capability，并通知服务端解绑（幂等、失败不抛）。 */
      async function release(binding) {
        const key = bindingKey(binding);
        const held = key ? capabilities.get(key) : null;
        if (key) capabilities.delete(key);
        if (!key || !held) return { ok: true, released: false };
        /* 契约 §3：后续请求是 `{capability, docToken, ...}` —— unbind 也一样，且字段在顶层。
           bindingPayload() 已经给出 docToken，这里只补 capability（不重复写同一个字段）。 */
        const payload = Object.assign({}, bindingPayload(binding), { capability: held.capability });
        try { await call("article/unbind", payload); }
        catch (e) { return { ok: true, released: true, warning: String(e && e.message ? e.message : e) }; }
        return { ok: true, released: true };
      }

      return {
        methods: ARTICLE_METHODS,
        handles: (cmd) => typeof cmd === "string" && ARTICLE_METHOD_SET.has(cmd),
        call: callChecked,
        bind,
        release,
        forget: release,
        reset: () => { capabilities.clear(); },
        inspect: () => ({ methods: ARTICLE_METHODS, held: [...capabilities.keys()] }),
        /* 纯函数出口（单测直接覆盖；不给运行时用）。 */
        _internals: { sanitizeArgs, bindingPayload, flattenArgs, needsBind, bindingAlive, bindingKey, bindSignals: () => [...BIND_SIGNALS] },
      };
    }

    /** 允许从 iframe 转发的公共方法名（= 服务端 `article/<方法>` 的路由段）。 */
    const ARTICLE_METHODS = Object.freeze([
      "aiRewrite", "aiRewriteCancel", "aiStatus", "aiDiag",
      "wxStatus", "wxConfigure", "wxClear", "wxVerify", "wxPickCover", "wxCreateDraft", "wxAcknowledge",
    ]);
    const ARTICLE_METHOD_SET = new Set(ARTICLE_METHODS);
    const articleForwarder = createArticleForwarder({ api: (endpoint, payload) => api(endpoint, payload) });

    function handleHostInvoke(content, post, binding) {
      const id = content && content.id;
      const bound = typeof binding === "function" ? binding() : (binding || null);
      const done = (result) => post("host-result", { id: id, result: result });
      const fail = (error) => post("host-result", { id: id, error: String(error && error.message ? error.message : error) });
      try {
        const cmd = content && content.cmd;
        const args = (content && content.args) || {};
        if (typeof cmd === "string" && articleForwarder.handles(cmd)) {
          if (!bound) { fail(new Error("MP_ARTICLE_BINDING: 当前没有可信的文档绑定")); return; }
          articleForwarder.call(cmd, args, bound).then(done, fail);
          return;
        }
        if (cmd === "clipboard-write-text") {
          const clipboard = clipboardOf();
          if (!clipboard || typeof clipboard.writeText !== "function") { fail(new Error("clipboard unavailable")); return; }
          clipboard.writeText(String(args.text == null ? "" : args.text)).then(done, fail);
        } else if (cmd === "clipboard-read-text") {
          const clipboard = clipboardOf();
          if (!clipboard || typeof clipboard.readText !== "function") { fail(new Error("clipboard unavailable")); return; }
          clipboard.readText().then(done, fail);
        } else if (cmd === "open-external") {
          try { window.open(String(args.url == null ? "" : args.url), "_blank", "noopener"); } catch (e) { /* 拦截器拒绝 */ }
          done(true);
        } else if (cmd === "export-pdf") {
          exportPdfViaHost(args).then(done, fail);
        } else if (cmd === "export-pdf-cancel") {
          api("export/pdfCancel", { jobId: args.jobId }).then(done, fail);
        } else if (cmd === "read-file-base64") {
          readFileBase64ViaImageRoute(args).then(done, fail);
        } else {
          done(null);
        }
      } catch (error) {
        fail(error);
      }
    }

    /** 保存对话框只接受用户可读的文件名；路径永远由 Chromium 原生另存为决定。 */
    function pdfSafeName(value) {
      let base = String(value == null ? "" : value)
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (!base) base = "MarkPilot";
      base = base.replace(/\.pdf$/i, "").trim().slice(0, 120).trim() || "MarkPilot";
      if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base)) base = "_" + base;
      return base + ".pdf";
    }

    function pdfBytesFromBase64(value) {
      const bin = atob(String(value || ""));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return bytes;
    }

    /** Native image path → the plugin's existing auth-fenced /img/ route.
     *  Only image bytes are exposed; no arbitrary file: URL reaches the temp HTML. */
    function imageRouteForPath(value) {
      const raw = String(value == null ? "" : value).replace(/\\/g, "/");
      if (!raw) return null;
      let prefix = "";
      let rest = raw;
      if (rest.startsWith("//")) { prefix = "//"; rest = rest.slice(2); }
      else rest = rest.replace(/^\/+/, "");
      const parts = rest.split("/").filter(Boolean).map((part) => encodeURIComponent(part));
      if (!parts.length) return null;
      return "/dsh-markdown-editor-typora/img/" + prefix + parts.join("/");
    }

    function bytesToBase64(bytes) {
      let out = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      }
      return btoa(out);
    }

    async function readFileBase64ViaImageRoute(args) {
      const route = imageRouteForPath(args && args.path);
      if (!route) return { ok: false, error: "bad-image-path" };
      const maxBytes = Number.isSafeInteger(args.maxBytes) && args.maxBytes > 0 ? args.maxBytes : 16 * 1024 * 1024;
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const timer = controller ? setTimeout(() => { try { controller.abort(); } catch (e) { /* 已结束 */ } }, 20000) : null;
      try {
        const res = await fetch(route, {
          method: "GET",
          credentials: "same-origin",
          cache: "no-store",
          ...(controller ? { signal: controller.signal } : {}),
        });
        if (!res.ok) return { ok: false, error: "image-" + res.status };
        const type = String(res.headers.get("content-type") || "").split(";", 1)[0].trim();
        if (!/^image\//i.test(type)) return { ok: false, error: "not-an-image" };
        const length = Number(res.headers.get("content-length"));
        if (Number.isFinite(length) && length > maxBytes) return { ok: false, error: "image-too-large" };
        const buffer = await res.arrayBuffer();
        if (buffer.byteLength > maxBytes) return { ok: false, error: "image-too-large" };
        return {
          ok: true,
          base64: bytesToBase64(new Uint8Array(buffer)),
          mime: type,
          bytes: buffer.byteLength,
        };
      } catch (error) {
        return { ok: false, error: String((error && error.message) || error) };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    function downloadPdfBlob(blob, name) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.rel = "noopener";
      (document.body || document.documentElement).appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) { /* 已释放 */ } }, 60000);
    }

    /**
     * Real PDF path for DSH:
     *   1) ask the host to render the engine's export HTML with headless Chromium
     *      (A4/EXE print CSS, KaTeX/table/Mermaid and inlined document images), then
     *   2) hand the actual PDF bytes to DSH's supported native Save-As IPC
     *      (`dshDesktop.files.save`, mode "saveAs"): it owns the path choice,
     *      overwrite confirmation and cancel result.
     * Browser-only DSH (no desktop bridge) downloads the same real PDF Blob;
     * it never falls back to "printed but no file" as success.
     * The host never writes the user's target; only the native save dialog or
     * the browser download does.
     */
    async function exportPdfViaHost(args) {
      const desktop = typeof window !== "undefined" ? window.dshDesktop : null;
      const save = desktop && desktop.files && desktop.files.save;
      const html = args && typeof args.html === "string" ? args.html : "";
      if (!html) return { ok: false, error: "print-html-empty" };
      const imageSummary = args && args.images && typeof args.images === "object" ? args.images : null;
      const fileName = pdfSafeName(args.name || args.title || "MarkPilot");
      let rendered;
      try {
        rendered = await api("export/pdf", {
          html: html,
          title: String(args.title || args.name || "MarkPilot"),
          name: fileName,
          jobId: typeof args.jobId === "string" ? args.jobId : undefined,
        });
      } catch (error) {
        const message = String((error && error.message) || error);
        return /HTTP (404|405)/.test(message)
          ? { ok: false, error: "pdf-endpoint-unavailable" }
          : { ok: false, error: message };
      }
      if (!rendered || rendered.ok !== true) {
        const err = rendered && rendered.error;
        return {
          ok: false,
          ...(rendered && rendered.canceled ? { canceled: true } : {}),
          error: (err && (err.message || err.code)) || "pdf-render-failed",
          ...(rendered && rendered.fallback ? { fallback: rendered.fallback } : {}),
        };
      }
      let bytes;
      try { bytes = pdfBytesFromBase64(rendered.pdfBase64); }
      catch (error) { return { ok: false, error: "pdf-decode-failed" }; }
      if (!bytes.length) return { ok: false, error: "pdf-empty" };
      const blob = new Blob([bytes], { type: "application/pdf" });
      const outName = rendered.name || fileName;
      if (typeof save !== "function") {
        downloadPdfBlob(blob, outName);
        return {
          ok: true,
          mode: "download",
          file: outName,
          bytes: rendered.bytes || bytes.length,
          pages: rendered.pages,
          engine: rendered.engine,
          ...(imageSummary ? { images: imageSummary } : {}),
          ...(rendered.tempPathLeaked ? { tempPathLeaked: true } : {}),
        };
      }
      const url = URL.createObjectURL(blob);
      let saved;
      try {
        saved = await save({
          url: url,
          name: outName,
          mediaType: "application/pdf",
          mode: "saveAs",
        });
      } catch (error) {
        return { ok: false, error: String((error && error.message) || error) };
      } finally {
        try { URL.revokeObjectURL(url); } catch (e) { /* 已释放 */ }
      }
      if (saved && saved.status === "cancelled") {
        return { ok: false, canceled: true, error: "已取消导出 PDF" };
      }
      if (!saved || saved.status !== "saved" || typeof saved.path !== "string" || !saved.path) {
        return { ok: false, error: "save-failed" };
      }
      return {
        ok: true,
        mode: "file",
        file: saved.path,
        bytes: rendered.bytes || bytes.length,
        pages: rendered.pages,
        engine: rendered.engine,
        ...(imageSummary ? { images: imageSummary } : {}),
        ...(rendered.tempPathLeaked ? { tempPathLeaked: true } : {}),
      };
    }

    /* ───────────────────────── 样式 ───────────────────────── */

    const bannerStyle = (warn) => ({
      display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap",
      padding: "2px 10px", fontSize: 12, flex: "0 0 auto",
      background: warn ? "color-mix(in srgb, currentColor 10%, transparent)" : "color-mix(in srgb, currentColor 5%, transparent)",
      borderBottom: "1px solid color-mix(in srgb, currentColor " + (warn ? 25 : 14) + "%, transparent)",
    });
    /**
     * 轻提示（"已发送给 AI" 这类）：**悬浮**在内容之上，**不占布局高度**。
     * 之前它是一整行 flex 子元素，把 Chat/Trajectory 下面顶出一条横栏，太挤（用户实测）。
     * 定位靠父容器的 position:relative；4 秒后自动消失（见 showNotice 里的定时器）。
     */
    const toastStyle = {
      position: "absolute", top: 4, left: "50%", transform: "translateX(-50%)",
      zIndex: 30, padding: "3px 12px", borderRadius: 999, fontSize: 12,
      background: "color-mix(in srgb, currentColor 14%, transparent)",
      border: "1px solid color-mix(in srgb, currentColor 22%, transparent)",
      backdropFilter: "blur(6px)", pointerEvents: "none", maxWidth: "90%",
      whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis"    };
    const btnStyle = {
      fontSize: 12, padding: "1px 8px", border: "1px solid rgba(127,127,127,0.4)",
      borderRadius: 4, background: "transparent", cursor: "pointer",
    };
    // B2: the rail floats above the editor's own 24px bottom status bar. It is
    // absolutely positioned and takes no layout height, so the iframe keeps the
    // full panel height (the old 28px flex sibling is gone). The layer itself is
    // hit-transparent: only real controls opt back in, which keeps editor click
    // and drag-selection working through the passive text. Container query (not
    // @media) because the panel can be 160px inside a wide window.
    const RAIL_CSS = `
.mp-rail{position:absolute;left:0;right:0;bottom:28px;z-index:3;display:flex;align-items:center;justify-content:flex-start;gap:8px;height:auto;min-height:0;box-sizing:border-box;overflow:visible;background:transparent;border:0;pointer-events:none}
.mp-rail-btn{height:22px;min-width:22px;padding:0 6px;border:0;border-radius:5px;background:transparent;color:inherit;font:inherit;font-size:11.5px;cursor:pointer;white-space:nowrap;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;gap:3px;pointer-events:auto}
.mp-rail-btn:hover{background:color-mix(in srgb,currentColor 10%,transparent)}
.mp-rail-btn:focus-visible{outline:2px solid currentColor;outline-offset:1px}
.mp-rail-status{flex:0 0 auto;max-width:42%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;opacity:.72;pointer-events:none}
.mp-rail-text{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;cursor:default;pointer-events:none}
.mp-rail-text[data-mp-popover="1"]{cursor:pointer;pointer-events:auto}
.mp-rail-text:focus-visible{outline:2px solid currentColor;outline-offset:1px;border-radius:4px}
.mp-rail-actions{display:flex;align-items:center;gap:4px;flex:0 0 auto;min-width:0;pointer-events:none}
.mp-rail[data-mp-elevated="1"] .mp-rail-text{flex:0 1 auto;padding:1px 8px;border-radius:999px;background:color-mix(in srgb,currentColor 12%,transparent);-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px)}
.mp-rail[data-mp-elevated="1"] .mp-rail-actions{padding:1px 3px;border-radius:999px;background:color-mix(in srgb,currentColor 9%,transparent);-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px)}
/* 「查看差异」面板：仅 diff 存在时整块偏冷近黑。基础色不透明，能力允许时由
   @supports 升级成 95% 近黑 + 14px 模糊；行底色低饱和酒红/松绿，白字 1.5 行距。 */
.mp-rail-popover-diff{color-scheme:dark;background:#181b20;border:1px solid rgba(244,245,247,.16);box-shadow:0 8px 22px rgba(0,0,0,.42),inset 0 0 0 1px rgba(255,255,255,.07);color:#f4f5f7}
.mp-rail-popover-diff .mp-rail-btn{color:#f4f5f7}
.mp-rail-popover-diff .mp-rail-btn:hover{background:rgba(244,245,247,.16)}
.mp-rail-popover-diff .mp-rail-btn:active{background:rgba(244,245,247,.24)}
.mp-rail-popover-diff .mp-rail-btn:focus-visible{outline:2px solid #a9c8ff;outline-offset:1px}
.mp-rail-diff-item{padding:6px 0;border-top:1px solid rgba(244,245,247,.10)}
.mp-rail-diff-meta{display:flex;gap:6px;align-items:center;margin-bottom:3px;color:#b9c0cb;font-size:11.5px}
.mp-rail-diff-line{margin:2px 0;padding:5px 7px;white-space:pre-wrap;word-break:break-word;border:1px solid transparent;border-radius:5px;font-size:11.5px;line-height:1.5;color:#fff}
.mp-rail-diff-del{background:#3a2026;border-color:#6d3a43}
.mp-rail-diff-add{background:#1c3128;border-color:#315b47}
@supports (backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px)){
  .mp-rail-popover-diff{background:rgba(21,24,29,.95);-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px)}
}
@media (prefers-contrast:more){
  .mp-rail-popover-diff{background:#111318 !important;border-color:#fff !important;-webkit-backdrop-filter:none !important;backdrop-filter:none !important}
  .mp-rail-diff-del{border-color:#d98a96}
  .mp-rail-diff-add{border-color:#7fc3a4}
}
@media (forced-colors:active){
  .mp-rail-popover-diff{background:Canvas !important;border:1px solid CanvasText !important;color:CanvasText !important;box-shadow:none !important;-webkit-backdrop-filter:none !important;backdrop-filter:none !important}
  .mp-rail-popover-diff .mp-rail-btn:hover{background:Highlight;color:HighlightText}
  .mp-rail-popover-diff .mp-rail-btn:focus-visible{outline:2px solid Highlight}
  .mp-rail-diff-item{border-top-color:CanvasText}
  .mp-rail-diff-meta{color:CanvasText}
  .mp-rail-diff-line{background:Canvas;border-color:CanvasText;color:CanvasText}
}
@container (max-width:360px){
  .mp-rail-status{display:inline-block;width:8px;height:8px;min-width:8px;max-width:8px;padding:0;border-radius:50%;font-size:0;color:transparent;background:#d9a441;overflow:hidden;flex:0 0 8px}
  .mp-rail-status[data-mp-save-status="saved"]{background:transparent;border:1.5px solid #4caf50;box-sizing:border-box}
  .mp-rail-btn{width:24px;min-width:24px;padding:0;font-size:0}
  .mp-rail-btn::before{content:attr(data-icon);font-size:13px;line-height:1}
  .mp-rail-actions{gap:2px}
}
@container (max-width:200px){
  .mp-rail{gap:4px !important}
  .mp-rail-btn{width:20px;min-width:20px;height:20px}
  .mp-rail-actions{gap:1px}
  .mp-rail-status{width:6px;min-width:6px;max-width:6px;height:6px;flex-basis:6px}
  .mp-rail-popover{top:auto !important;left:8px !important;right:calc(8px + var(--mp-rail-inset-right,0px)) !important;bottom:52px !important;max-height:calc(100% - 104px) !important}
  .mp-rail-head{flex-wrap:wrap}
  .mp-rail-head strong{flex:1 1 100% !important}
  .mp-rail-date{flex:1 1 100% !important;white-space:normal !important}
  .mp-rail-recovered,.mp-rail-notices{display:none}
  .mp-rail-status[data-mp-save-status="saved"]{background:transparent;border:1.5px solid #4caf50;box-sizing:border-box}
}
@media (prefers-reduced-motion:reduce){.mp-rail-btn{transition:none}}
`;


    const emptyStyle = { padding: 12, fontSize: 12, opacity: 0.7 };

    /* ───────────────────────── tab body ───────────────────────── */

    /* ── M1：浮层承载（worktable 架构）──────────────────────────────────
     * 以前 iframe 挂在右侧栏 tab 里：位置由 tab 决定、文档地址也来自 tab，
     * 想挪到中间就必须跨 React 子树搬 iframe ⇒ 一次重载。
     * 现在改为：tab body 只「接住 .md 并公布当前文档」，编辑器**只在 shell.overlay
     * 挂载一次** —— 从头到尾只有一个挂载点，没有「搬家」这个动作，也就没有重载。
     *
     * 安全阀：仅当布局开关打开（localStorage enabled=true）时走浮层；
     * 否则完全保持旧行为（iframe 仍渲染在 tab 里），对现有用户零影响。
     */
    /* 文档表：key → { tab, sessionId, inputActions, visible, seq }
     * 为什么不是一个 overlayDoc：多个 md tab 同时存在时，任何一个 tab 卸载都会把
     * 另一个 tab 的编辑区一起清掉（"编辑区突然消失"的坑）。改成按 tab 记录、
     * 卸载只回收自己那一条，再重算活跃文档。 */
    var overlayDocs = new Map();
    var overlayDocSeq = 0;
    var overlayDoc = null;
    var overlayDocListeners = new Set();
    var workbenchParked = false;
    var remoteIdeOpen = false;
    var pendingIdeExit = null;
    var manualNarrowLayout = false;
    var narrowIdeToggle = null;
    var foregroundRevision = 0;
    var layoutReapply = null;   // 由 mountLayout 注入；浮层挂载后立刻重算一次几何

    /* ── 会话输入面（官方 provide 通道动作面）─────────────────────────
     * DSH 0.2.1-rc.5 的槽位目录把 `inputActions` 列为**会话作用域槽位的标准 prop**，
     * 它就是宿主 conversation 包自己发布的那一份：
     *   { captureInsertion, insertText, setDraft, persistDraft, addAttachments, submit, … }
     * 注释原文：「The public provide-channel action face (one stable identity per session)」。
     * 所以浮层/侧栏都能拿到它，不必依赖右侧栏 tab、也不必去猜 composer 的 DOM。
     *
     * 做法：在 conversation.composer（chain 槽位，会话一显示就存在）里挂一个
     * 只负责“收下这份动作面”的零像素组件 —— 渲染 null，无监听、无轮询、无 DOM。
     * actions 每个会话身份稳定，effect 只跑一次；卸载即摘除，不留引用。
     */
    var inputFaces = new Map();   // sessionId -> inputActions

    function InputFaceTap(props) {
      var sessionId = props && props.sessionId;
      var actions = props && props.inputActions;
      // 无条件调用：React 在模块加载时就已 require 成功（见文件顶部），
      // 曾经的 if (hasEffect) 是条件 hook，环境变化时会打乱 hook 顺序。
      React.useEffect(function () {
        if (!sessionId || !actions) return undefined;
        inputFaces.set(sessionId, actions);
        return function () {
          if (inputFaces.get(sessionId) === actions) inputFaces.delete(sessionId);
        };
      }, [sessionId, actions]);
      return null;
    }

    // uiSession.current follows mainView in 0.4. Never target a retained
    // recentView, sidebar tab or document owner when sending selections.
    function currentConversationSessionId(list = hostSnapshot(sessionServices()?.list)) {
      const selected = hostSnapshot((workspaceService || hostService("uiWorkspace"))?.selection)?.sessionId;
      const current = hostSnapshot((hostService("uiSession") || hostUiSession)?.adapter?.current)?.key;
      const rows = list?.byId;
      if (rows) {
        if (current && (!selected || selected === current) && rows[current]?.retainedBy?.mainView > 0) return current;
        const main = Object.keys(rows).filter(id => rows[id]?.retainedBy?.mainView > 0);
        if (main.length === 1) return main[0];
        if (main.length > 1) return main.includes(selected) ? selected : "";
      }
      return selected || current || "";
    }

    /**
     * 首页/新会话的 composer 只渲染 conversation.composer.bar，宿主并**不渲染**
     * conversation.composer.dock（InputBar：variant === "composer" 才渲染）。
     * 因此 dock 里的零像素抓手在首页拿不到 inputActions。官方 uiSession 已经按
     * 会话物化了 standard props（含 inputActions），这里直接读当前绑定：
     * 不依赖任何 slot 挂载，也不碰 composer DOM / 草稿。
     */
    function inputActionsFromUiSession(sessionId) {
      try {
        var ui = docsCtx && typeof docsCtx.get === "function" ? docsCtx.get("uiSession") : null;
        if (!ui) return null;
        var sessions = docsCtx && typeof docsCtx.get === "function" ? docsCtx.get("sessions") : null;
        var binding = sessionId && sessions && typeof sessions.binding === "function"
          ? sessions.binding(sessionId) : null;
        var source = ui.adapter && typeof ui.adapter.bindingSource === "function"
          ? ui.adapter.bindingSource(binding ? { sessionId: sessionId, binding: binding } : undefined) : null;
        var snap = source && typeof source.getSnapshot === "function" ? source.getSnapshot()
          : (source && source.value ? source.value : null);
        if (!snap && ui.adapter && ui.adapter.current && typeof ui.adapter.current.getSnapshot === "function") {
          snap = ui.adapter.current.getSnapshot();
        }
        var actions = snap && snap.props ? snap.props.inputActions : null;
        if (actions && (!sessionId || !snap.key || snap.key === sessionId)) return actions;
      } catch (e) { /* 绑定尚未物化 / 旧宿主 */ }
      return null;
    }

    /** 取某个会话的输入面：dock 抓手优先，其次官方 uiSession 当前绑定。 */
    function inputFaceOf(sessionId) {
      var face = sessionId ? inputFaces.get(sessionId) : null;
      if (face) return face;
      var fallback = inputActionsFromUiSession(sessionId);
      if (fallback) return fallback;
      if (!sessionId) {
        var currentId = currentConversationSessionId();
        if (currentId) return inputFaces.get(currentId) || inputActionsFromUiSession(currentId);
      }
      return null;
    }

    /** 新会话绑定/首帧 composer 可能晚一拍；只等有限时间，绝不轮询到永久。 */
    async function waitForInputFace(sessionId, timeoutMs) {
      var deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
      for (;;) {
        var face = inputFaceOf(sessionId);
        if (face) return face;
        if (Date.now() >= deadline) return null;
        await new Promise(function (resolve) { setTimeout(resolve, 120); });
      }
    }

    /** 会话选择落定后才允许真正写入/提交；只等有限时间。 */
    async function waitForVisibleSession(sessionId, timeoutMs) {
      if (!sessionId) return false;
      var deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
      for (;;) {
        var current = currentConversationSessionId() || workspaceContext().sessionId;
        if (current === sessionId) return true;
        if (Date.now() >= deadline) return false;
        await new Promise(function (resolve) { setTimeout(resolve, 120); });
      }
    }

    /**
     * 没有当前会话时走宿主正常的新会话流程（复用空白会话，不写占位消息）。
     * connectWorkspace 只连接/创建，不选中；再 openSession 让用户落到这个对话。
     * 期间用户手动切到别的会话 ⇒ 返回 ""，调用方放弃（绝不把内容投给用户新选的会话）。
     */
    async function ensureConversationSession() {
      var current = currentConversationSessionId() || workspaceContext().sessionId;
      if (current) return current;
      // Multiple main views in transition: do not create another session.
      if (Object.values(hostSnapshot(sessionServices()?.list)?.byId || {}).some(row => row?.retainedBy?.mainView > 0)) return "";
      var ui = docsCtx && typeof docsCtx.get === "function" ? docsCtx.get("uiWorkspace") : null;
      var workspaces = docsCtx && typeof docsCtx.get === "function" ? docsCtx.get("workspaces") : null;
      if (!ui || !workspaces || typeof ui.connectWorkspace !== "function") return "";
      var items = [];
      try { items = workspaces.list.getSnapshot().items || []; } catch (e) { items = []; }
      var context = workspaceContext();
      var target = null;
      for (var i = 0; i < items.length; i += 1) {
        var item = items[i];
        if (!item || !item.workspaceId) continue;
        if (context.key && workspaceKey(item.path) === context.key) { target = item; break; }
      }
      if (!target && !context.key && items.length === 1 && items[0]?.workspaceId) target = items[0];
      if (!target) return "";
      var id = "";
      try { id = await ui.connectWorkspace(target.workspaceId); } catch (e) { return ""; }
      if (!id) return "";
      // await 期间用户已经手动选了会话 ⇒ 这不是本次操作创建的目标，放弃。
      var selectedDuring = currentConversationSessionId() || workspaceContext().sessionId;
      if (selectedDuring && selectedDuring !== id) return "";
      try { if (typeof ui.openSession === "function") ui.openSession(id); } catch (e) { /* 仍可尝试直接投递 */ }
      if (!(await waitForVisibleSession(id, 1600))) return "";
      return id;
    }

    function docKeyOf(tab) {
      return tab ? String(tab.id || tab.occurrenceId || "") + "|" + String(tab.contentId || "") : "";
    }

    /* 记住最后一份有效文档。
     * 为什么需要：收起右侧栏时宿主会**卸载 tab**，浮层就失去了文档身份，
     * 编辑区会凭空消失（实机复现）。所以没有可见条目时回落到这份记忆，
     * 而不是立刻清空；真正的"关闭"由舞台上的 × 调用 clearOverlayDoc()。 */
    var overlayLastDoc = null;
    var closedOverlayKeys = new Set();
    var closedOverlayOwners = new Map();
    var closedOverlaySignals = new WeakMap();

    function releaseClosedOverlayKey(key, expectedOwner) {
      var owner = closedOverlayOwners.get(key);
      if (expectedOwner && owner !== expectedOwner) return;
      closedOverlayKeys.delete(key);
      if (!owner) return;
      closedOverlayOwners.delete(key);
      owner.keys.delete(key);
      if (owner.keys.size === 0) {
        try { owner.signal.removeEventListener("abort", owner.onAbort); } catch (e) { /* 旧宿主 */ }
        closedOverlaySignals.delete(owner.signal);
      }
    }

    function clearClosedOverlayKeys() {
      for (var key of Array.from(closedOverlayKeys)) releaseClosedOverlayKey(key);
    }

    // A hidden tab may mount again. Only its occurrence's final abort retires
    // the close marker; keep legacy hosts without that signal on the old path.
    function rememberClosedOverlayTab(tab) {
      var key = docKeyOf(tab);
      if (!key) return;
      var signal = tab && tab.signal;
      var canObserve = signal && typeof signal.addEventListener === "function"
        && typeof signal.removeEventListener === "function";
      var previous = closedOverlayOwners.get(key);
      if (canObserve && signal.aborted) {
        if (!previous || previous.signal === signal) releaseClosedOverlayKey(key, previous);
        return;
      }
      if (previous && previous.signal === signal) return;
      releaseClosedOverlayKey(key);
      closedOverlayKeys.add(key);
      if (!canObserve) return;
      var owner = closedOverlaySignals.get(signal);
      var isNew = !owner;
      if (!owner) {
        owner = { signal: signal, keys: new Set(), onAbort: null };
        owner.onAbort = function () {
          for (var closedKey of Array.from(owner.keys)) releaseClosedOverlayKey(closedKey, owner);
        };
        closedOverlaySignals.set(signal, owner);
      }
      owner.keys.add(key);
      closedOverlayOwners.set(key, owner);
      if (isNew) {
        try { signal.addEventListener("abort", owner.onAbort, { once: true }); }
        catch (e) {
          closedOverlayOwners.delete(key);
          owner.keys.delete(key);
          closedOverlaySignals.delete(signal);
          return;
        }
      }
      if (signal.aborted) owner.onAbort();
    }

    /** 活跃文档 = 可见条目里 seq 最大的；都没有则回落到记忆。 */
    function recomputeOverlayDoc() {
      var best = null;
      for (var item of overlayDocs.values()) {
        if (!item.visible) continue;
        if (!best || item.seq > best.seq) best = item;
      }
      if (best) overlayLastDoc = best;
      var next = best || overlayLastDoc;
      var before = overlayDoc ? docKeyOf(overlayDoc.tab) : "";
      var after = next ? docKeyOf(next.tab) : "";
      overlayDoc = next;
      if (before !== after) {
        for (var fn of Array.from(overlayDocListeners)) { try { fn(); } catch (e) { /* 忽略 */ } }
      }
    }

    /** 用户显式关闭编辑区：连记忆一起清掉，避免关掉 tab 后留下幽灵。 */
    function clearOverlayDoc() {
      for (var item of overlayDocs.values()) rememberClosedOverlayTab(item.tab);
      if (overlayDoc && overlayDoc.tab) rememberClosedOverlayTab(overlayDoc.tab);
      overlayDocs.clear();
      overlayLastDoc = null;
      recomputeOverlayDoc();
    }

    /** 实际生效判断：与 readSettings/readLayoutConfig 共用同一解析口，不再只读旧键。 */
    function layoutEnabled(storage) {
      try {
        var store = storage === undefined ? window.localStorage : storage;
        return readSettings(store).enabled === true;
      } catch (e) { return SETTINGS_DEFAULTS.enabled === true; }
    }

    function publishOverlayDoc(next) {
      if (workbenchParked || !next || !next.tab) return;
      var signal = next.tab.signal;
      if (signal && signal.aborted) return;
      var key = docKeyOf(next.tab);
      if (!key) return;
      var closedOwner = closedOverlayOwners.get(key);
      if (closedOwner && signal && signal !== closedOwner.signal
        && typeof signal.addEventListener === "function" && typeof signal.removeEventListener === "function") {
        releaseClosedOverlayKey(key, closedOwner);
      }
      if (next.explicit === true) releaseClosedOverlayKey(key);
      if (closedOverlayKeys.has(key)) return;
      overlayDocs.set(key, {
        tab: next.tab,
        sessionId: next.sessionId,
        inputActions: next.inputActions,
        visible: next.tab.visible !== false,
        seq: ++overlayDocSeq,
      });
      recomputeOverlayDoc();
      if(next.explicit === true && next.tab.visible !== false && docsModeOn)void activateNativeOverlay(next);
    }

    /** 只回收这一条；绝不因为一个 tab 卸载就清空全部。 */
    function unpublishOverlayDoc(tab) {
      var key = docKeyOf(tab);
      if (!key || !overlayDocs.has(key)) return;
      var item = overlayDocs.get(key);
      if (tab && tab.signal && item.tab && item.tab.signal && tab.signal !== item.tab.signal) return;
      overlayDocs.delete(key);
      recomputeOverlayDoc();
    }

    function subscribeOverlayDoc(fn) {
      overlayDocListeners.add(fn);
      return function () { overlayDocListeners.delete(fn); };
    }

    /** tab 里的占位卡：如实反映浮层是否正在显示本 tab 的文档，并支持重新打开。 */
    function EditorTabPlaceholder(props) {
      var h = React.createElement;
      var narrowState = React.useState(window.innerWidth < 1024);
      var narrow = narrowState[0];
      React.useEffect(function () {
        var update = function () { narrowState[1](window.innerWidth < 1024); };
        window.addEventListener("resize", update);
        return function () { window.removeEventListener("resize", update); };
      }, []);
      var tab = props.tab || {};
      var name = tab.title || (tab.contentId ? String(tab.contentId).split("/").pop() : "文档");
      var shown = props.shown === true;
      var reopen = function () {
        if (remoteIdeOpen) return;
        if (workbenchParked) setWorkbenchParked(false);
        props.onReopen?.();
      };
      return h("div", {
        style: { padding: 18, display: "flex", flexDirection: "column", gap: 8, fontSize: 12, lineHeight: 1.6, color: "var(--dsw-alias-label-secondary, #9aa4b2)" },
      },
      h("div", { style: { fontSize: 13, fontWeight: 600, color: "var(--dsw-alias-label-primary, #e6e8eb)" } },
        shown ? (narrow ? "窗口较窄，编辑区已收起" : "正在编辑") : "编辑区已关闭"),
      h("div", { style: { wordBreak: "break-all" } }, name),
      shown
        ? h("div", { style: { opacity: 0.85 } }, narrow ? "加宽窗口后，文档会自动恢复。对话仍可正常使用。" : "文档已在中间编辑区打开，可拖动分隔线调整宽度。")
        : h("button", {
            type: "button",
            onClick: reopen,
            style: { alignSelf: "flex-start", marginTop: 4, padding: "5px 12px", border: "1px solid var(--dsw-alias-state-accent-primary, #4f8ef7)", borderRadius: 6, background: "transparent", color: "var(--dsw-alias-state-accent-primary, #4f8ef7)", font: "inherit", fontSize: 12, cursor: "pointer" },
          }, "重新打开编辑区"),
      h("div", { style: { opacity: 0.65 } }, "编辑布局可在设置 → Markdown 中调整。"));
    }

    /* ── 左栏入口（探针）──────────────────────────────────────────────
     * 契约抄自已实测可用的 balance-dsh v2.2.1：
     *   sidebar.panellist 是列表型 slot，DSH 读 {id,label,order} 生成「图标+文字」整行；
     *   点图标后 DSH 调 layout.selectPanel(id)，主区域用 keyed slot "main" 按同名 key 取页面。
     *   图标组件收到 props { size, active }（size：展开 16 / 收起 rail 18）。
     */
    /* ── 最近文档 + 打开/新建通道（文档中心用）────────────────────────── */
    var docsCtx = null;        // apply 时注入，供页面调宿主服务
    var hostSidebarRight = null;   // sidebarRight 服务（get 优先 / inject 等待，与 tab 类型注册同套）
    var docsModeOn = false;        // 文档工作台是否打开（列表+编辑器都在浮层里，主区域留给对话）

    var workbenchDoc = null, workspaceIntent = 0, workspaceNotice = "";
    var manualFilePicker = null;
    var editorLeaveGuards = new Map();
    /* 最近一次离开文档时"保留到了哪一档"（clean | journal | slot）。
       只在内存里、只用于切档后的可见回执文案；不缓存正文、不落盘。 */
    var lastLeaveRetention = null;
    /* 归属票据是按**规范文件路径**分条保存的（见 rememberLeaveTicket / leaveTicketForPath），
       不是单个全局变量 —— A/B 各自留下自己的票，切回谁就查谁的。 */
    var workspaceService = null;
    const WORKSPACE_DRAFT_KEY = "dsh.markpilot.workspace-drafts.v1";
    function workspaceKey(path) {
      var p=String(path||"").replace(/\\/g,"/");
      var windows=/^[a-z]:\//i.test(p) || p.startsWith("//");
      var root=p.startsWith("//") ? "//" : p.startsWith("/") ? "/" : /^[a-z]:\//i.test(p) ? p.slice(0,3) : "";
      var parts=[], floor=root==="//" ? 2 : 0;
      for(var part of p.slice(root.length).split("/")) {
        if(!part || part===".")continue;
        if(part==="..") { if(parts.length>floor && parts[parts.length-1]!=="..")parts.pop();else if(!root)parts.push(part); }
        else parts.push(part);
      }
      var key=root+parts.join("/");
      return windows ? key.toLowerCase() : key;
    }
    function workspaceContext(watch) {
      const sessions = sessionServices();
      const list = hostSnapshot(sessions?.list);
      const sessionId = currentConversationSessionId(list);
      const info = sessionId ? sessionInfo(sessionId, sessions, list) : null;
      watch?.(info);
      const cwd = currentCwd(sessionId, info) || "";
      return {sessionId, cwd, key:workspaceKey(cwd), remote:!!info?.remote};
    }
    function workspaceMessage(message) {
      workspaceNotice = String(message == null ? "" : message);
      bumpOverlay();
    }
    /**
     * 只清掉"切档成功留存"这类**状态性**回执。
     * 不碰两类必须留在屏幕上的提示：
     *   · 拒绝切档（含"尚未安全留存"）—— 用户要靠它知道刚才为什么没切；
     *   · 其它操作错误（例如"无法保留空白草稿"）—— 同样需要人看到。
     */
    var RETAINED_NOTICE_PREFIXES = ["已保留「", "已记下「"];
    function clearWorkspaceDetail() {
      if (!workspaceNotice) return;
      var isRetained = false;
      for (var prefix of RETAINED_NOTICE_PREFIXES) {
        if (workspaceNotice.indexOf(prefix) === 0) { isRetained = true; break; }
      }
      if (!isRetained) return;
      workspaceNotice = "";
      bumpOverlay();
    }

    /* ── 切档现场：按文件的选区/光标（不含正文）────────────────────────────
     * 现状缺口（本次修复的根因之一）：切文档会按 depKey 重建整代 iframe
     * （见 EditorTabBodyInner 的 [depKey] effect 与 iframe key）。正文有按文件
     * 的 journal（recoveryStore）兜底、滚动有按文件的阅读位置租约兜底，但
     * **selection.main 的 anchor/head 从来没有持久层** —— 切回 A 只能拿到空光标。
     *
     * 这里只补"位置 + 票据"，不复制正文：
     *   · 键 = workspaceKey(绝对路径)，与工作区空白草稿同口径；
     *   · 每次**离开文档**只写一次（不是按键级、不轮询、不请求全文）；
     *   · 记录带 pathKey/docToken/baseVersion/textLength/pageId；
     *   · 两件事严格分开判定：
     *       光标/选区恢复 —— 只要"正文版本 + 长度"可验证一致就恢复（含崩溃后的新页面）；
     *       脏草稿自动采纳 —— 只有本页面（pageId 相同）亲手切走的才自动续编；
     *       否则仍走原来的恢复横幅，的安全提示一条都不少。
     */
    const SELECTION_KEY_PREFIX = "dsh.markpilot.selection.v1:";
    const SELECTION_INDEX_KEY = "dsh.markpilot.selection.v1.index";
    const SELECTION_LIMIT = 64;
    var pageInstanceId = (function () {
      try {
        if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") return globalThis.crypto.randomUUID();
      } catch (e) { /* 旧内核没有 randomUUID */ }
      return "page-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
    })();

    function selectionKeyOf(pathKey) { return SELECTION_KEY_PREFIX + String(pathKey || ""); }

    function selectionStorage() {
      try { return window.localStorage; } catch (e) { return null; }
    }

    function isSelectionPosition(value, max) {
      return Number.isSafeInteger(value) && value >= 0 && value <= max;
    }

    /** 读一份按文件的现场；形状任何一步不合法都当作没有（绝不抛到切档路径上）。 */
    function readSelectionRecord(pathKey) {
      var store = selectionStorage();
      if (!store || !pathKey) return null;
      try {
        var raw = store.getItem(selectionKeyOf(pathKey));
        if (typeof raw !== "string" || !raw) return null;
        var value = JSON.parse(raw);
        if (!value || typeof value !== "object" || Array.isArray(value)) return null;
        if (value.v !== 1 || value.pathKey !== pathKey || typeof value.path !== "string" || !value.path) return null;
        if (typeof value.pageId !== "string" || !value.pageId) return null;
        if (!Number.isSafeInteger(value.textLength) || value.textLength < 0) return null;
        if (!isSelectionPosition(value.anchor, value.textLength) || !isSelectionPosition(value.head, value.textLength)) return null;
        return value;
      } catch (e) { return null; }
    }

    /** 写一份按文件的现场。索引只做 LRU 上限，写失败一律静默（不阻断切档）。 */
    /**
     * 写一份按文件的现场。索引只做 LRU 上限，写失败一律静默（不阻断切档）。
     *
     * 短路只为免掉**无意义**的重复写，不改变任何可恢复性：
     *   · 已有旧记录且"同文件 + 同版本 + 同 anchor + 同 head" ⇒ 位置本就没变，
     *     连时间戳都不用刷新，直接返回；
     *   · 没有任何旧记录，且位置就是 (0,0) 原点 ⇒ 记下来也没有可恢复的信息，跳过；
     *   · 其余情况（含 clean 文档移动过光标）一律正常写。
     */
    function writeSelectionRecord(record) {
      var store = selectionStorage();
      if (!store || !record || !record.pathKey) return false;
      var nextJson = null;
      try { nextJson = JSON.stringify(record); } catch (e0) { return false; }
      var previous = null;
      try {
        var raw = store.getItem(selectionKeyOf(record.pathKey));
        if (typeof raw === "string" && raw) {
          try { previous = JSON.parse(raw); } catch (e1) { previous = null; }
        }
      } catch (e2) { previous = null; }
      /* 相同位置也要核对**归属**：docToken / pageId 任一不同，就是别人的（或旧代的）票据，
         必须覆盖写成本次的，否则会留下错误的所有者。 */
      if (previous && previous.v === 1
        && previous.pathKey === record.pathKey
        && previous.path === record.path
        && previous.baseVersion === record.baseVersion
        && previous.anchor === record.anchor
        && previous.head === record.head
        && previous.textLength === record.textLength
        && previous.docToken === record.docToken
        && previous.pageId === record.pageId) {
        return true;   // 位置与归属都没变：无需重写
      }
      /* 没有旧记录时，原点位置本身携带的信息是"光标在开头"，这与"无记录"在后续判定里
         并不等价（无记录 ⇒ 无法确认归属 ⇒ 不能自动续编）。为了不让脏文档在开头时
         失去续编能力，这里仍要写下这条记录；只有 clean 且本页无旧记录的场景才由
         captureDocScene 的调用方自然跳过（clean 不需要票据）。 */
      try {
        store.setItem(selectionKeyOf(record.pathKey), nextJson);
      } catch (e) { return false; }
      try {
        var index = JSON.parse(store.getItem(SELECTION_INDEX_KEY) || "[]");
        if (!Array.isArray(index)) index = [];
        if (index[0] === record.pathKey && index.length <= SELECTION_LIMIT) return true;
        var next = [record.pathKey].concat(index.filter(function (key) { return key !== record.pathKey; }));
        for (var dropped of next.slice(SELECTION_LIMIT)) {
          try { store.removeItem(selectionKeyOf(dropped)); } catch (e3) { /* 配额/权限失败忽略 */ }
        }
        store.setItem(SELECTION_INDEX_KEY, JSON.stringify(next.slice(0, SELECTION_LIMIT)));
      } catch (e4) { /* 索引失败不影响本次记录 */ }
      return true;
    }

    /** 这份现场是不是本页面亲手留下的（唯一允许"自动采纳脏草稿"的条件）。 */
    function ownedSelectionRecord(record) {
      return !!record && record.pageId === pageInstanceId;
    }

    /**
     * 本次离开时真正成功留存下来的"票据"，**按规范文件路径分条**存放。
     *
     * 为什么必须有：`readLatest(path)` 以路径为索引，同一路径在同一磁盘版本上完全可能
     * 同时存在其它窗口/会话写下的 docToken 草稿；只核对路径 + pageId + 磁盘 base 无法
     * 区分"我保留的那一份"和"别人的那一份"，会把别人的草稿误认成本页面的续编内容。
     *
     * 为什么必须是 Map 而不是单个变量：A 脏离开写 A 的票，B 脏离开会覆写成 B ——
     * 切回 A 时就查不到自己的票，按文件续编被破坏。这里按 pathKey 分条保存，
     * 同一条路径只保留最新一次（替换旧项），容量上限 64 条，只存元数据、不存正文。
     */
    const LEAVE_TICKET_LIMIT = 64;
    var leaveTickets = new Map();

    function rememberLeaveTicket(ticket) {
      if (!ticket || typeof ticket !== "object") return;
      var pathKey = String(ticket.pathKey || "");
      if (!pathKey) return;
      var entry = {
        pathKey: pathKey,
        docToken: typeof ticket.docToken === "string" ? ticket.docToken : "",
        pageId: typeof ticket.pageId === "string" ? ticket.pageId : "",
        baseVersion: typeof ticket.baseVersion === "string" && ticket.baseVersion ? ticket.baseVersion : null,
        session: ticket.session && Number.isSafeInteger(ticket.session.epoch)
          ? { epoch: ticket.session.epoch, sourceRevision: ticket.session.sourceRevision } : null,
        at: Number.isFinite(ticket.at) ? ticket.at : 0,
        kind: typeof ticket.kind === "string" ? ticket.kind : "",
      };
      // 同一路径只留最新一条（Map 保持插入顺序，先删后插保证它排到队尾）。
      leaveTickets.delete(pathKey);
      leaveTickets.set(pathKey, entry);
      while (leaveTickets.size > LEAVE_TICKET_LIMIT) {
        var oldest = leaveTickets.keys().next();
        if (oldest.done) break;
        leaveTickets.delete(oldest.value);
      }
    }

    /** 打开某份文件时按**它自己的**路径查票；查不到就是没有（绝不回退到别人的票）。 */
    function leaveTicketForPath(pathKey) {
      if (!pathKey) return null;
      return leaveTickets.get(String(pathKey)) || null;
    }

    /**
     * 读到的草稿槽是否就是本页面刚才亲手保留的那一份。
     * 只有返回 true 才允许自动续编；false 一律走原来的恢复横幅（不猜、不合并）。
     *
     * 判据只认"同一份草稿身份"，不要求内容快照完全静止：
     *   · docToken 必须相同 —— 这是 journal 的键，不同窗口/会话不可能撞上；
     *   · 会话必须同一 epoch 且 revision **不低于**留存值 —— 留存之后同一代文档
     *     继续编辑/压缩检查点会推进 revision，那仍是同一份草稿，不是别人的；
     *   · 留存时若带了时间戳（槽位兜底无会话），时间戳必须一致。
     */
    function slotOwnsLeaveTicket(slot, ticket) {
      if (!slot || !ticket || !ticket.docToken) return false;
      if (slot.docToken !== ticket.docToken) return false;
      if (ticket.pageId && pageInstanceId !== ticket.pageId) return false;
      if (ticket.session) {
        var session = slot.session;
        if (!session || !Number.isSafeInteger(session.epoch) || !Number.isSafeInteger(session.sourceRevision)) return false;
        if (session.epoch !== ticket.session.epoch) return false;
        if (session.sourceRevision < ticket.session.sourceRevision) return false;
      } else {
        // legacy 槽侧：没有会话，只能用留存时间戳确认（拿不到时间戳就算歧义）。
        if (!ticket.at) return false;
        if (Number(slot.ts) !== ticket.at) return false;
      }
      if (ticket.baseVersion !== null && slot.baseVersion !== ticket.baseVersion) return false;
      return true;
    }

    /**
     * 取当前代 iframe 的编辑器 view。同一个 iframe 内 dsh-selection.js /
     * dsh-interaction.js 用的就是 `mpEngine._view()` 这一条访问器；父窗口同源
     * 直读，不新增桥消息、不复制正文。
     */
    function viewOfWindow(win) {
      if (!win || win === window) return null;
      try {
        var engine = win.mpEngine;
        var view = engine && typeof engine._view === "function" ? engine._view() : null;
        return view && view.state ? view : null;
      } catch (e) { return null; }
    }

    /** 读一次选区/光标（离开文档时调用一次；不轮询）。 */
    function captureSelectionFromWindow(win) {
      var view = viewOfWindow(win);
      if (!view || !view.state.selection) return null;
      try {
        var main = view.state.selection.main;
        if (!main || !Number.isSafeInteger(main.anchor) || !Number.isSafeInteger(main.head)) return null;
        return { anchor: main.anchor, head: main.head, textLength: view.state.doc.length };
      } catch (e) { return null; }
    }

    /** 把现场写回同一份正文。滚动一律交给按文件的阅读位置租约，此处不抢。 */
    function applySelectionToWindow(win, record) {
      var view = viewOfWindow(win);
      if (!view || !record || typeof view.dispatch !== "function") return false;
      var length;
      try { length = view.state.doc.length; } catch (e) { return false; }
      if (record.textLength !== length) return false;
      if (!isSelectionPosition(record.anchor, length) || !isSelectionPosition(record.head, length)) return false;
      var anchor = record.anchor, head = record.head;
      try {
        var current = view.state.selection.main;
        if (current && current.anchor === anchor && current.head === head) return true;
        view.dispatch({ selection: { anchor: anchor, head: head }, scrollIntoView: false });
        return true;
      } catch (e) { return false; }
    }
    /** 当前展示的文档属于哪个工作目录：× 关闭记的是「你关掉的那份文档」的目录，不是此刻会话的目录。 */
    function displayedDocWorkspaceKey() {
      try {
        if (docsModeOn && workbenchDoc && workbenchDoc.workspace) return workspaceKey(workbenchDoc.workspace);
        if (overlayDoc && overlayDoc.sessionId) {
          var cwd=currentCwd(overlayDoc.sessionId);
          if (cwd) return workspaceKey(cwd);
        }
        if (workbenchDoc && workbenchDoc.workspace) return workspaceKey(workbenchDoc.workspace);
      } catch (e) { /* 忽略 */ }
      return "";
    }
    function pendingWorkspaceDraft(context, value) {
      try {
        var all=JSON.parse(window.localStorage.getItem(WORKSPACE_DRAFT_KEY)||"{}");
        if(!all || typeof all!=="object" || Array.isArray(all))throw new Error("空白草稿索引无法读取，原记录已保留。");
        if (value === undefined) return all[context.key] || null;
        if(value && !all[context.key] && Object.keys(all).length>=128)throw new Error("待保存草稿较多，请先保存已有草稿。");
        if (value === null) delete all[context.key]; else all[context.key]=value;
        window.localStorage.setItem(WORKSPACE_DRAFT_KEY,JSON.stringify(all));
        return true;
      } catch(e) { if(value===undefined)throw e; return false; }
    }
    const WORKSPACE_EDITOR_KEY = "dsh.markpilot.workspace-editor.v1";
    /** 用户点 × 关掉编辑区后，按工作目录记住「别再自动弹回来」。 */
    function workspaceEditorState() {
      try {
        var raw = window.localStorage.getItem(WORKSPACE_EDITOR_KEY);
        var all = raw ? JSON.parse(raw) : {};
        return all && typeof all === "object" && !Array.isArray(all) ? all : {};
      } catch (e) { return {}; }
    }
    function workspaceAutoOpenSuppressed(key) {
      if (!key) return false;
      var entry = workspaceEditorState()[key];
      return !!(entry && entry.closed === true);
    }
    function setWorkspaceAutoOpenSuppressed(key, suppressed) {
      if (!key) return;
      try {
        var all = workspaceEditorState();
        if (suppressed) {
          if (all[key] && all[key].closed === true) return;
          all[key] = { closed: true, at: Date.now() };
          var keys = Object.keys(all);
          if (keys.length > 200) {
            keys.map(function (k) { return [k, Number((all[k] && all[k].at) || 0)]; })
              .sort(function (a, b) { return a[1] - b[1]; })
              .slice(0, keys.length - 200)
              .forEach(function (pair) { delete all[pair[0]]; });
          }
        } else {
          if (!all[key]) return;
          delete all[key];
        }
        window.localStorage.setItem(WORKSPACE_EDITOR_KEY, JSON.stringify(all));
      } catch (e) { /* 存储不可用时按未记忆处理 */ }
    }
    /**
     * 切档闸门：任何会换掉当前文档的入口（点击列表/切工作区/切回 A/关编辑区）都先过这里。
     * 失败时保持原文、不切档，并说清是哪个文件、下一步怎么做。
     *
     * 文案纪律：必须保留"尚未安全留存"这一契约短语（既有 UI/测试按它匹配），
     * 且不得把拦截原因说死成"写入失败" —— 守卫同时会因 composing / saving /
     * 待应用的编辑器状态而拒绝，那些都不是存储故障。所以只陈述事实：文档尚未安全留存。
     */
    function workspaceLeaveBlocker() {
      var name = "";
      for (var entry of openDocs.values()) {
        if (entry && entry.path && editorLeaveGuards.has(entry.token)) { name = String(entry.basename || entry.path); break; }
      }
      var target = name ? "「" + name + "」" : "当前文档";
      return target + "尚未安全留存，已保持原样、未切换。可按 Ctrl+S 保存后再试。";
    }
    /** 原契约：成功返回复核函数，失败返回 null（由调用方用 workspaceMessage 说明原因）。 */
    async function prepareWorkspaceLeave(refusal, current = () => true) {
      var leases=[];
      lastLeaveRetention = null;   // 每次离开重新判定，绝不沿用上一次的回执
      for (var guard of editorLeaveGuards.values()) {
        var lease=await guard();
        if (!current()) return null;
        if (!lease) {
          var message = workspaceLeaveBlocker();
          workspaceMessage(refusal ? (refusal + " " + message) : message);
          return null;
        }
        leases.push(lease);
      }
      return () => leases.every(check=>check());
    }
    function enableWorkbench() {
      if (readSettings(window.localStorage).enabled!==true) {
        writeSettings(window.localStorage,{enabled:true}); mountLayout(docsCtx);
      }
    }
    /**
     * 「编辑区居中」开关立即生效：
     *   off→on：挂载布局引擎；已打开的右栏 md 标签由 EditorTabBody 自己切到
     *           Redirect，必要时再接管宿主恢复的原生标签，并多重算几次几何。
     *   on→off：收起中间工作台、还原宿主排版，并把同一份文档放回右侧栏，
     *           不关文档、不丢草稿。
     */
    function installLayoutSettingBridge() {
      var lastEnabled = readSettings(window.localStorage).enabled === true;
      return watchSettingsChanges(function () {
        var enabled = readSettings(window.localStorage).enabled === true;
        if (enabled === lastEnabled) return;
        lastEnabled = enabled;
        if (enabled) {
          mountLayout(docsCtx);
          setTimeout(function () {
            try { if (!docsModeOn) adoptOpenNativeDocs(); } catch (e) { /* 忽略 */ }
          }, 60);
          [120, 320, 700].forEach(function (delay) {
            setTimeout(function () {
              try { if (typeof layoutReapply === "function") layoutReapply(); } catch (e) { /* 忽略 */ }
            }, delay);
          });
          return;
        }
        // 明确关闭：即使当前没有已打开文档，也要让正在等待的自动恢复/链接接管失效。
        ++workspaceIntent;
        var doc = docsModeOn && workbenchDoc ? workbenchDoc : null;
        if (docsModeOn || overlayDoc) closeDocsWorkbench();
        try { if (typeof window.__mpLayoutDispose === "function") window.__mpLayoutDispose(); } catch (e) { /* 忽略 */ }
        if (doc && doc.path) {
          setTimeout(function () {
            try { openDocAddress(docsCtx, absoluteFileAddress(doc.path)); } catch (e) { /* 忽略 */ }
          }, 0);
        }
      });
    }
    /**
     * 切档成功后的可见回执：只在**确有未保存内容被留存**时出现。
     *   · clean（无改动）—— 完全不提示，并清掉上一次切换留下的陈旧回执；
     *                      干净切档保持原有的静默，位置记录只是后台状态。
     *   · journal + 位置写到盘 —— 草稿与光标位置都在，切回自动续编；
     *   · journal + 位置未写成 —— 只声明正文并注明"光标位置未能保存"。
     */
    function announceRetainedScene(previous) {
      var kept = lastLeaveRetention;
      lastLeaveRetention = null;
      if (!kept || kept.kind === "clean") {
        // 干净切档不提示，且不能让上一轮的"已保留…"继续挂在界面上。
        clearWorkspaceDetail();
        return;
      }
      if (!previous || !previous.path) return;
      if (kept.path && workspaceKey(kept.path) !== workspaceKey(previous.path)) return;
      var name = previous.name || basenameOf(previous.path);
      var body = kept.kind === "journal"
        ? "未保存草稿"
        : "未保存正文（草稿级备份）";
      var sceneText = kept.scene
        ? "与光标位置"
        : "（光标位置未能保存）";
      workspaceMessage("已保留「" + name + "」的" + body + sceneText + "；切回该文件会继续编辑未保存的内容（尚未写入磁盘，按 Ctrl+S 保存）。");
    }
    /** 离开前从当前活动的文档代抓一份"将要被保留的是哪份文件"的身份快照。 */
    function retainedSceneOfCurrent() {
      var path = workbenchDoc && workbenchDoc.path ? workbenchDoc.path : "";
      if (!path) {
        for (var item of overlayDocs.values()) {
          if (!item || !item.tab || item.tab.contentId == null) continue;
          var parsed = parseFileAddress(item.tab.contentId);
          if (!parsed || !parsed.path) continue;
          path = absolutePath(parsed.path, currentCwd(parsed.sessionId));
          if (path) break;
        }
      }
      if (!path) return null;
      return { path: path, name: basenameOf(path) };
    }
    // 新宿主由布局服务裁决前台导航。旧版和自动恢复只观察面板与本地意图；
    // 过期的请求不能提交界面，也不能中断保存、草稿留存或已经发出的创建操作。
    function navigationLayout() {
      try { return docsCtx?.get?.("layout"); } catch { return null; }
    }

    function beginDocumentNavigation(context, {auto = false, valid} = {}) {
      const layout = navigationLayout();
      const intent = ++workspaceIntent;
      const signal = auto ? undefined : layout?.beginNavigation?.();
      const current = () => {
        if (intent !== workspaceIntent || signal?.aborted || workbenchParked) return false;
        if (layout?.panelInfo?.getSnapshot?.()?.activePanelId != null) return false;
        const now = workspaceContext();
        return now.sessionId === context.sessionId && now.key === context.key && (!valid || valid());
      };
      return { current, signal };
    }

    async function chooseWorkbenchDoc(entry, options = {}) {
      if (workbenchParked) return false;
      const {current} = options.navigation || beginDocumentNavigation(workspaceContext(), options);
      if (!current()) return false;
      const owner = editorSurfaces.get(surfaceKey(entry.sessionId, entry.path));
      if (owner?.sidebar) {
        if (!options.auto) showExistingEditor(owner);
        return false;
      }
      var previous = retainedSceneOfCurrent();
      var check = await prepareWorkspaceLeave(undefined, current);
      if (!check || !current() || !check()) return false;
      // 换成同一份文件不提示（列表里点当前行）。
      if (previous && entry && entry.path && workspaceKey(previous.path) === workspaceKey(entry.path)) previous = null;
      workbenchDoc=entry; workspaceNotice=""; docsModeOn=true; clearClosedOverlayKeys();
      setWorkspaceAutoOpenSuppressed(workspaceKey(entry && entry.workspace), false);
      enableWorkbench(); bumpOverlay(); announceRetainedScene(previous); return true;
    }
    async function activateNativeOverlay(next) {
      if (workbenchParked) return;
      const context=workspaceContext(), key=docKeyOf(next.tab);
      if(next.sessionId!==context.sessionId || next.tab.signal?.aborted)return;
      const {current} = beginDocumentNavigation(context);
      const check=await prepareWorkspaceLeave(undefined, current);
      if(!check || !check() || !current()
        || next.tab.signal?.aborted || docKeyOf(overlayDoc?.tab)!==key
        || !overlayDocs.get(key)?.visible || overlayDocs.get(key)?.tab.navigation?.revision!==next.tab.navigation?.revision)return;
      docsModeOn=false;workspaceNotice="";enableWorkbench();bumpOverlay();
    }
    async function closeWorkspaceEditor() {
      var intent=++workspaceIntent, check=await prepareWorkspaceLeave();
      if (!check || intent!==workspaceIntent || !check()) return;
      closeDocsWorkbench();
    }
    /**
     * 打开当前会话工作目录的文档。
     * options.auto：会话自动切换（点开会话、跨工作目录）触发。此时只恢复该目录**上一次打开的 Markdown**
     * （含未保存的空白草稿），没有历史文档就什么都不打开——文件列表 / 空白稿只属于「点击 Markdown」的显式打开；
     * 跟随模式下同时收起上一个目录的文档，避免跨目录误编辑。
     */
    async function openWorkspace(context, options) {
      var auto=!!(options && options.auto);
      if (workbenchParked) return;
      var cfg=readSettings(window.localStorage);
      // 自动恢复（切会话/切目录）必须尊重显式关闭；显式点 Markdown 仍可打开工作台。
      if (auto && cfg.enabled !== true) return;
      if (!context.key || !context.sessionId) {
        if (auto) return;
        if (context.remote) return workspaceMessage("当前会话使用远程主机，请在宿主的文件面板中打开远程文档。");
        if (!context.sessionId) return workspaceMessage("请在左侧工作区打开一个会话，再点击 Markdown。");
        return waitForWorkspace(context.sessionId);
      }
      const {current, signal} = beginDocumentNavigation(context, {auto});
      if (!current()) return;
      try {
        // 跟随模式收掉上一个目录的文档（编辑区回到原生布局），避免跨目录误编辑。
        const tuckAway=async()=>{
          if(!docsModeOn) return;
          var leave=await prepareWorkspaceLeave("上一个工作目录的文档还没有安全留存，编辑区保持打开。", current);
          if(current() && leave && leave()) closeDocsWorkbench();
        };
        // 这个工作目录上次是被 × 关掉的：会话再被点开时不弹回来。
        if (auto && (cfg.passiveOpenMode === "native" || cfg.passiveOpenMode === "sidebar" || cfg.passiveOpenMode === "dock" || workspaceAutoOpenSuppressed(context.key))) { await tuckAway(); return; }
        var mode=auto ? "recent" : cfg.workspaceOpenMode, entry=null, paths;
        if (mode==="recent") {
          var pending=pendingWorkspaceDraft(context);
          if (pending && pending.draft?.id && workspaceKey(pending.draft.cwd)===context.key) entry=pending;
          else {
            var result=await api("docs/recent",{op:"list",workspace:context.cwd}, {signal});
            if (!current()) return;
            if (!result.ok) throw new Error(result.error?.message || "无法读取最近文档");
            paths=result.value?.items || [];
            if (paths.length) entry={path:paths[0],address:absoluteFileAddress(paths[0]),workspace:context.cwd,sessionId:context.sessionId};
            else if (auto) {
              // 该工作目录没有上次打开的文档：不弹文件列表、不建空白稿，只把上个目录的文档收起。
              await tuckAway();
              return;
            }
            else mode=cfg.workspaceEmptyMode;
          }
        }
        if (mode==="blank") {
          entry=pendingWorkspaceDraft(context);
          if (!entry) {
            var id=window.crypto.randomUUID(), path=context.cwd.replace(/[\\/]+$/,"")+"/未命名-"+id+".md";
            entry={path:path,address:absoluteFileAddress(path),workspace:context.cwd,sessionId:context.sessionId,draft:{id:id,cwd:context.cwd}};
          }
        }
        // A recovered draft belongs to the folder, not its previous conversation.
        if (entry?.draft) entry = {...entry, sessionId:context.sessionId, workspace:context.cwd};
        const owner = entry && editorSurfaces.get(surfaceKey(entry.sessionId, entry.path));
        if (owner?.sidebar) {
          if (!auto) showExistingEditor(owner);
          return;
        }
        var check=await prepareWorkspaceLeave(undefined, current);
        if (!current() || !check || !check()) return;
        if (mode==="files") {
          var sr=hostSidebarRight || docsCtx?.get?.("sidebarRight"), opened=false;
          const expandForPicker = sr?.isExpanded?.() === false;
          for (var n=0;n<8 && current();n++) {
            try {
              var target=sr?.commandTarget?.(null);
              if (target?.sessionId===context.sessionId && typeof sr.openTabFromTarget==="function") {
                if (sr.isTargetCurrent?.(target) === false || !current() || !check()) return;
                sr.openTabFromTarget("files",target); opened=true;
              }
              else if (!sr?.commandTarget && sr?.openTab) { sr.openTab("files"); opened=true; }
              if (opened) break;
            } catch(e) { if(n===7) throw e; }
            await new Promise(resolve=>setTimeout(resolve,50));
          }
          if (!opened) throw new Error("文件目录暂未就绪，请再次点击 Markdown。");
          if (current() && check()) {
            closeDocsWorkbench();
            setWorkspaceAutoOpenSuppressed(context.key,false);
            if (!auto && cfg.passiveOpenMode !== "dock") {
              manualFilePicker = { sessionId: context.sessionId, intent: workspaceIntent, expandForPicker };
            }
          }
          return;
        }
        if (!entry) return;
        if (entry.draft && !pendingWorkspaceDraft(context,entry)) throw new Error("无法保留空白草稿，请检查本机存储空间。");
        // 明确关闭可能发生在 await 期间（recent 查询/离开守卫）；自动路径落地前重验。
        if (auto && readSettings(window.localStorage).enabled !== true) return;
        if (cfg.passiveOpenMode === "dock") {
          if (!openPanelDocument(context,entry.path)) throw new Error("文档面板暂未就绪，请稍后重试。");
          if (docsModeOn) closeDocsWorkbench();
          return;
        }
        if (!docsModeOn) recentSeed = paths ? {entry, paths} : null;
        workbenchDoc=entry; workspaceNotice=""; docsModeOn=true; clearClosedOverlayKeys();
        setWorkspaceAutoOpenSuppressed(context.key,false);
        enableWorkbench(); bumpOverlay();
      } catch(e) {
        if(current()) {
          if(!auto) workspaceMessage(String(e?.message||e));
          else { try { console.warn("[markpilot] 自动恢复文档失败：",e); } catch(e2) { /* 忽略 */ } }
        }
      }
    }
    /* ── 文档链接接管：file:// 链接与路径芯片 ─────────────────────────────
     * 宿主对 file:// 的点击没有实际打开动作（点了没反应）；路径芯片则走宿主预览，
     * 文件有改动时会顺带弹出右栏的改动对比。这里统一在捕获阶段接管：解析出本地
     * 路径，直接进文档工作台，并阻止宿主后续处理。
     */
    function decodeFileUrlPath(raw) {
      try {
        var s0 = String(raw || "").trim();
        if (!/^file:/i.test(s0)) return "";
        s0 = s0.replace(/^file:\/\/\//i, "/").replace(/^file:\/\//i, "//").replace(/^file:/i, "");
        try { s0 = decodeURIComponent(s0); } catch (e) { /* 保留原串 */ }
        if (/^\/[A-Za-z]:/.test(s0)) s0 = s0.slice(1);
        return s0.replace(/\//g, "\\");
      } catch (e) { return ""; }
    }
    function docPathFromChipText(text) {
      var t = String(text || "").replace(/\s+/g, " ").trim();
      t = t.replace(/^(?:绝对路径|完整路径|路径|Path|File)\s*[:：]\s*/i, "");
      var m = t.match(/^(?:[A-Za-z]:[\\/]|\\\\)[^<>|?*\r\n]+\.(?:md|markdown)$/i);
      return m ? m[0] : "";
    }
    function revealSidebarFile(address, sessionId, existing = false) {
      const sr = hostSidebarRight || docsCtx?.get?.("sidebarRight");
      if (!sr?.openResource || !sessionId || workspaceContext().sessionId !== sessionId) return false;
      if (sr.mounted?.getSnapshot && sr.mounted.getSnapshot() !== sessionId) return false;
      sr.openResource(address, existing ? { kind: TAB_KIND } : { kind: TAB_KIND, destination: "sidebar" });
      return true;
    }

    function openLocalDoc(path) {
      try {
        if (!path || !layoutEnabled()) return false;
        const mode = readSettings(window.localStorage).passiveOpenMode;
        if (mode === "native" || remoteIdeOpen) return false;
        if (workbenchParked) {
          if (document.querySelector("[data-rw-ide-shell]")) return false;
          setWorkbenchParked(false);
        }
        var wctx = workspaceContext();
        if (wctx.remote) return false;
        if (mode === "dock") return openPanelDocument(wctx, path);
        if (mode === "sidebar") {
          const navigation = beginDocumentNavigation(wctx);
          if (!navigation.current()) return false;
          const owner = existingEditor(wctx.sessionId, path);
          return owner ? showExistingEditor(owner) : revealSidebarFile(absoluteFileAddress(path), wctx.sessionId);
        }
        void chooseWorkbenchDoc({ path: path, address: absoluteFileAddress(path), workspace: wctx.cwd || "", sessionId: wctx.sessionId || "" });
        return true;
      } catch (e) { return false; }
    }
    function installFileLinkInterceptor() {
      if (typeof document === "undefined" || typeof document.addEventListener !== "function") return function () {};
      var findAnchor = function (node) {
        try { return node && node.closest ? node.closest("a[href]") : null; } catch (e) { return null; }
      };
      var onClick = function (ev) {
        if (!ev || ev.defaultPrevented) return;
        if (typeof ev.button === "number" && ev.button !== 0) return;
        if (ev.metaKey || ev.ctrlKey || ev.altKey || ev.shiftKey) return;
        var target = ev.target;
        if (!target || target.closest?.("[data-mp-answer-action], [data-mp-insert-group]") || target.closest?.(".mp-panel-tools, [data-mp-source-turn]")) return;
        var path = "";
        // The host Files tree doubles as the explicit Markdown picker. Consume
        // one primary file activation only, leaving ordinary Files visits native.
        if (manualFilePicker) {
          var context = workspaceContext();
          var tree = target.closest?.("[data-files-navigator][data-files-root]");
          if (context.remote || !tree || manualFilePicker.intent !== workspaceIntent || manualFilePicker.sessionId !== context.sessionId) {
            manualFilePicker = null;
          } else {
            var fileButton = target.closest?.('li[data-files-entry="file"][data-files-path] > div > button');
            if (!fileButton) return;
            const picker = manualFilePicker;
            manualFilePicker = null;
            var relative = fileButton.closest("li[data-files-path]").getAttribute("data-files-path");
            if (!/\.(md|markdown)$/i.test(relative)) return;
            const root = tree.getAttribute("data-files-root");
            if (!context.key || workspaceKey(root) !== context.key) return;
            var filePath = absolutePath(relative.replace(/\\/g, "/"), root);
            manualNarrowLayout = true;
            narrowIdeToggle = document.querySelector?.("[data-rw-ide-toggle]:enabled");
            const mode = readSettings(window.localStorage).passiveOpenMode;
            // 只收回由 Markdown 临时展开的文件选择器。原本打开的文件树、浮窗和其他分栏保持原状。
            if (mode === "sidebar" || (window.innerWidth >= 1024 && mode === "overlay")) return;
            const sr = hostSidebarRight;
            const pickerTarget = sr?.commandTarget?.(fileButton);
            const entry = {path:filePath, address:absoluteFileAddress(filePath), workspace:context.cwd, sessionId:context.sessionId};
            void chooseWorkbenchDoc(entry, {valid:() => !pickerTarget || sr.isTargetCurrent?.(pickerTarget) !== false}).then(opened => {
              if (opened && picker.expandForPicker && pickerTarget?.host !== "float" && sr?.isExpanded?.() &&
                  sr.active?.()?.kind === "files" && (!pickerTarget || sr.isTargetCurrent?.(pickerTarget) !== false)) sr.toggleExpanded?.();
            });
            ev.preventDefault();
            ev.stopImmediatePropagation();
            return;
          }
        }
        var anchorEl = findAnchor(target);
        if (anchorEl) {
          path = decodeFileUrlPath(anchorEl.getAttribute && anchorEl.getAttribute("href"));
          if (!path || !/\.(md|markdown)$/i.test(path)) return;
        } else {
          var el = target, depth = 0;
          while (el && depth < 4) {
            var hit = docPathFromChipText(el.textContent);
            if (!hit && el.getAttribute) {
              hit = docPathFromChipText(el.getAttribute("title")) || docPathFromChipText(el.getAttribute("aria-label"));
            }
            if (hit) { path = hit; break; }
            el = el.parentElement; depth += 1;
          }
          if (!path) return;
        }
        if (!openLocalDoc(path)) return;
        try { ev.preventDefault(); ev.stopPropagation(); if (ev.stopImmediatePropagation) ev.stopImmediatePropagation(); } catch (e) { /* 忽略 */ }
      };
      document.addEventListener("click", onClick, true);
      return function () { try { document.removeEventListener("click", onClick, true); } catch (e) { /* 忽略 */ } };
    }

    /* 侧栏「Markdown」入口的点击短路。
     *
     * 宿主对 sidebar.panellist 的点击走 layout.selectPanel(id)，main slot 的
     * entryKey 由 "conversation" 变成我们的面板 id ⇒ 会话列整棵卸载、再按新 key
     * 重建。会话越长，这次重建越贵（实测：合成 180 行内容后打开就绪中位数
     * 501ms，轻内容 387ms；会话子树每次打开被重新插入 1 次）。
     *
     * 而本插件的编辑面画在 shell.overlay（见 EditorOverlayStage），主区域右侧
     * 本来就留着对话；把会话列拆掉纯属副作用。所以在捕获阶段吃掉这一次点击，
     * 直接开/关工作台，主区域保持挂载。
     *
     * 只认我们自己注册的那一行（label 由 slot 的 label 决定；文案随语言变化，
     * 因此用入口元素上宿主给的 aria-label 与我们的 slot label 常量比对），
     * 其它面板入口、以及带修饰键/非左键的点击一律原样交给宿主。 */
    function syncStageInert(stage) {
      if (stage) stage.inert = workbenchParked;
    }
    function setWorkbenchParked(parked) {
      if (workbenchParked === parked) return;
      workbenchParked = parked;
      ++workspaceIntent;
      ++foregroundRevision;
      syncStageInert(document.getElementById("mp-stage"));
      if (typeof layoutReapply === "function") layoutReapply();
      bumpOverlay();
    }

    function selectMarkdownWorkspace() {
      var wasParked = workbenchParked;
      var shell = document.querySelector?.("[data-rw-ide-shell]");
      if (shell) {
        var exit = shell.querySelector("[data-rw-ide-exit]");
        if (!readSettings(window.localStorage).offerIdeSwitch || !exit || exit.disabled) return;
        // Let the other editor finish its own layout cleanup before taking the
        // same space. A later IDE click invalidates this pending handoff.
        pendingIdeExit = shell;
        exit.click();
        return;
      }
      remoteIdeOpen = false;
      manualNarrowLayout = true;
      narrowIdeToggle = document.querySelector?.("[data-rw-ide-toggle]:enabled");
      setWorkbenchParked(false);
      if (wasParked && (docsModeOn || overlayDoc)) {
        var context = workspaceContext();
        var previous = displayedDocWorkspaceKey();
        if (previous && context.key && previous !== context.key && readSettings(window.localStorage).workspaceSwitchMode !== "keep") {
          void openWorkspace(context);
        } else {
          var editor = document.getElementById("mp-stage")?.querySelector("iframe")?.contentDocument?.querySelector(".cm-content");
          editor?.focus({ preventScroll: true });
        }
        return;
      }
      if (docsModeOn || overlayDoc) void closeWorkspaceEditor();
      else void openWorkspace(workspaceContext());
    }

    // Observe only the host overlay slot. Neither the transcript nor either
    // input field participates in deciding which workbench is in front.
    function watchIdeSurface() {
      var layer = typeof document !== "undefined" && document.querySelector?.("[data-shell-overlay]");
      if (!layer || typeof MutationObserver !== "function") return;
      var shell = null, button = null;
      function sync() {
        var next = layer.querySelector("[data-rw-ide-shell]");
        if (shell !== next) {
          var resume = shell && pendingIdeExit === shell && !next;
          pendingIdeExit = null;
          if (button) button.remove();
          button = null;
          shell = next;
          remoteIdeOpen = !!shell;
          if (shell) setWorkbenchParked(true);
          if (resume) {
            var revision = foregroundRevision;
            window.requestAnimationFrame(function () {
              if (foregroundRevision === revision && !remoteIdeOpen && !layer.querySelector("[data-rw-ide-shell]")) selectMarkdownWorkspace();
            });
          }
        }
        if (!shell) return;
        var exit = shell.querySelector("[data-rw-ide-exit]");
        var offer = readSettings(window.localStorage).offerIdeSwitch;
        if (!offer || !exit) {
          if (button) button.remove();
          button = null;
        } else if (!button?.isConnected) {
          button = document.createElement("button");
          button.type = "button";
          button.textContent = "Markdown";
          button.setAttribute("data-mp-resume-workbench", "");
          button.setAttribute("aria-label", "切换到 Markdown 工作台");
          button.style.cssText = exit.style.cssText;
          button.onclick = selectMarkdownWorkspace;
          exit.parentElement.insertBefore(button, exit);
        }
      }
      var observer = new MutationObserver(function (records) {
        // Ignore updates within either editor. Shells and slot wrappers can
        // mount late or be replaced when a session changes.
        for (var record of records) {
          if (record.target === layer || (shell && !shell.isConnected)
              || (!shell && !record.target.closest?.("#mp-stage") &&
                Array.from(record.addedNodes).some(n => n.nodeType === 1 &&
                  (n.matches("[data-rw-ide-shell]") || n.querySelector("[data-rw-ide-shell]"))))) {
            sync(); break;
          }
        }
      });
      observer.observe(layer, { childList: true, subtree: true });
      var unwatch = watchSettingsChanges(sync);
      sync();
      return function () {
        observer.disconnect(); unwatch();
        if (button) button.remove();
        remoteIdeOpen = false;
        pendingIdeExit = null;
        ++foregroundRevision;
      };
    }

    function installPanelEntryShortcut() {
      if (typeof document === "undefined" || typeof document.addEventListener !== "function") return function () {};
      /* Resolve the entry row, then ask whether OUR icon is inside it.
       *
       * Not `closest('nav button [data-mp-docs-entry]')`: that looks for a marked
       * ANCESTOR of the event target, so it only matches when the click lands on
       * the icon itself. Clicking the row's label, its blank padding, or
       * activating it from the keyboard targets the button, and the marked icon
       * is its CHILD — the selector then finds nothing and the host's default
       * panel switch runs, rebuilding the conversation subtree.
       *
       * Looking the icon up inside the resolved button covers all four ways the
       * row can be activated with one check, and keeps the ownership test on a
       * static attribute rather than a localized label. */
      var onClick = function (ev) {
        if (!ev || ev.defaultPrevented) return;
        if (typeof ev.button === "number" && ev.button !== 0) return;
        if (ev.metaKey || ev.ctrlKey || ev.altKey || ev.shiftKey) return;
        var target = ev.target;
        if (!target || typeof target.closest !== "function") return;
        var ide = target.closest("[data-rw-ide-toggle]");
        if (ide && !ide.disabled && ide.getAttribute("aria-pressed") === "false") {
          pendingIdeExit = null;
          ++foregroundRevision;
          setWorkbenchParked(true);
          return;
        }
        var row = null;
        try { row = target.closest("nav button"); } catch (e) { row = null; }
        if (!row) return;
        var ours = false;
        try { ours = !!row.querySelector("[" + DOCS_PANEL_MARK + "]"); } catch (e1) { ours = false; }
        if (!ours) return;
        try {
          ev.preventDefault();
          ev.stopPropagation();
          if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
        } catch (e2) { /* 忽略 */ }
        try {
          var host = docsCtx && typeof docsCtx.get === "function" ? docsCtx.get("layout") : null;
          // 用户在别的面板页时要先把 main 换回会话，否则编辑面无处可挤；
          // 这一步之后本插件的编辑面才能在会话列右侧展开。
          var activePanel = null;
          try { activePanel = host && host.panelInfo && typeof host.panelInfo.getSnapshot === "function"
            ? host.panelInfo.getSnapshot().activePanelId : null; } catch (e3) { activePanel = null; }
          if (activePanel !== null && typeof host.selectPanel === "function") host.selectPanel(null);
        } catch (e4) { /* 忽略 */ }
        selectMarkdownWorkspace();
      };
      document.addEventListener("click", onClick, true);
      return function () { try { document.removeEventListener("click", onClick, true); } catch (e) { /* 忽略 */ } };
    }

    // A newly created or restored session can arrive before its summary.
    // Resume the original click on a store update, without polling or making a
    // session. Invalidating the navigation also invalidates its late result.
    let waitingWorkspace = null, notifyWorkspace = null;
    function waitForWorkspace(id) {
      waitingWorkspace?.cancel();
      const intent = ++workspaceIntent;
      const signal = navigationLayout()?.beginNavigation?.();
      return new Promise(resolve => {
        const finish = next => {
          clearTimeout(timer);
          signal?.removeEventListener?.("abort", cancel);
          if (waitingWorkspace?.cancel === cancel) waitingWorkspace = null;
          resolve(next?.());
        };
        const cancel = () => finish();
        const resume = (now, expired = false) => {
          if (intent !== workspaceIntent || now.sessionId !== id || signal?.aborted) {
            cancel();
            return false;
          }
          if (!now.key && !now.remote && !expired) return false;
          finish(() => now.key || now.remote ? openWorkspace(now)
            : workspaceMessage("未找到此会话的工作目录。请在左侧工作区打开项目会话后重试。"));
          return true;
        };
        const timer = setTimeout(() => resume(workspaceContext(), true), 1600);
        waitingWorkspace = {cancel, resume};
        signal?.addEventListener?.("abort", cancel, {once:true});
        const sessions = sessionServices();
        if (sessions?.refreshProjections) {
          Promise.resolve(optional(() => sessions.refreshProjections(id))).then(() => {
            if (waitingWorkspace?.resume === resume) {
              if (notifyWorkspace) notifyWorkspace();
              else resume(workspaceContext());
            }
          }, () => {});
        }
      });
    }

    function installWorkspaceNavigation(ctx) {
      let disposed=false, queued=false, previous=null, lastReady=null, reapply;
      const stops = new Set();
      const subscribe = store => {
        const stop = optional(() => store?.subscribe?.(observe));
        return typeof stop === "function" ? stop : () => {};
      };
      let watched = [], unwatch = [];
      function watchDirectory(info) {
        const faces = [info?.directory, info?.host];
        if (faces.every((face,i) => face === watched[i])) return;
        unwatch.forEach(stop => stop());
        watched = faces;
        unwatch = faces.map(subscribe);
      }
      // 侧栏展开也更新 panelInfo。只在切换主面板时作废旧请求，离开再返回也算切换。
      const panelStore = navigationLayout()?.panelInfo;
      let panelId = panelStore?.getSnapshot?.()?.activePanelId;
      const stopPanel = panelStore?.subscribe?.(() => {
        const next = panelStore.getSnapshot().activePanelId;
        if (next === panelId) return;
        panelId = next;
        waitingWorkspace?.cancel();
        ++workspaceIntent;
        manualFilePicker = null;
      });
      function observe() {
        if(disposed || queued)return; queued=true;
        Promise.resolve().then(()=>{
          queued=false;if(disposed)return;
          const now=workspaceContext(watchDirectory);
          const same = previous && previous.sessionId === now.sessionId &&
            previous.key === now.key && previous.remote === now.remote;
          const before = lastReady;
          if (now.key) lastReady = now;
          const initial = !previous;
          previous = now;
          if (waitingWorkspace?.resume(now) || initial || same) return;
          ++workspaceIntent;
          manualFilePicker = null;
          bumpOverlay();
          if (!now.key || !before) return;
          const restore = now.key !== before.key && readSettings(window.localStorage).workspaceSwitchMode !== "keep"
            ? openWorkspace(now, {auto:true}) : undefined;
          const expected = workspaceIntent;
          Promise.resolve(restore).then(() => {
            if (!disposed && expected === workspaceIntent && workspaceContext().sessionId === now.sessionId) adoptOpenNativeDocs();
          });
          clearTimeout(reapply);
          reapply = setTimeout(() => optional(() => window.__mpReapplyHandles?.()), 420);
        });
      }
      // These services can load in any order. Never gate list observation on
      // the optional uiWorkspace service, or retain subscriptions after HMR.
      function bind(name, stores) {
        const attach = scope => {
          if (disposed) return;
          const service = scope?.[name] || hostService(name);
          if (!service) return;
          if (name === "uiWorkspace") workspaceService = service;
          const release = stores(service).map(subscribe);
          const stop = () => {
            if (!stops.delete(stop)) return;
            release.forEach(fn => fn());
            if (workspaceService === service) workspaceService = null;
          };
          stops.add(stop);
          observe();
          return stop;
        };
        if (ctx?.inject) ctx.inject([name], attach);
        else attach(ctx);
      }
      notifyWorkspace = observe;
      bind("sessions", s => [s.list]);
      bind("uiWorkspace", ui => [ui.selection]);
      bind("uiSession", ui => [ui.adapter?.current]);
      bind("workspaces", projects => [projects.list, projects.environments]);
      return () => {
        disposed = true;
        if (notifyWorkspace === observe) notifyWorkspace = null;
        ++workspaceIntent;
        waitingWorkspace?.cancel();
        clearTimeout(reapply);
        stopPanel?.();
        unwatch.forEach(stop => stop());
        stops.forEach(stop => stop());
      };
    }

    /** 让浮层舞台重画（docsMode 变化时用；沿用文档订阅通道）。 */
    function bumpOverlay() {
      for (var fn of Array.from(overlayDocListeners)) { try { fn(); } catch (e) { /* 忽略 */ } }
    }

    function closeDocsWorkbench() {
      ++workspaceIntent; workspaceNotice="";
      recentSeed = null;
      manualNarrowLayout = false;
      narrowIdeToggle = null;
      docsModeOn = false;
      clearOverlayDoc();
      bumpOverlay();
      if (typeof layoutReapply === "function") layoutReapply();
    }

    // Consume the list already fetched for initial navigation once. On open
    // or save, the host returns the new ordered list in its push receipt.
    let recentSeed = null, recentSequence = 0;
    const recentListeners = new Set();
    function recentEntries(paths) {
      return paths.map(path => ({path, address:absoluteFileAddress(path)}));
    }

    function recordRecentDoc(parsed, sessionId, workspace) {
      if (!parsed?.path) return;
      const key = workspaceKey(workspace);
      setWorkspaceAutoOpenSuppressed(key, false);
      const sequence = ++recentSequence;
      api("docs/recent", {op:"push", path:parsed.path, sessionId:sessionId || "",
        scope:parsed.scope, workspace:workspace || undefined}).then(res => {
        if (!key || !res?.ok || !Array.isArray(res.value?.items)) return;
        for (const notify of recentListeners) notify(key, sequence, res.value.items);
      }).catch(error => mpWarn("record-recent", "recording the recent document failed", error));
    }

    /** 原生路径 → dsh-resource 绝对地址（段级 encode，与 parseFileAddress 对称）。 */
    function absoluteFileAddress(nativePath) {
      var p = String(nativePath || "").replace(/\\/g, "/");
      if (!p) return "";
      return FILE_ADDRESS_PREFIX + "absolute/" + (p.startsWith("//") ? "/" : "") + p.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
    }

    /** 用宿主服务打开一份资源；宿主没给 sidebarRight 时返回 false（页面据此提示）。 */
    /** 最近一次打开失败的真实原因（右侧栏没挂载会话时会抛 no session surface）。 */
    var lastOpenError = "";

    function openDocAddress(ctx, address) {
      lastOpenError = "";
      if (!address) return false;
      try {
        var sr = hostSidebarRight || (ctx && typeof ctx.get === "function" ? ctx.get("sidebarRight") : null);
        if (sr && typeof sr.openResource === "function") {
          sr.openResource(address);
          try { window.__MP_OPEN_DIAG = { ok: true, address: address }; } catch (e) { /* 忽略 */ }
          return true;
        }
        lastOpenError = sr ? "宿主未提供 openResource" : "宿主未提供 sidebarRight 服务";
        try { window.__MP_OPEN_DIAG = { ok: false, reason: lastOpenError, address: address }; } catch (e) { /* 忽略 */ }
      } catch (e) {
        lastOpenError = String((e && e.message) || e);
        // 我们在自己的 main 面板上时，会话视图不在 ⇒ 右侧栏没有 session surface。
        // 先离开面板让会话回来，一帧后再试一次。
        if (/session surface/i.test(lastOpenError)) {
          try {
            var lay = ctx && typeof ctx.get === "function" ? ctx.get("layout") : null;
            if (lay && typeof lay.selectPanel === "function") lay.selectPanel(null);
            // 右侧栏没显示时不会有 session surface —— 先把它显出来
            if (lay && typeof lay.openRightbar === "function") {
              try { lay.openRightbar(false, false); } catch (e2b) { mpWarn("open-resource", "revealing the right sidebar for a resource failed", e2b); }
            }
          } catch (e2) { /* 忽略 */ }
          // 已知宿主限制：openResource 需要右侧栏已挂载会话（controller.require()），
          // 而文档中心本身占着 main 面板 ⇒ 会话视图不在 ⇒ 从本页无法直接打开。
          // 这里不再做无效重试，只把原因记下来，由页面给出可操作的提示。
          try { window.__MP_OPEN_DIAG = { ok: false, reason: lastOpenError, needsSession: true }; } catch (e6) { /* 忽略 */ }
          return true;
        }
        try { window.__MP_OPEN_DIAG = { ok: false, reason: lastOpenError }; } catch (e2) { /* 忽略 */ }
      }
      return false;
    }

    /** 调宿主半边新建文档。 */
    function createDocViaHost(dir, name, template) {
      return fetch(API_BASE + "docs/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dir: dir, name: name, template: template }),
      }).then(function (r) { return r.json(); });
    }

    var DOCS_PANEL_ID = "dsh-markdown-editor-typora-docs";

    /* Ownership marker for the sidebar row. The host renders this icon inside the
       entry button and nowhere else, so a static attribute on it identifies our
       row without depending on the visible label (which is localized and could
       coincide with another panel's name). */
    var DOCS_PANEL_MARK = "data-mp-docs-entry";

    function DocsPanelIcon(props) {
      var size = (props && typeof props.size === "number") ? props.size : 16;
      var h = React.createElement;
      var mark = {};
      mark[DOCS_PANEL_MARK] = "";
      return h("svg", Object.assign({
        width: size, height: size, viewBox: "0 0 24 24", fill: "none",
        xmlns: "http://www.w3.org/2000/svg", "aria-hidden": "true",
      }, mark),
      h("path", { d: "M6 3.5h7.5L18 8v12.5H6z", stroke: "currentColor", strokeWidth: 1.6, strokeLinejoin: "round" }),
      h("path", { d: "M13.5 3.5V8H18", stroke: "currentColor", strokeWidth: 1.6, strokeLinejoin: "round" }),
      h("path", { d: "M9 12.5h6M9 16h4.5", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round" }));
    }

    /**
     * 文档中心：左列表（可折叠）+ 右内嵌编辑器。
     *
     * 为什么不再走 sidebarRight.openResource：那个服务要求右侧栏已挂载会话
     * （controller.require() 会抛 no session surface），而本页占着主区域 ⇒ 永远抛。
     * 这里直接自己渲染编辑器 iframe —— 复用 EditorTabBodyInner 与同一套桥协议，
     * 只是给它一个合成 tab（contentId = 文档的绝对地址）。
     */
    function DocsWorkbench(props) {
      var h = React.createElement;
      var settings = readSettings(window.localStorage);
      var context = workspaceContext();
      var folder = String(settings.docsFolder || context.cwd || "").trim();

      var collapsedUnit = React.useState(settings.docsListCollapsed === true);
      var collapsed = collapsedUnit[0], setCollapsed = collapsedUnit[1];
      // 列表宽度可拖（160..460），松手写回设置
      var listWUnit = React.useState(settings.docsListWidth > 0 ? settings.docsListWidth : 268);
      var listW0 = listWUnit[0], setListW0 = listWUnit[1];
      var listRef = React.useRef(null);
      var listDragRef = React.useRef(null);
      React.useEffect(function () { return function () {
        if (listDragRef.current) listDragRef.current(false);
      }; }, []);
      var onListHandleDown = function (e) {
        if (e.button !== 0) return;
        if (listDragRef.current) listDragRef.current(false);
        try { e.preventDefault(); e.stopPropagation(); } catch (err) { /* 忽略 */ }
        var el = listRef.current;
        if (!el) return;
        var target = e.currentTarget, pointerId = e.pointerId;
        try { target.setPointerCapture(pointerId); } catch (err) { /* detached */ }
        var startX = e.clientX;
        // CSS width excludes the one-pixel divider; a border-box measurement
        // would accumulate one pixel on every drag/release cycle.
        var startW = parseFloat(window.getComputedStyle(el).width) || listW0;
        var clampW = function (x) { return Math.max(160, Math.min(460, Math.round(x))); };
        var width = startW, frame = null, finished = false;
        var previousTransition = el.style.transition;
        el.style.transition = "none";
        var paint = function () {
          frame = null;
          setOwnedStyle(el, "--mp-list-width", width + "px");
        };
        var finish = function (commit) {
          if (finished) return;
          finished = true;
          try { window.removeEventListener("pointermove", move, true); } catch (err1) { /* 忽略 */ }
          try { window.removeEventListener("pointerup", up, true); } catch (err2) { /* 忽略 */ }
          try { window.removeEventListener("pointercancel", up, true); } catch (err3) { /* 忽略 */ }
          window.removeEventListener("blur", blur);
          if (frame !== null) window.cancelAnimationFrame(frame);
          try { target.releasePointerCapture(pointerId); } catch (err) { /* released */ }
          if (commit) {
            paint();
            setListW0(width);
            try { writeSettings(window.localStorage, { docsListWidth: width }); } catch (err4) { /* 无存储 */ }
          } else {
            if (el.isConnected) el.style.transition = previousTransition;
            listDragRef.current = null;
            return;
          }
          // Restore the collapse animation only after the final direct resize
          // has been painted; never animate every incoming pointer position.
          frame = window.requestAnimationFrame(function () { frame = null; if (el.isConnected) el.style.transition = previousTransition; });
          listDragRef.current = function () {
            if (frame !== null) window.cancelAnimationFrame(frame);
            frame = null; if (el.isConnected) el.style.transition = previousTransition;
          };
        };
        var move = function (ev) {
          if (ev.pointerId !== pointerId) return;
          if (ev.buttons === 0) { finish(true); return; }
          ev.preventDefault();
          width = clampW(startW + (ev.clientX - startX));
          if (frame === null) frame = window.requestAnimationFrame(paint);
        };
        var up = function (ev) {
          if (ev.pointerId !== pointerId) return;
          if (ev.type !== "pointercancel" && isFinite(ev.clientX)) width = clampW(startW + (ev.clientX - startX));
          finish(true);
        };
        var blur = function () { finish(true); };
        listDragRef.current = finish;
        window.addEventListener("pointermove", move, true);
        window.addEventListener("pointerup", up, true);
        window.addEventListener("pointercancel", up, true);
        window.addEventListener("blur", blur);
      };
      var recentsUnit = React.useState([]);
      var recents = recentsUnit[0], setRecents = recentsUnit[1];
      var active = workbenchDoc;
      var setActive = function(entry) { void chooseWorkbenchDoc(Object.assign({workspace:context.cwd,sessionId:context.sessionId},entry)); };
      var nameUnit = React.useState("");
      var name = nameUnit[0], setName = nameUnit[1];
      var busyUnit = React.useState(false);
      var busy = busyUnit[0], setBusy = busyUnit[1];
      var noticeUnit = React.useState("");
      var notice = workspaceNotice || noticeUnit[0], setNotice = noticeUnit[1];

      React.useEffect(() => {
        setBusy(false);
        setNotice("");
        const seed = recentSeed;
        recentSeed = null;
        if (!context.key) { setRecents([]); return; }
        let latest = ++recentSequence;
        const update = (key, sequence, paths) => {
          if (sequence < latest || key !== context.key || workspaceContext().key !== key) return;
          latest = sequence;
          setRecents(recentEntries(paths));
        };
        recentListeners.add(update);
        if (seed && seed.entry === active && workspaceKey(active.workspace) === context.key) {
          setRecents(recentEntries(seed.paths));
        } else {
          setRecents([]);
          const request = latest;
          api("docs/recent", {op:"list", workspace:context.cwd}).then(res => {
            if (res?.ok && Array.isArray(res.value?.items)) update(context.key, request, res.value.items);
          }).catch(error => mpWarn("list-recent", "reading recent documents failed", error));
        }
        return () => { latest = Infinity; recentListeners.delete(update); };
      }, [context.key]);

      var toggleCollapsed = function () {
        var next = !collapsed;
        setCollapsed(next);
        writeSettings(window.localStorage, { docsListCollapsed: next });
      };

      const createEpoch = React.useRef(0);
      var doCreate = function () {
        if (!folder) { setNotice("请先在「设置 → Markdown 编辑器」里填写目标文档文件夹。"); return; }
        if (!String(name).trim()) { setNotice("请先输入文件名。"); return; }
        const navigation = beginDocumentNavigation(context);
        const {current} = navigation;
        const creation = ++createEpoch.current;
        setBusy(true); setNotice("");
        createDocViaHost(folder, String(name).trim(), String(settings.docsTemplate || ""))
          .then(function (res) {
            if(!current())return;
            setBusy(false);
            try { window.__MP_DOCS_LOG = { create: res }; } catch (e) { /* 忽略 */ }
            if (!res || res.ok !== true) {
              setNotice("新建失败：" + String((res && res.error && res.error.message) || "未知错误"));
              return;
            }
            var value = (res && res.value) || {};
            var entry = { address: absoluteFileAddress(value.path || value.displayPath || ""), path: value.path || "" };
            setName("");
            void chooseWorkbenchDoc({...entry, workspace:context.cwd, sessionId:context.sessionId}, {navigation});
            setNotice("已创建：" + String(value.displayPath || value.path || ""));
          })
          .catch(function (e) {
            if(!current())return;
            setBusy(false);
            setNotice("新建失败：" + String((e && e.message) || e));
          }).finally(() => { if (creation === createEpoch.current) setBusy(false); });
      };

      var sub = { color: "var(--dsw-alias-label-secondary, #9aa4b2)" };
      var listW = collapsed ? 0 : listW0;
      var railBtn = {
        width: 32, height: 32, flex: "0 0 auto", padding: 0, pointerEvents: "auto",
        display: "inline-flex", alignItems: "center", justifyContent: "center", lineHeight: "1", textAlign: "center",
        border: "1px solid var(--dsw-alias-border-l2, #3a4150)", borderRadius: 5,
        background: "transparent", color: "var(--dsw-alias-label-secondary, #9aa4b2)",
        cursor: "pointer", font: (collapsed ? "11px/1" : "12px/1") + " system-ui, sans-serif",
      };
      var rowStyle = function (isActive) {
        return {
          padding: "7px 9px", marginBottom: 4, borderRadius: 6, cursor: "pointer",
          background: isActive ? "var(--dsw-alias-bg-elevated, rgba(255,255,255,.06))" : "transparent",
          border: "1px solid " + (isActive ? "var(--dsw-alias-border-l2, #3a4150)" : "transparent"),
        };
      };

      return h("div", { "data-mp-workbench": "", style: { display: "flex", height: "100%", minHeight: 0, color: "inherit" } },
        workspaceNotice ? h(WorkspaceNotice) : null,

        // ── 左：文件列表（可折叠、右沿可拖宽） ──
        h("div", {
          ref: listRef,
          style: {
            width: collapsed ? 0 : "var(--mp-list-width," + listW + "px)", flex: "0 0 auto", display: "flex", flexDirection: "column", minHeight: 0,
            position: "relative",
            // 折叠时不画分界线：一条贯穿全高的竖线在窄条旁边很扎眼
            borderRight: collapsed ? "none" : "1px solid var(--dsw-alias-border-l2, #3a4150)",
            transition: "width .16s ease",
          },
        },
        // 右沿拖拽热区：往左拖变窄（160），往右拖变宽（460），松手写回设置。
        // 8px 全铺在列表边界右侧：列表滚动条在边界左侧，居中会压住滑块。
        collapsed ? null : h("div", {
          onPointerDown: onListHandleDown,
          title: "拖动调整文件列表宽度",
          "aria-label": "拖动调整文件列表宽度",
          "data-mp-list-handle": "",
          style: {
            position: "absolute", top: 0, bottom: 0, right: -8, width: 8,
            cursor: "col-resize", zIndex: 6, touchAction: "none", background: "transparent",
          },
        }),
        h("div", { "data-mp-workbench-controls": collapsed ? "floating" : "inline", style: { display: "flex", flexDirection: collapsed ? "column" : "row", alignItems: "center", gap: collapsed ? 12 : 8, padding: collapsed ? 0 : "8px 8px 8px 10px", boxSizing: "border-box", position: collapsed ? "absolute" : "relative", top: collapsed ? 8 : 0, left: collapsed ? 12 : 0, width: collapsed ? 32 : "auto", zIndex: collapsed ? 12 : "auto", pointerEvents: collapsed ? "none" : "auto" } },
          h("button", {
            key: "list-toggle", type: "button", onClick: toggleCollapsed,
            "data-mp-rail-action": "toggle", "aria-expanded": !collapsed,
            title: collapsed ? "展开文件列表" : "收起文件列表",
            "aria-label": collapsed ? "展开文件列表" : "收起文件列表",
            style: railBtn,
          }, h("svg", { width: 17, height: 17, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", focusable: "false" },
            h("rect", { x: 3, y: 4, width: 18, height: 16, rx: 2 }),
            h("path", { d: collapsed ? "M9 4v16m4-11 3 3-3 3" : "M9 4v16m7-11-3 3 3 3" }))),
          collapsed ? null : h("div", { style: { fontSize: 12.5, fontWeight: 600, flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, "Markdown"),
          h("button", {
            key: "workbench-close", type: "button", title: "关闭文档工作台", "aria-label": "关闭文档工作台", "data-mp-rail-action": "close",
            onClick: function () {
              void (async function () {
                // 先记下你关的是哪份文档的目录：会话可能已经切到别的目录，编辑区还停在这份上。
                var docKey = displayedDocWorkspaceKey() || workspaceContext().key;
                try { await closeWorkspaceEditor(); } catch (e) { mpWarn("rail-close", "closing the workspace editor failed", e); }
                // 关成功了才记：这个工作目录的会话再点开时不要自动弹回来。
                if (!docsModeOn) {
                  try { setWorkspaceAutoOpenSuppressed(docKey, true); } catch (e0) { /* 忽略 */ }
                }
              })();
            },
            style: railBtn,
          }, h("svg", { width: 17, height: 17, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", "aria-hidden": "true", focusable: "false" }, h("path", { d: "M7 7l10 10M17 7 7 17" })))),

        collapsed ? null : h("div", { style: { padding: "0 12px 10px", display: "flex", flexDirection: "column", gap: 6 } },
          h("div", { style: { display: "flex", gap: 6 } },
            h("input", {
              type: "text", value: name, placeholder: "新建文件名", disabled: busy,
              style: {
                flex: "1 1 auto", minWidth: 0, padding: "6px 8px", fontSize: 12, borderRadius: 6,
                border: "1px solid var(--dsw-alias-border-l2, #3a4150)",
                background: "var(--dsw-alias-bg-base, #0b0e14)", color: "inherit", outline: "none", fontFamily: "inherit",
              },
              onChange: function (e) { setName(e.target.value); },
              onKeyDown: function (e) { if (e.key === "Enter") doCreate(); },
            }),
            h("button", {
              type: "button", onClick: doCreate, disabled: busy,
              style: { ...railBtn, width: "auto", padding: "0 10px" },
            }, busy ? "…" : "新建")),
          folder
            ? h("div", { style: { ...sub, fontSize: 10.5, wordBreak: "break-all", opacity: 0.75 } }, folder)
            : h("div", { style: { ...sub, fontSize: 10.5, opacity: 0.75 } }, "未设置目标文件夹（去设置里填）"),
          notice ? h("div", { style: { fontSize: 11, opacity: 0.9, wordBreak: "break-all" } }, notice) : null),

        collapsed ? null : h("div", { style: { flex: "1 1 auto", minHeight: 0, overflowY: "auto", padding: "0 8px 12px" } },
          h("div", { style: { ...sub, fontSize: 10.5, fontWeight: 700, letterSpacing: 0.4, padding: "4px 4px 6px" } }, "最近打开 · " + recents.length + " 份"),
          recents.length === 0
            ? h("div", { style: { ...sub, fontSize: 11.5, opacity: 0.75, padding: "4px" } }, "还没有打开过文档。")
            : recents.map(function (entry, index) {
                var isActive = !!(active && active.address === entry.address);
                var full = String(entry.path || entry.address);
                var base = full.split(/[\\/]/).pop() || full;
                return h("div", {
                  key: entry.address + index,
                  onClick: function () { setActive(entry); },
                  title: full,
                  style: rowStyle(isActive),
                },
                h("div", { style: { fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, base),
                h("div", { style: { ...sub, fontSize: 10.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", opacity: 0.75 } }, full));
              }))),

        // ── 右：内嵌编辑器 ──
        h("div", { style: { flex: "1 1 auto", minWidth: 0, minHeight: 0, display: "flex" } },
          active
            ? h(EditorSurface, {
                useTabInfo: function () { return { tab: { contentId: active.address, id: "dsh-markdown-editor-typora-docs", draft:active.draft, workspace:active.workspace } }; },
                inWorkbench: true,
                sessionId: active.sessionId || context.sessionId, workbenchCollapsed: collapsed,
                railInsetLeft: collapsed ? 52 : 0,
                railInsetRight: 20,
              })
            : h("div", { style: { margin: "auto", textAlign: "center", fontSize: 12.5, ...sub, opacity: 0.8 } },
                folder ? "从左侧选一份文档，或新建一份。" : "先在「设置 → Markdown 编辑器」里填写目标文档文件夹。")),
      );
    }

    /* ── 设置页 section（官方设置界面）────────────────────────────────
     * 契约（读自 dsh-client-ui-settings-general / settings-account）：
     *   slots.register({ name:"settings.section", id, order, label }, Component)
     *   条目按 order 升序出现在设置页左侧导航；
     *   label 可以是字符串或函数；组件额外收到宿主的 { close } 属性（本页不用）。
     * 本页只做「读写设置」，不承载业务；文档中心与布局引擎都从这里取值。
     */
    var SETTINGS_SECTION_ID = "dsh-markdown-editor-typora";

    function SettingsField(props) {
      var h = React.createElement;
      return h("div", { style: { display: "flex", flexDirection: "column", gap: 6, marginBottom: 18 } },
      h("div", { style: { fontSize: 12.5, fontWeight: 600, color: "var(--dsw-alias-label-primary, #e6e8eb)" } }, props.label),
      props.hint ? h("div", { style: { fontSize: 11.5, color: "var(--dsw-alias-label-secondary, #9aa4b2)" } }, props.hint) : null,
      props.children);
    }

    function settingsInputStyle(extra) {
      return Object.assign({
        width: "100%", boxSizing: "border-box", padding: "7px 10px", fontSize: 12.5,
        borderRadius: 6, border: "1px solid var(--dsw-alias-border-l2, #3a4150)",
        background: "var(--dsw-alias-bg-base, #0b0e14)", color: "var(--dsw-alias-label-primary, #e6e8eb)",
        fontFamily: "inherit", outline: "none",
      }, extra || {});
    }

    /**
     * 数字设置项：**失焦 / 回车才提交**。
     * 为什么不用受控 value + onChange：那样每敲一个字符就 clamp 一次 ——
     * 想输 "160" 时第一下 "1" 被夹成 160，再敲 "6" 变成 1606 又被夹到上限，根本输不进去
     * （本机实测踩过：右侧栏最短宽度被顶成 900）。
     */
    function NumberSetting(props) {
      var h = React.createElement;
      return h(SettingsField, { label: props.label, hint: props.hint },
        h("input", {
          type: "number", min: props.min, max: props.max, step: props.step || 10,
          defaultValue: props.value,
          style: settingsInputStyle({ width: 140 }),
          onKeyDown: function (e) { if (e.key === "Enter") { try { e.currentTarget.blur(); } catch (err) { /* 忽略 */ } } },
          onBlur: function (e) {
            var raw = e.target.value;
            var v = Number(raw);
            if (raw === "" || !isFinite(v)) { e.target.value = String(props.value); return; }
            props.onCommit(v);
          },
        }));
    }

    function MarkdownSettingsSection() {
      var h = React.createElement;
      var bump = React.useState(0)[1];
      var settings = readSettings(window.localStorage);
      var save = function (patch) {
        writeSettings(window.localStorage, patch);
        try { window.dispatchEvent(new CustomEvent("dsh-markdown-editor-typora:settings-changed")); } catch (e) { /* 忽略 */ }
        bump(function (n) { return n + 1; });
      };
      var reload = function () { try { window.location.reload(); } catch (e) { /* 忽略 */ } };

      var box = { padding: "20px 24px", maxWidth: 620, fontSize: 12.5, lineHeight: 1.7, color: "var(--dsw-alias-label-primary, #e6e8eb)" };
      var group = { fontSize: 11, fontWeight: 700, letterSpacing: 0.4, textTransform: "uppercase", color: "var(--dsw-alias-label-tertiary, #6e7683)", margin: "6px 0 12px" };

      return h("div", { style: box },
        h("div", { style: { fontSize: 16, fontWeight: 600, marginBottom: 4 } }, "Markdown 编辑器"),
        h("div", { style: { color: "var(--dsw-alias-label-secondary, #9aa4b2)", marginBottom: 18 } }, "管理文档与编辑布局。修改后自动保存。"),

        h("div", { style: group }, "AI 修改"),
        h(SettingsField, { label: "修改如何进入正文", hint: "直接应用会改动编辑器正文，仍按现有保存设置落盘。" },
          h("select", { "aria-label": "修改如何进入正文", value: settings.aiEditMode,
            style: settingsInputStyle({}), onChange: e => save({aiEditMode: e.target.value}) },
            h("option", {value:"review"}, "先在正文内审阅"),
            h("option", {value:"direct"}, "直接应用到编辑器"))),
        h("div", { style: group }, "打开与切换"),
        ...[
          ["workspaceOpenMode","点击 Markdown 时","按当前会话的工作目录打开。",[["recent","最近打开的 Markdown"],["files","工作目录文件列表"],["blank","新空白 Markdown"]]],
          ["workspaceEmptyMode","没有最近文档时","独立于上方选项，仅在点击 Markdown、且该工作目录没有历史文档时生效；切换会话不会自动弹出。",[["files","工作目录文件列表"],["blank","新空白 Markdown"]]],
          ["workspaceSwitchMode","切换到其他工作目录","同一工作目录内切换会话始终保留当前文档。跨目录时只恢复该目录上次打开的文档；没有历史文档就收起编辑区，需点 Markdown 才按上方规则打开。",[["follow","恢复该目录上次的文档"],["keep","保持当前文档"]]],
          ["passiveOpenMode","文档打开方式","宿主多面板支持标签、分栏与浮窗。切换方式后，对新打开的文档生效。",[...(nativePanels() ? [["dock","宿主多面板（推荐）"]] : []),["workbench","左编右聊工作台"],["sidebar","在右栏用 MarkPilot 编辑"],["overlay","全宽浮层（仅右上角关闭）"],["native","保留宿主侧栏，仅手动打开工作台"]]]
        ].map(([key,label,hint,choices])=>h(SettingsField,{key,label,hint},h("select",{value:settings[key],style:settingsInputStyle({}),onChange:e=>save({[key]:e.target.value})},...choices.map(([value,label])=>h("option",{key:value,value},label))))),
        h("div", { style: group }, "文档"),
        h(SettingsField, {
          label: "目标文档文件夹",
          hint: "新建文档的默认保存位置。留空时使用当前工作区。",
        }, h("input", {
          type: "text", value: settings.docsFolder, placeholder: "例如 D:\\Notes",
          style: settingsInputStyle({}),
          onChange: function (e) { save({ docsFolder: e.target.value }); },
        })),
        h(SettingsField, {
          label: "新建文档模板",
          hint: "新建时写入的初始内容。{title} 会替换成文件名。",
        }, h("textarea", {
          rows: 4, value: settings.docsTemplate, spellCheck: false,
          style: settingsInputStyle({ resize: "vertical", fontFamily: "ui-monospace, Consolas, monospace", lineHeight: 1.6 }),
          onChange: function (e) { save({ docsTemplate: e.target.value }); },
        })),

        h("div", { style: group }, "布局"),
        h(SettingsField, {
          label: "编辑区居中（对话靠右）",
          hint: "默认开启：首次打开 Markdown 会在中间编辑区打开，对话在右侧。关闭后文件链接和恢复的文档回到右侧栏，重新打开应用仍保持关闭；点击侧栏 Markdown 仍可主动打开工作台。",
        }, h("label", { style: { display: "flex", alignItems: "center", gap: 8, cursor: "pointer" } },
          h("input", {
            type: "checkbox", checked: settings.enabled === true,
            onChange: function (e) { save({ enabled: e.target.checked }); },
          }),
          h("span", { style: { color: "var(--dsw-alias-label-secondary, #9aa4b2)" } },
            settings.enabled ? "已开启" : "已关闭"))),
        h(SettingsField, {
          label: "第三方 IDE 中的 Markdown 入口",
          hint: "在 dsh-remote 的 IDE 标题栏显示 Markdown 按钮，点击后切回工作台。关闭后，可先返回普通模式，再从左栏打开 Markdown。",
        }, h("input", { type: "checkbox", "aria-label": "第三方 IDE 中的 Markdown 入口", checked: settings.offerIdeSwitch,
          onChange: function (e) { save({ offerIdeSwitch: e.target.checked }); } })),
        h(SettingsField, {
          label: "紧凑工作台",
          hint: "分栏编辑时收紧左侧导航；空间足够时，会话标题和视图标签共用一行。",
        }, h("label", { style: { display: "flex", alignItems: "center", gap: 8, cursor: "pointer" } },
          h("input", { type: "checkbox", "aria-label": "紧凑工作台", checked: settings.compactChrome,
            onChange: function (e) { save({ compactChrome: e.target.checked }); } }),
          h("span", null, settings.compactChrome ? "已开启" : "已关闭"))),
        h(SettingsField, {
          label: "退出编辑器后保留分栏拖动",
          hint: "关闭后恢复宿主布局；开启时仍可使用扩展拖动范围。",
        }, h("label", { style: { display: "flex", alignItems: "center", gap: 8, cursor: "pointer" } },
          h("input", {
            type: "checkbox", checked: settings.keepResizeHandlesAfterClose === true,
            onChange: function (e) { save({ keepResizeHandlesAfterClose: e.target.checked }); },
          }),
          h("span", null, settings.keepResizeHandlesAfterClose ? "已开启" : "已关闭"))),
        h(NumberSetting, {
          label: "对话区宽度",
          hint: "220 – 900 px。编辑区会自动占用剩余空间。",
          min: LAYOUT_MIN_CHAT, max: 900, value: settings.chatWidth,
          onCommit: function (v) { save({ chatWidth: v }); },
        }),

        h(NumberSetting, {
          label: "编辑器内右栏期望宽度",
          hint: "300 – 900 px，受宿主当前栏宽与可用空间限制。使用期间仍可拖动调整。",
          min: RIGHTBAR_MIN, max: RIGHTBAR_MAX, value: settings.rightbarWidth,
          onCommit: function (v) { save({ rightbarWidth: v }); },
        }),


        h(NumberSetting, {
          label: "左侧栏最短宽度",
          hint: "左侧栏的拖拽下限（140 – 420 px）。窄于标准宽度时，内容等比缩小。",
          min: 140, max: 420, value: settings.sidebarMin,
          onCommit: function (v) { save({ sidebarMin: v }); },
        }),

        h(NumberSetting, {
          label: "右侧栏最短宽度",
          hint: "右侧栏的拖拽下限（160 – 900 px），可为编辑区留出更多空间。",
          min: 160, max: 900, value: settings.rightbarMin,
          onCommit: function (v) { save({ rightbarMin: v }); },
        }),


        h(SettingsField, {
          label: "编辑区透明",
          hint: "与宿主明暗一致时透出应用背景。全屏、配色不匹配或使用自定义样式时保留纸色。",
        }, h("label", { style: { display: "flex", alignItems: "center", gap: 8, cursor: "pointer" } },
          h("input", {
            type: "checkbox", checked: settings.transparent !== false,
            onChange: function (e) { save({ transparent: e.target.checked }); },
          }),
          h("span", { style: { color: "var(--dsw-alias-label-secondary, #9aa4b2)" } },
            settings.transparent !== false ? "已开启" : "已关闭"))),

        h("div", { style: { display: "flex", alignItems: "center", gap: 12, marginTop: 4 } },
          h("button", {
            type: "button", onClick: reload,
            style: { padding: "6px 14px", fontSize: 12.5, borderRadius: 6, border: "1px solid var(--dsw-alias-border-l2, #3a4150)", background: "transparent", color: "inherit", cursor: "pointer", fontFamily: "inherit" },
          }, "重新加载以应用宽度"),
          h("span", { style: { fontSize: 11.5, color: "var(--dsw-alias-label-tertiary, #6e7683)" } },
            "「编辑区居中」开关立即生效；对话宽度重新加载后生效；透明、退出分栏策略和文档设置立即生效。")),
      );
    }

    // 路径可能来自 session 或 absolute 两种地址。只让一个表面挂载可写 iframe；
    // 隐藏的原生标签仍持有编辑器，其选区、撤销栈和未保存正文都留在原地。
    const editorSurfaces = new Map();
    function surfaceKey(sessionId, path) {
      return sessionId + "\n" + workspaceKey(path);
    }
    function existingEditor(sessionId, path) {
      const sameSession = editorSurfaces.get(surfaceKey(sessionId, path));
      if (sameSession) return sameSession;
      // 同目录换会话时，工作台仍显示之前的文档。只复用该工作台，不切到后台会话的右栏。
      if (docsModeOn && !workbenchParked && workbenchDoc?.sessionId &&
          workspaceKey(workbenchDoc.path) === workspaceKey(path)) {
        const retained = editorSurfaces.get(surfaceKey(workbenchDoc.sessionId, path));
        if (retained && !retained.sidebar) return retained;
      }
      return null;
    }
    function showExistingEditor(owner) {
      if (owner.sidebar) {
        if (owner.tabId && hostSidebarRight?.focus && panelSession(hostSidebarRight,owner.sessionId)) {
          hostSidebarRight.focus(owner.tabId,{reveal:true});
          return true;
        }
        return revealSidebarFile(owner.address, owner.sessionId, true);
      }
      const editor = document.getElementById("mp-stage")?.querySelector("iframe")?.contentDocument?.querySelector(".cm-content");
      editor?.focus({preventScroll:true});
      return !!editor;
    }
    function nativePanels(sr = hostSidebarRight) {
      return !!sr && ["commandTarget","openResource","split","float","dock","focus"].every(k => typeof sr[k] === "function");
    }

    function panelSession(sr, sessionId) {
      const current = workspaceContext();
      return !!sessionId && current.sessionId === sessionId && !current.remote &&
        (!sr?.mounted?.getSnapshot || sr.mounted.getSnapshot() === sessionId);
    }

    function panelAddress(context, path) {
      const root = String(context.cwd || "").replace(/\\/g,"/").replace(/\/+$/, "");
      const full = absolutePath(path, root);
      // Use exactly the same resource identity as the Files tab inside this workspace.
      if (root && workspaceKey(full).startsWith(workspaceKey(root) + "/") &&
          workspaceKey(full.slice(0, root.length)) === workspaceKey(root) && !full.split("/").includes(".."))
        return encodeFileAddress(context.sessionId, full).replace(/\/([A-Za-z])%3A\//, "/$1:/");
      return absoluteFileAddress(full);
    }

    function openPanelDocument(context, path, target, beside = false) {
      const sr = hostSidebarRight;
      if (!nativePanels(sr) || !panelSession(sr,context.sessionId) || context.remote ||
          !/\.(md|markdown)$/i.test(path) || !isAbsolutePath(path)) return false;
      if (target && (target.sessionId !== context.sessionId || sr.isTargetCurrent?.(target) === false)) return false;
      const owner = existingEditor(context.sessionId, path);
      if (owner) return showExistingEditor(owner);
      const placement = target?.host === "dock" ? {paneId:target.paneId, preferNewPane:beside} : {};
      sr.openResource(panelAddress(context,path), {kind:TAB_KIND, ...placement, revealIfOpened:true});
      return true;
    }

    function NativeEditor(props) {
      const tab = props.useTabInfo().tab;
      const [initial] = React.useState(() => workspaceContext().sessionId);
      const sessionId = props.sessionId || initial;
      const panel = React.useMemo(() => workbenchEntryOfNative(tab,sessionId), [sessionId,tab.contentId]);
      // Do not allocate CM6 for retained tabs before their first visit. Once
      // visited the host moves the same frame, preserving composition and undo.
      const [visited,setVisited] = React.useState(tab.visible !== false);
      React.useEffect(() => { if (tab.visible !== false) setVisited(true); }, [tab.visible]);
      if (!visited && tab.visible === false) return null;
      let draft = null;
      if (panel && /未命名-[\da-f-]+\.md$/i.test(panel.path)) {
        try {
          const saved = pendingWorkspaceDraft({key:workspaceKey(panel.workspace)});
          if (saved?.draft?.id && workspaceKey(saved.path) === workspaceKey(panel.path)) draft = saved.draft;
        } catch { /* an unreadable index does not authorize creation */ }
      }
      return React.createElement(EditorSurface,{...props, panel, sessionId, nativeSidebar:true,
        useTabInfo:() => ({tab:draft ? {...tab,draft,workspace:panel.workspace} : tab})});
    }

    const PANEL_CSS = [
      '.mp-panel-tools{position:relative;display:flex;align-items:center;gap:3px;padding:4px 8px;flex:none;font:12px/1.5 system-ui;color:inherit;border-bottom:1px solid color-mix(in srgb,currentColor 10%, transparent)}',
      '.mp-panel-tools button{cursor:pointer;color:inherit;white-space:nowrap;background:transparent;border:0;border-radius:5px;padding:4px 7px;font:inherit}',
      '.mp-panel-tools button:hover,.mp-panel-tools button[aria-expanded=true]{background:color-mix(in srgb,currentColor 10%,transparent)}',
      '.mp-panel-tools .mp-panel-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;text-align:left}',
      '.mp-panel-popup{position:absolute;z-index:50;top:100%;left:6px;width:min(410px,calc(100% - 12px));max-height:min(46vh,340px);overflow:auto;border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:10px;padding:6px;background:var(--mp-panel-bg,#fff);box-shadow:0 6px 24px #0002;box-sizing:border-box}',
      '.mp-panel-popup button{display:block;text-align:left;width:100%;overflow:hidden;text-overflow:ellipsis}',
      '.mp-panel-popup small{display:block;opacity:.72;overflow:hidden;text-overflow:ellipsis;font:11px/1.45 system-ui}',
      '.mp-panel-popup input{display:block;background:transparent;color:inherit;border-radius:5px;width:100%;border:1px solid color-mix(in srgb,currentColor 25%,transparent);box-sizing:border-box;font:inherit;padding:6px;margin-bottom:4px}',
      '.mp-panel-tools[data-drag] {outline:2px solid #598af0;outline-offset:-2px}',
      '@container (max-width:290px){.mp-panel-tools{padding-inline:2px;gap:0}.mp-panel-tools button{padding-inline:4px}}'
    ].join("\n");

    function PanelTools({frameRef,tabVisible,path,sessionId,tabId,st}) {
      const h = React.createElement, sr = hostSidebarRight, ref = React.useRef(null);
      const [menu,setMenu] = React.useState(""), [query,setQuery] = React.useState("");
      const [rows,setRows] = React.useState([]), [floating,setFloating] = React.useState(false);
      const target = () => {
        const t = sr?.commandTarget?.(ref.current);
        return tabVisible && t?.tabId === tabId && t.sessionId === sessionId &&
          sr.isTargetCurrent?.(t) !== false && panelSession(sr,sessionId) ? t : null;
      };
      const warn = text => st.doc?.panelNotice?.(text);
      function files(split) {
        const t = target();
        if (!t) return;
        setMenu("");
        // The host reuses an existing Files tab in the same pane even when
        // preferNewPane is set. Allocate the destination first in this case.
        const beside = split && !sr.splitBlock?.(t) && sr.split(t.paneId);
        const placement = t.host === "dock" ? {paneId:beside || t.paneId} : {};
        if (split && !beside) warn("当前空间不足或已分栏，改在文件标签中打开。");
        sr.openTab("files",{...placement,params:{path},revealIfOpened:true});
      }
      function move() {
        const t = target();
        if (!t) return;
        setMenu("");
        setFloating(t.host !== "float");
        if (t.host === "float") sr.dock(t.paneId);
        else {
          const width = Math.min(840,Math.round(window.innerWidth*.75));
          const height = Math.min(820,Math.round(window.innerHeight*.8));
          sr.float(t.tabId,{x:window.innerWidth-width-24,y:60,width,height});
        }
        sr.focus(t.tabId,{reveal:true});
        const frame = frameRef.current;
        const trigger = document.activeElement;
        window.requestAnimationFrame(() => {
          if (!frame?.isConnected || frame !== frameRef.current || !target() || sr.active?.()?.id !== t.tabId ||
              (document.activeElement !== trigger && document.activeElement !== document.body)) return;
          frame.contentDocument?.querySelector(".cm-content[contenteditable=true]")?.focus({preventScroll:true});
        });
      }
      function open(path, beside=false) {
        const t = target();
        if (!t) return;
        setMenu("");
        if (!openPanelDocument(workspaceContext(),path,t,beside)) warn("请选择本机的 .md 或 .markdown 文档。");
      }
      React.useEffect(() => {
        if (!tabVisible) { setMenu(""); return; }
        const sync = () => setFloating(target()?.host === "float");
        const tint = () => ref.current?.style.setProperty("--mp-panel-bg",isDarkTheme() ? "#26272b" : "#fff");
        themeViews.add(tint);
        tint();
        const frame = frameRef.current;
        const update = () => requestAnimationFrame(sync);
        sync();
        const off = sr?.openTabs?.subscribe?.(update);
        const observer = typeof ResizeObserver === "function" && new ResizeObserver(sync);
        if (observer && ref.current) observer.observe(ref.current);
        const close = e => { if (!ref.current?.contains(e.target)) setMenu(""); };
        const accept = e => Array.from(e.dataTransfer?.types || []).includes("Files") &&
          Array.from(e.dataTransfer.items || []).some(item => item.kind === "file" &&
            (!item.type || /^(text\/(plain|markdown|x-markdown)|application\/octet-stream)$/.test(item.type)));
        const over = e => {
          if (!accept(e)) return;
          e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = "copy";
          ref.current?.setAttribute("data-drag","");
        };
        const leave = () => ref.current?.removeAttribute("data-drag");
        const drop = e => {
          leave();
          const docs = Array.from(e.dataTransfer?.files || []).filter(f => /\.(md|markdown)$/i.test(f.name));
          if (!docs.length) {
            if (accept(e)) { e.preventDefault(); e.stopPropagation(); warn("只支持拖入 .md 或 .markdown 文件。"); }
            return;
          }
          e.preventDefault(); e.stopPropagation();
          const t = target();
          if (!t) return;
          const ctx = workspaceContext();
          for (const f of docs.slice(0,8)) {
            if (isAbsolutePath(f.path || "")) openPanelDocument(ctx,f.path);
            else if (f.size > 1024*1024 || docs.length !== 1) warn("网页拖入请每次选择一份不超过 1 MB 的 Markdown。");
            else if (window.confirm("浏览器无法读取原路径。将「"+f.name+"」作为新文档复制到当前工作目录并打开？"))
              void f.arrayBuffer().then(bytes => {
                if (!target() || workspaceContext().key !== ctx.key) return;
                return createPanelCopy(ctx,new TextDecoder("utf-8",{fatal:true}).decode(bytes));
              }).catch(error => warn("导入失败，请检查 UTF-8 编码及文件权限。"+error.message));
          }
        };
        const contextMenu = e => {
          if (e.shiftKey || !e.target?.closest?.(".cm-content") || !target()) return;
          const selection = frame?.contentDocument?.getSelection();
          if (!selection || selection.isCollapsed) return;
          e.preventDefault(); e.stopPropagation();
          setMenu("selection");
        };
        let inner;
        function bind(node,on) {
          if (!node) return;
          for (const [kind,fn] of [["pointerdown",close],["contextmenu",contextMenu],["dragenter",over],["dragover",over],["dragleave",leave],["drop",drop]])
            node[on ? "addEventListener" : "removeEventListener"](kind,fn,true);
        }
        function loaded() { bind(inner,false); inner=frame?.contentWindow; bind(inner,true); }
        const bar = ref.current;
        bind(bar,true); loaded(); frame?.addEventListener("load",loaded);
        document.addEventListener("pointerdown",close,true);
        return () => {
          themeViews.delete(tint);
          off?.(); observer?.disconnect(); bind(inner,false); bind(bar,false);
          frame?.removeEventListener("load",loaded);
          document.removeEventListener("pointerdown",close,true);
        };
      },[tabVisible,sessionId,tabId,sr]);
      React.useEffect(() => {
        if (menu !== "switch") return;
        let alive = true;
        const context = workspaceContext();
        const selected = new Map();
        for (const row of openDocs.values()) if (row.sessionId === sessionId) selected.set(workspaceKey(row.path),row.path);
        setRows([...selected.values()]); setQuery("");
        if (context.key) void api("docs/recent",{op:"list",workspace:context.cwd}).then(r => {
          if (!alive || !r?.ok) return;
          for (const p of r.value.items) selected.set(workspaceKey(p),p);
          setRows([...selected.values()]);
        }).catch(()=>{ if (alive) warn("无法读取最近文档。"); });
        return () => { alive=false; };
      },[menu,sessionId]);
      const toggle = name => setMenu(menu === name ? "" : name);
      const matches = rows.filter(p => p.toLowerCase().includes(query.toLowerCase()));
      const button = (label,fn,props={}) => h("button",{type:"button",onClick:fn,...props},label);
      return h("div",{className:"mp-panel-tools",ref,role:"toolbar","aria-label":"Markdown 多面板",
        style:{"--mp-panel-bg":isDarkTheme()?"#26272b":"#fff"},
        onKeyDown:e => { if (e.key==="Escape" && menu) {e.stopPropagation();setMenu("");ref.current.querySelector("button")?.focus();} },
        onContextMenu:e => { if (e.target.tagName==="INPUT") return; e.preventDefault();e.stopPropagation();setMenu("actions"); }},
        h("style",null,PANEL_CSS),
        button("文件树",()=>files(false),{title:"在宿主文件树中定位当前文档"}),
        button(basenameOf(path)+"  ▾",()=>toggle("switch"),{title:path,className:"mp-panel-path","aria-label":"切换文档","aria-expanded":menu==="switch"}),
        button("分栏",()=>files(true),{title:"在旁边打开文件树，选择另一份文档"}),
        button(floating?"停靠":"浮窗",move),
        button("···",()=>toggle("actions"),{"aria-label":"文档操作","aria-expanded":menu==="actions"}),
        menu && h("div",{className:"mp-panel-popup"},
          menu==="switch" ? h(React.Fragment,null,
            h("input",{autoFocus:true,value:query,placeholder:"搜索已打开和最近文档，或输入完整路径",onChange:e=>setQuery(e.target.value),
              onKeyDown:e=>{ if(e.key==="Enter" && !e.nativeEvent.isComposing) {
                const p=query.trim().replace(/^"|"$/g,"");
                if (isAbsolutePath(p)) open(p,e.shiftKey); else if(matches[0]) open(matches[0],e.shiftKey);
              } }}),
            ...matches.map(p=>button([basenameOf(p),h("small",{key:"dir"},p)],e=>open(p,e.shiftKey),{key:p,title:p+" · Shift 点击尝试分栏"})))
            : menu==="selection" ? h(React.Fragment,null,
              button("修改选区…",()=>{setMenu("");st.doc?.selectionAction?.("edit");}),
              button("引用选区到对话",()=>{setMenu("");st.doc?.selectionAction?.("quote");}),
              button("复制选区",()=>{setMenu("");frameRef.current?.contentWindow?.focus();frameRef.current?.contentDocument?.execCommand("copy");}))
            : h(React.Fragment,null,
              button("切换文档…",()=>toggle("switch")),
              button("在文件树中定位",()=>files(false)),
              button("返回来源对话",()=>{
                setMenu("");
                const turn = sourceTurns.get(surfaceKey(sessionId,path));
                const node = target() && Number.isSafeInteger(turn) && document.querySelector('[data-mp-source-turn="'+turn+'"],[data-turn-tail="'+turn+'"]');
                if (!node) return warn(turn == null ? "当前文档尚未关联来源回复。" : "请在当前对话加载第 "+turn+" 轮回复。");
                node.scrollIntoView({block:"center"});
                node.querySelector("button")?.focus({preventScroll:true});
              }),
              button("复制文档路径",()=>{setMenu("");void navigator.clipboard.writeText(path).catch(()=>warn("未取得剪贴板权限。"));}),
              button("引用选区到对话",()=>{setMenu("");st.doc?.selectionAction?.("quote");}),
              button("修改选区…",()=>{setMenu("");st.doc?.selectionAction?.("edit");}),
              button(floating?"停靠到侧栏":"移至浮窗",move))));
    }


    function EditorSurface(props) {
      const tab = props.useTabInfo().tab;
      const [initialSession] = React.useState(() => workspaceContext().sessionId);
      const sessionId = props.sessionId || initialSession;
      const entry = React.useMemo(() => workbenchEntryOfNative(tab, sessionId), [tab.contentId, sessionId]);
      const key = entry && surfaceKey(entry.sessionId, entry.path);
      const [owned, setOwned] = React.useState(null);
      const [retry, setRetry] = React.useState(0);
      React.useEffect(() => {
        if (!key) return;
        const existing = existingEditor(entry.sessionId, entry.path);
        if (existing) {
          const released = () => setRetry(n => n + 1);
          existing.waiting.add(released);
          setOwned(null);
          return () => existing.waiting.delete(released);
        }
        const owner = {sidebar:!!props.nativeSidebar, tabId:tab.id, address:tab.contentId, sessionId:entry.sessionId, waiting:new Set()};
        editorSurfaces.set(key, owner);
        setOwned(key);
        return () => {
          if (editorSurfaces.get(key) !== owner) return;
          editorSurfaces.delete(key);
          owner.waiting.forEach(notify => notify());
        };
      }, [key, retry, props.nativeSidebar, tab.contentId]);
      if (key && owned !== key) {
        const owner = existingEditor(entry.sessionId, entry.path);
        if (!owner) return null;
        return React.createElement("div", {style:emptyStyle, "data-mp-existing-editor":""},
          React.createElement("button", {type:"button", onClick:() => {
            const current = existingEditor(entry.sessionId, entry.path);
            if (current) showExistingEditor(current);
            else setRetry(n => n + 1);
          }}, owner.sidebar ? "前往已打开的右栏文档" : "前往已打开的工作台文档"));
      }
      return React.createElement(EditorTabBodyInner, {...props, sessionId, useTabInfo:() => ({tab})});
    }

    function EditorTabBody(props) {
      if (!React) return null;
      // 设置开关立即生效：同一个已经打开的 md 标签在 enabled 翻转后重渲染，
      // 从右栏 iframe 切到中间工作台（EditorTabRedirect 发布同一份文档），
      // 不需要用户关闭再打开文档。
      // A routing preference applies to future opens. Changing it must not
      // remount an existing draft in a second editor while its stage is alive.
      const [mode] = React.useState(() => readSettings(window.localStorage).passiveOpenMode);
      var enabledState = React.useState(function () { return layoutEnabled(); });
      var enabled = enabledState[0], setEnabled = enabledState[1];
      React.useEffect(function () {
        return watchSettingsChanges(function () { setEnabled(layoutEnabled()); });
      }, []);
      if (typeof props.useTabInfo !== "function") {
        return React.createElement("div", { style: emptyStyle }, "dsh-markdown-editor-typora: useTabInfo unavailable");
      }
      // 布局关闭 ⇒ 旧行为（iframe 仍在这里）
      if (mode === "dock") return React.createElement(NativeEditor, props);
      if (!enabled || mode === "native" || mode === "sidebar") {
        return React.createElement(EditorSurface, {...props, nativeSidebar:true});
      }
      return React.createElement(EditorTabRedirect, {...props, mode});
    }

    /** 诊断开关：localStorage 里 dsh.markpilot.debug = "1" 时才写，正常安装不落盘。 */
    const TAB_DIAG_KEY = "dsh.markpilot.tab-diag.v1";
    function tabDiag(entry) {
      try {
        if (window.localStorage.getItem("dsh.markpilot.debug") !== "1") return;
        var all = JSON.parse(window.localStorage.getItem(TAB_DIAG_KEY) || "[]");
        if (!Array.isArray(all)) all = [];
        all.push(Object.assign({ at: Date.now() }, entry));
        window.localStorage.setItem(TAB_DIAG_KEY, JSON.stringify(all.slice(-40)));
      } catch (e) { /* 忽略 */ }
    }
    var mpWarned = {};
    /** 同族问题的护栏：核心路径的异常不再纯静默，按 scope 只警告一次。 */
    function mpWarn(scope, message, error) {
      if (mpWarned[scope]) return;
      mpWarned[scope] = true;
      try { console.warn("[dsh-markdown-editor-typora] " + message, error); } catch (e) { /* 忽略 */ }
    }
    function warnTabOnce(key, message, error) { mpWarn("tab:" + key, message, error); }

    /** 原生 md 标签 → 工作台条目：被动打开时用它把文档接进带左列表的工作台。 */
    function workbenchEntryOfNative(tab, sessionId) {
      var native = parseFileAddress(tab && tab.contentId);
      if (!native) return null;
      var sid = native.sessionId || sessionId || "";
      const info = sid && sessionInfo(sid);
      if (info?.remote) return null;
      var cwd = currentCwd(sid, info) || "";
      if (!cwd && !localDirectory(native.path)) return null;
      var path = absolutePath(native.path, cwd);
      if (!path) return null;
      return { path: path, address: absoluteFileAddress(path), workspace: cwd, sessionId: sid };
    }

    /** 恢复只接管当前会话可见的文档。显式导航由宿主版本号区分。 */
    function routePassiveNativeDoc(tab, sessionId, force, target) {
      if (workbenchParked || !layoutEnabled() || tab?.signal?.aborted || tab?.visible === false) return false;
      if ((target?.mode || readSettings(window.localStorage).passiveOpenMode) !== "workbench") return false;
      const context = workspaceContext(), entry = workbenchEntryOfNative(tab, sessionId);
      if (!entry || !context.sessionId || entry.sessionId !== context.sessionId) return false;
      if (!force && (workspaceAutoOpenSuppressed(context.key) || closedOverlayKeys.has(docKeyOf(tab)))) return false;
      const same = () => docsModeOn && workbenchDoc?.sessionId === entry.sessionId &&
        workspaceKey(workbenchDoc.path) === workspaceKey(entry.path);
      if (!force && docsModeOn && !same()) return false;
      const navigation = beginDocumentNavigation(context, {auto: !force, valid:target?.valid});
      if (!navigation.current()) return false;
      if (same()) { target?.committed(); return "same"; }
      void chooseWorkbenchDoc(entry, {navigation}).then(ok => {
        if (ok && navigation.current() && same()) target?.committed();
      });
      return true;
    }

    // openTabs 是跨会话的清单。新版只接管已展开且选中的预览，旧版才读取清单。
    function adoptOpenNativeDocs() {
      if (workbenchParked || docsModeOn || !layoutEnabled() ||
          readSettings(window.localStorage).passiveOpenMode !== "workbench") return false;
      try {
        const sr = hostSidebarRight || docsCtx?.get?.("sidebarRight");
        const context = workspaceContext();
        if (!context.sessionId || !sr || sr.isExpanded?.() === false) return false;
        if (sr.mounted?.getSnapshot && sr.mounted.getSnapshot() !== context.sessionId) return false;
        const target = sr.commandTarget?.(null);
        if (target && target.sessionId !== context.sessionId) return false;
        const list = sr.active ? [sr.active()] : sr.openTabs?.getSnapshot?.();
        if (!Array.isArray(list)) return false;
        for (const item of list) {
          if (!item?.contentId || item.visible === false || item.kind === TAB_KIND || item.kind?.startsWith("dsh-remote/")) continue;
          if (item.sessionId && item.sessionId !== context.sessionId) continue;
          if (target?.tabId && target.tabId !== (item.id || item.tabId)) continue;
          const entry = workbenchEntryOfNative(item, context.sessionId);
          if (!entry || entry.sessionId !== context.sessionId || !/\.(md|markdown)$/i.test(entry.path)) continue;
          if (workspaceAutoOpenSuppressed(context.key) || workspaceKey(workbenchDoc?.path) === workspaceKey(entry.path)) continue;
          const valid = () => sr.isExpanded?.() !== false && (!target || sr.isTargetCurrent?.(target) !== false)
            && (!sr.active || sr.active()?.contentId === item.contentId);
          if (!valid()) return false;
          void chooseWorkbenchDoc(entry, {auto:true, valid});
          return true;
        }
      } catch (e) { warnTabOnce("adopt", "reading the active sidebar tab failed", e); }
      return false;
    }

    function watchNativeSidebar(sr) {
      hostSidebarRight = sr;
      let stopped = false;
      const observe = () => {
        const intent = workspaceIntent;
        Promise.resolve().then(() => {
          if (!stopped && intent === workspaceIntent && hostSidebarRight === sr) adoptOpenNativeDocs();
        });
      };
      const stops = [sr?.mounted, sr?.openTabs].map(store => store?.subscribe?.(observe));
      observe();
      return () => {
        stopped = true;
        for (const stop of stops) stop?.();
        if (hostSidebarRight === sr) hostSidebarRight = null;
      };
    }

    // useTabInfo 提供标签的可见性、生命周期和导航版本。每次切换都释放旧回调，
    // 只有目标仍然可见、工作台确认切换后才允许关掉这一个重复标签。
    function EditorTabRedirect(props) {
      const tab = props.useTabInfo().tab;
      const key = docKeyOf(tab);
      const visible = tab?.visible !== false;
      const revision = tab?.navigation?.revision;
      const sessionId = props.sessionId || parseFileAddress(tab?.contentId)?.sessionId || workspaceContext().sessionId;
      const mode = props.mode || readSettings(window.localStorage).passiveOpenMode;
      const previous = React.useRef(null);
      const reopen = React.useRef(null);
      const rerender = React.useState(0)[1];
      React.useEffect(() => subscribeOverlayDoc(() => rerender(n => n + 1)), []);
      React.useEffect(() => {
        let disposed = false;
        const signal = tab?.signal;
        const before = previous.current;
        const explicit = revision > 0 && (!before || before.signal !== signal || before.key !== key || revision > before.revision);
        previous.current = {key, signal, revision};
        const valid = () => !disposed && visible && !signal?.aborted && !workbenchParked &&
          tab?.navigation?.revision === revision && workspaceContext().sessionId === sessionId;
        const route = force => {
          if (!valid()) return;
          if (mode === "overlay") {
            publishOverlayDoc({tab, sessionId, inputActions:props.inputActions, explicit:force});
            return;
          }
          const committed = () => {
            if (!valid()) return;
            const actions = typeof tab.actions?.close === "function" ? tab.actions : props.actions;
            try {
              actions?.close?.();
              tabDiag({where:"closed", revision, viaTab:actions === tab.actions});
            }
            catch (e) { warnTabOnce("close", "closing the duplicate sidebar tab failed", e); }
          };
          routePassiveNativeDoc(tab, sessionId, force, {mode, valid, committed});
        };
        reopen.current = () => route(true);
        if (mode === "overlay" && !visible) publishOverlayDoc({tab, sessionId, inputActions:props.inputActions});
        else route(explicit);
        return () => {
          disposed = true;
          reopen.current = null;
          if (mode === "overlay") unpublishOverlayDoc(tab);
        };
      }, [key, visible, revision, tab?.signal, sessionId, mode]);

      const entry = workbenchEntryOfNative(tab, sessionId);
      const shown = docsModeOn
        ? !!entry && workspaceKey(entry.path) === workspaceKey(workbenchDoc?.path)
        : !!overlayDoc && docKeyOf(overlayDoc.tab) === key;
      return React.createElement(EditorTabPlaceholder, {
        tab, shown: shown && !workbenchParked, sessionId, inputActions: props.inputActions,
        onReopen: () => reopen.current?.(),
      });
    }

    /** 浮层舞台：唯一的 iframe 挂载点。几何由布局引擎写（left/top/width/height）。 */
    /**
     * 左栏入口的 main 页：**什么都不渲染**，只做两件事 ——
     *   ① 打开浮层工作台（列表+编辑器都画在 overlay 上）
     *   ② 立刻把主区域还给会话视图，让对话栏（含输入框）始终在最右侧
     * 这一步是本次架构修正的核心：worktable 的窗格从不接管 main，所以对话一直在。
     */
    function DocsEntryRedirect() {
      var consumed = React.useRef(false);
      React.useEffect(function () {
        if (consumed.current) return;
        consumed.current = true;
        // 浮层舞台的几何由布局引擎写；布局关着时舞台是 0×0 —— 先确保它开着。
        try {
          var cfg = readSettings(window.localStorage);
          if (cfg.enabled !== true) {
            writeSettings(window.localStorage, { enabled: true });
            mountLayout(docsCtx);
          }
        } catch (e0) { /* 忽略 */ }
        try {
          var lay = docsCtx && typeof docsCtx.get === "function" ? docsCtx.get("layout") : null;
          if (lay && typeof lay.selectPanel === "function") lay.selectPanel(null);
        } catch (e) { /* 忽略 */ }
        // selectPanel(null) 也会中止旧导航，所以先回到会话，再发起文档导航。
        selectMarkdownWorkspace();
        // 主区域切换是异步重挂载：在几个时间点各重算一次，确保挤压落到新根上。
        [0, 80, 260, 600].forEach(function (delay) {
          try {
            setTimeout(function () {
              if (typeof layoutReapply === "function") layoutReapply();
            }, delay);
          } catch (e2) { /* 忽略 */ }
        });
      }, []);
      return null;
    }

    function WorkspaceNotice() {
      if(!workspaceNotice)return null;
      return React.createElement("div", {role:"alert",style:{position:"fixed",top:114,bottom:"auto",left:"50%",transform:"translateX(-50%)",zIndex:1000,maxWidth:"min(560px,80vw)",maxHeight:"40vh",overflow:"auto",boxSizing:"border-box",display:"flex",gap:16,alignItems:"center",padding:"12px 16px",borderRadius:10,border:"1px solid var(--dsw-alias-border-l2,#555)",background:"var(--dsw-alias-bg-elevated,#25282e)",color:"var(--dsw-alias-label-primary,#eee)",boxShadow:"0 6px 24px #0003",font:"13px/1.5 system-ui",pointerEvents:"auto"}},workspaceNotice,
        React.createElement("button",{type:"button","aria-label":"关闭提示",onClick:()=>{workspaceNotice="";bumpOverlay();},style:{border:0,background:"transparent",color:"inherit",cursor:"pointer",fontSize:18,padding:4}},"×"));
    }
    function EditorOverlayStage(props) {
      var h = React.createElement;
      React.useEffect(watchIdeSurface, []);
      var rerender = React.useState(0)[1];
      React.useEffect(function () {
        var update = function () { rerender(function (n) { return n + 1; }); };
        var off = subscribeOverlayDoc(update);
        var offSettings = watchSettingsChanges(update);
        return function () { offSettings(); off(); };
      }, []);
      var d = overlayDoc;
      var docsOpen = docsModeOn === true;
      var narrowControls = h("div", { "data-mp-narrow-controls": "" },
        h("button", { type: "button", onClick: function () { setWorkbenchParked(true); } }, "返回对话"),
        manualNarrowLayout && narrowIdeToggle
          ? h("button", { type: "button", onClick: function () {
              var toggle = narrowIdeToggle.isConnected ? narrowIdeToggle : document.querySelector("[data-rw-ide-toggle]:enabled");
              if (toggle && !toggle.disabled) toggle.click(); else setWorkbenchParked(true);
            } }, "IDE 模式")
          : null);
      React.useEffect(function () {
        if (!d && !docsOpen) return;
        if (typeof layoutReapply === "function") { try { layoutReapply(); } catch (e) { /* 忽略 */ } }
      }, [d ? d.tab && d.tab.contentId : null, docsOpen]);
      if (docsOpen) {
        // 工作台：左列表 + 右编辑区，整体画在浮层里；主区域右侧仍是对话。
        return h("div", {
          id: "mp-stage",
          "data-mp-single-pane": manualNarrowLayout && !workbenchParked ? "" : undefined,
          ref: syncStageInert,
          style: {
            // 兜底几何必须是“不可见、不可点、零面积”：几何引擎确认了真实内容区
            // 边界之后才写 left/top/width/height 并改成 visible。绝不能再用
            // fixed 0,0/62vw 在首帧盖住侧栏、标题栏或首页输入框。
            position: "fixed", left: 0, top: 0, width: 0, height: 0, zIndex: 19,
            visibility: "hidden", pointerEvents: "none",
            display: "flex", flexDirection: "column", minWidth: 0,
            background: (readSettings(window.localStorage).transparent !== false) ? "transparent" : "var(--dsw-alias-bg-base, #0b0e14)",
            // 与宿主同款分隔线：编辑区右侧一条细线，和对话分开但不割裂
            borderRight: "1px solid var(--dsw-alias-border-l2, #3a4150)",
            borderRadius: 0, overflow: "hidden",
          },
        }, narrowControls, h(DocsWorkbench, {
          close: closeWorkspaceEditor,
        }));
      }
      if (!d || !d.tab) return workspaceNotice ? h(WorkspaceNotice) : null;
      var closeBtn = h("button", {
        type: "button",
        title: "关闭编辑区",
        "aria-label": "关闭编辑区",
        onClick: function () {
          // 显式关掉编辑区：先确实收起浮层，再记住这份文档所属的工作目录别再自动弹回来。
          var docKey = displayedDocWorkspaceKey() || workspaceContext().key;
          try { clearOverlayDoc(); } catch (e) { mpWarn("overlay-close", "closing the overlay document failed", e); }
          if (!overlayDoc) { try { setWorkspaceAutoOpenSuppressed(docKey, true); } catch (e0) { /* 忽略 */ } }
        },
        style: {
          position: "absolute", top: 4, right: 6, zIndex: 2,
          width: 20, height: 20, padding: 0, border: "none", borderRadius: 4,
          background: "rgba(0,0,0,0.35)", color: "#c8cfda", cursor: "pointer",
          font: "13px/1 system-ui, sans-serif", lineHeight: "20px",
        },
      }, "\u00d7");
      return h("div", {
        id: "mp-stage",
        "data-mp-single-pane": manualNarrowLayout && !workbenchParked ? "" : undefined,
        ref: syncStageInert,
        style: {
          position: "fixed", left: 0, top: 0, width: 0, height: 0, zIndex: 19,
          display: "flex", flexDirection: "column", minWidth: 0,
          background: (readSettings(window.localStorage).transparent !== false) ? "transparent" : "var(--dsw-alias-bg-base, #0b0e14)",
          borderRadius: 0, overflow: "hidden",
          pointerEvents: "auto",
        },
      }, narrowControls, closeBtn, h(EditorSurface, {
        inWorkbench: true,
        useTabInfo: function () { return { tab: d.tab }; },
        sessionId: d.sessionId,
        inputActions: d.inputActions,
        railInsetRight: 26,
      }));
    }

    // Save acknowledgement is independent of phase/detail, which also carry errors,
    // recovery and notices. A controller belongs to one document generation.
    function createSaveStatusController(isCurrent, publish) {
      let dirty = false, status = "", timer = null, epoch = 0, disposed = false;
      function cancelTimer() {
        epoch += 1;
        if (timer !== null) clearTimeout(timer);
        timer = null;
      }
      function emit(next) {
        if (next === status) return;
        status = next;
        if (!disposed && isCurrent()) publish(next);
      }
      return {
        update(nextDirty, confirmedSaved) {
          if (disposed || !isCurrent()) return;
          const wasDirty = dirty;
          dirty = nextDirty === true;
          if (dirty) {
            cancelTimer();
            emit("unsaved");
          } else if (confirmedSaved === true) {
            cancelTimer();
            emit("saved");
            const ticket = epoch;
            timer = setTimeout(() => {
              if (disposed || !isCurrent() || dirty || ticket !== epoch) return;
              timer = null;
              emit("");
            }, 3000);
          } else if (wasDirty) {
            // Reload/discard can become clean without saving: do not claim a save.
            cancelTimer();
            emit("");
          }
        },
        dispose() { disposed = true; cancelTimer(); },
      };
    }

    function EditorTabBodyInner(props) {
      const h = React.createElement;
      const tab = props.useTabInfo().tab;
      const address = tab && tab.contentId;
      const parsed = React.useMemo(() => parseFileAddress(address), [address]);
      const depKey = parsed ? [parsed.scope, parsed.sessionId || "", parsed.path].join("|") : null;
      const tabVisible = !(tab && tab.visible === false) && !(props.inWorkbench && workbenchParked);
      const sessionIdFromProps = typeof props.sessionId === "string" ? props.sessionId : "";

      // 最近文档登记：交给宿主置顶（与 EXE 共用 MRU），布局开关关着也记。
      // Successful application below records the workspace history.

      const frameRef = React.useRef(null);
      const visibleRef = React.useRef(tabVisible);
      visibleRef.current = tabVisible;
      const rootRef = React.useRef(null);
      const st = React.useRef({ doc: null, actions: {} }).current;
      const inputActionsRef = React.useRef(props.inputActions);
      inputActionsRef.current = props.inputActions;
      const workbenchCollapsedRef = React.useRef(props.workbenchCollapsed === true);
      workbenchCollapsedRef.current = props.workbenchCollapsed === true;
      const editorAppearance = () => Object.assign(readAppearance(), { workbenchCollapsed: workbenchCollapsedRef.current });
      React.useEffect(() => {
        const win = frameRef.current && frameRef.current.contentWindow;
        if (win) { try { win.postMessage({ __dshmd: true, dir: "down", type: "appearance", content: editorAppearance() }, "*"); } catch (e) { /* load/ready retries */ } }
      }, [props.workbenchCollapsed]);
      React.useEffect(() => {
        const frame = frameRef.current;
        return installEditorShortcutReservation(frame, () => tabVisible);
      }, [depKey, tabVisible]);

      const [ui, setUi] = React.useState({ phase: "loading", detail: "", notice: "", recovery: null, recovered: null, saveStatus: "", notices: [] });
      const setUiIfChanged = React.useCallback((next) => {
        setUi((prev) => {
          if (prev.phase === next.phase && prev.detail === next.detail && prev.notice === next.notice) return prev;
          return { ...prev, ...next, ...(prev.phase !== next.phase ? { railOpen: false } : {}) };
        });
      }, []);
      // recovered 横幅独立于 phase（dirty/ready 切换不清除；按票一次，用户「知道了」才收起）。
      const setUiIfChangedWithRecovered = React.useCallback((items) => {
        setUi((prev) => (prev.recovered === items ? prev : { ...prev, recovered: items, ...(items ? {} : { railOpen: false }) }));
      }, []);

      /* ── 文档生命周期（每个 depKey 一代；异步回执都验票） ── */
      React.useEffect(() => {
        if (!parsed) return undefined;
        const doc = {
          gen: ++generationCounter,
          key: depKey,
          win: null,
          sessionId: parsed.sessionId || sessionIdFromProps || "",
          path: parsed.path,
          absPath: absolutePath(parsed.path, currentCwd(parsed.sessionId || sessionIdFromProps)),
          displayPath: "",
          size: 0,
          opened: false,
          dead: false,
          bridgeUp: false,
          editorReady: false,
          booting: false,
          lastVersion: null,
          untitled: !!tab.draft, draft:tab.draft || null, firstSaveText:typeof tab.draft?.firstSaveText==="string" ? tab.draft.firstSaveText : null,
          workspace:tab.workspace || currentCwd(sessionIdFromProps) || workspaceContext().cwd,
          dirty: false,
          conflict: false,
          saving: false,
          saveQueued: false,
          manualPending: false,
          editSeq: 0,
          token: "dshdoc-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2) + "-" + generationCounter,
          mirror: null, pendingApply: null, applyUnknown: false, composing: false,
          wireSeq: 0, pulls: new Map(), gapDeltas: [], closeUntil: 0,
          loadSeq: 0,
          text: "",
          textFresh: false,
          recovery: null,
          staleDraftPending: null,
          recoveryBackupFailed: false,
          saveTimer: null,
          flushed: false,
          live: null, liveUnsupported: false, liveFlushSeq: 0, liveFlushWaiters: new Map(), liveStatus: null,
          liveStaleRounds: 0, liveStaleBlocked: false, liveDiskCheckSeq: 0,
          reading: { keeper: null, started: false, stopped: false },
          baseSha256: "", draftMirror: null, draftMirrorAck: null, draftMirrorTimer: null, draftMirrorSeq: 0,
          draftMirrorFlight: null, draftMirrorPending: false, draftMirrorLastAt: 0,
          draftMirrorRetries: 0, draftMirrorProbe: null, openStamp: 0,
          mirrorCleanup: false, mirrorClearAfterFlight: false,
          liveRecoveredShownFor: null, liveRecoveredItems: null,
          review: null, reviewRecord: null, pendingReview: null, remoteGroups: null, ignoreRemoteGroupId: null, savedAt: 0, lastSavedText: "", externalVerifyTimer: null,
          conflictSession: null, conflictChoices: [], conflictBusy: false, resolvedDisk: null,
          needLiveJoin: false,
          es: null,
          esHealthy: false,
          pollTimer: null,
          pollFailures: 0,
          externalStale: false,
          staleNotified: false,
          tabVisible: tabVisible,
          notice: "",
          phase: "loading",
          reload: null,
          reloadDisk: null,
          copyMine: null,
          retryMissing: null,
          missing: false,
          missingPending: false,
          readonly: false,
          saveAsValue: "",
          saveAsBusy: false,
        };
        st.doc = doc;
        setUi((prev) => ({ ...prev, phase: "loading", detail: "", notice: "", recovery: null, railOpen: false, notices: [], saveAsOpen: false, saveAsValue: "", saveAsError: "", saveAsBusy: false, recoveryCenterOpen: false, recoveryCenterLoading: false, recoveryCenterItems: [], recoveryCenterError: "", recoveryPreview: "" }));
        setUi((prev) => (prev.recovered || prev.saveStatus ? { ...prev, recovered: null, saveStatus: "" } : prev));   // 新文档代际不继承恢复提示或保存回执

        const ticket = ticketOf(doc.sessionId, doc.absPath, doc.gen);
        const alive = () => !doc.dead && st.doc === doc && ticket.generation === doc.gen;
        const cleanups = [];
        const saveStatus = createSaveStatusController(alive, (status) => {
          setUi((prev) => prev.saveStatus === status ? prev : { ...prev, saveStatus: status });
        });
        cleanups.push(() => saveStatus.dispose());

        function forgetOwnedPath(path) {
          const key = doc.sessionId + "\n" + path;
          if (openDocs.get(key)?.token === doc.token) openDocs.delete(key);
        }
        function refreshPath() {
          // A session cwd change never retargets an already owned document.
          if (!doc.opened && !doc.mirror && !doc.pendingApply) {
            const previousPath=doc.absPath;
            doc.absPath = absolutePath(parsed.path, currentCwd(doc.sessionId));
            if (previousPath !== doc.absPath) forgetOwnedPath(previousPath);
          }
          doc.displayPath = doc.displayPath || doc.absPath;
          openDocs.set(doc.sessionId + "\n" + doc.absPath, {
            sessionId: doc.sessionId,
            path: doc.absPath,
            basename: basenameOf(doc.absPath),
            token: doc.token,
            referencePath: () => doc.referencePath,
            locateGroup: async groupId => {
              if (!activeEditor() || doc.composing || doc.pendingApply || !doc.mirror?.continuous) return false;
              const seq = doc.editSeq, path = doc.absPath;
              const result = await api("documents.reviewGroups",{sessionId:doc.sessionId,path,groupIds:[groupId]});
              if (!activeEditor() || doc.absPath !== path || !panelSession(hostSidebarRight,doc.sessionId)) return false;
              const location = mp208PlanHistoricalLocate(result?.value,0);
              const inserted = result?.value?.groups?.[0]?.changes?.[0]?.insert;
              if (!result?.ok || !location.ok || seq !== doc.editSeq || doc.composing || doc.pendingApply ||
                  !doc.mirror?.continuous || !inserted || materialize(doc.mirror).slice(location.from,location.to) !== inserted) {
                showNotice("当前正文与这条回执不一致，已打开文件，未移动光标。");
                return true;
              }
              post("cmd",{kind:"reveal",from:location.from,to:location.to});
              showNotice("已定位到本次插入的第一处修改。");
              return true;
            },
            storageError: error => doc.storageError?.(error),
          });
        }
        refreshPath();
        /* 切走时的现场留存：本 guard 是唯一的"离开此文档"闸门。
         * ① 先捕获选区/光标（同源直读一次）并按文件写下现场；
         * ② 脏文档再走既有 journal checkpoint；
         * ③ checkpoint 不可用时，退一步用既有 recovery 槽做**带正文的**兜底留存，
         *    并把"保留到什么程度"记进 lastLeaveRetention，供切档后的可见回执如实说明；
         * ④ 都失败 ⇒ 返回 null 阻止切档，由 prepareWorkspaceLeave 给出文件名与下一步。
         *
         * 归属票据：只要正文真的留存成功，就把"这份草稿是我写的"按**该文件的路径**记进
         * leaveTickets（有界 Map）；切回某份文件时只查它自己那一条（见 leaveTicketForPath
         * + slotOwnsLeaveTicket），避免把同一路径下其它窗口的同版本草稿误认成续编内容，
         * 也不会因为 B 随后离开而覆盖掉 A 的票。 */
        /**
         * 捕获当前代的选区/光标并按文件写下现场。
         * 只在**用户主动离开**（切档闸门 / 关闭）调用；清理阶段 iframe 已摘除时
         * captureSelectionFromWindow 返回 null ⇒ 不写，绝不会用原点覆盖已有记录。
         */
        function captureDocScene() {
          if (!doc.opened || doc.dead || doc.untitled || !doc.absPath) return null;
          var frame = frameRef.current;
          // iframe 已不在文档里（卸载中/已切到别的文档）⇒ 读不到真实选区，放弃本次捕获，
          // 避免把"读不到"误当成"光标在开头"而覆盖已保存的位置。
          if (!frame || !frame.isConnected) return null;
          var captured = captureSelectionFromWindow(currentFrameWin());
          if (!captured) return null;
          var pathKey = workspaceKey(doc.absPath);
          var record = {
            v: 1,
            pathKey: pathKey,
            path: doc.absPath,
            pageId: pageInstanceId,
            docToken: doc.token,
            baseVersion: typeof doc.lastVersion === "string" ? doc.lastVersion : null,
            textLength: captured.textLength,
            anchor: captured.anchor,
            head: captured.head,
            at: Date.now(),
          };
          if (!writeSelectionRecord(record)) return null;
          return record;
        }
        /** 带正文的兜底保留（复用既有 recovery 槽，不新增第二套格式）。 */
        async function retainDirtyFallback(text) {
          try {
            const seq = doc.editSeq;
            writeRecovery(text, doc.composing || !!doc.pendingApply);
            const slot = readRecoverySlot(null, doc.absPath);
            if (!slot || slot.path !== doc.absPath || slot.text !== text || doc.editSeq !== seq) return 0;
            return slot.ts || Date.now();
          } catch (e) { return 0; }
        }
        // keepMounted 的原生标签在切换工作台文档时不会卸载，留存与关闭由标签自己处理。
        if (!props.nativeSidebar) editorLeaveGuards.set(doc.token, async () => {
          if (!alive()) return ()=>true;
          if (doc.saving || doc.composing || doc.pendingApply || doc.applyUnknown) return null;
          /* 无论脏净都先捕获一次现场（clean 也可能只是"移动了光标"——那正是要保住的场景）。
             重复写的抑制交给 writeSelectionRecord 的短路，不在这里提前放弃捕获。 */
          var scene = null;
          try { scene = captureDocScene(); } catch (e0) { scene = null; }
          if (!doc.dirty) {
            lastLeaveRetention = { path: doc.absPath, kind: "clean", scene: !!scene };
            return ()=>alive() && !doc.dirty && !doc.saving && !doc.composing && !doc.pendingApply && !doc.applyUnknown;
          }
          const seq=doc.editSeq, pulled=await pullText();
          if (pulled.stale || !alive() || doc.editSeq!==seq || doc.composing) return null;
          const receipt=await checkpointRecovery(pulled.text,pulled.session,true);
          if (receipt?.ok!==true || receipt?.durable!==true) {
            // journal 不可用：用既有 recovery 槽兜底。成功才放行，并如实标注"草稿级"保留。
            const retainedAt = await retainDirtyFallback(pulled.text);
            if (!retainedAt || !alive() || doc.editSeq !== seq) return null;
            lastLeaveRetention = { path: doc.absPath, kind: "slot", at: retainedAt, scene: !!scene };
            // 槽位兜底没有可核验的引擎会话：票据只带 docToken + 留存时间戳。
            rememberLeaveTicket({ pathKey: workspaceKey(doc.absPath), docToken: doc.token,
              pageId: pageInstanceId, baseVersion: typeof doc.lastVersion === "string" ? doc.lastVersion : null,
              session: null, at: retainedAt, kind: "slot" });
            return ()=>alive() && doc.editSeq===seq && !doc.saving && !doc.composing && !doc.pendingApply && !doc.applyUnknown;
          }
          lastLeaveRetention = { path: doc.absPath, kind: "journal", scene: !!scene };
          rememberLeaveTicket({ pathKey: workspaceKey(doc.absPath), docToken: doc.token,
            pageId: pageInstanceId, baseVersion: typeof doc.lastVersion === "string" ? doc.lastVersion : null,
            session: pulled.session || null, at: Date.now(), kind: "journal" });
          return ()=>alive() && doc.editSeq===seq && !doc.saving && !doc.composing && !doc.pendingApply && !doc.applyUnknown;
        });
        cleanups.push(()=>editorLeaveGuards.delete(doc.token));

        function currentFrameWin() {
          // 只在"还是当前代且未死"时回落到 ref：清理阶段 frameRef 可能已指向新文档的 iframe，
          // 拿它发 requestText 会把旧文档的全文当成新文档的回执（跨文档污染）。
          if (st.doc !== doc || doc.dead) return null;
          try { return frameRef.current ? frameRef.current.contentWindow : null; } catch (e) { return null; }
        }

        function activeEditor() {
          const frame = frameRef.current;
          return alive() && doc.opened && visibleRef.current && frame?.isConnected
            && !frame.closest('[inert],[hidden]') && frame.getClientRects().length > 0;
        }

        const noticeTimers = new Map();
        const noticeTexts = new Map();
        let noticeSeq = 0;
        function notify(message, options) {
          if (!alive()) return;
          const text = String(message == null ? "" : message);
          if (!text) return;
          const opts = options || {};
          const actions = Array.isArray(opts.actions) ? opts.actions.slice() : [];
          const archive = /^已归档旧草稿副本[：:](.+)$/.exec(text);
          if (archive && !actions.length) {
            const archivePath = archive[1].trim();
            actions.push({
              label: "复制路径", icon: "⧉", title: "复制归档路径",
              run: () => {
                const clipboard = clipboardOf();
                if (!clipboard || typeof clipboard.writeText !== "function") { notify("剪贴板不可用，请手动选择复制路径"); return; }
                clipboard.writeText(archivePath).then(
                  () => notify("已复制归档路径"),
                  (error) => notify("复制失败：" + String(error && error.message || error)),
                );
              },
            });
          }
          const id = ++noticeSeq;
          const noticePath = typeof opts.path === "string" ? opts.path : "";
          const key = text + (noticePath ? "\0" + noticePath : "");
          const item = { id, text, kind: opts.kind || (archive ? "archive" : "info"), ts: Date.now(), actions, ...(noticePath ? { path: noticePath } : {}) };
          const ttl = Number.isFinite(opts.ttlMs) ? Math.max(1500, opts.ttlMs) : (archive ? 10000 : 6000);
          const existingId = noticeTexts.get(key);
          if (existingId) {
            if (opts.update && actions.length) {
              setUi((prev) => ({
                ...prev,
                notices: (Array.isArray(prev.notices) ? prev.notices : []).map((entry) => entry.id === existingId ? { ...entry, actions } : entry),
              }));
            }
            return;
          }
          if (noticeTexts.size >= 5) {
            const oldest = noticeTexts.entries().next().value;
            if (oldest) {
              const [oldestKey, oldestId] = oldest;
              const oldTimer = noticeTimers.get(oldestId);
              if (oldTimer) { try { clearTimeout(oldTimer); } catch (e) { /* 忽略 */ } }
              noticeTimers.delete(oldestId);
              noticeTexts.delete(oldestKey);
            }
          }
          noticeTexts.set(key, id);
          setUi((prev) => {
            const list = Array.isArray(prev.notices) ? prev.notices : [];
            return { ...prev, notices: [...list.slice(-4), item] };
          });
          const timer = setTimeout(() => {
            noticeTimers.delete(id);
            noticeTexts.delete(key);
            setUi((prev) => {
              const list = Array.isArray(prev.notices) ? prev.notices : [];
              if (!list.some((entry) => entry.id === id)) return prev;
              const next = list.filter((entry) => entry.id !== id);
              return { ...prev, notices: next, ...(next.length === 0 && !(prev.recovered && prev.recovered.length) ? { railOpen: false } : {}) };
            });
          }, ttl);
          noticeTimers.set(id, timer);
        }
        cleanups.push(() => {
          for (const timer of noticeTimers.values()) { try { clearTimeout(timer); } catch (e) { /* 忽略 */ } }
          noticeTimers.clear();
          noticeTexts.clear();
        });
        function clearRailNotices() {
          for (const timer of noticeTimers.values()) { try { clearTimeout(timer); } catch (e) { /* 忽略 */ } }
          noticeTimers.clear();
          noticeTexts.clear();
          setUi((prev) => ({ ...prev, notices: [], railOpen: false }));
        }

        const IFRAME_TOAST_SELECTOR = ".mp-toast,#dsh-md-toast,.mp-tools__toast";
        const IFRAME_TOAST_DUPLICATES = new Set(["已提交请求", "已交给对话框"]);
        function installIframeToastBridge(win) {
          if (!win || !win.document) return;
          const iframeDoc = win.document;
          if (!iframeDoc.body) return;
          try { doc.toastObserver?.disconnect(); } catch (e) { /* 忽略 */ }
          try { doc.toastStyle?.remove(); } catch (e) { /* 忽略 */ }
          const Observer = win.MutationObserver || (typeof MutationObserver !== "undefined" ? MutationObserver : null);
          if (!Observer) return;
          const watchSet = new WeakSet();
          const read = (el) => {
            if (!el || el.nodeType !== 1 || !iframeDoc.contains(el)) return;
            const text = String(el.textContent || "").trim();
            if (!text) return;
            // Inline fallback in case the injected stylesheet is blocked.
            try { el.style.display = "none"; } catch (e) { /* 忽略 */ }
            const link = el.querySelector ? el.querySelector(".mp-toast-link") : null;
            if (!link && IFRAME_TOAST_DUPLICATES.has(text)) return;
            const actions = link ? [{
              label: link.textContent || "打开", icon: "↗", title: link.textContent || "打开",
              run: () => { try { link.click(); } catch (e) { /* 忽略 */ } },
            }] : [];
            notify(text, { actions, ttlMs: link ? 6000 : 4000, update: !!link });
          };
          const watch = (el) => {
            if (!el || el.nodeType !== 1 || !el.matches || !el.matches(IFRAME_TOAST_SELECTOR) || watchSet.has(el)) return;
            watchSet.add(el);
            read(el);
            try {
              observer.observe(el, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["style", "data-on", "class"] });
            } catch (e) { /* 忽略 */ }
          };
          let observer;
          observer = new Observer((mutations) => {
            for (const mutation of mutations) {
              const target = mutation.target.nodeType === 1 ? mutation.target : mutation.target.parentElement;
              const ownToast = target && target.closest ? target.closest(IFRAME_TOAST_SELECTOR) : null;
              if (mutation.type === "childList") {
                for (const node of mutation.addedNodes) {
                  if (!node || node.nodeType !== 1) continue;
                  if (node.matches && node.matches(IFRAME_TOAST_SELECTOR)) watch(node);
                  try { for (const child of node.querySelectorAll ? node.querySelectorAll(IFRAME_TOAST_SELECTOR) : []) watch(child); } catch (e) { /* 忽略 */ }
                }
              }
              if (ownToast) read(ownToast);
            }
          });
          // Whole-body observer is direct childList only; once a toast appears it
          // gets its own fine-grained watcher, so CM6 typing does not traverse.
          observer.observe(iframeDoc.body, { childList: true });
          for (const el of iframeDoc.querySelectorAll(IFRAME_TOAST_SELECTOR)) watch(el);
          let style = null;
          try {
            style = iframeDoc.createElement("style");
            style.setAttribute("data-mp-rail-toast-bridge", "1");
            style.textContent = IFRAME_TOAST_SELECTOR.split(",").map((sel) => sel + "{display:none!important}").join("");
            (iframeDoc.head || iframeDoc.documentElement).appendChild(style);
          } catch (error) { style = null; }
          doc.toastObserver = observer;
          doc.toastStyle = style;
        }
        st.installToastBridge = installIframeToastBridge;
        try {
          const loadedWin = frameRef.current && frameRef.current.contentWindow;
          if (loadedWin) installIframeToastBridge(loadedWin);
        } catch (e) { /* frame 尚未就绪 */ }
        cleanups.push(() => {
          try { doc.toastObserver?.disconnect(); } catch (e) { /* 忽略 */ }
          doc.toastObserver = null;
          try { doc.toastStyle?.remove(); } catch (e) { /* 忽略 */ }
          doc.toastStyle = null;
          st.installToastBridge = null;
        });

        function post(type, content) {
          // B1b: parent-side toasts live in the rail now; never fall back to the
          // iframe's bottom toast (engine-internal toasts are a separate path).
          if (type === "toast") { notify(content); return true; }
          const win = doc.win || currentFrameWin();
          if (!win) return false;
          try {
            win.postMessage({ __dshmd: true, dir: "down", type: type, content: content }, "*");
            return true;
          } catch (e) {
            return false;
          }
        }

        /** iframe 上行转发用的**父层真值**：子层声明的一律不采信。
         *  sessionId 取"当前工作台对话"，文档身份取这一代 doc 的 token/代次/路径。 */
        function hostInvokeBinding() {
          return {
            tabId: String((tab && (tab.occurrenceId || tab.id)) || ""),
            docToken: String(doc.token || ""),
            generation: doc.gen,
            path: String(doc.absPath || ""),
            sessionId: String(currentConversationSessionId() || workspaceContext().sessionId || ""),
            alive: alive,
          };
        }

        function draftStore() { return recoveryStore; }
        doc.storageError = error => showNotice("恢复记录尚未持久化：" + String(error.message || error.code));
        function inspectStoreResult(result) { if(result?.ok===false)showNotice('恢复记录尚未持久化：'+String(result.error||result.code||'storage unavailable')); return result; }
        function wireSession() { return doc.mirror ? {...doc.mirror.session} : null; }
        /* ── live 会话（引擎 facade mpEngine.liveDocument 承担 OT；父窗口只做中继）── */
        function startLive(ticket, text) {
          if (!alive() || doc.live || doc.liveUnsupported) return;
          // A new join may carry a fresh recovery batch left by a previous
          // room. The old "shown once per tab" flag must not suppress it after
          // reopen/reload.
          doc.liveRecoveredShownFor = null;
          if (doc.liveRecoveredItems) {
            doc.liveRecoveredItems = null;
            setUiIfChangedWithRecovered(null);
          }
          // 房间票：client/epoch(UUID 字符串)/version(整数)；text 允许空串（空文件）。
          if (!ticket || typeof ticket.client !== "string" || !ticket.client
            || typeof ticket.epoch !== "string" || !ticket.epoch
            || !Number.isSafeInteger(ticket.version) || typeof text !== "string") return;
          doc.live = { client: ticket.client, epoch: ticket.epoch, version: ticket.version,
            diskHash: ticket.diskHash, savedVersion: Number.isSafeInteger(ticket.savedVersion) ? ticket.savedVersion : ticket.version };
          if (typeof ticket.resolvedDisk === "string" && ticket.resolvedDisk) doc.resolvedDisk = ticket.resolvedDisk;
          post("live-bind", { protocol: 2, docToken: doc.token, text: text, live: ticket });
          // recovered：join 票带回的草稿副本（内核恢复记录）。只在本 tab 内展示一次：
          // 路径可复制、原件未被覆盖；不读文件、不进 SSE、不影响其它文档。
          const recovered = liveRecoveredItems(ticket);
          if (recovered.length && !doc.liveRecoveredShownFor) {
            doc.liveRecoveredShownFor = ticket.client;
            doc.liveRecoveredItems = recovered;
            setUiIfChangedWithRecovered(recovered);
          }
        }
        /* ── 阅读位置（插件优先租约在宿主业务层；这里只做当前文档代的票据映射）──
         * 打开/重载完成（apply-result.applied）后取一次位置；之后引擎只在真实用户滚动时
         * 上行锚点，保存合并进行；关 tab 前 flush + release，插件关闭后桌面才可接管。 */
        /**
         * 光标/选区复位：正文刚应用成功时调用一次。
         * 与滚动完全解耦 —— 滚动由 startReadingPosition() 的按文件租约负责，
         * 这里 dispatch 一律 scrollIntoView:false，绝不抢走已保存的阅读位置。
         */
        function placeSceneSelectionOnOpen() {
          if (!alive() || doc.untitled || !doc.absPath || doc.dead) return false;
          const record = readSelectionRecord(workspaceKey(doc.absPath));
          return placeSceneSelection(record, doc.editSeq);
        }
        /** 版本校验在父层做；长度校验必须对**当前 view**做，不能拿记录里的长度自比。 */
        function placeSceneSelection(record, expectedEditSeq) {
          if (!alive() || !record) return false;
          if (Number.isSafeInteger(expectedEditSeq) && doc.editSeq !== expectedEditSeq) return false;
          const base = typeof doc.lastVersion === 'string' && doc.lastVersion ? doc.lastVersion : null;
          if (record.baseVersion !== base) return false;
          return applySelectionToWindow(currentFrameWin(), record);
        }
        function newReadingSessionId(token) {
          const suffix = (typeof crypto !== 'undefined' && crypto.randomUUID)
            ? crypto.randomUUID()
            : (Date.now().toString(36) + ':' + Math.random().toString(36).slice(2, 12));
          return String(token) + ':rp:' + suffix;
        }
        function onReadingPosition(content) {
          if (!alive() || !content || content.protocol !== 2 || content.docToken !== doc.token) return;
          const reading = doc.reading;
          const keeper = reading && reading.keeper;
          if (!keeper || !content.anchor) return;
          const sessionId = keeper.currentSessionId();
          if (content.sessionId && sessionId && content.sessionId !== sessionId) return;
          keeper.notePosition({ anchor: content.anchor, seq: content.seq, at: content.at,
            reason: content.reason || 'scroll' });
        }
        function startReadingPosition() {
          const reading = doc.reading;
          if (!reading || reading.started || !doc.absPath || doc.untitled) return;
          reading.started = true;
          const keeper = createReadingLeaseKeeper({
            api: (op, payload) => api('reading', { op, ...payload }),
            makeSessionId: () => newReadingSessionId(doc.token),
            alive,
            generation: () => doc.gen,
            path: () => doc.absPath,
            isUntitled: () => doc.untitled,
            onLease: sessionId => {
              if (alive() && !reading.stopped)
                post('reading-arm', { protocol: 2, docToken: doc.token, sessionId });
            },
            onLeaseLost: () => {
              if (alive() && !reading.stopped)
                post('reading-arm', { protocol: 2, docToken: doc.token, sessionId: null });
            },
            onRestore: anchor => {
              if (alive() && !reading.stopped)
                post('reading-anchor', { protocol: 2, docToken: doc.token, sessionId: keeper.currentSessionId(), anchor });
            },
            onArm: () => {
              if (alive() && !reading.stopped)
                post('reading-arm', { protocol: 2, docToken: doc.token, sessionId: keeper.currentSessionId() });
            },
          });
          reading.keeper = keeper;
          keeper.start();
        }
        function captureReadingNow() {
          const reading = doc.reading;
          const keeper = reading && reading.keeper;
          if (!keeper) return;
          const captured = captureReadingFromWindow(currentFrameWin() || doc.win);
          if (captured) keeper.capturePosition(captured);
        }
        function stopReadingPosition(flush) {
          const reading = doc.reading;
          const keeper = reading && reading.keeper;
          if (!keeper || reading.stopped) return;
          // The iframe is same-origin (sandbox includes allow-same-origin) and
          // its engine is still readable in the pre-unmount cleanup.  Capture
          // the current scroll before releasing: otherwise the first wheel can
          // be closed inside one rAF, before the 320/900ms trailing publish.
          if (flush) captureReadingNow();
          reading.stopped = true;
          const sessionId = keeper.currentSessionId();
          const settled = keeper.stop(flush);
          // Release only after every queued save has settled.  Late save/touch
          // are also rejected by the host, so this is durability + defense.
          chainReadingClose(settled, () => (sessionId ? api('reading', { op: 'release', sessionId }) : null));
        }
        async function joinLiveIfNeeded() {
          if (!alive() || doc.live || doc.liveUnsupported || doc.untitled || !doc.absPath) return false;
          if (doc.dirty || doc.conflict || doc.saving || doc.pendingApply || doc.applyUnknown) return false;
          doc.needLiveJoin = false;
          return loadFromDisk({ silent: true, reason: "untitled-live-join" });
        }

        function stopLive(backstopLeave) {          const session = doc.live;
          doc.live = null;
          doc.liveStaleBlocked = false;   // 会话离场：STALE 预算随会话作废
          doc.liveStaleRounds = 0;
          doc.liveFlushWaiters.forEach(function (waiter) { waiter.resolve({ ok: false, code: "MP_LIVE_GONE", error: "live 会话已结束" }); });
          doc.liveFlushWaiters.clear();
          if (!session) return;
          post("live-unbind", { protocol: 2, docToken: doc.token });   // facade unbind → leave 上行
          if (backstopLeave) api("live", { client: session.client, action: "leave" }).catch(function () { /* 已关或已过期 */ });
        }
        function flushLive() {
          if (!doc.live) return Promise.resolve({ ok: false, code: "MP_LIVE_GONE", error: "live 会话已结束" });
          const id = ++doc.liveFlushSeq;
          return new Promise(function (resolve) {
            const waiter = { resolve: function (value) { clearTimeout(timer); resolve(value); } };
            const timer = setTimeout(function () {
              doc.liveFlushWaiters.delete(id);
              resolve({ ok: false, code: "MP_LIVE_TIMEOUT", error: "同步确认超时" });
            }, LIVE_FLUSH_TIMEOUT_MS);
            doc.liveFlushWaiters.set(id, waiter);
            if (!post("live-flush", { protocol: 2, docToken: doc.token, id: id })) {
              doc.liveFlushWaiters.delete(id); clearTimeout(timer);
              resolve({ ok: false, code: "MP_LIVE_GONE", error: "编辑面不可达" });
            }
          });
        }
        async function relayLiveExchange(content) {
          const client = content && content.client;
          const reply = function (response) {
            post("live-exchange-result", { protocol: 2, docToken: doc.token, id: content && content.id, response: response });
          };
          if (!alive() && !(doc.closeUntil >= Date.now())) { reply({ ok: false, error: "编辑面已关闭", code: "MP_LIVE_GONE" }); return; }
          try {
            const ticket = doc.live;
            const request = content && content.request;
            const response = await api("live", { client: client, action: "exchange", request: request });
            const updates = response && response.value && Array.isArray(response.value.updates) ? response.value.updates : [];
            const value = response && response.value && typeof response.value === "object" ? response.value : null;
            const requestEpoch = request && request.epoch;
            const currentLease = ticket === doc.live;
            // 反向队列只认宿主租约；CM6 的 session.epoch/sourceRevision 是独立时钟，绝不参与。
            const sameLease = !!ticket && currentLease && typeof client === "string" && client !== "" && ticket.client === client
              && typeof requestEpoch === "string" && requestEpoch !== ""
              && requestEpoch === ticket.epoch
              && !!value && value.epoch === requestEpoch;
            for (const update of updates) {
              if (!update || typeof update.groupId !== "string" || !update.groupId) continue;
              if (!currentLease) continue;
              if (update.client === "editor-approved" || /^mp-ok-[a-f\d]{26}$/i.test(update.client)) continue;
              if (Array.isArray(update.undoOf)) {
                if (!sameLease) continue;
                const version = Number(update.version);
                if (!Number.isSafeInteger(version)) continue;
                if (!Array.isArray(ticket.pendingReviewUndos)) ticket.pendingReviewUndos = [];
                if (ticket.pendingReviewUndos.some((item) => item && item.version === version)) continue;
                ticket.pendingReviewUndos.push({ version: version, groupId: update.groupId, undoOf: update.undoOf.slice() });
                continue;
              }
              if (!Array.isArray(doc.remoteGroups)) doc.remoteGroups = [];
              doc.remoteGroups.push({ version: Number(update.version), groupId: update.groupId });
            }
            reply(response);
          } catch (error) {
            reply({ ok: false, error: String(error && error.message || error), code: "MP_LIVE_TRANSPORT" });
          }
        }
        function handleLiveError(code, message) {
          const action = liveErrorAction(code);
          const friendly = String(message || code || "共享编辑会话异常");
          if (action === "unsupported") {
            doc.liveUnsupported = true;
            const session = doc.live;
            doc.live = null;
            if (session) api("live", { client: session.client, action: "leave" }).catch(function () { /* 已过期 */ });
            showNotice("当前引擎暂不支持跨窗口实时同步，已切换为单窗口安全模式");
            // 单窗口回落：重新以非 live 口径读盘（干净时），避免把共享房间的未存草稿
            // 留在编辑面里被当成磁盘基线；用户已输入（脏）时由 loadFromDisk 自身守卫保留。
            if (doc.opened && !doc.dirty && !doc.conflict) void loadFromDisk({ silent: true, reason: "live-unsupported" });
            if (doc.dirty) scheduleDraftMirror();
            return;
          }
          if (action === "conflict") {
            // Unbind before dropping the parent ticket: otherwise the bridge's
            // per-docToken idempotence would keep the old engine member and a
            // later join would bind a different client than the parent holds.
            if (doc.live) stopLive(true);
            doc.live = null;
            doc.conflict = true;
            showPhase("conflict", (code === "MP_LIVE_STALE" ? "共享文档版本已变化，未覆盖；" : "共享编辑会话已结束，") + "当前内容已保留：" + friendly);
            return;
          }
          showNotice("共享编辑同步提示：" + friendly);
        }

        function checkpointRecovery(text,session,dirty) {
          const store=draftStore();
          if(!store)return Promise.resolve({ok:false,durable:false,code:'RECOVERY_UNAVAILABLE'});
          try { return Promise.resolve(store.checkpoint({path:doc.absPath,docToken:doc.token,session,text,baseVersion:doc.lastVersion,dirty:!!dirty,composing:doc.composing})).then(inspectStoreResult).catch(error=>{showNotice('恢复记录尚未持久化：'+String(error));return{ok:false,durable:false};}); }
          catch(error){showNotice('恢复记录尚未持久化：'+String(error));return Promise.resolve({ok:false,durable:false});}
        }
        function persistCurrentRecovery() {
          const store=draftStore();
          if(store){try{return inspectStoreResult(store.flush({path:doc.absPath,docToken:doc.token}));}catch(error){showNotice('恢复记录写入失败：'+String(error));}}
          if(doc.mirror?.continuous){writeRecovery(materialize(doc.mirror),doc.composing || !!doc.pendingApply);}
          return {durable:false,retained:true};
        }
        function requestSnapshot(reason) {
          const id=doc.token+':pull:'+ (++doc.wireSeq);
          return new Promise(resolve=>{
            const pending={id,docToken:doc.token,reason,expected:wireSession(),resolve,timer:null};
            doc.pulls.set(id,pending);
            pending.timer=setTimeout(()=>{
              doc.pulls.delete(id);resolve({text:doc.text,stale:true});
              if(reason==='apply' && doc.pendingApply){doc.applyUnknown=true;doc.pendingApply.resolve?.(false);doc.pendingApply.resolve=null;if(alive())showError('编辑器应用状态尚未确认；当前稿件已保留，保存暂停');}
            },PULL_TIMEOUT_MS);
            if(!post('requestText',{protocol:2,docToken:doc.token,id,expectedSession:pending.expected})){clearTimeout(pending.timer);doc.pulls.delete(id);resolve({text:doc.text,stale:true});}
          });
        }
        function applyToFrame(candidate) {
          if(doc.pendingApply || doc.applyUnknown || doc.composing || doc.saving || !alive())return Promise.resolve(false);
          if(candidate.path!==doc.absPath || candidate.baseVersion!==doc.lastVersion || candidate.editSeq!==doc.editSeq || candidate.loadSeq!==doc.loadSeq)return Promise.resolve(false);
          if(!candidate.firstOpen && !doc.mirror?.continuous)return Promise.resolve(false);
          return new Promise(resolve=>{
            const applyId=doc.token+':apply:'+(++doc.wireSeq);
            const wire={protocol:2,docToken:doc.token,applyId,serial:doc.wireSeq,expected:wireSession(),content:candidate.value.text,kind:candidate.kind,rootPath:directoryOf(doc.absPath)};
            const pending={...candidate,docToken:doc.token,applyId,expected:wire.expected,wire,resolve,edits:[],timer:null};
            doc.pendingApply=pending;
            pending.timer=setTimeout(()=>{if(doc.pendingApply!==pending)return;doc.applyUnknown=true;void requestSnapshot('apply');},PULL_TIMEOUT_MS);
            if(candidate.firstOpen)post('theme',{dark:isDarkTheme()});
            if(!post(candidate.firstOpen?'open':'setValue',wire)){clearTimeout(pending.timer);doc.pendingApply=null;resolve(false);}
          });
        }
        function commitApplied(pending,reply,snapshot) {
          const value=pending.value,restore=pending.kind==='restore';
          doc.opened=true;doc.text=value.text;doc.textFresh=true;doc.lastVersion=value.version;
          doc.missing=false;doc.missingPending=false;doc.readonly=false;
          if (typeof value.diskRevisionSha === "string" && /^[0-9a-f]{64}$/i.test(value.diskRevisionSha))
            doc.baseSha256 = value.diskRevisionSha.toLowerCase();
          // Claim only residual mirror rows that predate this generation (see
          // ensureDraftMirrorHandle): a row written after open belongs to another window.
          doc.openStamp = Date.now();
          doc.draftMirrorProbe = probeDraftMirror();
          doc.lastSavedText=value.text;
          doc.displayPath=value.displayPath||doc.absPath;doc.size=value.size;
          if (!restore) doc.referencePath = value.referencePath || null;
          doc.mirror=mirrorOf(value.text,reply.session,doc.token);doc.composing=false;
          // 共享房间的未存草稿不是磁盘状态：open 带回的正文若与磁盘种子不同（value.live.dirty），
          // 必须如实标记脏 —— baseVersion/lastVersion 仍指向磁盘版本，绝不能把共享正文
          // 当成"已在盘上"的基线；后续落盘只能走 live 票（房间校验）路径。
          doc.dirty=restore||doc.untitled||(pending.firstOpen&&value.live&&liveTicketDirty(value.live));
          // 只读差异入口的资格：本次 mount 恢复过草稿，或首开就是共享房间的未存草稿。
          doc.draftRecovered = !!(restore || (pending.firstOpen && value.live && liveTicketDirty(value.live)));
          if(pending.firstOpen && !doc.untitled) startReadingPosition();
          if (pending.firstOpen || restore) restorePersistedReview();
          if(pending.firstOpen && !doc.untitled) recordRecentDoc({path:doc.absPath,scope:"absolute"},doc.sessionId,doc.workspace);
          doc.conflict=false;doc.externalStale=false;doc.staleNotified=false;
          if(restore)doc.editSeq++;
          // live 会话：open 回执带票且引擎 facade 可用时绑定。不能只在 firstOpen
          // 绑定：重载/冲突解决后第一次保存都需要重新接上同一房间。
          doc.resolvedDisk = typeof value.live?.resolvedDisk === 'string' && value.live.resolvedDisk ? value.live.resolvedDisk : null;
          if(value.live && !doc.live && !doc.liveUnsupported) startLive(value.live, value.text);
          const recoveryReceipt=checkpointRecovery(value.text,reply.session,restore);
          if(snapshot && snapshot.session.epoch===reply.session.epoch && snapshot.session.sourceRevision>=reply.session.sourceRevision){
            const changed=snapshot.session.sourceRevision>reply.session.sourceRevision;
            doc.mirror=mirrorOf(snapshot.text,snapshot.session,doc.token);doc.text=snapshot.text;doc.composing=!!snapshot.composing;
            if(changed){doc.dirty=true;doc.editSeq++;checkpointRecovery(snapshot.text,snapshot.session,true);}
          }
          for(const delta of pending.edits){
            if(delta.after.epoch===doc.mirror.session.epoch && delta.after.sourceRevision<=doc.mirror.session.sourceRevision)continue;
            acceptDelta(delta);
          }
          if(pending.composition && sameSession(pending.composition.session,wireSession()))doc.composing=!!pending.composition.composing;
          if(restore){
            const consumed=pending.recoverySlot,pathAtApply=doc.absPath,tokenAtApply=doc.token;
            // Editor ACK proves application, not durability. The old recovery
            // remains the only durable copy until the new checkpoint commits.
            void recoveryReceipt.then(receipt=>{
              if(receipt?.ok!==true || receipt.durable!==true || doc.token!==tokenAtApply || doc.absPath!==pathAtApply)return;
              clearRecoverySlot(null,pathAtApply);
              if(consumed?.docToken && consumed.docToken!==tokenAtApply){try{Promise.resolve(draftStore()?.clear?.(pathAtApply,consumed.docToken,consumed.session)).then(inspectStoreResult).catch(error=>showNotice('恢复记录清理失败：'+String(error)));}catch(e){}}
            });
            doc.recovery=null;doc.recoveryBackupFailed=false;
            /* 用户点了「恢复」并已应用草稿：此时正文=草稿，光标必须回到**这份文件**记录的位置。
               下面那条 clean 分支要求 !doc.dirty，这里永远不满足；自动续编分支又要求本页票据，
               刷新后的新页面没有。所以恢复成功后单独补一次 selection 复位：
               placeSceneSelection 自己核对 baseVersion 与 textLength，不一致就放弃（绝不按错位置），
               且只写 selection、不采纳任何草稿、不碰正文。用户随后的真实输入优先（下面再断言 editSeq）。 */
            const atRestore=doc.editSeq;
            Promise.resolve().then(()=>{
              if(alive() && doc.editSeq===atRestore && !doc.pendingApply) placeSceneSelectionOnOpen();
            });
          }else if(pending.opts.discard){clearRecoverySlot(null,doc.absPath);doc.recovery=null;clearPersistedReview();}
          if(doc.dead){persistCurrentRecovery();return;}
          if (doc.review) {
            showReview();
          } else {
            showPhase(doc.dirty?'dirty':'ready',restore?'已恢复未保存内容（未写盘，按 Ctrl+S 保存）':pending.firstOpen?'':'已同步磁盘更新');
          }
          /* 首开自动排保存的条件必须排除「正文本身就是回来接续的未存草稿」：
             restore=true（用户点过恢复）本来就排除；但 browser 刷新 / 共享房间重开走的是
             firstOpen + value.live.dirty，此时 doc.dirty 也为 true 而 restore 为 false，
             旧条件会把"磁盘正文 + 草稿"在 1500ms 后自动写回磁盘（A 被改写、B 不变的真凶）。
             这类内容的落盘只能由用户在 live 房间里的显式保存驱动：用户一有真实输入，
             onDirty/acceptDelta 各自会重新 scheduleSave，语义不变。 */
          if(doc.dirty && !doc.composing && !restore && !doc.draftRecovered)scheduleSave(SAVE_DEBOUNCE_MS);
          /* 干净首开（无待采纳草稿）时的光标复位：此时正文已定、排队增量已消费，
             只写 selection、不请求滚动；脏草稿的复位在下面的分支里另行处理。 */
          if (pending.firstOpen && !pending.edits.length && !restore) {
            const atOpen = doc.editSeq;
            Promise.resolve().then(() => { if (alive() && doc.editSeq === atOpen && !doc.dirty) placeSceneSelectionOnOpen(); });
          }
          /* 首开正文**就是未存草稿**（本页刷新前的共享/已恢复草稿）时，上面那条 clean 分支不跑：
             它要求 !doc.dirty。此时正文是"磁盘+草稿"，但选区记录是同一个 pathKey + 同一个
             baseVersion 写的，placeSceneSelection 自身会核对 baseVersion 与 textLength ⇒ 若草稿
             让长度变了就会拒绝，绝不会把光标按到错位置。这里只补一次 selection 复位，
             **不采纳任何来源的草稿、不碰正文**。 */
          if (pending.firstOpen && !restore && !pending.edits.length && doc.draftRecovered) {
            const atRecovered = doc.editSeq;
            Promise.resolve().then(() => {
              if (alive() && doc.editSeq === atRecovered && !doc.pendingApply) placeSceneSelectionOnOpen();
            });
          }
          if(pending.firstOpen){
            const atEdit=doc.editSeq;
            /* 两件事分开判定：
               ① 光标/选区复位：只要"正文版本 + 长度"可验证一致即可（含崩溃后新页面）；
               ② 脏草稿自动采纳：**不以光标记录为前置条件**。光标记录可能在
                  "光标就在开头且此前无记录"或"同路径同版同位置重复进入"时不存在，
                  但草稿本身完全有效；此时靠票据（路径 + 本页 pageId + 同基准版本）
                  + 草稿槽自身的 docToken 归属来判定，仍只采纳本页亲手留存的那一份。
                  外部/其它页面的草稿：票据 pageId 不同或 docToken 不匹配 ⇒ 一律横幅。 */
            const sceneBase = typeof doc.lastVersion === 'string' ? doc.lastVersion : null;
            const scenePathKey = doc.untitled || !doc.absPath ? "" : workspaceKey(doc.absPath);
            const record = scenePathKey ? readSelectionRecord(scenePathKey) : null;
            /* 按**这份文件自己的**路径取票（不是全局变量）：A 与 B 各自留票互不覆盖，
               查不到就是没有，绝不回退到别的文件的票。 */
            const ticket = scenePathKey ? leaveTicketForPath(scenePathKey) : null;
            /* 时间戳不参与方向比较：captureDocScene 先于 rememberLeaveTicket 执行。 */
            const ticketForThisDoc = !!ticket && ticket.pageId === pageInstanceId
              && ticket.baseVersion === sceneBase;
            /* 有记录时必须与本票同 token 且是本页写的；没有记录时交给票 + slot 自身判归属。 */
            const sceneCompatible = !record
              || (ownedSelectionRecord(record) && record.baseVersion === sceneBase
                  && (!ticket || record.docToken === ticket.docToken));
            const mayAdoptScene = ticketForThisDoc && sceneCompatible && !!doc.lastVersion;
            Promise.resolve(draftStore()?.readLatest?.(doc.absPath)).then(async saved=>{
              const slot=saved??readRecoverySlot(null,doc.absPath);
              if(!alive() || doc.flushed) return;
              if(doc.editSeq!==atEdit || doc.dirty) { finishPendingSlotCheck(); return; }
              if(!slot || typeof slot.text!=='string') { finishCleanReviewProbe(); return; }
              if(slot.text===doc.text){
                // The draft carries no pending work: it already matches the disk text.
                finishCleanReviewProbe();
                try {
                  if(typeof slot.docToken==='string' && slot.docToken) inspectStoreResult(await draftStore()?.clear?.(doc.absPath,slot.docToken,slot.session));
                  await settleLegacySlot(slot.text);
                } catch(error) { /* best effort */ }
                return;
              }
              // A recovery slot is only safe on the disk version it was based on.
              // If the file was saved afterwards (this is the 2026-11-08 loss), applying
              // the slot would overwrite newer content: archive it instead.
              if(!sameRecoveryBase(slot,doc.lastVersion)){
                const archived=await archiveDraftSlot(slot,'stale-draft');
                if(archived){
                  if (!alive() || doc.flushed) return;
                  finishPendingSlotCheck();
                  if (doc.editSeq !== atEdit) return;
                  doc.staleDraftPending=null;
                  if(alive() && doc.phase==='recovery')showPhase(doc.dirty?'dirty':'ready','');
                  return;
                }
                if(!alive())return;
                doc.staleDraftPending=slot;
                showError('旧草稿归档失败；草稿仍保留，未改动当前文件。可重试归档。');
                return;
              }
              if (mayAdoptScene && slotOwnsLeaveTicket(slot, ticket)) {
                // 只有"同一页面亲手切走"才自动续编：正文用 journal，位置随后复位。
                const seqAtResume = doc.editSeq;
                const applied = await applyToFrame({kind:'restore',value:{text:slot.text,version:doc.lastVersion,displayPath:doc.displayPath,size:slot.text.length},firstOpen:false,opts:{},path:doc.absPath,baseVersion:doc.lastVersion,loadSeq:doc.loadSeq,editSeq:doc.editSeq,recoverySlot:slot});
                if (applied) {
                  if (alive()) showPhase(doc.dirty ? 'dirty' : 'ready', '已续编上次未保存的内容（未写盘，按 Ctrl+S 保存）');
                  if (alive()) placeSceneSelection(record, doc.editSeq);
                  return;
                }
                if (!alive() || doc.flushed || doc.editSeq !== seqAtResume) return;
                // 自动续编没成功 ⇒ 回到原来的"横幅 + 用户点恢复"，绝不静默丢内容。
              }
              doc.recovery=slot;doc.phase='recovery';setUiIfChanged({phase:'recovery',detail:'检测到上次关闭时未保存的内容',notice:'',recovery:slot});
            }).catch(error=>{
              if (!alive() || doc.flushed) return;
              finishPendingSlotCheck();
              showNotice('读取恢复记录失败：'+String(error));
            });
          }
        }
        function onApplyResult(reply,snapshot) {
          const pending=doc.pendingApply;
          if(!pending || reply?.protocol!==2 || reply.docToken!==doc.token || reply.applyId!==pending.applyId || doc.absPath!==pending.path || doc.lastVersion!==pending.baseVersion)return;
          if(reply.applied && !validSession(reply.session))return;
          clearTimeout(pending.timer);doc.pendingApply=null;doc.applyUnknown=false;
          if(reply.applied){commitApplied(pending,reply,snapshot);pending.resolve?.(true);}
          else{
            for(const delta of pending.edits)acceptDelta(delta);
            if(pending.composition && sameSession(pending.composition.session,wireSession()))doc.composing=!!pending.composition.composing;
            if(alive())showNotice(reply.reason==='composing'?'请先完成输入，再重试同步':'编辑器未应用磁盘内容，当前编辑已保留：'+String(reply.reason||'rejected'));
            pending.resolve?.(false);
          }
        }
        function takeRemoteGroup(delta) {
          if (!Array.isArray(doc.remoteGroups) || doc.remoteGroups.length === 0) return null;
          const revision = delta && delta.after ? delta.after.sourceRevision : null;
          if (Object.hasOwn(delta, "remoteGroupId")) {
            const index = doc.remoteGroups.findIndex(item => item.groupId === delta.remoteGroupId);
            if (index < 0) return null;
            return doc.remoteGroups.splice(index,1)[0].groupId;
          }
          let index = Number.isSafeInteger(revision) ? doc.remoteGroups.findIndex((item) => item.version === revision) : -1;
          if (index < 0) index = 0;
          const entry = doc.remoteGroups.splice(index, 1)[0];
          if (doc.remoteGroups.length === 0) doc.remoteGroups = null;
          return entry && entry.groupId ? entry.groupId : null;
        }
        function acceptDelta(delta) {
          if(delta?.protocol!==2 || delta.docToken!==doc.token || !doc.mirror)return false;
          if(delta.after?.epoch===doc.mirror.session.epoch && delta.after.sourceRevision<=doc.mirror.session.sourceRevision)return true;
          const remoteGroupId = takeRemoteGroup(delta);
          const applied=applyMirrorDelta(doc.mirror,delta);
          if(!applied.ok){doc.mirror.continuous=false;doc.dirty=true;saveStatus.update(true);if(!doc.gapDeltas.some(x=>sameSession(x.after,delta.after)))doc.gapDeltas.push(delta);if(!doc.pulls.size)void requestSnapshot('gap');return false;}
          doc.mirror=applied.mirror;doc.textFresh=false;doc.dirty=true;doc.editSeq++;doc.composing=!!delta.composing;
          doc.recoveryBackupFailed=false;
          if (doc.recovery) finishPendingSlotCheck();
          if (doc.liveUnsupported) scheduleDraftMirror();
          try{const result=inspectStoreResult(draftStore()?.append?.({...delta,path:doc.absPath,baseVersion:doc.lastVersion}));result?.durable?.then?.(inspectStoreResult).catch?.(error=>showNotice('恢复记录尚未持久化：'+String(error)));}catch(error){showNotice('恢复记录尚未持久化：'+String(error));}
          if(doc.dead){persistCurrentRecovery();return true;}
          showPhase('dirty',doc.composing?'输入中…':'编辑中…');
          const ignoredRemoteGroup = !!remoteGroupId && remoteGroupId === doc.ignoreRemoteGroupId;
          if (remoteGroupId && remoteGroupId !== doc.ignoreRemoteGroupId && !doc.pendingReview?.record.groups.includes(remoteGroupId)) {
            doc.review = mergeReviewGroup(doc.review, remoteGroupId, Array.isArray(delta.changes) ? delta.changes.length : 1);
            persistReviewState();
            doc.reviewDiff = null;
            doc.reviewDiffMeta = null;
            setUi((prev) => ({ ...prev, reviewDiff: null }));
            showReview();
          } else if (remoteGroupId && remoteGroupId === doc.ignoreRemoteGroupId) {
            doc.ignoreRemoteGroupId = null;
          } else if (doc.review) {
            showReview();
          }
          if(doc.saveTimer){clearTimeout(doc.saveTimer);doc.saveTimer=null;}
          const reviewUndoPending = !!(doc.live && Array.isArray(doc.live.pendingReviewUndos) && doc.live.pendingReviewUndos.length);
          if(!doc.composing && !doc.review && !ignoredRemoteGroup && !reviewUndoPending)scheduleSave(SAVE_DEBOUNCE_MS);
          return true;
        }
        function onDelta(delta) {
          if(delta?.protocol!==2 || delta.docToken!==doc.token)return;
          if(doc.pendingApply){
            const pending=doc.pendingApply,applied=delta.lastApply;
            if(applied?.applyId===pending.applyId && validSession(applied.session) && validSession(delta.before) && validSession(delta.after) &&
                delta.before.epoch===applied.session.epoch && delta.after.epoch===applied.session.epoch &&
                delta.before.sourceRevision>=applied.session.sourceRevision && delta.after.sourceRevision===delta.before.sourceRevision+1 &&
                (pending.firstOpen || (pending.expected?.epoch===applied.session.epoch && applied.session.sourceRevision>=pending.expected.sourceRevision))){
              onApplyResult({protocol:2,docToken:doc.token,applyId:pending.applyId,applied:true,session:applied.session});
              if(!doc.pendingApply){acceptDelta(delta);return;}
            }
            doc.pendingApply.edits.push(delta);return;
          }
          acceptDelta(delta);
        }
        function onComposition(content) {
          if(content?.protocol!==2 || content.docToken!==doc.token)return;
          if(doc.pendingApply){doc.pendingApply.composition=content;return;}
          if(!sameSession(content.session,wireSession()))return;
          doc.composing=!!content.composing;
          if(doc.dead){persistCurrentRecovery();return;}
          if(!doc.composing && doc.dirty && !doc.pendingApply){if(doc.manualPending){doc.manualPending=false;void runSave({manual:true});}else scheduleSave(SAVE_DEBOUNCE_MS);}
          if(doc.liveUnsupported && !doc.composing) scheduleDraftMirror();
        }
        function onSnapshot(reply) {
          const pending=reply && doc.pulls.get(reply.id);
          if(!pending || reply.protocol!==2 || reply.docToken!==doc.token || !validSession(reply.session) || typeof reply.text!=='string')return;
          if(doc.pendingApply){
            const applying=doc.pendingApply,last=reply.lastApply;
            if(last?.applyId===applying.applyId && validSession(last.session) && reply.session.epoch===last.session.epoch && reply.session.sourceRevision>=last.session.sourceRevision){
              onApplyResult({protocol:2,docToken:doc.token,applyId:applying.applyId,applied:true,session:last.session},reply);
            }else if(sameSession(reply.session,applying.expected) && last?.applyId!==applying.applyId){
              onApplyResult({protocol:2,docToken:doc.token,applyId:applying.applyId,applied:false,reason:'not-applied',session:reply.session});
            }else{return;}
          }else{
            if(!doc.mirror || reply.session.epoch!==doc.mirror.session.epoch || reply.session.sourceRevision<doc.mirror.session.sourceRevision)return;
            const advanced=reply.session.sourceRevision>doc.mirror.session.sourceRevision;
            doc.mirror=mirrorOf(reply.text,reply.session,doc.token);doc.text=reply.text;doc.textFresh=true;doc.composing=!!reply.composing;
            if(advanced){doc.dirty=true;doc.editSeq++;saveStatus.update(true);}
            if(doc.dirty)checkpointRecovery(reply.text,reply.session,true);
            const queued=doc.gapDeltas;doc.gapDeltas=[];
            for(const delta of queued)acceptDelta(delta);
          }
          clearTimeout(pending.timer);doc.pulls.delete(reply.id);
          pending.resolve({text:doc.mirror?.continuous?materialize(doc.mirror):reply.text,stale:!!doc.pendingApply||doc.composing||!doc.mirror?.continuous,session:wireSession()});
          if(!doc.mirror?.continuous && !doc.pulls.size)void requestSnapshot('gap');
          if(doc.dead)persistCurrentRecovery();
        }


        function showPhase(phase, detail) {
          // missing 是删/改名后的显性 latch：输入、apply、live 刷新只能把文档标脏，
          // 不能把横幅顶掉而留下一个静默停写的 dirty 状态。
          if (doc.missing && phase !== "missing" && phase !== "error") return;
          if (!doc.missing && doc.readonly && phase !== "readonly" && phase !== "missing" && phase !== "error") return;
          if (doc.pendingReview && (phase === "ready" || phase === "dirty")) {
            phase = "review-check";
            detail = doc.pendingReview.detail;
          }
          saveStatus.update(doc.dirty);
          doc.phase = phase;
          doc.detail = detail || "";
          if (phase !== "ready" && phase !== "dirty") doc.notice = "";
          setUiIfChanged({ phase: phase, detail: detail || "", notice: doc.notice });
        }
        function showError(message) {
          showPhase("error", message);
        }
        function showReview(detail) {
          const count = doc.review.count;
          const groups = doc.review.groups.length;
          showPhase("review", detail || (count + " 处" + (groups > 1 ? "（共 " + groups + " 组）" : "") + " · Ctrl+S 保存当前正文"));
        }
        function showNotice(message) {
          if (!alive()) return;
          // B1b: non-status feedback is a rail notice; it must never replace
          // or extend the top save acknowledgement.
          post("toast", message);
        }

        function reviewStorage() {
          try { return typeof window !== "undefined" ? window.localStorage : null; } catch (e) { return null; }
        }
        function persistedReviewHint(path) {
          const storage = reviewStorage();
          if (!storage || !path) return null;
          try {
            const raw = storage.getItem(reviewStoreKey(path));
            if (typeof raw !== "string" || !raw) return null;
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== "object") return null;
            return normalizeReviewRecord(raw, path, typeof parsed.baseVersion === "string" ? parsed.baseVersion : "");
          } catch { return null; }
        }
        function clearPersistedReview(expected = doc.pendingReview?.raw ?? doc.reviewRecord) {
          doc.pendingReview = null;
          doc.reviewRecord = null;
          const storage = reviewStorage();
          if (!storage || !doc.absPath || typeof expected !== "string") return;
          const key = reviewStoreKey(doc.absPath);
          try { if (storage.getItem(key) === expected) storage.removeItem(key); } catch (e) { /* 无存储 */ }
        }
        function reviewStillOwned() {
          if (!doc.reviewRecord) return true;
          try { if (reviewStorage()?.getItem(reviewStoreKey(doc.absPath)) === doc.reviewRecord) return true; }
          catch { /* Re-open to verify the current owner. */ }
          showNotice("待审阅修改已更新，请重新打开文档核对");
          return false;
        }
        function reviewRecordOwned(expected) {
          const storage = reviewStorage();
          if (!storage || !doc.absPath) return true;
          try {
            const current = storage.getItem(reviewStoreKey(doc.absPath));
            return current === expected || (current == null && expected == null);
          } catch (e) {
            return false;
          }
        }
        function clearOwnedReview(expected) {
          const storage = reviewStorage();
          if (storage && doc.absPath && typeof expected === "string") {
            const key = reviewStoreKey(doc.absPath);
            try { if (storage.getItem(key) === expected) storage.removeItem(key); } catch (e) { /* 无存储 */ }
          }
          if (doc.reviewRecord === expected) doc.reviewRecord = null;
          if (doc.pendingReview && doc.pendingReview.raw === expected) doc.pendingReview = null;
        }
        function finalizeUndoGroups(undoOf, inverseGroupId) {
          const remove = new Set();
          for (const id of Array.isArray(undoOf) ? undoOf : []) if (typeof id === "string" && id) remove.add(id);
          if (typeof inverseGroupId === "string" && inverseGroupId) remove.add(inverseGroupId);
          if (remove.size === 0) return false;
          const review = doc.review;
          const groups = review && Array.isArray(review.groups) ? review.groups : [];
          const kept = groups.filter((id) => !remove.has(id));
          if (review && kept.length === groups.length) return true;
          if (review && kept.length > 0) {
            const previous = Number.isFinite(Number(review.count)) ? Number(review.count) : groups.length;
            const previousRecord = doc.reviewRecord;
            doc.review = { groups: kept, count: Math.max(kept.length, previous - (groups.length - kept.length)) };
            if (doc.pendingReview && doc.pendingReview.raw === previousRecord) doc.pendingReview = null;
            if (reviewRecordOwned(previousRecord)) persistReviewState(true);
            doc.reviewDiff = null;
            doc.reviewDiffMeta = null;
            setUi((prev) => ({ ...prev, reviewDiff: null }));
            showReview();
            return true;
          }
          doc.review = null;
          clearOwnedReview(doc.reviewRecord);
          doc.reviewDiff = null;
          doc.reviewDiffMeta = null;
          stopSaveTimer();
          setUi((prev) => ({ ...prev, reviewDiff: null, railOpen: false }));
          return true;
        }
        function persistReviewState(keepPendingReview = false) {
          if (!keepPendingReview) doc.pendingReview = null;
          const storage = reviewStorage();
          if (!storage || !doc.absPath) return;
          try {
            if (!doc.review || !Array.isArray(doc.review.groups) || doc.review.groups.length === 0) {
              clearPersistedReview();
              return;
            }
            if (typeof doc.lastVersion !== "string" || !doc.lastVersion) return;
            const raw = JSON.stringify({
              v: doc.review.savedForLater ? 3 : 2,
              pathKey: reviewPathKey(doc.absPath),
              baseVersion: doc.lastVersion,
              groups: doc.review.groups.slice(0, 20),
              count: Math.max(doc.review.groups.length, Number(doc.review.count) || doc.review.groups.length),
              at: Date.now(),
            });
            storage.setItem(reviewStoreKey(doc.absPath), raw);
            doc.reviewRecord = raw;
          } catch (e) { /* 无存储/配额满：review 仍在内存中 */ }
        }
        function showStoredReview(record) {
          doc.review = { groups: record.groups.slice(), count: record.count, savedForLater: record.v === 3 };
          showReview();
        }
        function finishCleanReviewProbe() {
          if (finishPendingSlotCheck()) return;
          if (!doc.review && !doc.pendingReview) restorePersistedReview(true);
        }
        function finishPendingSlotCheck() {
          const pending = doc.pendingReview;
          if (!pending?.waitingForSlot) return false;
          pending.waitingForSlot = false;
          void checkLegacyReview(pending);
          return true;
        }
        async function checkLegacyReview(pending) {
          if (!pending || pending !== doc.pendingReview || pending.waitingForSlot || pending.busy || !alive() || doc.flushed) return;
          pending.busy = true;
          pending.retryable = false;
          const editSeq = doc.editSeq, loadSeq = doc.loadSeq;
          let result;
          try { result = await api("documents.reviewGroups", {path: pending.path, groupIds: pending.record.groups}); }
          catch { /* An unavailable journal can be retried without writing the draft. */ }
          pending.busy = false;
          if (!alive() || doc.flushed || pending !== doc.pendingReview || doc.review) return;
          const {record, storage, key, raw} = pending;
          if (doc.absPath !== pending.path || doc.lastVersion !== record.baseVersion) {
            doc.pendingReview = null;
            if (doc.phase === "review-check") showPhase(doc.dirty ? "dirty" : "ready", "");
            return;
          }
          let current;
          try { current = storage.getItem(key); } catch { result = null; }
          if (current !== undefined && current !== raw) {
            doc.pendingReview = null;
            if (doc.phase === "review-check") showPhase(doc.dirty ? "dirty" : "ready", "");
            restorePersistedReview(!doc.dirty);
            return;
          }
          if (doc.editSeq !== editSeq || doc.loadSeq !== loadSeq) {
            setTimeout(() => checkLegacyReview(pending), 0);
            return;
          }
          const verdict = legacyReviewVerdict(record, result);
          if (verdict === "retry") {
            pending.retryable = true;
            pending.detail = "待审阅修改尚未核实，草稿已保留";
            showPhase("review-check", pending.detail);
            return;
          }
          doc.pendingReview = null;
          if (verdict === "verified") {
            showStoredReview(record);
            persistReviewState();
          } else {
            clearPersistedReview(raw);
            if (doc.phase === "review-check") showPhase(doc.dirty ? "dirty" : "ready", "");
            showNotice("旧审阅与当前文档不匹配，已保留当前正文");
          }
        }
        function restorePersistedReview(allowClean) {
          const storage = reviewStorage();
          if (!storage || !doc.absPath) return false;
          const key = reviewStoreKey(doc.absPath);
          let raw;
          try { raw = storage.getItem(key); } catch { return false; }
          const record = normalizeReviewRecord(raw, doc.absPath, doc.lastVersion);
          if (!record) {
            // Another window can already have persisted a review for a newer disk version.
            // A mismatch proves only that this editor cannot adopt it.
            doc.pendingReview = null;
            return false;
          }
          // A clean open may still be followed by the async recovery-slot probe.
          // Keep the record until that probe proves there is no unsaved content;
          // otherwise the recovery banner and the review would lose each other.
          const pending = {record, raw, key, storage, path: doc.absPath,
            waitingForSlot: !doc.dirty && !allowClean, detail: "正在核对旧版待审阅修改"};
          doc.pendingReview = pending;
          stopSaveTimer();
          showPhase("review-check", pending.detail);
          // Finish the current open/restore, including any queued renderer deltas, first.
          Promise.resolve().then(() => checkLegacyReview(pending));
          return true;
        }

        function writeRecovery(text, stale) {
          const slot = {
            text: typeof text === "string" ? text : doc.text,
            baseVersion: typeof doc.lastVersion === "string" ? doc.lastVersion : null,
            ts: Date.now(),
            path: doc.absPath,
            ...(stale ? { stale: true } : {}),
          };
          const ok = writeRecoverySlot(null, slot);
          if (!ok && typeof text === "string" && text.length > MAX_TEXT_CHARS) {
            showNotice("文档过大，关闭前恢复槽未写入；请先保存");
          }
        }

        function flushClose() {
          if (doc.flushed) return;
          doc.flushed = true; doc.closeUntil = Date.now() + FLUSH_WAIT_MS + 80;
          if (!doc.dirty) void clearDraftMirror("close");
          if (!doc.opened || !doc.absPath) return;
          // 关闭不是切档（不经过工作台闸门）：在这里补一次光标现场（clean 也可能只移动了光标）。
          // 同一位置重复写由 writeSelectionRecord 的短路挡掉。
          try { captureDocScene(); } catch (e0) { /* 尽力而为，不阻塞关闭 */ }
          if (!doc.dirty) return;
          persistCurrentRecovery();
          // The reliable copy on a dirty close is the journal above. This is the
          // best-effort last mirror write for readers; it never promotes text to disk.
          flushDraftMirrorOnClose();
          // The parent mirror survives iframe removal. Unknown/composing text
          // is recovery only; closing never promotes it to a disk write.
          if (!doc.mirror?.continuous) void requestSnapshot('close');
        }

        function pullText() {
          if (doc.pendingApply || doc.applyUnknown || doc.composing) return Promise.resolve({text:doc.text,stale:true});
          // The engine buffer is authoritative. mpEngine.setValue / history
          // replacement deliberately does not publish a document-delta (the
          // engine suppresses it), so a continuous parent mirror can lag behind
          // the room. Save must ask the engine for the current text; the room's
          // live.save validates materialize(room)===text and would otherwise
          // reject the stale mirror forever as MP_LIVE_STALE.
          if (doc.live) return requestSnapshot('save');
          if (doc.mirror?.continuous) return Promise.resolve({text:materialize(doc.mirror),stale:false,session:{...doc.mirror.session}});
          return requestSnapshot('save');
        }

        function stopSaveTimer() {
          if (doc.saveTimer) { clearTimeout(doc.saveTimer); doc.saveTimer = null; }
        }

        function scheduleSave(delay) {
          if (doc.dead || doc.missing || doc.readonly) return;
          if (reviewSuppressesSave(doc)) return;   // AI review must reach a decision before the timer can write.
          if (doc.saveTimer) { clearTimeout(doc.saveTimer); doc.saveTimer = null; }
          doc.saveTimer = setTimeout(() => {
            doc.saveTimer = null;
            void runSave();
          }, typeof delay === "number" ? Math.max(0, delay) : SAVE_DEBOUNCE_MS);
        }

        async function saveUntitled() {
          if(!alive() || !doc.opened || doc.saving || doc.composing || doc.pendingApply || doc.applyUnknown)return;
          doc.saving=true;
          try {
            const seq=doc.editSeq, pulled=await pullText();
            if(pulled.stale || !alive())return;
            if(doc.firstSaveText===null) {
              const frozen={...doc.draft,firstSaveText:pulled.text};
              const entry={path:doc.absPath,address,workspace:doc.workspace,sessionId:doc.sessionId,draft:frozen};
              if(!pendingWorkspaceDraft({key:workspaceKey(doc.workspace)},entry))throw new Error("首次保存记录无法持久化，尚未创建文件");
              doc.draft=frozen;doc.firstSaveText=pulled.text;
              if(workbenchDoc?.address===address)workbenchDoc.draft=frozen;
            }
            const result=await api("docs/create",{dir:doc.draft.cwd,draftId:doc.draft.id,exactText:doc.firstSaveText});
            if(!alive())return;
            if(!result.ok){showError("保存失败："+(result.error?.message||"未知错误"));return;}
            if(!result.value?.version || (result.value.draftId && result.value.draftId!==doc.draft.id)) {
              showError("保存回执不完整，草稿已保留，请重试");return;
            }
            // The host resolves junctions/symlinks. Its request-path receipt preserves
            // the original ownership while the canonical path may differ.
            if(workspaceKey(result.value.requestedPath || result.value.path)!==workspaceKey(doc.absPath)){showError("保存路径不匹配，草稿已保留");return;}
            if(!pendingWorkspaceDraft({key:workspaceKey(doc.workspace)},null)) {
              showError("文件已创建，但本机草稿状态尚未确认；内容已保留，请再次保存。");return;
            }
            doc.lastVersion=result.value.version;doc.untitled=false;
            if (typeof result.value.diskRevisionSha === "string" && /^[0-9a-f]{64}$/i.test(result.value.diskRevisionSha))
              doc.baseSha256 = result.value.diskRevisionSha.toLowerCase();
            // Only the real safe-create receipt opts into a live rejoin. Test
            // doubles and older hosts omit `safe`; treating those as live would
            // start an async open against a fixture with no engine.
            if(result.value.safe===true && !doc.live && !doc.liveUnsupported) doc.needLiveJoin = true;
            const clean=seq===doc.editSeq && pulled.text===doc.firstSaveText;
            doc.dirty=!clean; doc.firstSaveText=null;
            if(workbenchDoc?.address===address)delete workbenchDoc.draft;
            recordRecentDoc({path:doc.absPath,scope:"absolute"},doc.sessionId,doc.workspace);
            if(clean) {
              try {inspectStoreResult(await draftStore()?.markSaved?.({path:doc.absPath,docToken:doc.token,session:pulled.session,baseVersion:doc.lastVersion}));}
              catch(e) {if(alive())showNotice("恢复记录更新失败："+String(e));}
              await settleLegacySlot(pulled.text);
            }
            if(!alive())return;
            saveStatus.update(doc.dirty,!doc.dirty);showPhase(doc.dirty?"dirty":"ready","");startSse();
            if(doc.dirty)doc.saveQueued=true;
          } catch(e) {if(alive())showError("保存未确认，草稿已保留，请重试："+String(e?.message||e));}
          finally {
            doc.saving=false;
            if(alive() && doc.needLiveJoin && !doc.dirty && !doc.untitled) await joinLiveIfNeeded().catch(() => {});
            if(alive() && !doc.untitled && (doc.saveQueued || doc.manualPending)) {
              doc.saveQueued=false; scheduleSave(0);
            }
          }
        }
        async function runSave(options) {
          const manual = !!(options && options.manual);
          if (doc.dead) return;
          const reviewAtStart = doc.review;
          const reviewBlocksWrite = () => doc.pendingReview || doc.review !== reviewAtStart || (!manual && doc.review);
          if (reviewBlocksWrite()) return;
          if (doc.missing) {
            stopSaveTimer();
            if (manual) post("toast", "磁盘上的文件已不存在；草稿未写盘，请先重试或复制内容");
            return;
          }
          if (doc.readonly) {
            stopSaveTimer();
            if (manual) post("toast", "文件只读或被占用；草稿未写盘，请用另存为副本");
            return;
          }
          if (doc.conflict) {
            stopSaveTimer();
            if (manual) post("toast", "请先解决冲突，再保存");
            return;
          }
          // 有界预算耗尽后不再自动发保存请求（防持续竞争下无界后台唤醒）；
          // 显式保存（Ctrl+S）重置预算，输入改动只保留草稿等显式动作。
          if (doc.untitled) { if(manual) await saveUntitled(); return; }
          if (doc.liveStaleBlocked && !manual) return;
          if (doc.pendingApply || doc.applyUnknown || doc.composing) { if (manual) { doc.manualPending = true; post("toast", "请先完成输入或等待编辑器同步"); } return; }
          const gate = saveGate({
            dirty: doc.dirty,
            saving: doc.saving,
            baseVersion: doc.lastVersion,
            opened: doc.opened,
            dead: doc.dead,
          });
          if (gate.action === "queue") {
            doc.saveQueued = true;
            if (manual) {
              doc.manualPending = true;
              post("toast", "正在保存，完成后会保存最新改动");
            }
            return;
          }
          if (gate.action === "block") {
            showError("保存被拒绝：缺少基准版本（请重新打开文档）");
            if (manual) post("toast", "保存被拒绝：缺少基准版本");
            return;
          }
          if (gate.action !== "save") {
            if (manual && gate.reason === "clean") saveStatus.update(false, true);
            else if (manual) post("toast", "文档尚未就绪，暂不能保存");
            return;
          }
          const manualThisRun = manual || doc.manualPending;
          doc.manualPending = false;
          if (manualThisRun) {
            // A manual save queued behind an in-flight auto-save must still
            // reset the STALE budget; otherwise the first stale reply is
            // treated as exhausted and the user sees "对端持续编辑中" again.
            doc.liveStaleRounds = 0;
            doc.liveStaleBlocked = false;
          }
          doc.saving = true;
          const saveSeq = doc.editSeq; // 保存飞行期间的新编辑靠它识别：宁可多存一轮，不许把脏标清掉
          if (doc.phase !== "dirty" && doc.phase !== "conflict") showPhase("saving", "保存中…");
          if (manualThisRun) showPhase("saving", "手动保存中…");
          try {
            for (let attempt = 1; ; attempt += 1) {
              if (doc.live) {
                const flushed = await flushLive();
                if (!alive()) return;
                if (!flushed.ok) {
                  if (["MP_LIVE_TIMEOUT", "MP_LIVE_GONE", "MP_LIVE_FLUSH", "MP_LIVE_COMPOSING", "MP_LIVE_SWITCH"].indexOf(flushed.code) !== -1) {
                    showError("保存暂停：编辑器未在 " + LIVE_FLUSH_TIMEOUT_MS + "ms 内确认同步（未写入磁盘，可继续编辑后重试）");
                    if (manualThisRun) post("toast", "保存暂停：编辑器未确认同步，未写入磁盘");
                  } else {
                    handleLiveError(flushed.code, flushed.error);
                  }
                  return;
                }
                if (!flushed.result) {
                  // API.md §1.3：未绑定时 flush resolve null（unbind/halt 后）——丢弃残票，
                  // 回落无票守卫保存（盘 CAS 仍在，绝不盲写）。
                  stopLive(true);
                } else {
                  doc.live.epoch = flushed.result.epoch;
                  doc.live.version = flushed.result.version;
                }
              }
              const pulled = await pullText();
              if (!alive() || reviewBlocksWrite()) return;
              if (pulled.stale) {
                showError("保存暂停：编辑器未在 " + PULL_TIMEOUT_MS + "ms 内返回全文（未写入磁盘，可继续编辑后重试）");
                if (manualThisRun) post("toast", "保存暂停：编辑器未返回全文，未写入磁盘");
                return;
              }
              const request = buildSaveRequest({ path: doc.absPath, text: pulled.text, baseVersion: doc.lastVersion,
                ...(doc.live ? { live: { client: doc.live.client, epoch: doc.live.epoch, version: doc.live.version } } : {}) });
              if (!request.ok) {
                showError("保存被拒绝：" + request.reason);
                if (manualThisRun) post("toast", "保存被拒绝：" + request.reason);
                return;
              }
              const result = await api("save", request.body);
              if (!alive()) return;
              if (result.ok === true) {
                doc.lastVersion = result.value.version;
                if (reviewAtStart && doc.review === reviewAtStart && reviewRecordOwned(doc.reviewRecord)) {
                  doc.review.savedForLater = true;
                  persistReviewState();
                }
                if (typeof result.value.diskRevisionSha === "string" && /^[0-9a-f]{64}$/i.test(result.value.diskRevisionSha))
                  doc.baseSha256 = result.value.diskRevisionSha.toLowerCase();
                doc.resolvedDisk = null;
                doc.savedAt = Date.now();
                doc.lastSavedText = pulled.text;
                if (doc.live) doc.live = applyLiveReceipt(doc.live, result.value);
                let recoveryClean = false;
                try {
                  const receipt = await draftStore()?.markSaved?.({path:doc.absPath,docToken:doc.token,session:pulled.session,baseVersion:doc.lastVersion});
                  inspectStoreResult(receipt);
                  recoveryClean = receipt?.ok === true;
                } catch (e) { showNotice("恢复记录更新失败：" + String(e)); }
                if (!recoveryClean) showNotice("文件已保存，但恢复记录未能更新；下次打开可能提示旧草稿副本");
                await settleLegacySlot(pulled.text);
                // Recompute after the durability awaits: edits that arrive while
                // markSaved/settleLegacy are pending must not be cleared using the
                // pre-await snapshot (adversarial review P0).
                const editedDuringSave = doc.editSeq !== saveSeq;
                if (!editedDuringSave) {
                  doc.text = pulled.text;
                  doc.textFresh = true;
                  doc.mirror = mirrorOf(pulled.text, pulled.session, doc.token);
                  doc.dirty = false;
                  void clearDraftMirror("save");
                } else {
                  doc.dirty = true;
                  doc.saveQueued = true;
                }
                doc.conflict = false;
                doc.externalStale = false;
                doc.staleNotified = false;
                doc.recoveryBackupFailed = false;
                doc.liveStaleRounds = 0;      // 保存成功 = 预算清零（下一轮竞争重新计数）
                doc.liveStaleBlocked = false;
                saveStatus.update(doc.dirty, !doc.dirty);
                if (doc.review) showReview();
                else showPhase(doc.dirty ? "dirty" : "ready", doc.dirty ? "编辑中…（上一轮已保存，继续保存新改动）" : "已保存");
                if (manualThisRun && doc.dirty) post("toast", doc.review ? "已保存；还有新改动可按 Ctrl+S 保存" : "已保存；还有新改动，继续保存中…");
                // 保存飞行期间可能被外部改过：落盘后 stat 对账（live 会话交给房间刷新，干净非 live 才静默重载）。
                try {
                  const stat = await api("stat", { path: doc.absPath });
                  if (alive() && stat.ok === true && stat.value && stat.value.version !== doc.lastVersion) {
                    if (doc.live) void refreshLiveRoom({ afterSave: true });
                    else {
                      let adopted = false;
                      try {
                        const opened = await api("open", { path: doc.absPath, live: false });
                        if (alive() && shouldAdoptSavedVersion(opened, pulled.text)) {
                          doc.lastVersion = String(opened.value.version);
                          if (typeof opened.value.diskRevisionSha === "string" && /^[0-9a-f]{64}$/i.test(opened.value.diskRevisionSha))
                            doc.baseSha256 = opened.value.diskRevisionSha.toLowerCase();
                          doc.externalStale = false;
                          doc.conflict = false;
                          adopted = true;
                        }
                      } catch (e) { /* 读取失败时仍走保守冲突路径 */ }
                      if (alive() && !adopted) {
                        if (doc.dirty || doc.conflict) { doc.externalStale = true; }
                        else await loadFromDisk({ silent: true, reason: "save-reconcile" });
                      }
                    }
                  }
                } catch (e) { /* 对账失败不阻塞保存结果 */ }
                return;
              }
              // live 房间在 flush 与落盘之间又动了（对端新编辑）：交给纯决策函数。
              // API.md §4 MP_LIVE_STALE：**不 halt**——快重试→有界退避→停止（保草稿等显式
              // Ctrl+S）；换代/歧义替换/外盘冲突码不走这里，仍由 liveErrorAction 明确停。
              if (doc.live && result.error && result.error.code === "MP_LIVE_STALE") {
                const decision = liveStaleAction({ attempt, rounds: doc.liveStaleRounds, blocked: doc.liveStaleBlocked });
                doc.liveStaleRounds = decision.rounds;
                if (decision.action === "retry-immediate") continue;
                post("live-refresh", { protocol: 2, docToken: doc.token });   // 促 facade 立即消费对端增量
                if (decision.action === "retry-delayed" && manual && reviewAtStart) {
                  showReview("正在等待其他窗口同步，随后保存当前正文");
                  await new Promise(resolve => setTimeout(resolve, decision.delayMs));
                  if (!alive() || reviewBlocksWrite() || doc.conflict || doc.missing || doc.readonly ||
                      doc.pendingApply || doc.applyUnknown || doc.composing || !doc.live) return;
                  continue;
                }
                if (decision.action === "retry-delayed") {
                  if (decision.rounds >= 2) showNotice("共享房间正在同步对端编辑，稍后自动重试（正文已保留）");
                  if (manualThisRun && decision.rounds >= 2) post("toast", "正在同步对端编辑，稍后自动重试保存");
                  scheduleSave(decision.delayMs);
                  return;
                }
                // stopped：有界预算耗尽，停止自动写请求（不无界后台唤醒），保草稿与 epoch，
                // 等用户显式动作（Ctrl+S → manualSave 重置预算）或输入触发新一轮。
                doc.liveStaleBlocked = true;
                if (doc.review) showReview("其他窗口仍在编辑，请稍后按 Ctrl+S 保存");
                showNotice("保存暂停：对端持续编辑中；正文已保留，按 Ctrl+S 手动保存或稍后继续编辑");
                if (manualThisRun) post("toast", "对端持续编辑中，请按 Ctrl+S 手动保存");
                return;
              }
              const recoveryNotice = saveRecoveryNotice(result.error);
              if (recoveryNotice) notify(recoveryNotice.text, { kind: "recovery", path: recoveryNotice.path, ttlMs: 15000 });
              const storageFailure = storageCorruptionFailure(result.error);
              if (storageFailure) {
                showError(storageFailure.text);
                if (manualThisRun) post("toast", storageFailure.text);
                return;
              }
              const saveKind = saveErrorKind(result.error);
              if (saveKind === "missing") {
                enterMissing();
                if (manualThisRun) post("toast", "磁盘上的文件已不存在；草稿未写盘，请先重试或复制内容");
                return;
              }
              if (saveKind === "readonly") {
                enterReadonly();
                if (manualThisRun) post("toast", "文件只读或被占用；草稿未写盘，请用另存为副本");
                return;
              }
              if (doc.live && result.error && liveErrorAction(result.error.code) === "conflict") {
                handleLiveError(result.error.code, result.error.message);
                return;
              }
              if (saveKind === "conflict") {
                doc.conflict = true;
                showPhase("conflict", "文件已在别处被修改（" + (result.error.message || "FS_STALE_VERSION") + "）；版本守卫拒绝覆盖");
                if (manualThisRun) post("toast", "文件已在别处被修改，未覆盖；请先重载磁盘版本");
                return;
              }
              const message = (result.error && result.error.code ? result.error.code : "error") + " — " + (result.error && result.error.message ? result.error.message : "");
              showError("保存失败：" + message);
              if (manualThisRun) post("toast", "保存失败：" + message);
              return;
            }
          } catch (error) {
            if (alive()) {
              const recoveryNotice = saveRecoveryNotice(error);
              if (recoveryNotice) notify(recoveryNotice.text, { kind: "recovery", path: recoveryNotice.path, ttlMs: 15000 });
              const storageFailure = storageCorruptionFailure(error);
              if (storageFailure) {
                showError(storageFailure.text);
                if (manualThisRun) post("toast", storageFailure.text);
                return;
              }
              const message = String(error && error.message ? error.message : error);
              const kind = saveErrorKind(error);
              if (kind === "missing") enterMissing();
              else if (kind === "readonly") enterReadonly();
              else showError("保存失败：" + message);
              if (manualThisRun) post("toast", kind === "missing" ? "磁盘上的文件已不存在；草稿未写盘" : kind === "readonly" ? "文件只读或被占用；草稿未写盘" : "保存失败：" + message);
            }
          } finally {
            doc.saving = false;
            if (doc.missingPending) { doc.missingPending = false; enterMissing(); }
            const reload=doc.reloadAfterSave;doc.reloadAfterSave=null;
            if(reload && alive()){if(doc.editSeq===reload.editSeq)void loadFromDisk(reload.opts);else doc.externalStale=true;}
            if(alive() && doc.needLiveJoin && !doc.dirty && !doc.conflict) await joinLiveIfNeeded().catch(() => {});
            if (doc.saveQueued && alive()) {
              doc.saveQueued = false;
              if (doc.manualPending) {
                doc.manualPending = false;
                void runSave({ manual: true });
              } else {
                scheduleSave(0);
              }
            }
          }
        }

        /**
         * 手动保存：iframe 内 Ctrl+S（引擎 keymap → bridge.mpHost.__save）与
         * 焦点在本 tab 壳上时的父窗口 Ctrl+S 都走这里。
         * 立即取消 1500ms 防抖并拉全文，但不绕过版本守卫；所有结果都给用户一条可见反馈。
         */
        function manualSave(content) {
          if (doc.dead) return;
          if (doc.reviewUndoBusy) {
            doc.saveAfterReviewUndo = true;
            showNotice("正在撤销，完成后将保存当前正文");
            return;
          }
          if (doc.pendingReview) {
            if (doc.dirty) finishPendingSlotCheck();
            void checkLegacyReview(doc.pendingReview);
            post("toast", "旧审阅尚待核对，当前内容保留在编辑器中");
            return;
          }
          if(doc.untitled){void runSave({manual:true});return;}
          if (doc.recovery && doc.phase === 'recovery') { post("toast", "存在未保存的恢复内容，请先点「恢复」或「丢弃」"); return; }
          doc.liveStaleBlocked = false;   // 显式保存 = 重置 STALE 退避预算（只此显式入口重置）
          doc.liveStaleRounds = 0;
          const gate = manualSaveGate({
            dirty: doc.dirty,
            saving: doc.saving,
            conflict: doc.conflict,
            baseVersion: doc.lastVersion,
            opened: doc.opened,
            dead: doc.dead,
          });
          if (gate.action === "skip") return;
          if (gate.action === "clean") { saveStatus.update(false, true); return; }
          if (gate.action === "block") {
            if (gate.reason === "conflict") {
              showPhase("conflict", "文件已在别处被修改；版本守卫拒绝覆盖");
              post("toast", "文件已在别处被修改，未覆盖；请先重载磁盘版本");
            } else {
              showError("保存被拒绝：缺少基准版本（请重新打开文档）");
              post("toast", "保存被拒绝：缺少基准版本");
            }
            return;
          }
          if (doc.saveTimer) { clearTimeout(doc.saveTimer); doc.saveTimer = null; }
          if (gate.action === "queue") {
            doc.saveQueued = true;
            doc.manualPending = true;
            post("toast", "正在保存，完成后会保存最新改动");
            return;
          }
          if (doc.readonly && !doc.missing) {
            void retryReadonly();
            return;
          }
          void runSave({ manual: true });
        }


        async function loadFromDisk(options) {
          const opts = options || {};
          if (doc.dead || doc.pendingApply || doc.applyUnknown) return false;
          if (doc.saving) {doc.reloadAfterSave={opts:{...opts},editSeq:doc.editSeq};return false;}
          refreshPath();
          const editSeqAtStart = doc.editSeq;
          const loadSeq = ++doc.loadSeq, pathAtStart = doc.absPath, versionAtStart = doc.lastVersion;
          const ownsLoad = () => alive() && doc.loadSeq === loadSeq && doc.absPath === pathAtStart && doc.lastVersion === versionAtStart;
          try {
            if (parsed.scope === "session" && (!localDirectory(pathAtStart) ||
                (!doc.opened && sessionInfo(doc.sessionId).remote))) {
              throw new Error("无法确认此文件的本地目录，请从宿主文件面板重新打开。");
            }
            // live:true 只在本机文件上会真正入房（宿主在 join 前核对原生文件与字节基线）；
            // 虚拟/会话投影文件拿不到 live 票，自动走原有单窗口守卫路径。
            let result;
            if (doc.untitled) {
              var recovery=await draftStore()?.readLatest?.(doc.absPath);
              result={ok:true,value:{text:typeof recovery?.text==="string" ? recovery.text : (doc.firstSaveText || ""),version:null,displayPath:doc.absPath,size:0}};
            } else result = await api("open", {path:pathAtStart, live:!doc.liveUnsupported, review:persistedReviewHint(pathAtStart)});
            if (!ownsLoad()) return false;
            if (doc.opened && (doc.editSeq !== editSeqAtStart || doc.composing || (!opts.discard && (doc.dirty || doc.conflict)))) { doc.externalStale = true; return false; }
            if (result.ok !== true) { if (!opts.silent) showError("打开失败：" + (result.error?.message || result.error?.code || "error")); return false; }
            const value=result.value,firstOpen=!doc.opened;
            return await applyToFrame({kind:firstOpen?'open':'reload',value,firstOpen,opts,path:pathAtStart,baseVersion:versionAtStart,loadSeq,editSeq:editSeqAtStart});
          } catch(error) {
            if (!ownsLoad() || doc.editSeq !== editSeqAtStart) return false;
            if (!opts.silent) showError("打开失败：" + String(error?.message || error));
            return false;
          }
        }

        function syncAppearance() {
          if (alive()) post("appearance", editorAppearance());
        }
        cleanups.push(watchSettingsChanges(syncAppearance));
        syncAppearance();

        function maybeBoot() {
          if (!alive() || !doc.bridgeUp || !doc.editorReady || doc.opened || doc.booting) return;
          doc.booting = true;
          post("theme", { dark: isDarkTheme() });
          void loadFromDisk({}).finally(() => { doc.booting = false; });
        }

        function draftMirrorEligible() {
          return !!(doc.liveUnsupported && doc.opened && !doc.untitled && doc.absPath && doc.baseSha256
            && doc.dirty && !doc.dead && !doc.saving && !doc.applyUnknown && !reviewSuppressesSave(doc));
        }
        function cancelDraftMirror() {
          if (doc.draftMirrorTimer) { clearTimeout(doc.draftMirrorTimer); doc.draftMirrorTimer = null; }
          doc.draftMirrorSeq += 1;
        }
        function armDraftMirror(delay) {
          if (doc.mirrorCleanup || doc.dead || doc.draftMirrorTimer) return;
          doc.draftMirrorTimer = setTimeout(() => {
            doc.draftMirrorTimer = null;
            void pushDraftMirror();
          }, Math.max(0, delay));
        }
        function scheduleDraftMirror() {
          if (doc.dead) return;
          if (!doc.liveUnsupported || !doc.opened || doc.untitled || !doc.absPath
            || !doc.baseSha256 || !doc.dirty) return;
          doc.draftMirrorPending = true;
          if (doc.mirrorCleanup) return;                    // cleanup re-arms after it finishes
          if (doc.draftMirrorFlight) return;                // single flight
          if (reviewSuppressesSave(doc)) return;
          if (!draftMirrorEligible()) {                     // saving / applyUnknown: bounded retry
            armDraftMirror(MIRROR_RETRY_MS);
            return;
          }
          // A new user edit renews the bounded retry budget; idle failures stop.
          doc.draftMirrorRetries = 0;
          // Every new dirty cycle starts with an immediate write: the last
          // cleanup cleared the row, so waiting would leave readers blind.
          if (!doc.draftMirrorLastAt) { void pushDraftMirror(); return; }
          const wait = MIRROR_MIN_INTERVAL_MS - (Date.now() - doc.draftMirrorLastAt);
          armDraftMirror(wait > 0 ? wait : MIRROR_TRAILING_MS);
        }
        async function pushDraftMirror() {
          if (doc.draftMirrorFlight || doc.mirrorCleanup || doc.dead || !doc.draftMirrorPending) return;
          if (!draftMirrorEligible() || doc.pendingApply || doc.composing) {
            // Composition end / apply receipt re-schedules; never send half-composed text.
            if (!doc.composing && doc.dirty) {
              doc.draftMirrorRetries = (doc.draftMirrorRetries || 0) + 1;
              if (doc.draftMirrorRetries <= 3) armDraftMirror(MIRROR_RETRY_MS);
            }
            return;
          }
          const seq = ++doc.draftMirrorSeq;
          const pathAtSend = doc.absPath, tokenAtSend = doc.token;
          doc.draftMirrorPending = false;
          doc.draftMirrorLastAt = Date.now() || 1;   // 0 is the "never sent" sentinel
          const flight = (async () => {
            let ack = null;
            try {
              let text;
              if (doc.mirror?.continuous) text = materialize(doc.mirror);
              else {
                const snap = await requestSnapshot("mirror");
                if (!snap || snap.stale || seq !== doc.draftMirrorSeq || doc.dead) {
                  // A stale snapshot must not drop the trailing edits.
                  if (!doc.mirrorCleanup && !doc.dead) doc.draftMirrorPending = true;
                  return;
                }
                text = snap.text;
              }
              const payload = {
                path: pathAtSend, text, baseVersion: doc.lastVersion, baseSha256: doc.baseSha256,
                docToken: tokenAtSend, session: doc.mirror?.session || null,
              };
              // A mirror request that never settles must not hold the single
              // flight forever. Abort the real fetch; the flight then settles
              // and the bounded retry path can send the latest text again.
              const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
              const abortTimer = controller
                ? setTimeout(() => { try { controller.abort(); } catch { /* already settled */ } }, MIRROR_PUSH_TIMEOUT_MS)
                : 0;
              let result;
              try {
                result = await api("documents.draftMirror", payload, controller ? { signal: controller.signal } : undefined);
              } finally {
                if (abortTimer) clearTimeout(abortTimer);
              }
              if (result.ok !== true) throw Error("mirror rejected");
              ack = { docToken: tokenAtSend, textSha256: result.value?.textSha256 || "" };
              if (doc.absPath === pathAtSend && doc.token === tokenAtSend) doc.draftMirrorAck = ack;
              if (seq === doc.draftMirrorSeq && !doc.dead && !doc.mirrorCleanup
                && doc.absPath === pathAtSend && doc.token === tokenAtSend) {
                doc.draftMirror = ack;
                doc.draftMirrorRetries = 0;
              }
            } catch (error) {
              // Keep the need: a later edit or a bounded retry must still mirror.
              if (!doc.mirrorCleanup && !doc.dead) {
                doc.draftMirrorPending = true;
                doc.draftMirrorRetries = (doc.draftMirrorRetries || 0) + 1;
              }
            } finally {
              doc.draftMirrorFlight = null;
              // A clear that could not wait for this flight self-deletes only the
              // exact value this flight wrote (token+sha in one host statement).
              if (doc.mirrorClearAfterFlight) {
                doc.mirrorClearAfterFlight = false;
                if (ack) {
                  try {
                    const removed = await deleteDraftMirrorRow(pathAtSend, ack);
                    if (removed && doc.draftMirror?.docToken === ack.docToken) doc.draftMirror = null;
                  } catch { /* the next explicit cleanup owns it */ }
                }
                // Edits made while the timed-out cleanup was still waiting must
                // reach the mirror once the flight has settled. The clear may have
                // reset the pacing already; make the tail write immediate.
                if (doc.draftMirrorPending && !doc.mirrorCleanup && doc.dirty && !doc.dead) {
                  doc.draftMirrorLastAt = 0;
                  scheduleDraftMirror();
                }
              } else if (doc.draftMirrorPending && !doc.mirrorCleanup && doc.dirty && !doc.dead) {
                const retries = doc.draftMirrorRetries || 0;
                const delay = retries > 0 ? ((retries <= 2) ? MIRROR_RETRY_MS : 0) : MIRROR_TRAILING_MS;
                if (delay > 0) armDraftMirror(delay);
              }
            }
          })();
          doc.draftMirrorFlight = flight;
          await flight;
        }
        async function ensureDraftMirrorHandle() {
          if (doc.draftMirror) return true;
          if (!doc.absPath || doc.dead) return false;
          try {
            const result = await api("documents.draftRead", { path: doc.absPath, docToken: doc.token });
            if (result.ok === true && result.value && typeof result.value.textSha256 === "string"
              && /^[0-9a-f]{64}$/i.test(result.value.textSha256)) {
              const updatedAt = Number(result.value.updatedAt);
              // A row written after this generation opened belongs to another
              // window; adopting it would later delete a row we do not own.
              if (doc.openStamp && Number.isFinite(updatedAt) && updatedAt > doc.openStamp) return false;
              doc.draftMirror = { docToken: result.value.docToken || doc.token, textSha256: result.value.textSha256 };
              return true;
            }
          } catch { /* old host or store unavailable */ }
          return false;
        }
        async function probeDraftMirror() {
          if (doc.untitled || !doc.absPath || doc.dead || doc.draftMirror) return;
          if (!await ensureDraftMirrorHandle()) return;
          // A mirror from an earlier unsupported/restarted session is not a
          // recovery banner yet, but its handle must be known so a later save,
          // close or reload can remove the row instead of blocking AI for 14 days.
          if (!doc.liveUnsupported && !doc.dirty) showNotice("发现上次未保存的草稿镜像；保存或关闭时会清理，不会覆盖当前磁盘正文。");
        }
        function draftClearPayload(pathAtClear, claimed) {
          if (!claimed || typeof claimed.docToken !== "string" || !claimed.docToken) return null;
          const textSha256 = typeof claimed.textSha256 === "string" && /^[0-9a-f]{64}$/i.test(claimed.textSha256)
            ? claimed.textSha256.toLowerCase() : null;
          return textSha256
            // One host statement matches source+kind+doc_token+text_sha. The old
            // sha-only / token-only contracts are untouched for old callers.
            ? { path: pathAtClear, docToken: claimed.docToken, exact: true, expectedTextSha256: textSha256 }
            : { path: pathAtClear, docToken: claimed.docToken };
        }
        async function deleteDraftMirrorRow(pathAtClear, claimed) {
          const payload = draftClearPayload(pathAtClear, claimed);
          if (!payload) return false;
          try {
            const result = await api("documents.draftClear", payload);
            return result.ok === true && result.value?.removed > 0;
          } catch { return false; }
        }
        async function clearDraftMirror(reason) {
          if (!doc.absPath) { cancelDraftMirror(); return; }
          if (!doc.liveUnsupported && !doc.draftMirror) { cancelDraftMirror(); return; }
          cancelDraftMirror();
          const pathAtClear = doc.absPath, tokenAtClear = doc.token;
          doc.mirrorCleanup = true;
          // Let an in-flight write land first. Only a timeout arms the flight's
          // own exact self-delete; a landed flight is covered by the ack below.
          const flight = doc.draftMirrorFlight;
          if (flight) {
            let timer = null;
            const timedOut = await Promise.race([
              flight.then(() => false, () => false),
              new Promise(resolve => { timer = setTimeout(() => resolve(true), MIRROR_CLEAR_WAIT_MS); }),
            ]);
            if (timer) clearTimeout(timer);
            if (timedOut) doc.mirrorClearAfterFlight = true;
          }
          try {
            if (doc.absPath !== pathAtClear || doc.token !== tokenAtClear) return;
            // Wait for the open-time residual probe, then use only a handle that
            // already belonged to this generation (never a fresh read here).
            if (doc.draftMirrorProbe) {
              let timer = null;
              await Promise.race([
                doc.draftMirrorProbe.then(() => true, () => true),
                new Promise(resolve => { timer = setTimeout(() => resolve(false), PULL_TIMEOUT_MS); }),
              ]);
              if (timer) clearTimeout(timer);
              if (doc.absPath !== pathAtClear || doc.token !== tokenAtClear) return;
            }
            const claimed = doc.draftMirrorAck && doc.draftMirrorAck.docToken === tokenAtClear
              ? doc.draftMirrorAck : doc.draftMirror;
            if (!claimed || typeof claimed.docToken !== "string" || !claimed.docToken) return;
            const removed = await deleteDraftMirrorRow(pathAtClear, claimed);
            if (removed && doc.draftMirror?.docToken === claimed.docToken) doc.draftMirror = null;
          } catch { /* keep the handle for a later retry */ }
          finally {
            if (doc.token === tokenAtClear) {
              doc.mirrorCleanup = false;
              doc.draftMirrorAck = null;
              doc.draftMirrorLastAt = 0;   // next dirty cycle's first key writes immediately
              doc.draftMirrorRetries = 0;
              if (doc.draftMirrorPending && doc.dirty && !reviewSuppressesSave(doc) && !doc.dead) {
                // The flight may still be settling; its finally re-schedules.
                if (draftMirrorEligible()) scheduleDraftMirror();
                else if (!doc.draftMirrorFlight) armDraftMirror(MIRROR_RETRY_MS);
              }
            }
          }
        }
        function flushDraftMirrorOnClose() {
          if (!doc.liveUnsupported || !doc.dirty || doc.untitled || !doc.absPath || !doc.baseSha256) return;
          doc.draftMirrorPending = true;
          doc.draftMirrorLastAt = 0;   // last chance: the iframe is about to be removed
          void pushDraftMirror();
        }

        function onDirty(content) {
          doc.dirty = true;
          doc.recoveryBackupFailed = false;
          saveStatus.update(true);
          doc.editSeq += 1;
          doc.textFresh = false;
          const len = content && typeof content === "object" && Number.isFinite(Number(content.len)) ? Number(content.len) : null;
          if (doc.phase !== "dirty" && doc.phase !== "conflict") {
            showPhase("dirty", len === null ? "编辑中…" : "编辑中…（" + len + " 字符）");
          } else if (doc.externalStale && !doc.staleNotified) {
            doc.staleNotified = true;
            showPhase("dirty", "编辑中…（磁盘已更新，保存时会冲突）");
          }
          scheduleSave(SAVE_DEBOUNCE_MS);
          scheduleDraftMirror();
        }

        /** 外部磁盘变更：live 房间先从磁盘采纳（干净时自动进正文；有草稿时报告冲突）。 */
        const LIVE_RETRY_CODES = { MP_FILE_CONFLICT: 1, MP_FILE_MISSING: 1, MP_FILE_BUSY: 1 };
        // A dirty live room may only be dirty because this editor has an AI edit
        // awaiting confirmation. An own-save watch echo or a visibility refresh
        // must not turn that into a conflict. Read the disk identity without side
        // effects; only a version/hash pair that proves the known disk baseline
        // may advance the baseline. Text equality is never such a proof.
        function liveRefreshSnapshot(checkSeq, allowSaving) {
          return {
            seq: checkSeq,
            allowSaving: allowSaving === true,
            token: doc.token,
            client: doc.live && doc.live.client,
            epoch: doc.live && doc.live.epoch,
            path: doc.absPath,
            lastVersion: doc.lastVersion,
            baseSha256: doc.baseSha256,
          };
        }
        // One frozen-identity gate for every await boundary (stat, open, catch)
        // and for the final UI write. A newer refresh, a switched document, a
        // changed live generation, or a moved version/hash baseline is stale.
        function liveRefreshCurrent(snap) {
          return !!snap
            && snap.seq === doc.liveDiskCheckSeq
            && alive() && !doc.dead && doc.opened && !!doc.live
            && doc.token === snap.token
            && doc.absPath === snap.path
            && doc.live.client === snap.client
            && doc.live.epoch === snap.epoch
            && doc.lastVersion === snap.lastVersion
            && String(doc.baseSha256 || "") === String(snap.baseSha256 || "")
            && !doc.conflict
            && (!doc.saving || snap.allowSaving);
        }
        async function liveDirtyDiskVerdict(snap) {
          if (!snap.path) return { verdict: "unknown" };
          let stat;
          try { stat = await api("stat", { path: snap.path }); }
          catch (e) { return liveRefreshCurrent(snap) ? { verdict: "unknown" } : { verdict: "stale" }; }
          if (!liveRefreshCurrent(snap)) return { verdict: "stale" };
          if (!stat || stat.ok !== true || !stat.value) return { verdict: "unknown" };
          if (stat.value.missing === true) return { verdict: "missing" };
          const statVersion = stat.value.version == null ? "" : String(stat.value.version);
          if (!statVersion) return { verdict: "unknown" };
          // A same-version stat proves no disk change but must never advance
          // doc.lastVersion/doc.baseSha256; the baseline moves only on a known hash.
          if (snap.lastVersion && statVersion === String(snap.lastVersion)) return { verdict: "same", source: "stat" };
          // The stat is only a cheap prefilter. Once the version changed, read the
          // disk baseline with the read-only open (live:false; never joins/adopts).
          // Only this open's exact diskRevisionSha may prove the frozen baseSha256.
          let opened;
          try { opened = await api("open", { path: snap.path, live: false }); }
          catch (e) { return liveRefreshCurrent(snap) ? { verdict: "unknown" } : { verdict: "stale" }; }
          if (!liveRefreshCurrent(snap)) return { verdict: "stale" };
          const errorCode = opened && opened.ok === false && opened.error ? String(opened.error.code || "") : "";
          if (errorCode === "FS_NOT_FOUND" || errorCode === "ENOENT") return { verdict: "missing" };
          if (!opened || opened.ok !== true || !opened.value) return { verdict: "unknown" };
          const openVersion = opened.value.version == null ? "" : String(opened.value.version);
          if (!openVersion) return { verdict: "unknown" };
          const diskSha = typeof opened.value.diskRevisionSha === "string" ? opened.value.diskRevisionSha.toLowerCase() : "";
          const knownBase = String(snap.baseSha256 || "").toLowerCase();
          if (/^[0-9a-f]{64}$/.test(diskSha) && /^[0-9a-f]{64}$/.test(knownBase) && diskSha === knownBase)
            return { verdict: "same", source: "open", version: openVersion };
          // Version changed and the byte hash is not the known disk baseline:
          // equality with the current draft, lastSavedText (including an old empty
          // value), or a normalized text is NOT proof. Fail closed; never advance.
          return { verdict: "changed", source: "open" };
        }
        async function refreshLiveRoom(options) {
          const opts = options || {};
          if (!doc.live) return null;
          const checkSeq = doc.liveDiskCheckSeq = (doc.liveDiskCheckSeq || 0) + 1;
          // R1：本地有未提交/编辑中的内容时不自动采纳磁盘，避免丢掉尚在交换途中的按键。
          // A conflict-resolved buffer is intentionally dirty; let the host decide
          // whether the disk still matches room_resolved instead of faking conflict.
          if (!opts.discard && (doc.dirty || doc.conflict || doc.saving || doc.review) && !doc.resolvedDisk) {
            // An in-flight save owns its own reconcile; never preempt it with a banner.
            // The post-save reconcile call is explicitly allowed to probe after the
            // successful save response while the finally-block has not cleared saving.
            if (doc.saving && !opts.afterSave) return null;
            // A real conflict is already latched; do not clear it on a refresh.
            if (doc.conflict) { doc.externalStale = true; return null; }
            const snap = liveRefreshSnapshot(checkSeq, opts.afterSave === true);
            const diskState = await liveDirtyDiskVerdict(snap);
            // Final gate immediately before any state/UI write. Nothing below
            // awaits, so one frozen-identity check covers the whole commit.
            if (!liveRefreshCurrent(snap)) return null;
            if (diskState.verdict === "stale") return null;
            if (diskState.verdict === "missing") { enterMissing(); return null; }
            if (diskState.verdict === "same") {
              // Baseline advance is allowed only for the open-proven known hash,
              // and only the opened version moves; stat-same never touches it.
              if (diskState.source === "open" && diskState.version) doc.lastVersion = diskState.version;
              doc.externalStale = false;
              doc.staleNotified = false;
              if (doc.phase === "conflict") {
                if (doc.review) showReview();
                else showPhase(doc.dirty ? "dirty" : "ready", "");
              }
              return null;
            }
            // changed (or unprovable unknown): real external / fail-closed. Never
            // adopt or write; keep the current buffer and the conflict banner.
            doc.externalStale = true;
            stopSaveTimer();
            showPhase("conflict", "文件已在磁盘上更新；点「重载磁盘版本」用磁盘内容覆盖，或「复制我的内容」保留当前编辑");
            return null;
          }
          let attempt = 0;
          for (;;) {
            let result = null;
            try {
              result = await api("live", { client: doc.live.client, action: "refresh", request: { epoch: doc.live.epoch, discard: opts.discard === true } });
            } catch (e) { result = null; }
            if (!alive() || !doc.live) return null;
            if (result && result.ok === true) {
              const value = result.value || {};
              if (value.changed) post("live-refresh", { protocol: 2, docToken: doc.token });
              if (value.unsavedDraft && !opts.discard) {
                doc.externalStale = true;
                stopSaveTimer();
                showPhase("conflict", "文件已在磁盘上更新；点「重载磁盘版本」用磁盘内容覆盖，或「复制我的内容」保留当前编辑");
                return value;
              }
              doc.externalStale = false;
              doc.staleNotified = false;
              if (doc.phase === "conflict" && !doc.dirty) showPhase("ready", "");   // R5：恢复后不再停留在冲突态
              if (value.changed) {
                try {
                  const stat = await api("stat", { path: doc.absPath });
                  if (alive() && stat.ok === true && stat.value) doc.lastVersion = stat.value.version;
                } catch (e) { /* 版本对账失败不影响正文 */ }
              }
              return value;
            }
            // R3：文档存储在写盘瞬间会抛冲突/缺失；有界重试，不把瞬时失败当终态。
            const code = result && result.error ? String(result.error.code || "") : "";
            if (LIVE_RETRY_CODES[code] && attempt < 2) {
              attempt += 1;
              await new Promise(function (resolve) { setTimeout(resolve, 300 * attempt); });
              if (!alive() || !doc.live) return null;
              continue;
            }
            // R2：失败不能静默——外部删除/编码错误/存储冲突都要让用户看见。
            doc.externalStale = true;
            showPhase("conflict", "磁盘上的更新未能读取（" + (code || "读取失败") + "）；点「重载磁盘版本」重试，或用「复制我的内容」保留当前编辑");
            return null;
          }
        }

        function scheduleExternalVerify() {
          if (doc.externalVerifyTimer) clearTimeout(doc.externalVerifyTimer);
          doc.externalVerifyTimer = setTimeout(() => {
            doc.externalVerifyTimer = null;
            void verifyExternalVersion();
          }, 60);
        }
        async function verifyExternalVersion() {
          if (!alive() || !doc.opened || doc.saving || doc.dead) return;
          let opened;
          try { opened = await api("open", { path: doc.absPath, live: false }); }
          catch (e) { opened = null; }
          if (!alive()) return;
          if (!opened || opened.ok !== true || !opened.value) {
            doc.externalStale = true;
            if (doc.dirty || doc.conflict) { stopSaveTimer(); showPhase("conflict", "文件已在磁盘上更新；点「重载磁盘版本」用磁盘内容覆盖，或「复制我的内容」保留当前编辑"); }
            return;
          }
          const diskVersion = String(opened.value.version || "");
          if (diskVersion && diskVersion === String(doc.lastVersion)) {
            doc.externalStale = false;
            return;
          }
          const diskText = normalizeSavedText(opened.value.text);
          const currentText = doc.mirror?.continuous ? normalizeSavedText(materialize(doc.mirror)) : normalizeSavedText(doc.text);
          const savedText = normalizeSavedText(doc.lastSavedText || "");
          const verdict = externalDiskVerdict(diskText, currentText, savedText);
          if (verdict !== "conflict") {
            if (diskVersion) doc.lastVersion = diskVersion;
            if (typeof opened.value.diskRevisionSha === "string" && /^[0-9a-f]{64}$/i.test(opened.value.diskRevisionSha))
              doc.baseSha256 = opened.value.diskRevisionSha.toLowerCase();
            doc.externalStale = false;
            doc.conflict = false;
            if (doc.review) showReview();
            else if (doc.phase === "conflict") showPhase(doc.dirty ? "dirty" : "ready", "");
            return;
          }
          doc.externalStale = true;
          if (doc.dirty || doc.conflict) { stopSaveTimer(); showPhase("conflict", "文件已在磁盘上更新；点「重载磁盘版本」用磁盘内容覆盖，或「复制我的内容」保留当前编辑"); }
        }
        function enterMissing() {
          if (doc.missing) return;
          doc.missing = true;
          doc.externalStale = true;
          doc.staleNotified = true;
          stopSaveTimer();
          clearPoll();
          showPhase("missing", doc.dirty
            ? "磁盘上的文件已不存在；当前编辑内容保留、未写盘"
            : "磁盘上的文件已不存在（可能被删除或改名）");
          void locateMissing();
        }

        async function locateMissing() {
          if (!doc.missing || !doc.absPath || doc.dead) return;
          try {
            const result = await api("documents.locate", { path: doc.absPath, cwd: doc.workspace });
            if (!alive() || !doc.missing || result.ok !== true) return;
            const candidates = Array.isArray(result.value?.candidates) ? result.value.candidates : [];
            if (!candidates.length) return;
            const names = candidates.slice(0, 3).map((item) => String(item.path).split(/[\\/]/).pop()).join("、");
            showPhase("missing", "检测到可能已改名为：" + names + "；可重试或另存为副本");
          } catch { /* locate is best-effort; the missing latch stays */ }
        }

        function exitMissing() {
          if (!doc.missing) return;
          doc.missing = false;
          doc.externalStale = false;
          doc.staleNotified = false;
          if (doc.readonly) { showPhase("readonly", "文件只读或被占用；当前编辑内容保留、未写盘，可另存为副本"); return; }
          if (doc.conflict) showPhase("conflict", "文件已在磁盘上更新；点「重载磁盘版本」用磁盘内容覆盖，或「复制我的内容」保留当前编辑");
          else showPhase(doc.dirty ? "dirty" : "ready", doc.dirty ? "编辑中…" : "");
        }

        function enterReadonly() {
          if (doc.readonly || doc.missing) return;
          doc.readonly = true;
          doc.externalStale = true;
          doc.staleNotified = true;
          stopSaveTimer();
          showPhase("readonly", "文件只读或被占用；当前编辑内容保留、未写盘，可另存为副本");
        }

        function exitReadonly() {
          if (!doc.readonly) return;
          doc.readonly = false;
          doc.externalStale = false;
          doc.staleNotified = false;
          if (doc.missing) { showPhase("missing", doc.dirty ? "磁盘上的文件已不存在；当前编辑内容保留、未写盘" : "磁盘上的文件已不存在（可能被删除或改名）"); return; }
          showPhase(doc.dirty ? "dirty" : "ready", doc.dirty ? "编辑中…" : "");
        }

        async function retryMissing() {
          if (!doc.missing || !doc.absPath || doc.dead) return;
          try {
            const result = await api("stat", { path: doc.absPath });
            if (!result.ok || result.value?.missing === true) {
              post("toast", "文件仍不存在；草稿保留在恢复日志，不会重建旧路径");
              return;
            }
            if (doc.live) stopLive(true);
            await loadFromDisk({ silent: true, reason: "retry-missing" });
            if (!doc.missing) exitMissing();
          } catch (error) {
            post("toast", "重试失败：" + String(error && error.message ? error.message : error));
          }
        }

        async function retryReadonly() {
          if (!doc.readonly || doc.dead) return;
          // 待输入、同步、审阅或恢复期间保持占用，不安排后台重试
          if (
            doc.composing ||
            doc.pendingApply ||
            doc.applyUnknown ||
            doc.pendingReview ||
            (doc.recovery && doc.phase === "recovery")
          ) {
            post("toast", "输入或同步尚未结束，结束后请再次显式保存");
            return;
          }
          exitReadonly();
          await runSave({ manual: true });
          if (!doc.readonly && doc.phase === "error") {
            doc.readonly = true;
            showPhase("readonly", "仍无法写入此路径；当前编辑内容保留，可另存为副本");
          }
        }

        function openSaveAs() {
          if ((!doc.missing && !doc.readonly) || !doc.absPath || doc.saveAsBusy) return;
          doc.saveAsValue = saveAsCandidate(doc.absPath);
          setUi((prev) => ({ ...prev, saveAsOpen: true, saveAsValue: doc.saveAsValue, saveAsError: "", saveAsBusy: false }));
        }

        function closeSaveAs() {
          if (doc.dead || doc.saveAsBusy) return;
          setUi((prev) => ({ ...prev, saveAsOpen: false, saveAsError: "", saveAsBusy: false }));
        }

        async function submitSaveAs() {
          if ((!doc.missing && !doc.readonly) || !doc.absPath || doc.saving || doc.pendingApply || doc.applyUnknown || doc.saveAsBusy) return;
          const targetPath = String(doc.saveAsValue || "").trim();
          if (!targetPath) {
            setUi((prev) => ({ ...prev, saveAsError: "请输入绝对路径" }));
            return;
          }
          if (targetPath === doc.absPath) {
            setUi((prev) => ({ ...prev, saveAsError: "目标不能是当前源文件；另存为不会重建原路径" }));
            return;
          }
          doc.saveAsBusy = true;
          setUi((prev) => ({ ...prev, saveAsBusy: true, saveAsError: "" }));
          const fail = (message) => {
            doc.saveAsBusy = false;
            setUi((prev) => ({ ...prev, saveAsBusy: false, saveAsError: message }));
          };
          let pulled;
          try {
            pulled = await pullText();
          } catch (error) {
            fail("编辑器未返回完整正文，未另存：" + String(error?.message || error));
            return;
          }
          if (!pulled || pulled.stale || typeof pulled.text !== "string") {
            fail("编辑器未返回完整正文，未另存；请稍后重试");
            return;
          }
          const text = pulled.text;
          let result;
          try {
            result = await api("docs/saveAs", { path: doc.absPath, targetPath, text });
          } catch (error) {
            fail(String(error?.message || error));
            return;
          }
          if (!alive()) { doc.saveAsBusy = false; return; }
          if (result.ok !== true) {
            const code = result.error?.code;
            fail(code === "FS_SANDBOX_DENIED"
              ? "当前工作区不允许写该路径，请选择 workspace 内的路径"
              : code === "FS_EXISTS"
                ? "目标文件已存在，另存为不会覆盖"
                : String(result.error?.message || code || "另存为失败"));
            return;
          }
          const savedPath = result.value && typeof result.value.path === "string" ? result.value.path : "";
          if (!savedPath) { fail("另存为回执不完整，未确认副本路径"); return; }
          doc.saveAsBusy = false;
          recordRecentDoc({ path: savedPath, scope: "absolute" }, doc.sessionId, doc.workspace);
          setUi((prev) => ({ ...prev, saveAsOpen: false, saveAsBusy: false }));
          post("toast", "已另存为：" + savedPath);
          if (doc.missing) showPhase("missing", "已另存为副本：" + savedPath + "；原文件仍不存在");
          else if (doc.readonly) showPhase("readonly", "已另存为副本：" + savedPath + "；原文件仍只读或被占用");
          else showPhase(doc.dirty ? "dirty" : "ready", doc.dirty ? "编辑中…" : "");
        }

        async function openRecoveryCenter() {
          if (!doc.absPath || doc.dead) return;
          setUi((prev) => ({ ...prev, recoveryCenterOpen: true, recoveryCenterLoading: true, recoveryCenterError: "", recoveryCenterItems: [], recoveryPreview: "" }));
          try {
            const result = await api("documents.recoveryList", { path: doc.absPath, cwd: doc.workspace });
            if (!alive()) return;
            if (result.ok !== true) {
              setUi((prev) => ({ ...prev, recoveryCenterLoading: false, recoveryCenterError: String(result.error?.message || result.error?.code || "读取恢复索引失败") }));
              return;
            }
            setUi((prev) => ({ ...prev, recoveryCenterLoading: false, recoveryCenterItems: Array.isArray(result.value?.items) ? result.value.items : [] }));
          } catch (error) {
            if (alive()) setUi((prev) => ({ ...prev, recoveryCenterLoading: false, recoveryCenterError: String(error?.message || error) }));
          }
        }

        function closeRecoveryCenter() {
          setUi((prev) => ({ ...prev, recoveryCenterOpen: false, recoveryCenterLoading: false, recoveryCenterItems: [], recoveryCenterError: "", recoveryPreview: "" }));
        }

        async function readRecoveryItem(item) {
          if (!item?.recoveryPath || !doc.absPath) return;
          try {
            const result = await api("documents.recoveryRead", { path: doc.absPath, recoveryPath: item.recoveryPath });
            if (!alive()) return;
            if (result.ok !== true) {
              setUi((prev) => ({ ...prev, recoveryPreview: "", recoveryCenterError: String(result.error?.message || result.error?.code || "读取恢复副本失败") }));
              return;
            }
            setUi((prev) => ({ ...prev, recoveryCenterError: "", recoveryPreview: String(result.value?.text || "").slice(0, 20000) + (String(result.value?.text || "").length > 20000 ? "\n…（已截断）" : "") }));
          } catch (error) {
            if (alive()) setUi((prev) => ({ ...prev, recoveryPreview: "", recoveryCenterError: String(error?.message || error) }));
          }
        }

        function onExternalEvent(event) {
          let data = {};
          try { data = JSON.parse(event.data) || {}; } catch (e) { data = {}; }
          if (data.path && doc.absPath && !samePath(data.path, doc.absPath)) return;
          if (!doc.opened) return; // 握手/首次 open 之前的事件没有落点（boot 自己会读磁盘）
          if (doc.missing && data.missing !== true) exitMissing();
          // Our own save can emit a watch event while the editor still has
          // unsaved edits. Defer that event and verify the disk text before
          // turning it into a conflict; real external edits still conflict.
          if (doc.saving) {
            if (data.missing === true) doc.missingPending = true;
            else if (doc.missing) { doc.missingPending = false; exitMissing(); }
            return;
          }
          if (data.missing === true) { enterMissing(); return; }
          // live 会话：磁盘事件的采纳权在共享房间（external 写入会被 adopt 成房间更新），
          // 这里只催一次 refresh，绝不 loadFromDisk 覆盖共享草稿。
          if (doc.live) { void refreshLiveRoom(); return; }
          if (shouldVerifyExternalEvent(doc, Date.now())) { scheduleExternalVerify(); return; }
          const version = data.version == null ? "" : String(data.version);
          const accepted = shouldAcceptExternal({
            dirty: doc.dirty,
            conflict: doc.conflict,
            saving: doc.saving,
            hidden: isDocumentHidden(),
            visible: doc.tabVisible,
          });
          if (!accepted) {
            if (!doc.externalStale) {
              doc.externalStale = true;
              if (doc.dirty && !doc.staleNotified) doc.staleNotified = true;
            }
            if (doc.dirty || doc.conflict) {
              stopSaveTimer();
              showPhase("conflict", "文件已在磁盘上更新；点「重载磁盘版本」用磁盘内容覆盖，或「复制我的内容」保留当前编辑");
            }
            return;
          }
          if (doc.phase === "conflict") { doc.externalStale = true; return; }
          if (doc.lastVersion && version && version === String(doc.lastVersion)) return;
          void loadFromDisk({ silent: true, reason: "sse" });
        }

        function clearPoll() {
          if (doc.pollTimer) { clearTimeout(doc.pollTimer); doc.pollTimer = null; }
        }

        function schedulePoll(delay) {
          clearPoll();
          if (doc.dead || doc.tabVisible === false || isDocumentHidden() || doc.untitled) return;
          const wait = typeof delay === "number"
            ? delay
            : nextPollDelay({ healthy: doc.esHealthy, failures: doc.pollFailures, hidden: isDocumentHidden() });
          if (wait === null) return;
          doc.pollTimer = setTimeout(pollOnce, wait);
        }

        function pollOnce() {
          doc.pollTimer = null;
          if (doc.dead) return;
          if (isDocumentHidden() || doc.tabVisible === false || doc.esHealthy) return;
          if (doc.live) { void refreshLiveRoom(); schedulePoll(POLL_SLOW_MS); return; }
          if (doc.dirty || doc.conflict || doc.saving || doc.missing || !doc.opened || !doc.lastVersion) {
            doc.pollFailures = Math.min(3, doc.pollFailures + 1);
            schedulePoll(nextPollDelay({ healthy: false, failures: doc.pollFailures, hidden: false }));
            return;
          }
          const seq = doc.editSeq, version = doc.lastVersion, path = doc.absPath;
          api("stat", { path }).then((result) => {
            if (!alive() || doc.tabVisible === false || isDocumentHidden() || path !== doc.absPath ||
                seq !== doc.editSeq || version !== doc.lastVersion || doc.saving || doc.pendingApply ||
                doc.dirty || doc.conflict || doc.live || doc.review || doc.composing || doc.applyUnknown) return;
            if (result.ok === true && result.value?.missing === true) { enterMissing(); return; }
            if (result.ok === true && result.value && String(result.value.version) !== String(doc.lastVersion)) {
              void loadFromDisk({ silent: true, reason: "poll" });
            }
          }).catch(() => { /* 轮询失败静默，下轮重试 */ }).finally(() => {
            if (doc.dead) return;
            doc.pollFailures = Math.min(3, doc.pollFailures + 1);
            schedulePoll(nextPollDelay({ healthy: doc.esHealthy, failures: doc.pollFailures, hidden: isDocumentHidden() }));
          });
        }

        function startSse() {
          if(doc.untitled || doc.es || doc.dead || doc.tabVisible === false || isDocumentHidden())return;
          if (typeof EventSource !== "function") { schedulePoll(POLL_FAST_MS); return; }
          try {
            const es = new EventSource(API_BASE + "watch?path=" + encodeURIComponent(doc.absPath));
            doc.es = es;
            es.addEventListener("open", () => {
              if (doc.dead || doc.es !== es) return;
              doc.esHealthy = true;
              doc.pollFailures = 0;
              clearPoll();
            });
            es.addEventListener("change", (event) => {
              if (doc.dead || doc.es !== es) return;
              doc.esHealthy = true;
              doc.pollFailures = 0;
              onExternalEvent(event);
            });
            es.onerror = () => {
              if (doc.dead || doc.es !== es) return;
              doc.esHealthy = false;
              schedulePoll(POLL_FAST_MS);
            };
          } catch (e) {
            schedulePoll(POLL_FAST_MS);
          }
        }

        async function onInsertToChat(content) {
          const text = typeof content === "string" ? content : content?.text;
          if (!text || !activeEditor()) return;
          let recipient = currentConversationSessionId() || workspaceContext().sessionId;
          const sourcePath = doc.absPath;
          const expectedPath = doc.referencePath;
          const stillCurrent = () => activeEditor() && doc.absPath === sourcePath && doc.referencePath === expectedPath
            && (currentConversationSessionId() || workspaceContext().sessionId) === recipient;
          try {
            if (!recipient) recipient = await ensureConversationSession();
            if (!recipient) throw new Error("请先选中接收的对话");
            if (!stillCurrent()) throw new Error("文档或对话已切换");
            const ref = await editorReference(sourcePath, recipient, expectedPath);
            if (!stillCurrent()) throw new Error("文档或对话已切换");
            const payload = quotedLines("只读引用：" + ref.path + " · 文件" + referenceSuffix(ref.signature) + "\n\n" + text);
            if (content.send === true) {
              const delivery = Object.assign({}, mp208DeliveryFor(recipient), { mode: "queue" });
              const sent = await sendViaHostSession(recipient, payload + "\n\n请回答引用中的问题。", delivery, undefined, stillCurrent);
              if (!sent.ok) throw new Error(sent.reason);
              if (alive()) { post("toast", "已将当前文档的问题发送给 AI"); showNotice("已将当前文档的问题发送给 AI"); }
            } else {
              const acts = inputFaceOf(recipient) || (recipient === doc.sessionId ? inputActionsRef.current : null);
              const inserted = await insertSelectionToChat(acts, "\n\n" + payload + "\n\n", { clipboard: clipboardOf() });
              if (alive()) showNotice(inserted.ok ? "已插入到输入框" : inserted.method === "clipboard" ? "已复制引用" : "插入失败");
            }
          } catch (error) {
            if (alive()) { const note = "发送或插入失败：" + String(error.message || error); post("toast", note); showNotice(note); }
          }
        }

        /**
         * Normal selection insertion is a READ-ONLY quote through the official
         * composer action. It keeps the existing draft, never submits, and
         * never falls back to a long paste or a direct session send.
         */
        async function onInsertQuote(content) {
          let recipient = mp208QuoteRecipient({
            currentSessionId: currentConversationSessionId(),
            selectedSessionId: workspaceContext().sessionId,
          });
          const tokenAtCapture = doc.token;
          const sourcePath = doc.absPath;
          const expectedPath = doc.referencePath;
          const sameSource = () => activeEditor() && doc.token === tokenAtCapture
            && doc.absPath === sourcePath && doc.referencePath === expectedPath;
          const snap = mp208Snapshot(doc, content, recipient);
          if (!snap.ok) { post("toast", snap.message); showNotice(snap.message); return; }
          if (!sameSource()) return;
          // 空首页没有会话时，按宿主正常新会话流程建立一个空白会话；只把引用
          // 放进它的草稿，不发任何占位消息。已有空白会话则直接复用。
          if (!recipient) {
            recipient = await ensureConversationSession();
            if (!sameSource()) return;
            if (!recipient) {
              post("toast", "当前没有可用的对话输入框；引用未插入，选区已保留");
              showNotice("当前没有可用的对话输入框；引用未插入，选区已保留");
              return;
            }
          }
          let ref;
          try { ref = await editorReference(sourcePath, recipient, expectedPath); }
          catch (error) { const note = "引用未插入：" + String(error.message || error); post("toast", note); showNotice(note); return; }
          if (!sameSource()) return;
          const quote = mp208BuildQuote({
            path: ref.path, signature: ref.signature,
            ranges: snap.ranges,
            text: snap.text,
            docLength: snap.docLength,
            lineStart: snap.lineStart,
            lineEnd: snap.lineEnd,
          });
          if (!quote.ok) { post("toast", quote.message); showNotice(quote.message); return; }
          if (mp208NeedsQuoteChoice(quote.text)) {
            // No safe read-only on-demand path exists for a normal quote. Ask
            // explicitly for the full payload or cancel with the real cost.
            const chosen = await mp208OpenQuoteChoiceDialog({
              path: snap.displayPath || snap.path,
              lineStart: snap.lineStart,
              lineEnd: snap.lineEnd,
              cost: mp208QuoteCost(quote.text),
            });
            if (!sameSource()) return;
            if ((currentConversationSessionId() || workspaceContext().sessionId) !== recipient) {
              post("toast", "会话已切换，引用已取消；选区与草稿已保留");
              showNotice("会话已切换，引用已取消；选区与草稿已保留");
              return;
            }
            if (!chosen) {
              post("toast", "已取消引用；请缩小范围后再试（选区与草稿已保留）");
              showNotice("已取消引用；请缩小范围后再试（选区与草稿已保留）");
              return;
            }
          }
          let acts = inputFaceOf(recipient) || (recipient === doc.sessionId ? inputActionsRef.current : null);
          if (!acts) acts = await waitForInputFace(recipient, 1800);
          if (!sameSource()) return;
          // 等待动作面/新会话绑定期间用户可能切走：真正写入前再核对可见会话。
          if ((currentConversationSessionId() || workspaceContext().sessionId) !== recipient) {
            post("toast", "会话已切换，引用已取消；选区与草稿已保留");
            showNotice("会话已切换，引用已取消；选区与草稿已保留");
            return;
          }
          const cap = mp208Capability(acts);
          if (cap.nativeQuote) {
            const hadQuote = !!composerEl()?.querySelector("[data-composer-quote]");
            const inserted = mp208InsertNativeQuote(acts, quote);
            try {
              window.__MP208_LAST_QUOTE = {
                at: Date.now(), ok: inserted.ok === true, method: inserted.method || null,
                reason: inserted.reason || null, meta: quote.meta, summary: quote.summary,
              };
            } catch (e) { /* diagnostics only */ }
            if (inserted.ok) {
              mp208RecordCost("quote", quote.meta);
              const tip = hadQuote ? "已插入只读引用。多个文件按输入框中的顺序编号，回复“选择目标 1”等编号即可选定文件。"
                : "已插入引用（只读）；可预览或移除，确认后请手动发送";
              post("toast", tip);
              showNotice(tip);
              return;
            }
            // Host refused because the composer is busy / not in the plain phase.
            // Keep the selection and the draft; never paste or auto-send.
            post("toast", "引用未插入：输入框正在生成或发送中；草稿和选区已保留");
            showNotice("引用未插入：输入框正在生成或发送中；草稿和选区已保留");
            return;
          }
          // No native quote on this host: only a SHORT read-only text insertion
          // is an acceptable degradation. Longer content is refused honestly.
          const fallback = mp208InsertReadOnlyText(acts, { ...quote, text: "\n\n" + quotedLines(quote.text) + "\n\n" });
          if (fallback.ok) {
            mp208RecordCost("quote", quote.meta);
            post("toast", "已插入只读引用（当前宿主无原生引用）；请手动发送");
            showNotice("已插入只读引用（当前宿主无原生引用）；请手动发送");
            return;
          }
          post("toast", fallback.reason === "too-large-for-readonly-fallback"
            ? "当前宿主无原生引用，且选区过长，无法安全降级；已保留选区与草稿"
            : "当前宿主输入面不可用；已保留选区与草稿，未自动粘贴或发送");
          showNotice(fallback.reason === "too-large-for-readonly-fallback"
            ? "当前宿主无原生引用，且选区过长，无法安全降级；已保留选区与草稿"
            : "当前宿主输入面不可用；已保留选区与草稿，未自动粘贴或发送");
        }

        /**
         * Wait for the host's isolated edit record. The record is the only
         * durable progress signal: it transitions held → running → done /
         * failed / cancelled. The dialog's "停止" calls editAbort, which flips
         * the record to cancelled and aborts the isolated model call.
         */
        async function mp208AwaitEditOutcome(nonce, control) {
          const deadline = Date.now() + 5 * 60 * 1000;
          let stopDeadline = 0;
          while (Date.now() < deadline) {
            let result;
            try {
              result = await api("documents.editStatus", { nonce: nonce });
            } catch (error) {
              return { status: "failed", error: { code: "MP_EDIT_STATUS", message: String(error && error.message ? error.message : error) } };
            }
            const value = result && result.ok === true ? (result.value || {}) : null;
            if (!value) {
              return { status: "failed", error: (result && result.error) || { code: "MP_EDIT_STATUS", message: "状态读取失败" } };
            }
            if (value.status === "done") return { status: "done", value: value.result };
            if (value.status === "failed" || value.status === "cancelled" || value.status === "expired"
              || value.status === "superseded" || value.status === "missing") {
              return { status: value.status, error: value.error || null };
            }
            if (control && control.stopped) {
              if (!stopDeadline) stopDeadline = Date.now() + 5000;
              if (Date.now() > stopDeadline) return { status: "cancelled", error: { code: "MP_EDIT_CANCELLED", message: "已停止修改" } };
            }
            await new Promise((resolve) => setTimeout(resolve, 350));
          }
          return { status: "timeout", error: { code: "MP_EDIT_TIMEOUT", message: "修改超时" } };
        }

        /**
         * Explicit “修改此处”: capture a short-lived restricted target, ask for
         * the user's intent, then SUBMIT that one restricted request to the
         * current conversation. It never uses the composer draft or attachment
         * rail, and never sends the user's existing draft. The target is
         * validated again after every await so a tab/session change cannot
         * redirect the edit.
         */
        async function onEditTarget(content) {
          const docAtCapture = doc;
          // 只认可见的当前输入框；不要用文档历史 owner 兜底（新首页没有会话）。
          const recipient = currentConversationSessionId() || workspaceContext().sessionId;
          const tokenAtCapture = doc.token;
          const pathAtCapture = doc.absPath;
          const referenceAtCapture = doc.referencePath;
          // Host captureSelection requires a selection owner session. The chat
          // target may be created only at submit time; for the click-time
          // preflight, use the visible session first, then the document's own
          // tab session. It is never used as the chat recipient.
          const selectionSessionId = recipient || doc.sessionId || "";
          const snap = mp208Snapshot(doc, content, selectionSessionId);
          if (!snap.ok) { post("toast", snap.message); showNotice(snap.message); return; }
          if (!snap.docDigest) {
            post("toast", "没有拿到点击时的文档摘要，修改目标未创建；请改用只读引用");
            showNotice("没有拿到点击时的文档摘要，修改目标未创建；请改用只读引用");
            return;
          }
          if (mp208ByteLength(snap.text) > MP208_MAX_EDIT_BYTES) {
            post("toast", "选区超过 32 KiB，请缩小范围后再修改");
            showNotice("选区超过 32 KiB，请缩小范围后再修改");
            return;
          }
          // 发送不再依赖 composer 的动作面：用户可以在首页/空会话直接提交。
          // 这里只校验文档仍属于同一次点击，避免异步期间换文档。
          const sameDocument = () => activeEditor() && doc === docAtCapture && doc.opened && !doc.dead
            && doc.token === tokenAtCapture && doc.absPath === pathAtCapture && doc.referencePath === referenceAtCapture;
          const visibleSession = () => currentConversationSessionId() || workspaceContext().sessionId;
          // Tab/session ownership only. Revisions are proved separately from the
          // same engine snapshot; a live room version may legitimately advance
          // while the flush/snapshot round-trip is in flight.
          const sameTarget = () => sameDocument() && visibleSession() === recipient;

          /**
           * Build a verifiable origin revision from the SAME engine snapshot:
           *   1. flush the live room so all local edits are in the room;
           *   2. take one engine text snapshot;
           *   3. hash its normalized text (CRLF/BOM normalization matches the
           *      host revisionTextSha), and require every captured range to still
           *      describe that exact text;
           *   4. live: rev1:live:<epoch>:<version>:<sha256>; disk/mirror: use the
           *      full rev1: revision already delivered with the synced text and
           *      prove its sha equals this snapshot.
           * A dirty document without a live buffer is refused (no authoritative
           * revision contains the unsaved text).
           */
          const prepareCapture = async (checkSession) => {
            const fail = (reason) => ({ ok: false, reason: reason });
            const sessionStillOk = () => (checkSession === false ? sameDocument() : sameTarget());
            let live = null;
            if (doc.live) {
              let flushed;
              try { flushed = await flushLive(); }
              catch (error) { return fail("flush:" + String(error && error.message ? error.message : error)); }
              if (!flushed || flushed.ok !== true) return fail("flush:" + String(flushed && (flushed.code || flushed.error) || "failed"));
              const result = flushed.result || {};
              if (typeof result.epoch !== "string" || !result.epoch || !Number.isSafeInteger(result.version)) return fail("flush-version");
              live = { epoch: result.epoch, version: result.version };
            } else if (doc.dirty) {
              return fail("dirty-without-live-buffer");
            }
            const fresh = await requestSnapshot("mp208-capture");
            if (!fresh || fresh.stale === true || typeof fresh.text !== "string") return fail("snapshot-stale");
            if (!sessionStillOk()) return fail("target-changed");
            const text = fresh.text;
            const sha = await mp208Sha256Hex(text);
            if (!sha) return fail("hash-unavailable");
            // The click-time digest was taken from the SAME CM6 state that
            // produced the offsets. After the flush we only compare: a full-doc
            // digest match proves the offsets still address the same content,
            // even when the selected text also occurs elsewhere. If it differs,
            // we never re-bind to new offsets.
            if (!snap.docDigest) return fail("missing-click-digest");
            if (!mp208DigestMatches(snap.docDigest, sha)) return fail("document-changed-since-click");
            if (!sessionStillOk()) return fail("target-changed");
            const ranges = [];
            for (const r of snap.ranges) {
              // With the digest match this is a second, cheap assertion; it
              // must not be used to "find" a same-text range anywhere else.
              if (text.slice(r.from, r.to) !== r.text) return fail("selection-stale");
              ranges.push({
                from: r.from, to: r.to, text: r.text,
                before: text.slice(Math.max(0, r.from - 64), r.from),
                after: text.slice(r.to, Math.min(text.length, r.to + 64)),
              });
            }
            let revision;
            let origin;
            if (live) {
              revision = "rev1:live:" + live.epoch + ":" + live.version + ":" + sha;
              origin = { ...snap.origin, liveEpoch: live.epoch, liveVersion: live.version, docLength: text.length };
            } else {
              revision = typeof doc.lastVersion === "string" ? doc.lastVersion : "";
              if (!/^rev1:(disk|mirror):/.test(revision)) return fail("no-verifiable-revision");
              const parts = revision.split(":");
              if (parts[parts.length - 1] !== sha) return fail("revision-text-mismatch");
              origin = { ...snap.origin, docLength: text.length };
            }
            return {
              ok: true,
              snapshot: {
                // Keep snap.text as the SELECTION body. The freshly read full
                // document is only used for digest/revision context and is
                // never forwarded to the model.
                ...snap, ranges: ranges, docLength: text.length,
                documentText: text,
                originRevision: revision, origin: origin,
              },
            };
          };

          const prepared = await prepareCapture();
          if (!sameTarget()) {
            post("toast", "文档或会话已切换，修改目标已失效；未发送任何内容");
            showNotice("文档或会话已切换，修改目标已失效；未发送任何内容");
            return;
          }
          if (!prepared || prepared.ok !== true) {
            const reason = prepared && prepared.reason ? prepared.reason : "capture-unavailable";
            showNotice("修改目标暂不可用（" + reason + "），已尝试插入只读引用");
            await onInsertQuote(content);
            return;
          }
          const activeSnap = prepared.snapshot;
          let captured;
          try { captured = await mp208CaptureHostSelection(activeSnap); }
          catch (error) { captured = { ok: false, reason: String(error && error.message ? error.message : error) }; }
          try {
            window.__MP208_LAST_CAPTURE = {
              at: Date.now(), ok: captured && captured.ok === true,
              selectionId: captured && captured.selectionId ? captured.selectionId : null,
              reason: captured && captured.reason ? captured.reason : null,
              originRevision: activeSnap.originRevision,
              lineStart: activeSnap.lineStart, lineEnd: activeSnap.lineEnd,
            };
          } catch (e) { /* diagnostics only */ }
          if (!sameTarget()) {
            post("toast", "文档或会话已切换，修改目标已失效；未发送任何内容");
            showNotice("文档或会话已切换，修改目标已失效；未发送任何内容");
            return;
          }
          // 点击时的 captureSelection 只是预检：选区引用有 TTL，而且首页可能
          // 还没有会话可作 owner。真正提交时会在目标会话确定后重新捕获；
          // 这里失败不阻止弹窗，失败原因由提交阶段给出并保留指令。
          const direct = readSettings(window.localStorage).aiEditMode === "direct";
          const dialog = await mp208OpenIntentDialog({
            direct,
            path: activeSnap.displayPath || activeSnap.path,
            lineStart: activeSnap.lineStart,
            lineEnd: activeSnap.lineEnd,
            text: activeSnap.text,
            onSubmit: async (intent, control) => {
              if (!sameDocument()) {
                return { ok: false, message: "文档已切换，未发送；指令已保留，可重试。" };
              }
              const target = mp208EditSubmitTarget({
                capturedSessionId: recipient,
                currentSessionId: visibleSession(),
              });
              if (!target.ok) {
                return { ok: false, message: target.message + "；指令已保留，可重试。" };
              }
              let targetSessionId = target.sessionId;
              if (target.create) {
                // 空首页：由这次操作走宿主正常新会话流程创建。创建过程中用户
                // 手动选了别的会话时 ensureConversationSession 会返回 ""。
                targetSessionId = await ensureConversationSession();
                if (!sameDocument()) {
                  return { ok: false, message: "文档已切换，未发送；指令已保留，可重试。" };
                }
                if (!targetSessionId) {
                  return { ok: false, message: "没有可提交的对话（可能已切换会话），未发送；指令已保留，可重试。" };
                }
              }
              // 异步创建/等待结束后，真正生成载荷前再核对一次可见会话与文档。
              if (!sameDocument() || visibleSession() !== targetSessionId) {
                return { ok: false, message: "文档或对话已切换，未发送；指令已保留，可重试。" };
              }
              // 选区引用是短期的：用户填写意图可能已过了一段时间。提交时用
              // 同一份点击快照重新 flush/核对摘要并重新 captureSelection，
              // 过期就保留指令让用户重试，绝不发送一个已失效的 selectionId。
              const refreshed = await prepareCapture(false);
              if (!sameDocument() || visibleSession() !== targetSessionId) {
                return { ok: false, message: "文档或对话已切换，未发送；指令已保留，可重试。" };
              }
              if (!refreshed || refreshed.ok !== true) {
                return { ok: false, message: "选区已失效，未发送；指令已保留，可重试。" };
              }
              const freshSnap = refreshed.snapshot;
              // The isolated path captures the selection on the host and returns
              // a short-lived selectionId + nonce. The only session submission is
              // a marked prompt that the host's agent/pre-step listener consumes
              // before the parent loop builds its request; no parent history is
              // sent for this edit.
              const explicitReference = mp208ExplicitReference(intent);
              let preparedEdit;
              try {
                preparedEdit = await api("documents.editPrepare", { ...mp208EditPrepareBody(freshSnap, targetSessionId, intent, explicitReference), destinationChoice: control?.destinationChoice, mode: direct ? "direct" : "review", editorClient:doc.live?.client });
              } catch (error) {
                preparedEdit = { ok: false, error: { code: "MP_EDIT_PREPARE", message: String(error && error.message ? error.message : error) } };
              }
              if (!sameDocument() || visibleSession() !== targetSessionId) {
                return { ok: false, message: "文档或对话已切换，未发送；指令已保留，可重试。" };
              }
              if (!preparedEdit || preparedEdit.ok !== true) {
                if (preparedEdit?.error?.code === "MP_EDIT_CHOOSE_DESTINATION") return {
                  ok: false, destinations: preparedEdit.error.details, message: preparedEdit.error.message,
                };
                if (preparedEdit?.error?.code === "MP_INSERT_NOT_FOUND") return { ok: false, message: preparedEdit.error.message };
                const reason = String((preparedEdit && preparedEdit.error && (preparedEdit.error.code || preparedEdit.error.message)) || "选区已失效");
                return { ok: false, message: "修改目标已失效（" + reason + "）；指令已保留，可重试。" };
              }
              const preparedValue = preparedEdit.value || {};
              const nonce = String(preparedValue.nonce || "");
              const rpcId = String(preparedValue.rpcId || "");
              const selectionId = String(preparedValue.selectionId || "");
              if (!nonce || !selectionId) {
                return { ok: false, message: "宿主没有返回修改目标；指令已保留，可重试。" };
              }
              if (control && typeof control === "object") {
                control.stop = function () {
                  try { void api("documents.editAbort", { nonce: nonce }).catch(function () { /* 已停止 */ }); } catch (e) { /* 已停止 */ }
                };
                if (control.stopped) {
                  await api("documents.editAbort", { nonce: nonce }).catch(function () { /* 已停止 */ });
                  return { ok: false, message: "已停止修改；指令已保留，可重试。" };
                }
              }
              const editPayload = mp208BuildEditPayload({
                path: freshSnap.path,
                ranges: freshSnap.ranges,
                text: freshSnap.text,
                docLength: freshSnap.docLength,
                lineStart: freshSnap.lineStart,
                lineEnd: freshSnap.lineEnd,
                selectionId: selectionId,
                intent: intent,
                destination: preparedValue.destination,
                readSelection: mp208ByteLength(freshSnap.text) > MP208_MAX_EDIT_INLINE,
              });
              if (!editPayload.ok) {
                await api("documents.editAbort", { nonce: nonce }).catch(function () { /* 已清理 */ });
                return { ok: false, message: editPayload.message };
              }
              const armed = await api("documents.editArm", { nonce: nonce, text: editPayload.text, meta: editPayload.meta })
                .catch(function (error) {
                  return { ok: false, error: { message: String(error && error.message ? error.message : error) } };
                });
              if (!armed || armed.ok !== true) {
                await api("documents.editAbort", { nonce: nonce }).catch(function () { /* 已清理 */ });
                return { ok: false, message: "修改目标未就绪；指令已保留，可重试。" };
              }
              // 最后一次同步核对：载荷已就绪，调用宿主发送前不再有任何 await。
              if (!sameDocument() || visibleSession() !== targetSessionId) {
                await api("documents.editAbort", { nonce: nonce }).catch(function () { /* 已清理 */ });
                return { ok: false, message: "文档或对话已切换，未发送；指令已保留，可重试。" };
              }
              // ONE send path: a single marked Session prompt. It never submits
              // or replaces the composer draft/attachments. The host consumes
              // this exact submission in agent/pre-step and runs the edit in an
              // isolated model context; the parent model is not called for it.
              // Always queue as a NEW turn: steering the marker into a running
              // turn's later step would not get the clean step-0 empty-turn
              // completion the isolation contract relies on.
              const delivery = Object.assign({}, mp208DeliveryFor(targetSessionId), { mode: "queue" });
              const marker = typeof preparedValue.marker === "string" && preparedValue.marker
                ? preparedValue.marker : ("[[mp-edit:" + nonce + "]]\n");
              const sent = await sendViaHostSession(targetSessionId, marker.trimEnd(), delivery, rpcId,
                () => sameDocument() && visibleSession() === targetSessionId);
              if (!sent.ok) {
                await api("documents.editAbort", { nonce: nonce }).catch(function () { /* 已清理 */ });
                return {
                  ok: false,
                  message: "提交失败：" + String(sent.reason || "宿主未接受")
                    + "；指令已保留，可重试（不会发送输入框草稿）。",
                };
              }
              const outcome = await mp208AwaitEditOutcome(nonce, control);
              try {
                window.__MP208_LAST_EDIT_SUBMIT = {
                  at: Date.now(), ok: outcome.status === "done", sessionId: targetSessionId,
                  createdSession: target.create === true, selectionId: selectionId,
                  nonce: nonce, explicitReference: explicitReference,
                  path: freshSnap.path, meta: editPayload.meta, text: editPayload.text,
                  delivery: delivery, status: outcome.status,
                };
              } catch (e) { /* diagnostics only */ }
              if (outcome.status !== "done") {
                if (outcome.status === "cancelled") {
                  return { ok: false, message: "已停止修改；指令已保留，可重试。" };
                }
                const reason = String((outcome.error && (outcome.error.message || outcome.error.code)) || outcome.status || "修改失败");
                return { ok: false, message: "修改失败（" + reason + "）；指令已保留，可重试。" };
              }
              mp208RecordCost("edit", editPayload.meta);
              const doneNote = outcome.value?.message || "修改建议已就绪";
              window.dispatchEvent(new CustomEvent("mp-proposals-changed", { detail: pathAtCapture }));
              if (sameDocument()) post("toast", doneNote);
              return { ok: true, sessionId: targetSessionId, mode: sent.mode, nonce: nonce };
            },
          });
          if (dialog === null) {
            post("toast", "已取消修改请求；未发送任何内容");
            showNotice("已取消修改请求；未发送任何内容");
          }
        }

        let proposalSequence = 0;
        let hasProposals = false;
        let lastProposalVersion = null;
        async function refreshProposals() {
          if (!alive() || !doc.absPath || !doc.live) return;
          const sequence = ++proposalSequence;
          const result = await api("documents.proposalList", {path:doc.referencePath || doc.absPath}).catch(() => null);
          if (!alive() || sequence !== proposalSequence) return;
          if (!result?.ok || !Array.isArray(result.value?.items)) {
            post("proposal-review", {protocol:2, docToken:doc.token, refreshFailed:true});
            return;
          }
          const items = result.value.items;
          hasProposals = items.length > 0;
          post("proposal-review", {protocol:2, docToken:doc.token, items, mode:readSettings(window.localStorage).aiEditMode});
        }
        function onProposalsChanged(event) {
          if (event.detail === doc.absPath) void refreshProposals().catch(() => {});
        }
        async function decideProposal(choice) {
          if (!alive() || !doc.live || choice?.docToken !== doc.token || choice?.protocol !== 2 ||
              !["accept", "reject"].includes(choice.decision) || typeof choice.id !== "string") return;
          try {
            if (choice.decision === "accept") {
              const flushed = await flushLive();
              if (!flushed?.ok || !alive()) throw new Error("编辑器正在同步，请稍后再试");
            }
            const result = await api("documents.proposalDecide", {path:doc.referencePath || doc.absPath, id:choice.id, decision:choice.decision, editorClient:doc.live?.client});
            if (!result?.ok) throw new Error(result?.error?.message || "未能处理建议");
          } catch (error) { if (alive()) post("toast", error.message); }
          if (alive()) window.dispatchEvent(new CustomEvent("mp-proposals-changed", {detail:doc.absPath}));
        }

        function onMessage(event) {
          const data = event && event.data;
          if (!isUpEnvelope(data)) return;
          const liveWin = doc.win || currentFrameWin();
          if (!liveWin || event.source !== liveWin) return; // 只认当前代 iframe，旧 iframe 的晚到消息丢弃
          const type = data.type;
          if (type === "toast") {
            const toastContent = data.content;
            const toastText = typeof toastContent === "string" ? toastContent
              : (toastContent && typeof toastContent.text === "string" ? toastContent.text : "");
            if (toastText) notify(toastText);
            return;
          }
          // 已死代际只放行"关 tab flush 的 text 回执"（旧回执一律丢弃）。
          if (!alive() && !(doc.closeUntil >= Date.now() && ["text","document-delta","composition","apply-result","live-exchange","live-leave","live-flush-result"].includes(type))) return;
          if (type === "reading-position") { if (alive()) onReadingPosition(data.content); return; }
          if (type === "reading-release") {
            const content = data.content || {};
            const keeper = doc.reading.keeper;
            if (content.docToken === doc.token && content.sessionId && keeper &&
                content.sessionId === keeper.currentSessionId()) {
              const sessionId = content.sessionId;
              chainReadingClose(keeper.whenIdle(),
                () => api("reading", { op: "release", sessionId }).catch(() => {}));
            }
            return;
          }
          if (type === "apply-result") { onApplyResult(data.content); return; }
          if (type === "document-delta") { onDelta(data.content); return; }
          if (type === "composition") { onComposition(data.content); return; }
          if (type === "proposal-decision") { void decideProposal(data.content); return; }
          if (type === "proposal-refresh") {
            if (data.content?.protocol === 2 && data.content.docToken === doc.token) void refreshProposals();
            return;
          }
          if (type === "live-exchange") { void relayLiveExchange(data.content); return; }
          if (type === "live-leave") {
            const client = data.content && data.content.client;
            if (typeof client === "string" && client) api("live", { client: client, action: "leave" }).catch(function () { /* 已过期 */ });
            return;
          }
          if (type === "live-flush-result") {
            const content = data.content || {};
            const waiter = doc.liveFlushWaiters.get(content.id);
            if (waiter) {
              doc.liveFlushWaiters.delete(content.id);
              waiter.resolve(content.ok === true
                ? { ok: true, result: content.result }
                : { ok: false, code: content.code || "MP_LIVE_FLUSH", error: content.error || "同步失败" });
            }
            return;
          }
          if (type === "live-error") {
            const content = data.content || {};
            handleLiveError(content.code, content.error || content.message);
            return;
          }
          if (type === "live-status") {
            const content = data.content || {};
            const status = content.status;
            if (alive() && status && typeof status === "object") {
              doc.liveStatus = status;
              if (content.docToken === doc.token && doc.live && status.epoch && !status.pending) {
                const version = status.epoch + ":" + status.version;
                if (lastProposalVersion !== version && (lastProposalVersion === null || hasProposals)) {
                  lastProposalVersion = version;
                  void refreshProposals().catch(() => {});
                }
              }
              const ticket = doc.live;
              const sameLease = !!ticket && typeof status.client === "string" && status.client !== ""
                && status.client === ticket.client
                && typeof status.epoch === "string" && status.epoch !== "" && status.epoch === ticket.epoch;
              let releasedLastGroup = false;
              if (sameLease || (!!ticket && status.client === ticket.client && status.epoch == null)) {
                if (Number.isSafeInteger(status.version)) ticket.version = status.version;
                if (Number.isSafeInteger(status.savedVersion)) ticket.savedVersion = status.savedVersion;
                if (typeof status.diskHash === "string" && status.diskHash) ticket.diskHash = status.diskHash;
                const consumedUndos = [];
                if (sameLease && status.error == null && Array.isArray(ticket.pendingReviewUndos) && ticket.pendingReviewUndos.length) {
                  for (let index = 0; index < ticket.pendingReviewUndos.length;) {
                    const entry = ticket.pendingReviewUndos[index];
                    if (!entry || !Number.isSafeInteger(entry.version) || !Number.isSafeInteger(status.version) || entry.version > status.version) { index += 1; continue; }
                    ticket.pendingReviewUndos.splice(index, 1);
                    finalizeUndoGroups(entry.undoOf, entry.groupId);
                    consumedUndos.push(entry);
                  }
                }
                if (consumedUndos.length) {
                  const reviewGroups = doc.review && Array.isArray(doc.review.groups) ? doc.review.groups : [];
                  const pendingGroups = doc.pendingReview && doc.pendingReview.record && Array.isArray(doc.pendingReview.record.groups) ? doc.pendingReview.record.groups : [];
                  doc.reviewDiff = null;
                  doc.reviewDiffMeta = null;
                  setUi((prev) => ({ ...prev, reviewDiff: null }));
                  const relatedUndos = consumedUndos.filter((entry) => Array.isArray(entry.undoOf) && entry.undoOf.length > 0);
                  releasedLastGroup = relatedUndos.length > 0 && !relatedUndos.some((entry) => entry.undoOf.some((id) => reviewGroups.includes(id) || pendingGroups.includes(id)));
                  if (releasedLastGroup && doc.saveTimer) { clearTimeout(doc.saveTimer); doc.saveTimer = null; }
                  if (reviewGroups.length) {
                    showReview();
                  } else if (releasedLastGroup) {
                    if (doc.dirty) {
                      showPhase('dirty', doc.composing ? '输入中…' : '编辑中…');
                      saveStatus.update(true);
                    }
                  }
                }
                // API.md §3.2 消脏唯一条件：version===savedVersion && pending===0 && error==null。
                // onStatus 为 null / client 未分配 / 会话错误 / 本端还有 pending / 镜像有缺口
                // （含应用未确认、保存飞行中）时绝不消脏；savedVersion 前进本身不消脏。
                if (doc.dirty && !releasedLastGroup && !doc.pendingApply && !doc.applyUnknown && !doc.composing && !doc.saving
                  && doc.mirror && doc.mirror.continuous && !doc.gapDeltas.length
                  && status.error == null && !status.conflict && status.pending === 0
                  && Number.isSafeInteger(status.savedVersion) && status.version === status.savedVersion) {
                  doc.dirty = false;
                  if (doc.saveTimer) { clearTimeout(doc.saveTimer); doc.saveTimer = null; }
                  saveStatus.update(false, true);
                  if (doc.phase === "dirty") showPhase("ready", "已同步保存");
                }
              }
            }
            return;
          }
          if (type === "bridge-ready") {
            syncAppearance();
            if (doc.bridgeUp) return;
            doc.bridgeUp = true;
            post("theme", { dark: isDarkTheme() });
            maybeBoot();
            return;
          }
          if (type === "init") {
            syncAppearance();
            doc.editorReady = true;
            if (data.content && data.content.again === true && doc.pendingApply) {
              post(doc.pendingApply.firstOpen ? "open" : "setValue",doc.pendingApply.wire);
              return;
            }
            maybeBoot();
            return;
          }
          if (type === "change") { if (!doc.mirror && !doc.pendingApply) onDirty(data.content); return; }
          if (type === "manual-save") { manualSave(data.content); return; }
          if (type === "text") { onSnapshot(data.content); return; }
          if (type === "insert-to-chat") { void onInsertToChat(data.content); return; }
          if (type === "insert-quote") { void onInsertQuote(data.content); return; }
          if (type === "edit-target") { void onEditTarget(data.content); return; }
          if (type === "host-invoke") { handleHostInvoke(data.content, post, hostInvokeBinding()); return; }
          if (type === "openLink" && data.content) {
            try {
              const url = new URL(data.content);
              if (url.protocol === "https:" || url.protocol === "http:") window.open(url.href, "_blank", "noopener");
            } catch (e) { /* Invalid destination or popup blocked. */ }
            return;
          }
          // scroll / img / media-command 等：MVP 静默（协议 v1 无对应能力）。
        }

        async function settleLegacySlot(savedText) {
          const legacy = readRecoverySlot(null, doc.absPath);
          if (!legacy) return;
          if (typeof legacy.text === 'string' && legacy.text === savedText) {
            clearRecoverySlot(null, doc.absPath);
            return;
          }
          // A differing legacy slot is historical content: archive it (with a durable
          // copy) before clearing. A failed archive keeps the slot in localStorage.
          await archiveDraftSlot(legacy, 'legacy-draft');
        }

        async function archiveDraftSlot(slot, tag) {
          const text = typeof slot?.text === 'string' ? slot.text : '';
          let archivePath = '';
          try {
            const result = await api("docs/archive", {
              path: doc.absPath, text, tag,
              baseVersion: typeof slot?.baseVersion === 'string' ? slot.baseVersion : null,
              docToken: typeof slot?.docToken === 'string' ? slot.docToken : null,
            });
            if (!result || result.ok !== true || typeof result.value?.archivePath !== 'string' || result.value.archivePath.length === 0)
              throw new Error(result?.error?.message || result?.error?.code || 'archive endpoint returned no path');
            archivePath = result.value.archivePath;
          } catch (error) {
            showNotice('旧草稿归档失败，未改动当前文件：' + String(error && error.message ? error.message : error));
            return null;
          }
          if (typeof slot?.docToken === 'string' && slot.docToken) {
            try { inspectStoreResult(await draftStore()?.clear?.(doc.absPath, slot.docToken, slot?.session)); }
            catch (error) { showNotice('旧草稿已归档，但恢复记录清理失败：' + String(error && error.message ? error.message : error)); }
          }
          // Only retire the legacy slot when it is absent or carries this same text;
          // a differing legacy slot is another draft and is left for its own archive.
          const legacy = readRecoverySlot(null, doc.absPath);
          if (!legacy || (typeof legacy.text === 'string' && legacy.text === text)) clearRecoverySlot(null, doc.absPath);
          showNotice(archivePath ? ('已归档旧草稿副本：' + archivePath) : '已归档旧草稿副本');
          return archivePath;
        }

        async function restoreRecovery() {
          const slot=doc.recovery;
          if (!slot || typeof slot.text!=="string" || doc.pendingApply || doc.applyUnknown) return false;
          // A recovery slot is only safe on top of the disk version it was based on.
          // If the file was saved afterwards, the slot is a historical draft: archive
          // it instead of overwriting newer content (the 2026-11-08 loss).
          if (!sameRecoveryBase(slot, doc.lastVersion)) {
            const archived = await archiveDraftSlot(slot, 'stale-draft');
            doc.recovery = null;
            if (archived) {
              showPhase(doc.dirty ? 'dirty' : 'ready', '');
              return false;
            }
            if (!alive()) return false;
            doc.staleDraftPending = slot;
            showError('旧草稿归档失败；草稿仍保留，未改动当前文件。可重试归档。');
            return false;
          }
          // Keep a durable copy of the currently displayed disk text before applying
          // a recovery. A recovery must never be the only surviving copy of either side.
          const current = typeof doc.text === 'string' ? doc.text : '';
          const expectedEditSeq = doc.editSeq;
          try {
            const backup = await api('docs/archive', { path: doc.absPath, text: current, tag: 'pre-restore', baseVersion: doc.lastVersion || null, docToken: doc.token });
            if (!backup || backup.ok !== true || typeof backup.value?.archivePath !== 'string' || backup.value.archivePath.length === 0)
              throw new Error(backup?.error?.message || 'archive endpoint returned no path');
          } catch (error) {
            doc.recoveryBackupFailed = true;
            showError('恢复前备份失败，已取消恢复：' + String(error && error.message ? error.message : error));
            return false;
          }
          // Re-check after the async backup: new input or a disk version change
          // during the backup must abort (and be re-routed to the stale path),
          // otherwise the recovery would overwrite content that appeared meanwhile.
          if (!alive()) return false;
          if (doc.editSeq !== expectedEditSeq || doc.dirty || !sameRecoveryBase(slot, doc.lastVersion)) {
            if (!sameRecoveryBase(slot, doc.lastVersion)) {
              const archived = await archiveDraftSlot(slot, 'stale-draft');
              doc.recovery = null;
              if (archived) {
                showPhase(doc.dirty ? 'dirty' : 'ready', '');
                return false;
              }
              doc.staleDraftPending = slot;
              showError('旧草稿归档失败；草稿仍保留，未改动当前文件。可重试归档。');
              return false;
            }
            showNotice('恢复已取消：备份期间出现新的改动，请重试恢复');
            return false;
          }
          return applyToFrame({kind:'restore',value:{text:slot.text,version:doc.lastVersion,displayPath:doc.displayPath,size:slot.text.length},firstOpen:false,opts:{},path:doc.absPath,baseVersion:doc.lastVersion,loadSeq:doc.loadSeq,editSeq:doc.editSeq,recoverySlot:slot});
        }

        function discardRecovery() {
          const slot=doc.recovery;doc.recovery=null;doc.phase='ready';doc.recoveryBackupFailed=false;
          clearRecoverySlot(null,doc.absPath);
          const token=typeof slot?.docToken==='string'&&slot.docToken?slot.docToken:null;
          if(token){try{Promise.resolve(draftStore()?.clear?.(doc.absPath,token,slot?.session)).catch(error=>showNotice('清除恢复记录失败：'+String(error)));}catch(error){showNotice('清除恢复记录失败：'+String(error));}}
          void clearDraftMirror("discard");
          setUiIfChanged({phase:'ready',detail:'已丢弃恢复内容',notice:'',recovery:null});
          if (finishPendingSlotCheck()) showPhase('ready', '');
          return Promise.resolve();
        }

        async function copyMine() {
          const pulled = await pullText();
          if (!alive()) return;
          const text = pulled.stale ? doc.text : pulled.text;
          try {
            const clipboard = clipboardOf();
            if (!clipboard || typeof clipboard.writeText !== "function") throw new Error("clipboard unavailable");
            await clipboard.writeText(text);
            post("toast", "已复制当前编辑内容");
            if (doc.missing) showPhase("missing", "已复制当前编辑内容；磁盘上的文件仍不存在");
            else if (doc.readonly) showPhase("readonly", "已复制当前编辑内容；原文件仍只读或被占用");
            else showPhase("conflict", "已复制当前编辑内容；磁盘版本未覆盖");
          } catch (error) {
            post("toast", "复制失败：" + String(error && error.message ? error.message : error));
          }
        }

        function forceReload() {
          if (doc.dead || doc.pendingApply || doc.applyUnknown || doc.saving) {
            showNotice('编辑器同步或保存进行中，暂时不能重载磁盘版本；请稍后再试');
            return;
          }
          const seq = doc.editSeq;
          void (async () => {
            // Discarding a conflict must not be the only copy of the user's text.
            if (doc.recovery) {
              const recoverySlot = {
                text: typeof doc.recovery.text === 'string' ? doc.recovery.text : '',
                baseVersion: typeof doc.recovery.baseVersion === 'string' ? doc.recovery.baseVersion : doc.lastVersion,
                docToken: typeof doc.recovery.docToken === 'string' ? doc.recovery.docToken : undefined,
              };
              const archivedRecovery = await archiveDraftSlot(recoverySlot, 'pre-reload-recovery');
              if (!archivedRecovery) {
                if (alive()) showPhase('conflict', '未重载：恢复草稿归档失败，当前编辑内容已保留；可重试');
                return;
              }
            }
            if (doc.dirty) {
              let text = typeof doc.text === "string" ? doc.text : "";
              try {
                const pulled = await pullText();
                if (pulled && typeof pulled.text === "string" && !pulled.stale) text = pulled.text;
              } catch (error) { /* 保底用父镜像 */ }
              const archived = await archiveDraftSlot({ text, baseVersion: doc.lastVersion, docToken: doc.token }, 'pre-reload');
              if (!archived) {
                if (alive()) showPhase('conflict', '未重载：冲突内容归档失败，当前编辑内容已保留；可重试');
                return; // keep the conflict banner and the draft
              }
            }
            if (!alive() || doc.editSeq !== seq) {
              showNotice('重载已取消：归档期间出现新的编辑，请重试');
              return;
            }
            stopLive(true);   // 冲突后重载 = 放弃旧房间，重新 join
            await clearDraftMirror('reload');
            setUiIfChanged({ phase: "loading", detail: "", notice: "" });
            const loaded = await loadFromDisk({ silent: false, discard: true });
            if (!loaded && alive() && (doc.dirty || doc.conflict)) {
              showPhase("conflict", "未重载，当前编辑内容已保留；可再次重载磁盘版本");
            }
          })();
        }

        function removeLiveRecovered(index, message) {
          const items = Array.isArray(doc.liveRecoveredItems) ? doc.liveRecoveredItems.slice() : [];
          if (index < 0 || index >= items.length) return;
          items.splice(index, 1);
          doc.liveRecoveredItems = items.length ? items : null;
          setUi((prev) => ({ ...prev, recovered: items.length ? items : null, ...(items.length ? {} : { railOpen: false }) }));
          if (message) showNotice(message);
        }

        // 横幅按钮回调（渲染侧通过 st.actions 取当前代）。
        function syncConflictUi() { setUi((prev) => ({ ...prev })); }
        function closeConflictPanel() {
          doc.conflictSession = null;
          doc.conflictChoices = [];
          doc.conflictBusy = false;
          syncConflictUi();
        }
        function chooseConflict(index, choice, text) {
          const choiceList = Array.isArray(doc.conflictChoices) ? doc.conflictChoices.slice() : [];
          if (!doc.conflictSession || index < 0 || index >= choiceList.length) return;
          choiceList[index] = { ...choiceList[index], choice, ...(text === undefined ? {} : { text: String(text) }) };
          doc.conflictChoices = choiceList;
          syncConflictUi();
        }
        async function openConflict() {
          if (!alive() || !doc.opened || !doc.absPath || doc.untitled) return;
          if (doc.pendingApply || doc.applyUnknown || doc.saving) { showNotice('编辑器同步或保存进行中，暂时不能打开冲突；请稍后再试'); return; }
          if (doc.conflictBusy) return;
          const pathAtStart = doc.absPath;
          doc.conflictBusy = true; syncConflictUi();
          let result = null;
          try { result = await api('documents.conflictOpen', { path: pathAtStart, cwd: doc.workspace }); } catch (e) { result = null; }
          if (!alive() || doc.absPath !== pathAtStart) { doc.conflictBusy = false; syncConflictUi(); return; }
          doc.conflictBusy = false;
          if (!result || result.ok !== true) {
            const code = result?.error?.code || '';
            showNotice('打开冲突失败：' + String(result?.error?.message || code || 'unknown'));
            syncConflictUi();
            return;
          }
          const value = result.value || {};
          if (value.conflict === false) {
            closeConflictPanel();
            doc.conflict = false;
            doc.externalStale = false;
            if (doc.review) showReview();
            else if (doc.dirty) showPhase('dirty', '冲突已消失；当前编辑内容已保留');
            else { showPhase('loading', ''); void loadFromDisk({ silent: true, reason: 'conflict-gone' }); }
            return;
          }
          doc.conflictSession = value;
          doc.conflictChoices = conflictDefaultChoices(value);
          syncConflictUi();
          setUi((prev) => ({ ...prev, railOpen: false }));
        }
        async function applyConflict() {
          const session = doc.conflictSession;
          if (!session || doc.conflictBusy) return;
          if (!conflictApplyEnabled(session, doc.conflictChoices, doc.conflictBusy)) {
            showNotice('请为每个冲突选择处理方式；手动编辑不能为空');
            return;
          }
          if (doc.pendingApply || doc.applyUnknown || doc.saving) { showNotice('编辑器同步或保存进行中，暂时不能应用冲突选择；请稍后再试'); return; }
          doc.conflictBusy = true; syncConflictUi();
          let result = null;
          try {
            result = await api('documents.conflictResolve', {
              path: doc.absPath, cwd: doc.workspace, conflictId: session.conflictId,
              resolutions: conflictResolutionsFromChoices(doc.conflictChoices),
            });
          } catch (e) { result = null; }
          if (!alive()) return;
          doc.conflictBusy = false;
          if (!result || result.ok !== true) {
            const code = result?.error?.code || '';
            if (code === 'MP_DOC_STALE' || code === 'MP_CONFLICT_NOT_FOUND' || code === 'MP_LIVE_NO_ROOM' || code === 'MP_LIVE_SESSION') {
              closeConflictPanel();
              doc.conflict = true;
              doc.resolvedDisk = null;
              stopSaveTimer();
              showPhase('conflict', '冲突已变化或会话已过期；请重新点「查看冲突」');
              showNotice('未应用：' + String(result?.error?.message || code));
            } else {
              syncConflictUi();
              showNotice('解决冲突失败：' + String(result?.error?.message || code || 'unknown'));
            }
            return;
          }
          const value = result.value || {};
          if (value.changed === false) {
            closeConflictPanel();
            if (value.resolved === true) {
              doc.lastVersion = typeof value.diskVersion === 'string' && value.diskVersion ? value.diskVersion : doc.lastVersion;
              doc.resolvedDisk = typeof value.resolvedDisk === 'string' && value.resolvedDisk ? value.resolvedDisk : session.diskHash;
              // "Keep mine" did not change the buffer, but the buffer still
              // differs from disk; mark dirty or Ctrl+S would be a clean no-op
              // and the approved overwrite would never be written.
              doc.dirty = true;
              doc.staleNotified = false;
              doc.liveStaleRounds = 0;
              doc.liveStaleBlocked = false;
              // Keep the review controls available alongside the current draft.
              if (doc.review) persistReviewState();
            }
            doc.conflict = false;
            doc.externalStale = false;
            stopSaveTimer();
            if (doc.review) {
              showReview();
            } else {
              showPhase(doc.dirty ? 'dirty' : 'ready', value.resolved === true ? '已保留我的版本；保存时会覆盖磁盘' : '冲突已解决（正文未改变）');
            }
            return;
          }
          // Optimistic review: the host wrote one conflict-resolve group. Set the
          // review before closing so no pending save timer can write unreviewed
          // text, and persist with the new disk version.
          doc.lastVersion = typeof value.diskVersion === 'string' && value.diskVersion ? value.diskVersion : doc.lastVersion;
          doc.resolvedDisk = typeof value.resolvedDisk === 'string' && value.resolvedDisk ? value.resolvedDisk : session.diskHash;
          const groupId = typeof value.groupId === 'string' && value.groupId ? value.groupId : null;
          if (groupId) {
            const count = Array.isArray(value.applied) && value.applied.length ? value.applied.length : 1;
            doc.review = mergeReviewGroup(doc.review, groupId, count);
            persistReviewState();
            doc.reviewDiff = null;
            doc.reviewDiffMeta = null;
            setUi((prev) => ({ ...prev, reviewDiff: null }));
          }
          doc.conflict = false;
          doc.externalStale = false;
          doc.staleNotified = false;
          doc.liveStaleRounds = 0;
          doc.liveStaleBlocked = false;
          // The resolve changed the buffer relative to disk; never let a stale
          // dirty bit turn the following Ctrl+S into a clean no-op.
          doc.dirty = true;
          stopSaveTimer();
          closeConflictPanel();
          if (doc.review) {
            showReview();
          } else {
            showPhase('dirty', '冲突已解决；当前内容尚未保存');
          }
          // Do not call refreshLiveRoom here: R1 would turn the dirty buffer into
          // a fake conflict. post() has no R1 guard and lets the facade exchange.
          post('live-refresh', { protocol: 2, docToken: doc.token });
          setTimeout(() => {
            if (alive() && doc.resolvedDisk && !doc.review) showNotice('冲突已解决；正在等待编辑器同步');
          }, 1500);
        }
        async function cancelConflict() {
          if (doc.conflictBusy) return;
          const session = doc.conflictSession;
          const conflictId = session && session.conflictId;
          closeConflictPanel();
          if (!conflictId) return;
          try { await api('documents.conflictCancel', { path: doc.absPath, conflictId }); }
          catch (e) { /* session is memory-only; TTL will clear it */ }
        }

        st.actions = {
          reloadDisk: forceReload,
          copyMine: copyMine,
          retryMissing,
          retryReadonly,
          openSaveAs,
          openRecoveryCenter,
          closeRecoveryCenter,
          readRecoveryItem,
          closeSaveAs,
          submitSaveAs,
          openConflict,
          applyConflict,
          cancelConflict,
          chooseConflict,
          restoreRecovery: restoreRecovery,
          discardRecovery: discardRecovery,
          clearNotices: clearRailNotices,
          copyRecoveredPath: (index) => {
            const items = doc.liveRecoveredItems || [];
            const item = items[index];
            if (!item) return;
            // 只把路径写入剪贴板（web shell 既有能力）；不读取、不打开该文件。
            const clipboard = clipboardOf();
            if (!clipboard || typeof clipboard.writeText !== "function") { showNotice("剪贴板不可用，请手动选择复制路径"); return; }
            clipboard.writeText(item.recoveryPath).then(
              () => showNotice("已复制草稿副本路径：" + item.recoveryPath),
              (error) => showNotice("复制失败：" + String(error && error.message || error)),
            );
          },
          restoreLiveRecovered: (index) => {
            const items = doc.liveRecoveredItems || [];
            const item = items[index];
            if (!item || !doc.absPath) return;
            if (doc.pendingApply || doc.applyUnknown || doc.saving || doc.phase === 'loading') {
              showNotice('编辑器同步或保存进行中，暂时不能恢复；请稍后再试');
              return;
            }
            const baseVersion = typeof doc.lastVersion === 'string' ? doc.lastVersion : '';
            void api('documents.recover', {
              path: doc.absPath,
              recoveryPath: item.recoveryPath,
              baseVersion,
            }).then((result) => {
              if (!result || result.ok !== true) {
                showNotice('恢复失败：' + String(result?.error?.message || result?.error?.code || 'unknown'));
                return;
              }
              removeLiveRecovered(index, result.value?.saved === false ? '已请求恢复到编辑器缓冲区，请确认编辑器内容后保存' : '已恢复到文件');
              if (result.value?.saved === true) {
                if (doc.live) stopLive(true);
                showPhase('loading', '');
                void loadFromDisk({ silent: false });
              } else {
                // The buffer append is delivered through the live exchange; pull
                // a snapshot once so the UI does not claim a state it has not seen.
                setTimeout(() => { if (alive() && !doc.dead) void requestSnapshot('apply'); }, 350);
              }
            }).catch((error) => showNotice('恢复失败：' + String(error && error.message ? error.message : error)));
          },
          discardLiveRecovered: (index) => {
            const items = doc.liveRecoveredItems || [];
            const item = items[index];
            if (!item || !doc.absPath) return;
            if (typeof window.confirm === 'function' && !window.confirm('丢弃这份恢复副本？文件不会再被恢复。')) return;
            void api('documents.discardRecovery', { path: doc.absPath, recoveryPath: item.recoveryPath }).then((result) => {
              if (!result || result.ok !== true) {
                showNotice('丢弃失败：' + String(result?.error?.message || result?.error?.code || 'unknown'));
                return;
              }
              removeLiveRecovered(index, '已丢弃恢复副本');
            }).catch((error) => showNotice('丢弃失败：' + String(error && error.message ? error.message : error)));
          },
          dismissRecovered: () => {
            doc.liveRecoveredItems = null;
            setUi((prev) => (prev.recovered ? { ...prev, recovered: null, railOpen: false } : prev));
          },
          reviewUndo: () => {
            const review = doc.review;
            if (!review || !doc.absPath || doc.reviewUndoBusy || !reviewStillOwned()) return;
            if (doc.pendingApply || doc.applyUnknown || doc.saving) { showNotice('编辑器同步或保存进行中，暂时不能撤销；请稍后再试'); return; }
            const groupIds = Array.isArray(review.groups) ? review.groups.slice() : [];
            if (!groupIds.length) return;
            const path = doc.absPath, docToken = doc.token;
            const epoch = doc.mirror && doc.mirror.session ? doc.mirror.session.epoch : null;
            const ownsReview = () => alive() && !doc.flushed && doc.absPath === path && doc.token === docToken
              && (epoch == null || (doc.mirror && doc.mirror.session && doc.mirror.session.epoch === epoch));
            doc.reviewUndoBusy = true;
            void (async () => {
              if (doc.live) {
                const flushed = await flushLive();
                if (!ownsReview() || doc.review !== review) return;
                if (!flushed.ok || !flushed.result) {
                  showNotice('手动编辑尚未同步，请稍后重试撤销');
                  return;
                }
              }
              const result = await api('documents.undoGroups', { path, groupIds,
                ...(review.savedForLater ? {requireRecordedHistory: true} : {}) });
              if (!ownsReview()) return;
              if (!result || result.ok !== true) {
                const message = result?.error?.reason === 'intervening-overlap'
                  ? '这段已有手动修改。可按 Ctrl+S 保存当前正文，或查看差异后手动取舍。'
                  : undoFailureNotice(result && result.error);
                if (doc.review) showReview(message);
                showNotice(message);
                return;
              }
              doc.ignoreRemoteGroupId = result.value?.groupId || null;
              finalizeUndoGroups(groupIds, doc.ignoreRemoteGroupId);
              // A queued save must flush the inverse even if its receipt arrived
              // before the renderer which was clean at the start of this undo.
              if (result.value?.changed !== false && result.value?.source === 'buffer') doc.dirty = true;
              const message = undoResultNotice(result.value, groupIds.length);
              const pending = Array.isArray(result.value?.undoMarkPending) ? result.value.undoMarkPending.length : 0;
              if (result.value?.reopenedConflict === true) {
                doc.conflict = true;
                doc.resolvedDisk = null;
                showPhase('conflict', '撤销后冲突重新出现：磁盘与编辑器都改了；请重新「查看冲突」');
                const storage = (result.value?.source === 'disk' || result.value?.saved === true)
                  ? '已写盘' : '仅撤销编辑器缓冲区，磁盘未改变';
                showNotice('撤销成功；冲突已重新出现，保存前请先解决；' + storage
                  + (pending > 0 ? '；审阅标记未完全写入（' + pending + ' 组），重新打开后可能再次出现审阅提示' : ''));
              } else if (doc.review) {
                showNotice(message);
              } else {
                showPhase(doc.dirty ? 'dirty' : 'ready', message);
                showNotice(message);
              }
            })().catch((error) => { if (ownsReview()) showNotice('撤销请求未完成：' + String(error && error.message ? error.message : error)); })
              .finally(() => {
                doc.reviewUndoBusy = false;
                if (doc.saveAfterReviewUndo && ownsReview()) {
                  doc.saveAfterReviewUndo = false;
                  manualSave();
                }
              });
          },
          reviewKeep: () => {
            if (!doc.review || doc.reviewUndoBusy || !reviewStillOwned()) return;
            const alreadySaved = doc.review.savedForLater && !doc.dirty;
            doc.review = null;
            clearPersistedReview();
            doc.reviewDiff = null;
            doc.reviewDiffMeta = null;
            doc.ignoreRemoteGroupId = null;
            // A review exists because the buffer contains accepted remote
            // changes. Do not rely on a possibly-cleared dirty bit: mark it so
            // the explicit keep action always reaches runSave instead of
            // being treated as a clean no-op.
            setUi((prev) => ({ ...prev, reviewDiff: null, railOpen: false }));
            if (alreadySaved) { showPhase('ready', '已完成审阅'); return; }
            doc.dirty = true;
            showPhase('dirty', '已保留 AI 修改，正在保存');
            scheduleSave(0);
          },
          reviewLocate: (index) => {
            const meta = doc.reviewDiffMeta;
            if (!meta || meta.chainOk !== true) {
              showNotice('这组差异是历史片段，正文已变化，无法证明当前坐标；未跳转（请用撤销或重新查看差异）');
              return;
            }
            if (meta.editSeq !== doc.editSeq) {
              showNotice('查看差异后正文又有改动，历史坐标已失效；未跳转，请重新查看差异');
              return;
            }
            const change = Array.isArray(doc.reviewDiff) ? doc.reviewDiff[index] : null;
            if (!change) { showNotice('该差异已不在当前列表中'); return; }
            const located = mp208PlanHistoricalLocate(meta, index);
            if (!located.ok) {
              showNotice('该差异没有可证明的当前位置（历史片段）；未跳转');
              return;
            }
            if (Number.isSafeInteger(doc.text && doc.text.length) && located.to > doc.text.length) {
              showNotice('该差异的当前位置已超出正文；未跳转，请重新查看差异');
              return;
            }
            post('cmd', { kind: 'reveal', from: located.from, to: located.to });
            showNotice('已定位到修改处（已按版本链重定位）；正文内容未改动');
          },
          reviewDiff: () => {
            const review = doc.review;
            if (!review || !doc.absPath) return;
            const groupIds = Array.isArray(review.groups) ? review.groups.slice() : [];
            if (!groupIds.length) return;
            void api('documents.reviewGroups', { path: doc.absPath, groupIds }).then((result) => {
              if (!result || result.ok !== true) { showNotice('读取差异失败：' + String(result?.error?.message || result?.error?.code || 'unknown')); return; }
              const groups = Array.isArray(result.value?.groups) ? result.value.groups : [];
              const changes = [];
              for (const group of groups) {
                for (const change of Array.isArray(group.changes) ? group.changes : []) {
                  changes.push({ ...change, group: group.index });
                }
              }
              if (!changes.length) { showNotice('该组没有可显示的差异'); return; }
              doc.reviewDiff = changes;
              doc.reviewDiffMeta = {
                chainOk: result.value?.chainOk === true,
                chainReason: result.value?.chainReason || null,
                currentRevisionId: result.value?.currentRevisionId || null,
                editSeq: doc.editSeq,
                groups: groups,
                at: Date.now(),
              };
              setUi((prev) => ({ ...prev, reviewDiff: changes, railOpen: true }));
            }).catch((error) => showNotice('读取差异失败：' + String(error && error.message ? error.message : error)));
          },
          closeReviewDiff: () => {
            if (doc) doc.draftDiffRequest = (doc.draftDiffRequest || 0) + 1;
            doc.reviewDiff = null;
            doc.reviewDiffMeta = null;
            setUi((prev) => ({ ...prev, reviewDiff: null, draftComparison: null, railOpen: false }));
          },
          draftDiff: async () => {
            const d = doc;
            if (!d || d.dead || d.untitled || !d.absPath || !alive()) return;
            const recoveryText = !d.draftRecovered && d.recovery && typeof d.recovery.text === "string" ? d.recovery.text : null;
            if (recoveryText === null && !(d.draftRecovered && d.dirty)) return;
            const source = recoveryText === null ? "draft" : "recovery";
            const request = (d.draftDiffRequest || 0) + 1;
            d.draftDiffRequest = request;
            const loadSeq = d.loadSeq;
            const editSeq = d.editSeq;
            const docToken = d.token;
            const recoveryRef = d.recovery || null;
            const recoveryTs = d.recovery && d.recovery.ts;
            const sameDoc = () => d === doc && !d.dead && alive() && d.draftDiffRequest === request && d.loadSeq === loadSeq && (d.token || null) === (docToken || null);
            const state = (value) => ({ ...value, path: d.absPath, loadSeq, editSeq, token: docToken, source, recoveryTs });
            const stale = () => {
              if (!sameDoc()) return;
              setUi((prev) => ({ ...prev, draftComparison: state({ error: "内容或草稿状态已变化，请重新点击查看差异" }), railOpen: true }));
            };
            setUi((prev) => ({ ...prev, draftComparison: state({ loading: true }), railOpen: true }));
            let diskText;
            try {
              const reply = await api("open", { path: d.absPath, live: false });
              const value = reply && typeof reply === "object" && reply.value && typeof reply.value === "object" ? reply.value : reply;
              if (!value || typeof value.text !== "string") throw new Error("no disk text");
              diskText = value.text;
            } catch (e) {
              if (sameDoc()) setUi((prev) => ({ ...prev, draftComparison: state({ error: "读取磁盘版本失败，未打开差异" }), railOpen: true }));
              return;
            }
            if (!sameDoc()) return;
            const sourceChanged = source === "recovery"
              ? (d.draftRecovered || (d.recovery || null) !== recoveryRef || (d.recovery && d.recovery.ts) !== recoveryTs)
              : (!d.draftRecovered || !d.dirty);
            if (d.editSeq !== editSeq || sourceChanged) { stale(); return; }
            let draftText = recoveryText;
            if (draftText === null) {
              let snap;
              try {
                snap = await pullText();
              } catch (e) {
                if (sameDoc()) setUi((prev) => ({ ...prev, draftComparison: state({ error: "读取当前草稿失败，未打开差异" }), railOpen: true }));
                return;
              }
              if (!sameDoc()) return;
              if (d.editSeq !== editSeq || !d.draftRecovered || !d.dirty) { stale(); return; }
              if (!snap || snap.stale || typeof snap.text !== "string") {
                stale();
                return;
              }
              draftText = snap.text;
            }
            if (typeof draftText !== "string") return;
            const same = diskText === draftText;
            let prefix = 0;
            const shortest = Math.min(diskText.length, draftText.length);
            while (prefix < shortest && diskText.charCodeAt(prefix) === draftText.charCodeAt(prefix)) prefix++;
            let suffix = 0;
            while (suffix < shortest - prefix && diskText.charCodeAt(diskText.length - 1 - suffix) === draftText.charCodeAt(draftText.length - 1 - suffix)) suffix++;
            const comparison = same ? { same: true } : {
              same: false,
              diskText: diskText.slice(prefix, diskText.length - suffix),
              draftText: draftText.slice(prefix, draftText.length - suffix),
            };
            if (!sameDoc()) return;
            setUi((prev) => ({ ...prev, draftComparison: state(comparison), railOpen: true }));
          },
          closeDraftComparison: () => {
            if (doc) doc.draftDiffRequest = (doc.draftDiffRequest || 0) + 1;
            setUi((prev) => ({ ...prev, draftComparison: null, railOpen: false }));
          },
          skipLegacyReview: () => {
            const pending = doc.pendingReview;
            if (!pending?.retryable || !alive()) return;
            try {
              if (pending.storage.getItem(pending.key) !== pending.raw) { void checkLegacyReview(pending); return; }
            } catch { return; }
            clearPersistedReview();
            showPhase(doc.dirty ? "dirty" : "ready", "已跳过旧审阅，正文保留");
          },
          retry: () => {
            if (doc.staleDraftPending) {
              const slot = doc.staleDraftPending;
              void (async () => {
                const archived = await archiveDraftSlot(slot, 'stale-draft');
                if (!archived || !alive() || doc.flushed) return;
                doc.staleDraftPending = null;
                finishPendingSlotCheck();
                if (alive()) showPhase(doc.dirty ? 'dirty' : 'ready', '');
              })();
              return;
            }
            if (doc.recovery && doc.phase === 'error' && doc.recoveryBackupFailed) { void restoreRecovery(); return; }
            if (doc.pendingReview) { void checkLegacyReview(doc.pendingReview); return; }
            if(doc.pendingApply || doc.applyUnknown){void requestSnapshot("apply");return;} if (doc.live) stopLive(true); showPhase("loading", ""); void loadFromDisk({ silent: false });
          },
        };
        doc.reload = (opts) => loadFromDisk(opts || {});
        doc.reloadDisk = forceReload;
        doc.copyMine = copyMine;

        window.addEventListener("mp-proposals-changed", onProposalsChanged);
        window.addEventListener("message", onMessage);
        const disposeMessage = () => { try { window.removeEventListener("mp-proposals-changed", onProposalsChanged); window.removeEventListener("message", onMessage); } catch (e) { /* 忽略 */ } };

        /* 焦点在 iframe 内时，Ctrl+S 由引擎 keymap 处理；焦点在 tab 壳、其它面板
         * 甚至对话输入框时，父窗口在捕获阶段兜住并保存当前可见的 Markdown tab，
         * 同时 preventDefault，避免浏览器弹“保存网页/HTML”。用户口径：只要这个
         * 文档 tab 打开着，不论当前焦点在不在编辑区，Ctrl+S 都应保存文档。 */
        const onManualShortcut = (event) => {
          if (!event || event.defaultPrevented || event.isComposing) return;
          if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
          if (String(event.key || "").toLowerCase() !== "s") return;
          if (doc.dead || doc.tabVisible === false || (props.inWorkbench && workbenchParked)) return;
          var focusedSurface = event.target?.closest?.("[data-mp-document-surface]");
          if (focusedSurface && focusedSurface !== rootRef.current) return;
          if (!focusedSurface && props.panel && hostSidebarRight?.active?.()?.id !== tab.id) return;
          if (!focusedSurface && (remoteIdeOpen || event.target?.closest?.("[data-rw-highlight-editor]"))) return;
          if (!focusedSurface && !props.inWorkbench && !workbenchParked
              && document.querySelector?.("#mp-stage [data-mp-document-surface]")?.getClientRects().length) return;
          event.preventDefault();
          event.stopPropagation();
          manualSave({ source: "shortcut" });
        };
        try {
          window.addEventListener("keydown", onManualShortcut, true);
          cleanups.push(() => { try { window.removeEventListener("keydown", onManualShortcut, true); } catch (e) { /* 忽略 */ } });
        } catch (e) { /* 无 window（测试环境） */ }

        // Prefer the shared host subscription. Older clients expose only the body attribute.
        let themeObserver = null;
        try {
          const repaint = () => post("theme",{dark:isDarkTheme()});
          themeViews.add(repaint);
          cleanups.push(() => themeViews.delete(repaint));
          if (!nativeScheme && typeof MutationObserver === "function" && document.body) {
            themeObserver = new MutationObserver(() => { post("theme", { dark: isDarkTheme() }); });
            themeObserver.observe(document.body, { attributes: true, attributeFilter: ["data-ds-dark-theme"] });
          }
        } catch (error) { themeObserver = null; }

        // Park only the disk watcher. The live room, journal, in-flight saves,
        // review queue and CM6 instance remain owned by the retained tab.
        const onVisibilityChange = () => {
          if (doc.dead) return;
          if (!doc.tabVisible || isDocumentHidden()) {
            clearPoll();
            const stream = doc.es;
            doc.es = null;
            doc.esHealthy = false;
            stream?.close();
            return;
          }
          startSse();
          if (!doc.opened || doc.untitled) return;
          if (doc.live) { void refreshLiveRoom(); return; }
          const path = doc.absPath, version = doc.lastVersion, seq = doc.editSeq;
          // Recheck even if the new EventSource has already reported healthy.
          void api("stat",{path}).then(result => {
            if (!alive() || doc.absPath !== path || doc.lastVersion !== version || doc.editSeq !== seq ||
                doc.tabVisible === false || isDocumentHidden() || doc.saving || doc.live) return;
            if (!result?.ok || !result.value) { schedulePoll(POLL_FAST_MS); return; }
            if (result.value.missing) { enterMissing(); return; }
            if (doc.missing) exitMissing();
            if (String(result.value.version) === String(version)) return;
            if (doc.dirty || doc.conflict || doc.review || doc.pendingApply || doc.composing || doc.applyUnknown) {
              doc.externalStale = true;
              if (doc.dirty && !doc.conflict) scheduleExternalVerify();
              return;
            }
            void loadFromDisk({silent:true,reason:"visible"});
          }).catch(() => schedulePoll(POLL_FAST_MS));
        };
        doc.visibilityChanged = onVisibilityChange;
        doc.panelNotice = showNotice;
        doc.selectionAction = action => {
          const inner = frameRef.current?.contentDocument;
          const button = inner?.getElementById(action === "quote" ? "dsh-md-insert" : "dsh-md-edit");
          if (!activeEditor() || !button) return showNotice("请先在正文中选取要操作的文字。");
          button.click();
        };
        try {
          document.addEventListener("visibilitychange", onVisibilityChange);
          cleanups.push(() => { try { document.removeEventListener("visibilitychange", onVisibilityChange); } catch (e) { /* 忽略 */ } });
        } catch (e) { /* 无 document（测试环境） */ }

        // tab 关闭/替换：signal 在记录移除时 abort，比 React 卸载更早，留出 requestText 的窗口。
        const tabSignal = tab && tab.signal;
        /* 【S2·浏览器硬刷新】reload 不会 abort tab.signal，也不会跑到 React 卸载：
           唯一能同步执行的边缘是 window 的 pagehide。这里**只做一次** captureDocScene()
           （既有实现：读 view.state.selection.main + 按 pathKey 写一份记录，失败静默），
           与切档/关闭完全同一条路径，绝不每键、每选区写，不碰磁盘正文。 */
        const onPageHide = () => {
          try { captureDocScene(); } catch (e) { /* 尽力而为：刷新边缘不能抛 */ }
        };
        try {
          if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
            window.addEventListener("pagehide", onPageHide);
            cleanups.push(() => { try { window.removeEventListener("pagehide", onPageHide); } catch (e) { /* 忽略 */ } });
          }
        } catch (e) { /* 无 window（测试环境） */ }
        try {
          if (tabSignal && typeof tabSignal.addEventListener === "function") {
            const onAbort = () => {
              try { captureReadingNow(); } catch (e) { /* reading capture is best effort */ }
              try { flushClose(); } catch (e) { /* 最后一搏失败不阻塞关闭 */ }
            };
            tabSignal.addEventListener("abort", onAbort, { once: true });
            cleanups.push(() => { try { tabSignal.removeEventListener("abort", onAbort); } catch (e) { /* 忽略 */ } });
          }
        } catch (e) { /* 旧宿主无 signal */ }

        startSse();

        return () => {
          try { flushClose(); } catch (e) { /* 已尽力 */ }
          try { stopReadingPosition(true); } catch (e) { /* 位置收尾不阻塞关闭 */ }
          /* 文章/AI/公众号绑定随这一代退场：先发出 unbind（同代幂等），再置 dead。
             顺序要紧：`alive()` 依赖 doc.dead，先置 dead 就等于放弃了通知服务端解绑。 */
          try {
            void articleForwarder.release({
              tabId: String((tab && (tab.occurrenceId || tab.id)) || ""),
              docToken: String(doc.token || ""),
              generation: doc.gen,
              path: String(doc.absPath || ""),
              sessionId: String(currentConversationSessionId() || workspaceContext().sessionId || ""),
              alive: () => false,
            });
          } catch (e) { /* 解绑失败不影响关闭 */ }
          doc.dead = true;
          cancelDraftMirror();
          // live 会话离场：先请 facade 解绑（iframe 还在时经上行 leave），再直接向宿主
          // 补一张 leave（幂等）兜底 iframe 已删的情形 —— 租约不落盘、不残留。
          try { stopLive(true); } catch (e) { /* 关闭路径不再抛 */ }
          if (doc.saveTimer) { clearTimeout(doc.saveTimer); doc.saveTimer = null; }
          if (doc.externalVerifyTimer) { clearTimeout(doc.externalVerifyTimer); doc.externalVerifyTimer = null; }
          if (doc.pendingApply) { clearTimeout(doc.pendingApply.timer); doc.pendingApply.resolve?.(false); doc.pendingApply.resolve=null; }
          if (doc.pollTimer) { clearTimeout(doc.pollTimer); doc.pollTimer = null; }
          // A pending close flush owns its deadline after React unmount. Its
          // timeout must still persist the cached recovery when the iframe is gone.
          if (doc.es) { try { doc.es.close(); } catch (e) { /* 已断 */ } doc.es = null; }
          if (themeObserver) { try { themeObserver.disconnect(); } catch (e) { /* 已断 */ } }
          for (let i = 0; i < cleanups.length; i += 1) {
            try { cleanups[i](); } catch (e) { /* 忽略 */ }
          }
          // 先移除 message 监听再拉全文 = 永远拿不到回执（LOG-3.3.8 已知缺口）；这里留到 flush 结束。
          if (doc.closeUntil) setTimeout(() => { disposeMessage(); try { Promise.resolve(draftStore()?.release?.({path:doc.absPath,docToken:doc.token})).then(inspectStoreResult).catch(()=>{}); } catch(e){} }, FLUSH_WAIT_MS + 80);
          else disposeMessage();
          forgetOwnedPath(doc.absPath);
          if (st.doc === doc) st.doc = null;
          st.actions = {};
        };
      }, [depKey]);

      /* ── tab 可见性变化：后台期间暂停覆盖，回到前台再决定重载 ── */
      React.useEffect(() => {
        const doc = st.doc;
        if (!doc) return;
        if (doc.tabVisible === tabVisible) return;
        doc.tabVisible = tabVisible;
        doc.visibilityChanged?.();
      }, [tabVisible]);

      if (!parsed) {
        return h("div", { style: emptyStyle }, "dsh-markdown-editor-typora: 无法解析文件地址 " + String(address == null ? "" : address));
      }

      const railInsetLeft = Number(props.railInsetLeft) || 0;
      const railInsetRight = Number(props.railInsetRight) || 0;
      const restoreHint = ui.saveStatus === "unsaved" && typeof ui.detail === "string" && ui.detail.includes("未写盘");
      const saveText = ui.saveStatus === "unsaved" ? (restoreHint ? "未保存 · 按 Ctrl+S 保存" : "未保存") : ui.saveStatus === "saved" ? "已保存" : "";
      const recoveredItems = Array.isArray(ui.recovered) ? ui.recovered : [];
      const draftComparison = ui.draftComparison &&
        st.doc &&
        ui.phase !== "review" &&
        !(Array.isArray(ui.reviewDiff) && ui.reviewDiff.length) &&
        ui.draftComparison.path === st.doc.absPath &&
        ui.draftComparison.loadSeq === st.doc.loadSeq &&
        (ui.draftComparison.token || null) === (st.doc.token || null) &&
        (ui.draftComparison.loading || ui.draftComparison.error || ui.draftComparison.editSeq === st.doc.editSeq) &&
        (ui.draftComparison.source !== "recovery" || (!st.doc.draftRecovered && st.doc.recovery && st.doc.recovery.ts === ui.draftComparison.recoveryTs)) &&
        (ui.draftComparison.source !== "draft" || (st.doc.draftRecovered && st.doc.dirty))
        ? ui.draftComparison : null;
      const reviewDiffItems = Array.isArray(ui.reviewDiff) ? ui.reviewDiff : [];
      const noticeItems = Array.isArray(ui.notices) ? ui.notices : [];
      const latestNotice = noticeItems[noticeItems.length - 1];
      const hasPopover = recoveredItems.length > 0 || reviewDiffItems.length > 0 || noticeItems.length > 0 || !!draftComparison;
      const doc = st.doc;
      const conflictSession = doc && doc.conflictSession ? doc.conflictSession : null;
      const conflictChoices = doc && Array.isArray(doc.conflictChoices) ? doc.conflictChoices : [];
      const conflictBusy = !!(doc && doc.conflictBusy);
      const toggleRail = () => {
        if (doc) doc.draftDiffRequest = (doc.draftDiffRequest || 0) + 1;
        setUi((prev) => ({ ...prev, railOpen: !prev.railOpen, ...(prev.railOpen ? { draftComparison: null } : {}) }));
      };
      const actions = [];
      let primaryText = "", primaryTone = "info";
      if (ui.phase === "readonly") {
        primaryText = "⚠ " + ui.detail;
        primaryTone = "warn";
        actions.push({ label: "重试保存", icon: "⟳", run: () => st.actions.retryReadonly && st.actions.retryReadonly() });
        actions.push({ label: "另存为…", icon: "⤓", run: () => st.actions.openSaveAs && st.actions.openSaveAs() });
        actions.push({ label: "历史副本", icon: "🕘", run: () => st.actions.openRecoveryCenter && st.actions.openRecoveryCenter() });
        actions.push({ label: "复制我的内容", icon: "⧉", run: () => st.actions.copyMine && st.actions.copyMine() });
      } else if (ui.phase === "missing") {
        primaryText = "⚠ " + ui.detail;
        primaryTone = "warn";
        actions.push({ label: "重试", icon: "⟳", run: () => st.actions.retryMissing && st.actions.retryMissing() });
        actions.push({ label: "另存为…", icon: "⤓", run: () => st.actions.openSaveAs && st.actions.openSaveAs() });
        actions.push({ label: "历史副本", icon: "🕘", run: () => st.actions.openRecoveryCenter && st.actions.openRecoveryCenter() });
        actions.push({ label: "复制我的内容", icon: "⧉", run: () => st.actions.copyMine && st.actions.copyMine() });
      } else if (ui.phase === "conflict") {
        primaryText = "⚠ " + ui.detail;
        primaryTone = "warn";
        actions.push({ label: "查看冲突", icon: "⇄", run: () => st.actions.openConflict && st.actions.openConflict() });
        actions.push({ label: "重载磁盘版本", icon: "↻", run: () => st.actions.reloadDisk && st.actions.reloadDisk() });
        actions.push({ label: "复制我的内容", icon: "⧉", run: () => st.actions.copyMine && st.actions.copyMine() });
      } else if (ui.phase === "review-check") {
        primaryText = ui.detail;
        if (doc?.pendingReview?.retryable) {
          actions.push({label:"重新核对", icon:"⟳", run:() => st.actions.retry?.()});
          actions.push({label:"跳过旧审阅", run:() => st.actions.skipLegacyReview?.()});
        }
      } else if (ui.phase === "review") {
        primaryText = "AI 修改待审阅 · " + ui.detail;
        primaryTone = "warn";
        actions.push({ label: "撤销本次", icon: "↶", run: () => st.actions.reviewUndo && st.actions.reviewUndo() });
        actions.push({ label: doc?.review?.savedForLater && !doc.dirty ? "完成审阅" : "保留并保存", icon: "✓", run: () => st.actions.reviewKeep && st.actions.reviewKeep() });
        actions.push({ label: "查看差异", icon: "≠", run: () => st.actions.reviewDiff && st.actions.reviewDiff() });
      } else if (ui.phase === "recovery" && ui.recovery) {
        primaryText = "↺ 检测到上次关闭时未保存的内容（" + new Date(ui.recovery.ts || Date.now()).toLocaleString() + "）";
        primaryTone = "warn";
        actions.push({ label: "恢复", icon: "↺", run: () => st.actions.restoreRecovery && st.actions.restoreRecovery() });
        actions.push({ label: "丢弃", icon: "🗑", run: () => st.actions.discardRecovery && st.actions.discardRecovery() });
      } else if (ui.phase === "error") {
        primaryText = "✗ " + ui.detail;
        primaryTone = "warn";
        actions.push({ label: "重试", icon: "⟳", run: () => st.actions.retry && st.actions.retry() });
        if (st.doc && st.doc.recovery && st.doc.recoveryBackupFailed) {
          actions.push({ label: "丢弃恢复内容", icon: "🗑", run: () => st.actions.discardRecovery && st.actions.discardRecovery() });
        }
      } else if (ui.phase === "loading") {
        primaryText = "正在加载文档…";
      }
      if (ui.phase !== "review" && !(Array.isArray(ui.reviewDiff) && ui.reviewDiff.length) && doc && !doc.untitled && (ui.recovery || (doc.recovery && typeof doc.recovery.text === "string") || (doc.draftRecovered && doc.dirty))) {
        actions.push({ label: "查看差异", icon: "≠", title: "只读比较当前草稿与磁盘版本", run: () => st.actions.draftDiff && st.actions.draftDiff() });
      }
      if (!primaryText && recoveredItems.length) {
        primaryText = "♻ 该文件存在 " + recoveredItems.length + " 份共享会话恢复的草稿副本（原件未被覆盖）";
        actions.push({ label: "查看", icon: "♻", run: toggleRail, aria: { "aria-expanded": !!ui.railOpen } });
        actions.push({ label: "知道了", icon: "✓", run: () => st.actions.dismissRecovered && st.actions.dismissRecovered() });
      } else if (recoveredItems.length) {
        actions.push({ label: "♻ " + recoveredItems.length, icon: "♻", className: "mp-rail-recovered", title: "查看共享会话恢复的草稿副本", run: toggleRail, aria: { "aria-expanded": !!ui.railOpen } });
      }
      if (!primaryText && latestNotice) {
        primaryText = latestNotice.text;
        primaryTone = latestNotice.kind === "warn" || latestNotice.kind === "error" ? "warn" : "info";
        for (const item of latestNotice.actions || []) actions.push(item);
      }
      if (noticeItems.length) {
        const extra = latestNotice && primaryText === latestNotice.text ? noticeItems.length - 1 : noticeItems.length;
        if (extra > 0) actions.push({ label: "＋" + extra, icon: "≡", className: "mp-rail-notices", title: "查看全部通知（" + extra + "）", run: toggleRail, aria: { "aria-expanded": !!ui.railOpen, "aria-label": "查看全部通知（" + extra + "）" } });
      }
      const frameName = "dsh-markdown-editor-typora-" + String((tab && (tab.id || tab.occurrenceId)) || "tab");
      const actionButton = (item, index) => h("button", {
        key: "rail-action-" + index,
        type: "button",
        className: "mp-rail-btn" + (item.className ? " " + item.className : ""),
        "data-icon": item.icon,
        title: item.title || item.label,
        onClick: () => { try { item.run && item.run(); } catch (e) { /* 忽略 */ } },
        ...(item.aria || {}),
      }, item.label);
      // B2: the rail is an out-of-flow bottom overlay above the editor's own
      // status bar. Passive status text passes hit-testing through to the
      // editor; only the actual buttons and popover trigger opt in.
      const saveAsPanel = () => {
        if (!ui.saveAsOpen) return null;
        return h('div', {
          key: 'save-as-panel', role: 'dialog', 'aria-label': '另存为',
          style: {
            position: 'absolute', top: 48, left: 16 + railInsetLeft, right: 16 + railInsetRight,
            zIndex: 70, boxSizing: 'border-box', padding: 12, borderRadius: 8,
            border: '1px solid color-mix(in srgb, currentColor 22%, transparent)',
            background: 'color-mix(in srgb, currentColor 8%, transparent)', backdropFilter: 'blur(12px)',
            boxShadow: '0 8px 24px color-mix(in srgb, black 30%, transparent)', color: 'inherit', fontSize: 12,
          },
        },
          h('div', { style: { fontWeight: 600, marginBottom: 8 } }, '另存为（新路径，不覆盖）'),
          h('input', {
            value: ui.saveAsValue || '', autoFocus: true, spellCheck: false,
            'aria-label': '另存为绝对路径',
            onChange: (event) => {
              const value = event.target.value;
              doc.saveAsValue = value;
              setUi((prev) => ({ ...prev, saveAsValue: value, saveAsError: '' }));
            },
            onKeyDown: (event) => {
              if (event.key === 'Enter') { event.preventDefault(); void st.actions.submitSaveAs?.(); }
              else if (event.key === 'Escape') { event.preventDefault(); st.actions.closeSaveAs?.(); }
            },
            style: { width: '100%', boxSizing: 'border-box', padding: '6px 7px', fontSize: 12, fontFamily: 'inherit', color: 'inherit', background: 'color-mix(in srgb, currentColor 6%, transparent)', border: '1px solid color-mix(in srgb, currentColor 22%, transparent)', borderRadius: 5 },
          }),
          ui.saveAsError ? h('div', { style: { color: '#d86', marginTop: 6 } }, ui.saveAsError) : null,
          h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 10 } },
            h('button', { type: 'button', className: 'mp-rail-btn', disabled: !!ui.saveAsBusy, onClick: () => st.actions.closeSaveAs && st.actions.closeSaveAs() }, '取消'),
            h('button', { type: 'button', className: 'mp-rail-btn', disabled: !!ui.saveAsBusy, onClick: () => st.actions.submitSaveAs && st.actions.submitSaveAs() }, ui.saveAsBusy ? '保存中…' : '保存'),
          ));
      };

      const recoveryCenterPanel = () => {
        if (!ui.recoveryCenterOpen) return null;
        const items = Array.isArray(ui.recoveryCenterItems) ? ui.recoveryCenterItems : [];
        return h('div', {
          key: 'recovery-center-panel', role: 'dialog', 'aria-label': '历史恢复副本',
          style: {
            position: 'absolute', top: 48, left: 16 + railInsetLeft, right: 16 + railInsetRight, bottom: 16,
            zIndex: 70, boxSizing: 'border-box', display: 'flex', flexDirection: 'column', minHeight: 0,
            padding: 12, borderRadius: 8, border: '1px solid color-mix(in srgb, currentColor 22%, transparent)',
            background: 'color-mix(in srgb, currentColor 8%, transparent)', backdropFilter: 'blur(12px)',
            boxShadow: '0 8px 24px color-mix(in srgb, black 30%, transparent)', color: 'inherit', fontSize: 12,
          },
        },
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 } },
            h('strong', { style: { flex: '1 1 auto' } }, '历史恢复副本（' + items.length + '）'),
            h('button', { type: 'button', className: 'mp-rail-btn', 'data-icon': '⌫', title: '关闭恢复中心', 'aria-label': '关闭恢复中心', onClick: () => st.actions.closeRecoveryCenter?.() }, '关闭')),
          ui.recoveryCenterError ? h('div', { style: { color: '#d86', marginBottom: 6 } }, ui.recoveryCenterError) : null,
          h('div', { style: { flex: '1 1 auto', minHeight: 0, overflow: 'auto' } },
            ui.recoveryCenterLoading
              ? h('div', { style: { opacity: 0.7, padding: 8 } }, '正在读取恢复索引…')
              : ui.recoveryCenterError
                ? null
                : items.length === 0
                  ? h('div', { style: { opacity: 0.7, padding: 8 } }, '当前文档没有可用的追加恢复副本。')
                  : items.map((item) => h('div', { key: item.recoveryPath, style: { display: 'flex', gap: 8, alignItems: 'center', padding: '6px 0', borderTop: '1px solid color-mix(in srgb, currentColor 12%, transparent)' } },
                    h('div', { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                      new Date(Number(item.at) || Date.now()).toLocaleString() + ' · v' + String(item.version || '') + ' · ' + String(item.bytes || 0) + ' bytes'),
                    h('button', { type: 'button', className: 'mp-rail-btn', 'data-icon': '👁', title: '查看恢复副本', 'aria-label': '查看恢复副本', onClick: () => st.actions.readRecoveryItem?.(item) }, '查看'),
                    h('button', { type: 'button', className: 'mp-rail-btn', 'data-icon': '⧉', title: '复制恢复副本路径', 'aria-label': '复制恢复副本路径', onClick: () => { try { void navigator.clipboard?.writeText?.(item.recoveryPath); } catch { /* best effort */ } } }, '复制路径')))),
          ui.recoveryPreview ? h('pre', {
            style: { flex: '0 1 40%', overflow: 'auto', margin: '8px 0 0', padding: 8, whiteSpace: 'pre-wrap', wordBreak: 'break-word', background: 'color-mix(in srgb, currentColor 5%, transparent)', borderRadius: 5, fontSize: 11.5 },
          }, ui.recoveryPreview) : null);
      };

      const conflictPanel = () => {
        if (!conflictSession) return null;
        const hunks = Array.isArray(conflictSession.hunks) ? conflictSession.hunks : [];
        const body = hunks.length
          ? hunks.map((hunk, index) => {
            const choice = conflictChoices[index] || { index, choice: 'ours', text: '' };
            const setChoice = (nextChoice, text) => st.actions.chooseConflict(index, nextChoice, text);
            return h('div', {
              key: 'conflict-hunk-' + index,
              style: { padding: '8px 0', borderTop: index ? '1px solid color-mix(in srgb, currentColor 12%, transparent)' : 'none' },
            },
              h('div', { style: { fontWeight: 600, marginBottom: 6 } }, '第 ' + (index + 1) + '/' + hunks.length + ' 处冲突'),
              h('div', { style: { display: 'grid', gap: 6, marginBottom: 8 } },
                h('div', { style: { background: 'color-mix(in srgb, currentColor 5%, transparent)', padding: 6, borderRadius: 5 } },
                  h('div', { style: { opacity: 0.65, fontSize: 11, marginBottom: 2 } }, 'base'),
                  h('pre', { style: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 11.5, maxHeight: 140, overflow: 'auto' } }, String(hunk.base || '').slice(0, 1500))),
                h('div', { style: { background: 'color-mix(in srgb, #2a7 12%, transparent)', padding: 6, borderRadius: 5 } },
                  h('div', { style: { opacity: 0.65, fontSize: 11, marginBottom: 2 } }, '我的'),
                  h('pre', { style: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 11.5, maxHeight: 140, overflow: 'auto' } }, String(hunk.ours || '').slice(0, 1500))),
                h('div', { style: { background: 'color-mix(in srgb, #4f8ef7 12%, transparent)', padding: 6, borderRadius: 5 } },
                  h('div', { style: { opacity: 0.65, fontSize: 11, marginBottom: 2 } }, '磁盘'),
                  h('pre', { style: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 11.5, maxHeight: 140, overflow: 'auto' } }, String(hunk.other || '').slice(0, 1500)))),
              h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' } },
                ['ours', 'theirs', 'both', 'manual'].map((key) => h('label', {
                  key: key, style: { display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11.5, cursor: 'pointer' },
                },
                  h('input', {
                    type: 'radio', name: 'mp-conflict-' + index, checked: choice.choice === key,
                    autoFocus: index === 0 && key === 'ours',
                    onChange: () => setChoice(key),
                  }), conflictChoiceLabel(key)))),
              choice.choice === 'manual'
                ? h('textarea', {
                  value: choice.text || '',
                  maxLength: 1024 * 1024,
                  onChange: (event) => setChoice('manual', event.target.value),
                  placeholder: '手动编辑这一处的结果',
                  'aria-label': '第 ' + (index + 1) + ' 处手动结果',
                  style: { width: '100%', boxSizing: 'border-box', minHeight: 56, marginTop: 6, padding: 5, fontSize: 12, fontFamily: 'inherit', resize: 'vertical' },
                })
                : null);
          })
          : h('div', { style: { padding: '10px 0', opacity: 0.85 } },
            conflictSession.clean ? '这两边没有重叠冲突，可直接应用合并结果。' : '没有可显示的冲突块。');
        return h('div', {
          key: 'conflict-panel',
          role: 'dialog',
          'aria-label': '冲突解决',
          style: {
            position: 'absolute', top: 34, left: 8 + railInsetLeft, right: 8 + railInsetRight, bottom: 8,
            zIndex: 60, boxSizing: 'border-box', display: 'flex', flexDirection: 'column', minHeight: 0,
            padding: 10, borderRadius: 8, border: '1px solid color-mix(in srgb, currentColor 22%, transparent)',
            background: 'color-mix(in srgb, currentColor 8%, transparent)', backdropFilter: 'blur(12px)',
            boxShadow: '0 8px 24px color-mix(in srgb, black 30%, transparent)', color: 'inherit', fontSize: 12,
          },
        },
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flex: '0 0 auto', marginBottom: 6 } },
            h('strong', { style: { flex: '1 1 auto', minWidth: 0 } }, '冲突解决 · ' + (hunks.length ? hunks.length + ' 处' : '可合并')),
            h('button', {
              type: 'button', className: 'mp-rail-btn', 'data-icon': '⌫', title: '关闭冲突面板',
              onClick: () => st.actions.cancelConflict(),
            }, '关闭')),
          conflictSession.truncated ? h('div', { style: { flex: '0 0 auto', opacity: 0.75, marginBottom: 6 } }, conflictTruncatedNotice(conflictSession)) : null,
          h('div', { style: { flex: '1 1 auto', minHeight: 0, overflow: 'auto', paddingRight: 2 } }, body),
          h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end', flex: '0 0 auto', paddingTop: 8 } },
            h('button', { type: 'button', className: 'mp-rail-btn', onClick: () => st.actions.cancelConflict() }, '取消'),
            h('button', {
              type: 'button', className: 'mp-rail-btn', disabled: !conflictApplyEnabled(conflictSession, conflictChoices, conflictBusy),
              onClick: () => st.actions.applyConflict(),
            }, conflictBusy ? '应用中…' : '应用选择')));
      };

      return h("div", {
        ref: rootRef,
        "data-mp-document-surface": "",
        onKeyDown: (event) => {
          if (doc && doc.conflictSession) {
            if (event.key === "Escape") { try { event.preventDefault(); } catch (e) { /* 忽略 */ } st.actions.cancelConflict(); return; }
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { try { event.preventDefault(); } catch (e) { /* 忽略 */ } st.actions.applyConflict(); return; }
          }
          if (event.key === "Escape" && ui.recoveryCenterOpen) { try { event.preventDefault(); } catch (e) { /* 忽略 */ } st.actions.closeRecoveryCenter?.(); return; }
          if (event.key === "Escape" && ui.railOpen) setUi((prev) => ({ ...prev, railOpen: false }));
        },
        style: { position: "relative", width: "100%", height: "100%", display: "flex", flexDirection: "column", minHeight: 0, containerType: "inline-size", "--mp-rail-inset-left": railInsetLeft + "px", "--mp-rail-inset-right": railInsetRight + "px" },
      },
        h("style", { key: "rail-css" }, RAIL_CSS),
        props.panel && h(PanelTools, {frameRef, tabVisible, path:doc?.absPath || props.panel.path,
          sessionId:sessionIdFromProps, tabId:tab.id, st}),
        h("div", {
          className: "mp-rail",
          role: "toolbar",
          "aria-label": "文档状态与提示",
          "data-mp-rail-anchor": "bottom",
          "data-mp-elevated": primaryText ? "1" : "0",
          "data-mp-tone": primaryTone,
          style: {
            // The old workbench left inset existed for the top-left floating
            // controls; the bottom rail has no chrome on its left side.
            paddingLeft: 8, paddingRight: 8 + railInsetRight,
          },
        },
          saveText ? h("span", {
            className: "mp-rail-status",
            title: ui.detail || saveText,
            "aria-label": saveText,
            "data-mp-save-status": ui.saveStatus,
            role: "status",
          }, saveText) : null,
          primaryText ? h("span", {
            className: "mp-rail-text",
            title: primaryText + (hasPopover ? "；点击查看通知与恢复副本" : ""),
            role: primaryTone === "warn" ? "alert" : "status",
            "data-mp-popover": hasPopover ? "1" : undefined,
            tabIndex: hasPopover ? 0 : undefined,
            "aria-expanded": hasPopover ? !!ui.railOpen : undefined,
            onClick: hasPopover ? toggleRail : undefined,
            onKeyDown: hasPopover ? (event) => {
              if (event.key === "Enter" || event.key === " ") { try { event.preventDefault(); } catch (e) { /* 忽略 */ } toggleRail(); }
            } : undefined,
          }, primaryText + (recoveredItems.length ? " ♻" : (noticeItems.length ? " ≡" : ""))) : (saveText ? null : h("span", { className: "mp-rail-text", "data-mp-passive": "1", style: { opacity: 0.6 } }, "就绪")),
          h("div", { className: "mp-rail-actions" }, ...actions.map(actionButton))),
        h("iframe", {
          key: depKey,
          ref: frameRef,
          name: frameName,
          src: FRAME_SRC,
          allowFullScreen: true,
          // 同源整装：内容是插件自带的可信 renderer（非第三方文档），需要 localStorage（主题/偏好）。
          // allow-downloads：工作台「导出 → 单文件 HTML」由编辑器里的一次真实用户点击触发下载；
          // 没有它 Chromium 会拒绝该下载（PDF 走父层保存桥，所以此前不受影响）。
          // 只放开这一个**固定可信的 CM6 编辑框**；内容预览 iframe 的 sandbox 不动。
          sandbox: "allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads",
          onLoad: () => {
            const win = frameRef.current ? frameRef.current.contentWindow : null;
            const current = st.doc;
            // 只有"这一代的 iframe"才写入 doc.win：旧 iframe 的 load 晚到不得覆盖新文档的窗口。
            if (current && current.key === depKey) current.win = win;
            if (win) {
              try {
                win.postMessage({ __dshmd: true, dir: "down", type: "theme", content: { dark: isDarkTheme() } }, "*");
                win.postMessage({ __dshmd: true, dir: "down", type: "appearance", content: editorAppearance() }, "*");
              } catch (e) { /* 尚未就绪 */ }
              let attempts = 0;
              const install = () => {
                const cur = st.doc;
                if (!cur) {
                  if (++attempts <= 3) setTimeout(install, 50);
                  return;
                }
                if (cur.key !== depKey || cur.dead) return;
                const fn = st.installToastBridge;
                if (typeof fn === "function") {
                  try { fn(win); } catch (e) { /* 非 DSH 预览：保留原生 toast */ }
                  return;
                }
                if (++attempts <= 3) setTimeout(install, 50);
              };
              install();
            }
          },
          style: { width: "100%", border: 0, background: "transparent", flex: "1 1 auto", minHeight: 0, height: "auto" },
        }),
        conflictPanel(),
        saveAsPanel(),
        recoveryCenterPanel(),
        hasPopover ? h("div", {
          key: "rail-popover",
          className: "mp-rail-popover" + (reviewDiffItems.length || draftComparison ? " mp-rail-popover-diff" : ""),
          role: "dialog",
          "aria-label": draftComparison ? "草稿与磁盘差异（只读）" : reviewDiffItems.length ? "AI 修改差异" : "通知与共享会话恢复的草稿副本",
          style: {
            position: "absolute", top: "auto", bottom: 56, left: 8 + railInsetLeft, right: 8 + railInsetRight,
            maxHeight: "calc(100% - 108px)", overflow: "auto", overflowX: "hidden", zIndex: 40,
            boxSizing: "border-box",
            display: ui.railOpen ? "block" : "none",
            padding: 10, borderRadius: 8,
            fontSize: 12,
            ...(reviewDiffItems.length || draftComparison ? {} : {
              border: "1px solid color-mix(in srgb, currentColor 22%, transparent)",
              background: "color-mix(in srgb, currentColor 8%, transparent)",
              backdropFilter: "blur(12px)",
              boxShadow: "0 8px 24px color-mix(in srgb, black 30%, transparent)",
              color: "inherit",
            }),
          },
        },
          draftComparison ? h("div", { className: "mp-draft-diff", style: { marginBottom: 6 } },
            h("div", { className: "mp-rail-head", style: { display: "flex", gap: 8, alignItems: "center", marginBottom: 6 } },
              h("strong", { style: { flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" } }, "≠ 草稿与磁盘差异（只读）"),
              h("button", {
                type: "button", className: "mp-rail-btn", "data-icon": "⌫", title: "收起差异",
                onClick: () => { try { st.actions.closeDraftComparison && st.actions.closeDraftComparison(); } catch (e) { /* 忽略 */ } },
              }, "⌫")
            ),
            draftComparison.loading ? h("div", { style: { opacity: 0.7, padding: "6px 0" } }, "正在读取磁盘版本…") :
            draftComparison.error ? h("div", { style: { padding: "6px 0", color: "#c0392b" } }, draftComparison.error) :
            draftComparison.same ? h("div", { style: { padding: "6px 0" } }, "正文一致") :
            h("div", { className: "mp-draft-diff-body" },
              h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, alignItems: "start" } },
                h("div", { style: { minWidth: 0 } },
                  h("div", { style: { fontWeight: 600, marginBottom: 4 } }, "磁盘原文"),
                  h("pre", { style: { margin: 0, padding: 6, maxHeight: 180, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "monospace", fontSize: 11 } }, draftComparison.diskText || "（空）")
                ),
                h("div", { style: { minWidth: 0 } },
                  h("div", { style: { fontWeight: 600, marginBottom: 4 } }, "当前草稿"),
                  h("pre", { style: { margin: 0, padding: 6, maxHeight: 180, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "monospace", fontSize: 11 } }, draftComparison.draftText || "（空）")
                )
              )
            )
          ) : reviewDiffItems.length ? h("div", { style: { marginBottom: 6 } },
            h("div", { className: "mp-rail-head", style: { display: "flex", gap: 8, alignItems: "center", marginBottom: 6 } },
              h("strong", { style: { flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" } }, "≠ AI 修改差异（" + reviewDiffItems.length + " 处，历史片段）"),
              h("button", {
                type: "button", className: "mp-rail-btn", "data-icon": "⌫", title: "收起差异",
                onClick: () => { try { st.actions.closeReviewDiff && st.actions.closeReviewDiff(); } catch (e) { /* 忽略 */ } },
              }, "收起")),
            ...reviewDiffItems.slice(0, 12).map((change, index) => h("div", { key: "review-diff-" + index, className: "mp-rail-diff-item" },
              h("div", { className: "mp-rail-diff-meta" },
                h("span", { style: { flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" } }, (change.group ? "第 " + change.group + " 组 · " : "") + "修改 " + (index + 1) + (change.to > change.from ? "（原操作替换 " + (change.to - change.from) + " 字符 · 历史位置）" : "（原操作插入 · 历史位置）")),
                h("button", {
                  type: "button", className: "mp-rail-btn", "data-icon": "◎", title: "在正文中定位这处历史修改",
                  onClick: () => { try { st.actions.reviewLocate && st.actions.reviewLocate(index); } catch (e) { /* 忽略 */ } },
                }, "定位")),
              String(change.removed || "").length ? h("pre", { className: "mp-rail-diff-line mp-rail-diff-del" }, "- " + String(change.removed).slice(0, 1500)) : null,
              h("pre", { className: "mp-rail-diff-line mp-rail-diff-add" }, "+ " + String(change.insert || "").slice(0, 1500))))) : null,
          recoveredItems.length ? h("div", { className: "mp-rail-head", style: { display: "flex", gap: 8, alignItems: "center", marginBottom: 8 } },
            h("strong", { style: { flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" } }, "♻ 共享会话恢复的草稿副本（原件未被覆盖）"),
            h("button", {
              type: "button", className: "mp-rail-btn", "data-icon": "✓", title: "知道了",
              onClick: () => { try { st.actions.dismissRecovered && st.actions.dismissRecovered(); } catch (e) { /* 忽略 */ } },
            }, "知道了")) : null,
          ...recoveredItems.map((item, index) => h("div", { key: item.recoveryPath + ":" + index, style: { display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", padding: "4px 0", borderTop: "1px solid color-mix(in srgb, currentColor 10%, transparent)" } },
            h("code", { style: { userSelect: "all", wordBreak: "break-all", fontSize: 11, flex: "1 1 0", minWidth: 0 } }, item.recoveryPath),
            item.at ? h("span", { className: "mp-rail-date", style: { opacity: 0.65, fontSize: 11, whiteSpace: "nowrap", flex: "0 0 auto" } }, new Date(item.at).toLocaleString()) : null,
            h("button", {
              type: "button", className: "mp-rail-btn", "data-icon": "↺", title: "恢复此副本到编辑器",
              onClick: () => { try { st.actions.restoreLiveRecovered && st.actions.restoreLiveRecovered(index); } catch (e) { /* 忽略 */ } },
            }, "恢复"),
            h("button", {
              type: "button", className: "mp-rail-btn", "data-icon": "🗑", title: "丢弃此恢复副本",
              onClick: () => { try { st.actions.discardLiveRecovered && st.actions.discardLiveRecovered(index); } catch (e) { /* 忽略 */ } },
            }, "丢弃"),
            h("button", {
              type: "button", className: "mp-rail-btn", "data-icon": "⧉", title: "复制路径",
              onClick: () => { try { st.actions.copyRecoveredPath && st.actions.copyRecoveredPath(index); } catch (e) { /* 忽略 */ } },
            }, "复制路径"))),
          noticeItems.length ? h("div", { style: { borderTop: "1px solid color-mix(in srgb, currentColor 14%, transparent)", marginTop: 6, paddingTop: 6 } },
            h("div", { className: "mp-rail-head", style: { display: "flex", gap: 8, alignItems: "center", marginBottom: 4 } },
              h("strong", { style: { flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" } }, "通知（" + noticeItems.length + "）"),
              h("button", {
                type: "button", className: "mp-rail-btn", "data-icon": "⌫", title: "清除通知",
                onClick: () => { try { st.actions.clearNotices && st.actions.clearNotices(); } catch (e) { /* 忽略 */ } },
              }, "清除")),
            ...noticeItems.map((notice) => h("div", { key: "notice-" + notice.id, style: { display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", padding: "3px 0" } },
              h("span", { style: { flex: "1 1 240px", minWidth: 0, overflowWrap: "anywhere", fontSize: 11.5 } }, notice.text),
              notice.path ? h("code", { style: { userSelect: "all", wordBreak: "break-all", fontSize: 11, flex: "1 1 100%", minWidth: 0 } }, notice.path) : null,
              ...(notice.actions || []).map((action, actionIndex) => h("button", {
                key: "notice-action-" + notice.id + "-" + actionIndex,
                type: "button", className: "mp-rail-btn", "data-icon": action.icon || "⧉", title: action.title || action.label,
                onClick: () => { try { action.run && action.run(); } catch (e) { /* 忽略 */ } },
              }, action.label))))) : null) : null);
    }

    /* ───────────────────────── @mp 引用源（可失败，不阻塞主功能） ───────────────────────── */

    function registerMpSource(ctx, hooks) {
      const log = hooks.log;
      try {
        if (typeof ctx.inject !== "function") return;
        ctx.inject(["inputTriggers"], (scope) => {
          try {
            const triggers = scope.inputTriggers || (scope.get && scope.get("inputTriggers"));
            if (!triggers || typeof triggers.registerSource !== "function") {
              log.warn?.("dsh-markdown-editor-typora: inputTriggers unavailable, @mp source not registered");
              return;
            }
            const sidebarRight = (() => { try { return scope.get ? scope.get("sidebarRight") : undefined; } catch (e) { return undefined; } })();
            function mention(ref) {
              try { const value = JSON.parse(ref); if (typeof value.path === "string") return value; } catch { /* older chip */ }
              return { path: String(ref).replace(/^@mp\s*"?/, "").replace(/"$/, "") };
            }
            const source = {
              trigger: "@",
              name: "mp",
              async candidates(_session, context) {
                const query = String((context && context.query) || "").toLowerCase();
                const rows = [];
                for (const item of openDocs.values()) {
                  if (query && item.basename.toLowerCase().indexOf(query) === -1 && item.path.toLowerCase().indexOf(query) === -1) continue;
                  rows.push({
                    label: item.basename,
                    name: "mp",
                    description: item.path,
                    value: JSON.stringify({ kind: "mp", path: item.path, sessionId: item.sessionId, token: item.token }),
                  });
                }
                return rows;
              },
              onPick({ candidate, session }) {
                let value = null;
                try { value = JSON.parse(candidate.value); } catch (e) { value = null; }
                if (!value || value.kind !== "mp" || !session?.sessionId) return undefined;
                const current = openDocs.get(value.sessionId + "\n" + value.path);
                if (!current || current.token !== value.token) return undefined;
                return {
                  insert: {
                    source: "mp",
                    ref: JSON.stringify({ path: value.path, expectedPath: current.referencePath(), sessionId: session.sessionId }),
                    label: basenameOf(value.path),
                    appearance: "file",
                    clipboardText: value.path,
                  },
                };
              },
              codec: {
                clipboardText(ref) { return mention(ref).path; },
                async serialize(ref, signal) {
                  const saved = mention(ref);
                  const recipient = currentConversationSessionId() || workspaceContext().sessionId;
                  if (!recipient || (saved.sessionId && saved.sessionId !== recipient)) throw new Error("@mp 引用所属对话已切换");
                  const bound = await editorReference(saved.path, recipient, saved.expectedPath, signal);
                  if (signal?.aborted || (currentConversationSessionId() || workspaceContext().sessionId) !== recipient) throw new Error("@mp 引用已取消");
                  return "\n\n" + quotedLines("只读引用：" + bound.path + " · 文件" + referenceSuffix(bound.signature)) + "\n\n";
                },
              },
              openReference(session, refData) {
                try {
                  if (!sidebarRight) return false;
                  const ref = String((refData && refData.ref) || "");
                  const path = mention(ref).path;
                  if (!path) return false;
                  sidebarRight.openResource(encodeFileAddress(session.sessionId, path));
                  return true;
                } catch (e) {
                  return false;
                }
              },
            };
            if (typeof scope.effect === "function") scope.effect(() => triggers.registerSource(source), "dsh-markdown-editor-typora: @mp source");
            else triggers.registerSource(source);
            try { if (window.__DSH_MARKDOWN__) window.__DSH_MARKDOWN__.mpSourceRegistered = true; } catch (e) { /* 诊断位 */ }
            log.info?.("dsh-markdown-editor-typora: @mp source registered");
          } catch (error) {
            log.warn?.("dsh-markdown-editor-typora: @mp source inner failed: %s", String(error && error.message ? error.message : error));
          }
        });
      } catch (error) {
        log.warn?.("dsh-markdown-editor-typora: @mp source failed: %s", String(error && error.message ? error.message : error));
      }
    }

    /* ───────────────────────── 编辑器原生按键临时保留 ─────────────────────────
     * Desktop DSH intercepts physical shortcuts in the main process before the
     * editor iframe sees them. While this editor really owns focus, reserve the
     * engine's current B/I/U bindings through the public ctx.shortcuts.registerFixed
     * API. A fixed reservation does not execute anything: it only puts those physical
     * keys in conflict with the host commands, so the host stops swallowing them and
     * the native CM6 keymap receives the same physical key once. Disposing it on
     * blur/unmount immediately gives the key back to the sidebar.
     *
     * Do not add data-sidebar-browser-frame here. The preload filter intentionally
     * drops unknown iframes; this route is public and does not impersonate a built-in
     * preview role. Do not synthesize keydown either: the real key continues to the
     * focused frame after native interception is released.
     */
    const EDITOR_SHORTCUT_ID = "dsh-markdown-editor-typora.editor-keys";
    const EDITOR_SHORTCUT_DEFAULTS = { bold: "Mod-b", italic: "Mod-i", underline: "Mod-u" };
    let editorShortcutService = null;
    let editorShortcutDispose = null;
    let editorShortcutSignature = "";
    let editorShortcutOwner = null;
    const editorShortcutChecks = new Set();

    /* A frame that is no longer active may only release its *own* reservation. */
    function releaseEditorShortcutReservation(owner = null) {
      if (owner !== null && editorShortcutOwner !== owner) return;
      const dispose = editorShortcutDispose;
      editorShortcutDispose = null;
      editorShortcutSignature = "";
      editorShortcutOwner = null;
      if (dispose) { try { dispose(); } catch (e) { /* older host: idempotent disposer */ } }
    }

    function editorShortcutConfig() {
      const cfg = { ...EDITOR_SHORTCUT_DEFAULTS };
      try {
        const saved = JSON.parse(localStorage.getItem("mp-keys") || "{}");
        if (saved && typeof saved === "object" && !Array.isArray(saved)) {
          for (const action of Object.keys(EDITOR_SHORTCUT_DEFAULTS)) {
            if (typeof saved[action] === "string") cfg[action] = saved[action];
          }
        }
      } catch (e) { /* 默认键位 */ }
      return cfg;
    }

    /* Engine combos use Mod/Ctrl/Alt/Shift and one physical code (`Mod-b`). */
    function parseEditorShortcut(combo) {
      const parts = String(combo || "").split("-").filter(Boolean);
      if (parts.length < 2) return null; // single letters are rejected by the engine too
      const rawKey = parts.pop().toLowerCase();
      const modifiers = [];
      for (const part of parts) {
        const token = part.toLowerCase();
        if (token === "mod") modifiers.push("primary");
        else if (token === "ctrl" || token === "control") modifiers.push("control");
        else if (token === "alt") modifiers.push("alt");
        else if (token === "shift") modifiers.push("shift");
        else if (token === "meta" || token === "cmd" || token === "win") modifiers.push("meta");
        else return null;
      }
      let code = null;
      if (/^[a-z]$/.test(rawKey)) code = "Key" + rawKey.toUpperCase();
      else if (/^[0-9]$/.test(rawKey)) code = "Digit" + rawKey;
      else if (/^f([1-9]|1[0-9]|2[0-4])$/.test(rawKey)) code = "F" + rawKey.slice(1);
      else code = { esc: "Escape", escape: "Escape", space: "Space", tab: "Tab", enter: "Enter", backspace: "Backspace", delete: "Delete" }[rawKey] || null;
      return code ? { code, modifiers } : null;
    }

    function displayEditorShortcut(combo, platform) {
      const parts = String(combo || "").split("-").filter(Boolean);
      const key = parts.pop() || "";
      const shown = parts.map(part => {
        const token = part.toLowerCase();
        if (token === "mod") return platform === "macos" ? "Cmd" : "Ctrl";
        if (token === "ctrl" || token === "control") return "Ctrl";
        if (token === "alt") return "Alt";
        if (token === "shift") return "Shift";
        if (token === "meta" || token === "cmd" || token === "win") return "Meta";
        return part;
      });
      shown.push(/^[a-z]$/i.test(key) ? key.toUpperCase() : key);
      return shown.join("+");
    }

    function editorShortcutSnapshot() {
      const platform = editorShortcutService && editorShortcutService.platform === "macos" ? "macos" : "windows";
      const cfg = editorShortcutConfig();
      const bindings = [], keys = [];
      for (const [action, fallback] of Object.entries(EDITOR_SHORTCUT_DEFAULTS)) {
        const combo = cfg[action] === undefined ? fallback : cfg[action];
        if (!combo) continue;
        const binding = parseEditorShortcut(combo);
        if (!binding) continue;
        bindings.push(binding);
        keys.push(displayEditorShortcut(combo, platform));
      }
      return { bindings, keys, signature: JSON.stringify(bindings) };
    }

    function editorSurfaceFocused(frame) {
      try {
        if (!frame || !frame.isConnected || !document.hasFocus() || document.activeElement !== frame) return false;
        const doc = frame.contentDocument;
        const win = frame.contentWindow;
        if (!doc || !win || !doc.hasFocus()) return false;
        const active = doc.activeElement;
        // Only the CM6 content or the table-cell text overlay owns B/I/U.
        // Search fields, toolbar controls, settings dialogs, and focus in the
        // iframe body must keep the host shortcut.
        if (!active || !(active.closest(".cm-content") || active.closest(".mp-cell-overlay-text"))) return false;
        if (doc.documentElement && doc.documentElement.dataset.mpReading === "1") return false;
        const view = win.mpEngine && typeof win.mpEngine._view === "function" ? win.mpEngine._view() : null;
        if (view && view.state && view.state.readOnly) return false;
        return true;
      } catch (e) {
        return false;
      }
    }

    function reserveEditorShortcuts(frame, visible) {
      if (!editorShortcutService || typeof editorShortcutService.registerFixed !== "function"
        || editorShortcutService.runtime !== "desktop" || visible === false
        || !editorSurfaceFocused(frame)) {
        releaseEditorShortcutReservation(frame);
        return;
      }
      const next = editorShortcutSnapshot();
      if (!next.bindings.length) {
        releaseEditorShortcutReservation(frame);
        return;
      }
      if (editorShortcutDispose && editorShortcutOwner === frame && editorShortcutSignature === next.signature) return;
      // A newly focused frame displaces the previous frame's reservation.
      releaseEditorShortcutReservation();
      try {
        editorShortcutDispose = editorShortcutService.registerFixed({
          id: EDITOR_SHORTCUT_ID,
          label: () => "Markdown 编辑器快捷键",
          keys: next.keys,
          bindings: next.bindings,
          group: "input",
        });
        editorShortcutSignature = next.signature;
        editorShortcutOwner = frame;
      } catch (e) {
        editorShortcutDispose = null;
        editorShortcutSignature = "";
        editorShortcutOwner = null;
      }
    }

    function hasListenerPair(target) {
      return !!target
        && typeof target.addEventListener === "function"
        && typeof target.removeEventListener === "function";
    }

    function installEditorShortcutReservation(frame, visible) {
      // Frozen web-client stubs and older hosts may expose only one half of the
      // listener API. Installing on those would throw during React render and
      // take the whole plugin down; return a no-op instead.
      if (typeof document === "undefined" || typeof window === "undefined"
        || !hasListenerPair(frame) || !hasListenerPair(document) || !hasListenerPair(window)) return () => {};
      let disposed = false, timer = 0, innerDoc = null, innerWin = null;
      const check = () => { if (!disposed) reserveEditorShortcuts(frame, visible()); };
      const schedule = () => {
        if (disposed) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => { timer = 0; attachInner(); check(); }, 0);
      };
      const detachInner = () => {
        if (!innerDoc) return;
        try {
          if (hasListenerPair(innerDoc)) {
            innerDoc.removeEventListener("focusin", schedule, true);
            innerDoc.removeEventListener("focusout", schedule, true);
          }
          if (hasListenerPair(innerWin)) innerWin.removeEventListener("pagehide", schedule);
        } catch (e) { /* document already gone */ }
        innerDoc = null; innerWin = null;
      };
      const attachInner = () => {
        if (disposed) return;
        let doc = null;
        try { doc = frame.contentDocument; } catch (e) { doc = null; }
        if (doc === innerDoc) return;
        detachInner();
        if (!doc) return;
        innerDoc = doc;
        innerWin = doc.defaultView || null;
        try {
          if (hasListenerPair(doc)) {
            doc.addEventListener("focusin", schedule, true);
            doc.addEventListener("focusout", schedule, true);
          }
          if (hasListenerPair(innerWin)) innerWin.addEventListener("pagehide", schedule);
        } catch (e) { innerDoc = null; innerWin = null; }
      };
      frame.addEventListener("focus", schedule);
      frame.addEventListener("blur", schedule);
      frame.addEventListener("load", schedule);
      document.addEventListener("focusin", schedule, true);
      document.addEventListener("focusout", schedule, true);
      window.addEventListener("focus", schedule);
      window.addEventListener("blur", schedule);
      document.addEventListener("visibilitychange", schedule);
      const onStorage = (event) => {
        if (!event || event.key === "mp-keys" || event.key === null) schedule();
      };
      window.addEventListener("storage", onStorage);
      editorShortcutChecks.add(check);
      attachInner();
      const initial = setTimeout(() => { timer = 0; attachInner(); check(); }, 0);
      check();
      return () => {
        disposed = true;
        clearTimeout(timer);
        clearTimeout(initial);
        detachInner();
        frame.removeEventListener("focus", schedule);
        frame.removeEventListener("blur", schedule);
        frame.removeEventListener("load", schedule);
        document.removeEventListener("focusin", schedule, true);
        document.removeEventListener("focusout", schedule, true);
        window.removeEventListener("focus", schedule);
        window.removeEventListener("blur", schedule);
        document.removeEventListener("visibilitychange", schedule);
        window.removeEventListener("storage", onStorage);
        editorShortcutChecks.delete(check);
        releaseEditorShortcutReservation(frame);
      };
    }

    /* ───────────────────────── 插件入口 ───────────────────────── */

    const inject = ["slots", "sidebarRight", "sessions", "layout"];   // sidebarRight 打开文档；sessions 直发；layout 面板导航（未声明时 ctx.get 拿不到）

    function apply(ctx) {
    // Retire an older factory before mounting its replacement. Late disposal of
    // that older context is harmless because each disposer is idempotent.
    try { if (typeof window.__mpLayoutDispose === "function") window.__mpLayoutDispose(); } catch (e) { /* 忽略 */ }
    try { if (typeof window.__mpHandleLifecycleDispose === "function") window.__mpHandleLifecycleDispose(); } catch (e) { /* 忽略 */ }
    try { if (typeof window.__mpHandleFloorDispose === "function") window.__mpHandleFloorDispose(); } catch (e) { /* 忽略 */ }
    try { installHandleLifecycle(ctx); } catch (e) { /* 忽略 */ }
    // 旧版自动物化的 enabled:false+center 在这里一次性改写为新默认（只写一次）；
    // 带意图标记的关闭与非 center 布局不动。
    try { migrateLayoutDefaults(window.localStorage); } catch (e) { /* 忽略 */ }
    // 布局引擎（M0）：默认开启居中；只有显式关闭时才回到右侧栏。
    // 失败绝不影响插件其余能力（mountLayout 内部已 try/catch + 日志）。
    try { mountLayout(ctx); } catch (e) { /* 见 mountLayout */ }
    // 设置里的「编辑区居中」立即生效：打开中的文档迁移到中间，关闭时回右栏。
    try {
      if (ctx && typeof ctx.effect === "function") {
        ctx.effect(function () { return installLayoutSettingBridge(); }, "dsh-markdown-editor-typora: layout setting bridge");
      }
    } catch (e) { /* 旧宿主没有 effect 能力 */ }
      const log = (() => {
        try { return typeof ctx.logger === "function" ? ctx.logger("dsh-markdown-editor-typora") : console; } catch (e) { return console; }
      })();
      const get = (name) => {
        try { return ctx.get(name); } catch (e) { return undefined; }
      };
      /* Optional service: old hosts without shortcuts still mount the editor.
         Only Desktop has the native interception this reservation exists for. */
      const activateEditorShortcuts = (scope) => {
        try {
          const shortcuts = scope && (scope.shortcuts || (scope.get && scope.get("shortcuts")));
          if (!shortcuts || typeof shortcuts.registerFixed !== "function" || shortcuts.runtime !== "desktop") return;
          editorShortcutService = shortcuts;
          for (const check of [...editorShortcutChecks]) {
            try { check(); } catch (e) { /* one frame failing must not block others */ }
          }
        } catch (e) { /* 保持原生物理键行为 */ }
      };
      try {
        const direct = get("shortcuts");
        if (direct) activateEditorShortcuts({ shortcuts: direct });
        else if (typeof ctx.inject === "function") ctx.inject(["shortcuts"], (scope) => { activateEditorShortcuts(scope); });
      } catch (e) { /* 旧宿主：不把 shortcuts 当挂载依赖 */ }
      const runEffect = (fn, label) => {
        try {
          if (typeof ctx.effect === "function") ctx.effect(fn, label);
          else fn();
        } catch (error) {
          log.warn?.("dsh-markdown-editor-typora: effect failed (%s): %s", label, String(error && error.message ? error.message : error));
        }
      };

      runEffect(() => {
        const theme = get("theme");
        if (!theme?.getTheme || typeof ctx.on !== "function") return;
        const applyTheme = value => {
          const scheme = value?.active?.colorScheme;
          if (!["light","dark"].includes(scheme)) return;
          nativeScheme = scheme;
          for (const repaint of themeViews) repaint();
        };
        applyTheme(theme.getTheme());
        const stop = ctx.on("theme/change",applyTheme);
        return () => { if (typeof stop === "function") stop(); nativeScheme=null; };
      }, "MarkPilot theme");
      runEffect(() => {
        const svc = get("shortcuts");
        if (!svc?.register) return;
        const defaults = {};
        for (const platform of ["desktop:macos","desktop:windows","desktop:linux","web:macos","web:windows"])
          defaults[platform]={code:"KeyM",modifiers:["primary","alt"]};
        return svc.register({id:"markpilot.open",label:()=>"打开 Markdown",aliases:["MarkPilot","Markdown"],
          defaults,regions:["page","editable"],modals:[],
          resolve:()=>({status:"handled",run:selectMarkdownWorkspace})});
      }, "MarkPilot open command");
      runEffect(() => {
        if (typeof window.requestIdleCallback !== "function" || !document.head ||
            window.navigator?.connection?.saveData || !layoutEnabled()) return;
        const links = [];
        const id = window.requestIdleCallback(() => {
          if (isDocumentHidden() || openDocs.size) return;
          for (const name of ["index.html","cm6/app.css","cm6/app.js"]) {
            const link = document.createElement("link");
            link.rel = "prefetch";
            link.href = FRAME_SRC.replace("index.html",name);
            document.head.appendChild(link);
            links.push(link);
          }
        });
        return () => { window.cancelIdleCallback?.(id); for (const link of links) link.remove(); };
      }, "MarkPilot idle prefetch");

      runEffect(() => registerInsertReceipts(ctx), "MarkPilot insertion receipts");

      // 窄列输入区样式：客户端（重）加载时就主动把同 id 的旧样式原地升级到当前 CSS，
      // 已打开的宿主页面不需要重启/重开；规则全部挂在 [data-mp-narrow-*] 上，没有标记时零效果。
      runEffect(() => { ensureNarrowChatStyle(document); }, "dsh-markdown-editor-typora: narrow chat style");

      // DSH 0.2.2 adds will-change:transform to the sticky composer seat.
      // balance-dsh positions its fixed pill in viewport coordinates; retain
      // that coordinate system without changing its sizing or usage logic.
      runEffect(() => {
        if (typeof document === "undefined" || !document.createElement) return;
        const id = "mp-composer-compat-style";
        const old = document.getElementById(id);
        if (old) old.remove();
        const style = document.createElement("style");
        style.id = id;
        style.textContent = [
          "[data-composer-seat]:has(.balance-float){will-change:auto!important}",
          "[data-composer-card] [data-input-scroll]{overflow-x:hidden}",
          // A wheel gesture over the draft must not trigger browser history at its left edge.
          ":root:has([data-composer-card] [data-input-scroll]:hover){overscroll-behavior-x:contain}",
          // Keep the absolute screen-reader label inside the ellipsized quote.
          "[data-composer-quote] [data-quote-preview-text]{position:relative}",
        ].join("\n");
        (document.head || document.documentElement).appendChild(style);
        return () => { style.remove(); };
      }, "dsh-markdown-editor-typora: composer compatibility");

      // ≤2.0.6-rc.2 注入过 #mp-stage::after（16px 全高热区），会压住编辑器
      // 滚动条。本 factory 不创建它，并在启动/每次 apply/释放时按 id 清掉，
      // 这样热更新后旧实例留下的样式不会继续生效。
      runEffect(() => {
        if (typeof document === "undefined") return;
        removeStageHandleStyle(document);
        return () => removeStageHandleStyle(document);
      }, "dsh-markdown-editor-typora: retire stage handle pseudo-element");

      let tabTypeRegistered = false;
      const registerTabType = (tabs) => {
        if (tabTypeRegistered) return;
        if (!tabs || typeof tabs.register !== "function") {
          log.warn?.("dsh-markdown-editor-typora: sidebarRightTabs.register unavailable, tab type not registered");
          return;
        }
        try {
          runEffect(() => tabs.register(buildTabDefinition()), "dsh-markdown-editor-typora: tab type");
          tabTypeRegistered = true;
          log.info?.("dsh-markdown-editor-typora: tab type registered");
        } catch (error) {
          log.warn?.("dsh-markdown-editor-typora: tab type failed: %s", String(error && error.message ? error.message : error));
        }
      };

      // ① tab 类型：服务可能晚于本插件 apply 注册 —— get 优先，缺失时用 ctx.inject 等待就绪。
      try {
        const tabs = get("sidebarRightTabs");
        if (tabs) {
          registerTabType(tabs);
        } else if (typeof ctx.inject === "function") {
          ctx.inject(["sidebarRightTabs"], (scope) => {
            try { registerTabType(scope.sidebarRightTabs || (scope.get && scope.get("sidebarRightTabs"))); }
            catch (error) { log.warn?.("dsh-markdown-editor-typora: tab type late registration failed: %s", String(error && error.message ? error.message : error)); }
          });
        } else {
          log.warn?.("dsh-markdown-editor-typora: sidebarRightTabs unavailable, tab type not registered");
        }
      } catch (error) {
        log.warn?.("dsh-markdown-editor-typora: tab type seed failed: %s", String(error && error.message ? error.message : error));
      }

      // ② tab body：只有这一个入口渲染 iframe（引擎在 iframe 内，宿主不订阅文档文本）。
      try {
        if (ctx.slots && typeof ctx.slots.inject === "function") {
          runEffect(() => ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({
            name: "sidebar.right.pane.tab",
            key: TAB_TYPE_ID,
          }, EditorTabBody)), "dsh-markdown-editor-typora: tab body");
        } else if (ctx.slots && typeof ctx.slots.register === "function") {
          runEffect(() => ctx.slots.register({ name: "sidebar.right.pane.tab", key: TAB_TYPE_ID }, EditorTabBody), "dsh-markdown-editor-typora: tab body");
        } else {
          log.warn?.("dsh-markdown-editor-typora: slots service unavailable, tab body not registered");
        }
      } catch (error) {
        log.warn?.("dsh-markdown-editor-typora: tab body seed failed: %s", String(error && error.message ? error.message : error));
      }

      // ②-b 会话输入面守卫：dock 是列表槽位，旁路读取，不接管宿主 composer。
      //      标准 props 含 inputActions。组件返回 null，只为把那份动作面收进模块级表。
      try {
        if (ctx.slots && typeof ctx.slots.inject === "function") {
          runEffect(() => ctx.slots.inject("conversation.composer.dock", () => ctx.slots.register({
            name: "conversation.composer.dock",
            id: "dsh-markdown-editor-typora-input-face",
            order: 900,
          }, InputFaceTap)), "dsh-markdown-editor-typora: input face tap");
        }
      } catch (error) {
        log.warn?.("dsh-markdown-editor-typora: input face tap seed failed: %s", String(error && error.message ? error.message : error));
      }

      // ②-c 首页/新会话输入面：宿主的 hero composer 不渲染 conversation.composer.dock
      //      （InputBar 只在 variant === "composer" 时渲染它）。conversation.input.left
      //      在两个 variant 都会渲染，且是 session 作用域，标准 props 同样含 inputActions。
      try {
        if (ctx.slots && typeof ctx.slots.inject === "function") {
          runEffect(() => ctx.slots.inject("conversation.input.left", () => ctx.slots.register({
            name: "conversation.input.left",
            id: "dsh-markdown-editor-typora-input-face-hero",
            order: 900,
          }, InputFaceTap)), "dsh-markdown-editor-typora: hero input face tap");
        }
      } catch (error) {
        log.warn?.("dsh-markdown-editor-typora: hero input face tap seed failed: %s", String(error && error.message ? error.message : error));
      }

      // ③ M1 浮层舞台：编辑器的唯一挂载点。布局开关关闭时组件返回 null，不产生任何影响。
      try {
        if (ctx.slots && typeof ctx.slots.inject === "function") {
          runEffect(() => ctx.slots.inject("shell.overlay", () => ctx.slots.register({
            name: "shell.overlay",
            id: "dsh-markdown-editor-typora-stage",
            order: 90,
          }, EditorOverlayStage)), "dsh-markdown-editor-typora: overlay stage");
        } else {
          log.warn?.("dsh-markdown-editor-typora: slots.inject unavailable, overlay stage not registered");
        }
      } catch (error) {
        log.warn?.("dsh-markdown-editor-typora: overlay stage seed failed: %s", String(error && error.message ? error.message : error));
      }

      docsCtx = ctx;
      // 跟随标签清单和已挂载会话的真实变化，不按启动时间猜测右栏何时就绪。
      try {
        const sr = get("sidebarRight");
        if (sr) runEffect(() => watchNativeSidebar(sr), "dsh-markdown-editor-typora: sidebar navigation");
        else ctx.inject?.(["sidebarRight"], scope => watchNativeSidebar(scope.sidebarRight || scope.get?.("sidebarRight")));
      } catch (error) { warnTabOnce("sidebar", "subscribing to sidebar tabs failed", error); }

      // 诊断：哪些宿主服务在插件上下文里真的可达（决定 openResource 能不能用）。
      try {
        window.__MP_SVC = {};
        ["sidebarRight", "sidebarRightTabs", "layout", "sessions", "uiSession", "uiWorkspace", "session"].forEach(function (n) {
          try {
            var v = ctx.get(n);
            window.__MP_SVC[n] = v ? (typeof v) + (typeof v.openResource === "function" ? ":openResource" : "") : null;
          } catch (e) { window.__MP_SVC[n] = "throw"; }
        });
      } catch (e) { /* 忽略 */ }

      // ④ 左栏入口（探针）：sidebar.panellist 出图标，main 出页面。
      //    注意：这两个 slot 由宿主声明，缺失时 inject 静默无效 —— 所以下面写诊断位，便于确认到底有没有注册上。
      try {
        runEffect(() => ctx.slots.inject("sidebar.panellist", () => {
          var dispose = ctx.slots.register({
            name: "sidebar.panellist",
            id: DOCS_PANEL_ID,
            order: 35,
            label: "Markdown",
          }, DocsPanelIcon);
          try {
            window.__MP_DOCS_ENTRY = { registered: true, id: DOCS_PANEL_ID, hasDisposer: typeof dispose === "function" };
            log.info?.("dsh-markdown-editor-typora: sidebar.panellist entry registered");
          } catch (e) { /* 忽略 */ }
          return dispose;
        }), "dsh-markdown-editor-typora: sidebar entry");
        runEffect(() => ctx.slots.inject("main", () => ctx.slots.register({
          name: "main",
          key: DOCS_PANEL_ID,
        }, DocsEntryRedirect)), "dsh-markdown-editor-typora: docs page");
      } catch (error) {
        log.warn?.("dsh-markdown-editor-typora: sidebar entry seed failed: %s", String(error && error.message ? error.message : error));
      }

      // ⑤ 官方设置页 section：「Markdown 编辑器」
      try {
        runEffect(() => ctx.slots.inject("settings.section", () => {
          var dispose = ctx.slots.register({
            name: "settings.section",
            id: SETTINGS_SECTION_ID,
            order: 40,
            label: "Markdown 编辑器",
          }, MarkdownSettingsSection);
          try {
            window.__MP_SETTINGS_SEED = { registered: true, id: SETTINGS_SECTION_ID, hasDisposer: typeof dispose === "function" };
            log.info?.("dsh-markdown-editor-typora: settings.section registered");
          } catch (e) { /* 忽略 */ }
          return dispose;
        }), "dsh-markdown-editor-typora: settings section");
      } catch (error) {
        log.warn?.("dsh-markdown-editor-typora: settings section seed failed: %s", String(error && error.message ? error.message : error));
      }

      // ③ sessions 旁路（cwd 解析用；服务晚到也没关系，每次 open 现取）。
      try { SessionsBridge.getSessions = () => get("sessions"); } catch (e) { /* 忽略 */ }
      // ③-b 忙时派发：读取宿主 ui-conversation 的 busyEnter 与 uiSession 的
      // running 状态。两者都是可选服务，缺失时退回 queue；不能写进顶层
      // inject，否则未装 ui-settings 的宿主会连插件 apply 都跑不到。
      try {
        if (ctx && typeof ctx.inject === "function") {
          ctx.inject(["configForms"], (scope) => {
            try { hostConfigForms = scope.configForms || (scope.get && scope.get("configForms")) || null; }
            catch (e) { hostConfigForms = null; }
          });
          ctx.inject(["uiSession"], (scope) => {
            try { hostUiSession = scope.uiSession || (scope.get && scope.get("uiSession")) || null; }
            catch (e) { hostUiSession = null; }
          });
        }
      } catch (e) { /* 旧宿主没有这些服务 */ }
      ctx.effect(() => installWorkspaceNavigation(ctx), "dsh-markdown-editor-typora: workspace navigation");
      ctx.effect(() => installFileLinkInterceptor(), "dsh-markdown-editor-typora: document links");
      /* 面板入口短路：宿主的 sidebar.panellist 点击会 layout.selectPanel(id)，
         把 main slot 的 key 换成我们的面板页 —— 会话列因此整棵卸载再重建。
         长聊天重挂正是"点 Markdown 就卡一下"的来源，而本插件的编辑面本来画在
         shell.overlay 上、主区域右侧仍留着对话（见 EditorOverlayStage 注释）。
         所以在捕获阶段吃掉这次点击：直接开/关工作台，不切换 main slot。
         只拦我们自己的入口按钮；其它面板入口原样交给宿主。 */
      ctx.effect(() => installPanelEntryShortcut(), "dsh-markdown-editor-typora: panel entry");

      // Rightbar preferences apply only to the editor-owned grid.

      // ④ @mp 引用源：全部 try/catch，失败只告警，不影响编辑/插入。
      registerMpSource(ctx, { log: log, get: get });

      /* ① 把持久化里 markpilot 相关的旧面板状态清掉（旧版本中间面板方案已撤回）。
       *    只动含 markpilot-main 的键，不碰其它插件/外壳状态。 */
      try {
        const dead = [];
        for (let i = 0; i < localStorage.length; i += 1) {
          const key = localStorage.key(i);
          if (!key) continue;
          let value = "";
          try { value = String(localStorage.getItem(key) || ""); } catch (e) { value = ""; }
          if (key.indexOf("markpilot-main") !== -1 || value.indexOf("markpilot-main") !== -1) dead.push(key);
        }
        for (let i = 0; i < dead.length; i += 1) { try { localStorage.removeItem(dead[i]); } catch (e) { /* 忽略 */ } }
      } catch (e) { /* 无存储 */ }
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.name = "dsh-markdown-editor-typora";
    exports.__test = __test;

    // 调试面（只读镜像，方便宿主/桌面工具观察；不影响渲染）。
    try { window.__DSH_MARKDOWN__ = { openDocs: openDocs, version: "0.3.2" }; } catch (e) { /* 沙箱环境 */ }

    return module.exports;
  },
});

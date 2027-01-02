// MarkPilot — Electron 主进程（壳层）。
// 纪律：**引擎一行不改**——渲染进程加载的是 dsh-markpilot 的 CM6 bundle（scripts/sync-engine.mjs 只读同步），
// 壳只负责：窗口 / 文件读写（原子、保留 BOM 与行尾）/ 菜单 / 主题 / 外改探测 / 最近文件。
'use strict';
const pdfWorkerArgument=process.argv.find(a=>a.startsWith('--mp-pdf-worker='));
if(pdfWorkerArgument){require('./shell/pdf-worker').run(pdfWorkerArgument.slice('--mp-pdf-worker='.length));return;}
/* nativeImage 是「图片进剪贴板」的前置：普查实测漏了它 ⇒ 图片右键「复制图片」必然失败
   （nativeImage is not defined 被 try/catch 吞成 {ok:false}，用户看到"复制图片失败"）。 */
const { app, BrowserWindow, Menu, dialog, ipcMain, shell, nativeTheme, net, clipboard, nativeImage, ClipboardItem, safeStorage } = require('electron');

/* api44-fix-r1: Electron 44 public clipboard adaptation (allowlisted MIME items,
 * serialized native-write lane, factory DI for unit tests; no legacy API emulation,
 * no private native bindings). */
const { createClipboardService } = require('./shell/clipboard-service.js');
const clipService = createClipboardService({ clipboard, nativeImage, ClipboardItem, dbg: (...a) => dbg(...a) });
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { AppearanceStore } = require('./shell/appearance-store');
const appearance = new AppearanceStore(app.getPath('userData'));
// 「导出为文件夹」的落盘实现：图片逐张复制进 assets/、HTML 分块流式写入（实现在 export-folder.js，纯 Node 可单测）
const exporter = require('./export-folder');
// 「导出为 PDF」的打印层：从磁盘上的本地 HTML 打印（隐藏窗口 + printToPDF + 分片写盘），实现在 export-pdf.js
const pdfExporter = require('./export-pdf');
const pdfProcess = require('./shell/pdf-process');
const { DocumentStore, createSession, failure } = require('./shell/document-store');
const documents = new DocumentStore({
  prepareSaveAs: context => require('./shell/save-as-assets').prepareSaveAsAssets(context),
  // Deterministic receipt/race regressions; absent from normal launches.
  beforeReplace: async () => {
    const ms = process.env.MP_TEST_HOOKS === '1' ? Math.min(2000, Math.max(0, Number(process.env.MP_TEST_SAVE_DELAY_MS) || 0)) : 0;
    if (ms) await new Promise(resolve => setTimeout(resolve, ms));
  },
});

/* ── 阅读位置存储（与 DSH 插件共用；只存锚点，不存正文/草稿）─────────────────
 * 目录默认 %LOCALAPPDATA%\.markpilot\reading-v1，可用 MP_READING_POSITION_DIR
 * 指向隔离测试根。隔离启动（MP_TEST_HOOKS + --user-data-dir）回落 userData 下，
 * 避免普通测试污染日常阅读记录。IPC 一律以**本窗口会话已加载的真实文件**为路径，
 * 渲染侧不能指定任意路径。 */
const { ReadingPositionStore } = require('./shell/reading-position-store');
let readingPositionStoreInstance = null;
function readingPositionStore() {
  if (readingPositionStoreInstance) return readingPositionStoreInstance;
  const isolated = !process.env.MP_READING_POSITION_DIR && mpTestIsolated();
  readingPositionStoreInstance = new ReadingPositionStore(isolated
    ? { directory: path.join(app.getPath('userData'), 'reading-v1') }
    : {});
  return readingPositionStoreInstance;
}
function readingSessionIdOf(S) {
  if (!S.__readingSessionId) S.__readingSessionId = crypto.randomUUID();
  return S.__readingSessionId;
}
function readingSaveForSession(S, payload) {
  if (!S || !S.filePath) return { ok: false, error: '当前窗口没有已加载的文档' };
  const anchor = payload && payload.anchor;
  if (!anchor || typeof anchor !== 'object') return { ok: false, error: '缺少阅读锚点' };
  if (typeof payload.path === 'string' && payload.path && documents.key(payload.path) !== documents.key(S.filePath))
    return { ok: false, code: 'MP_READING_STALE', error: '阅读位置不属于当前文档' };
  const store = readingPositionStore();
  const sessionId = readingSessionIdOf(S);
  const bound = store.begin({ id: sessionId, role: 'desktop', path: S.filePath, pid: process.pid, ttlMs: 120000 });
  if (!bound.ok) return { ok: false, code: 'MP_READING_UNAVAILABLE', error: bound.reason };
  const result = store.save({ path: S.filePath, role: 'desktop', sessionId, anchor, seq: payload.seq,
    sampleAt: payload.sampleAt });
  return { ok: result.stored === true || result.reason === 'plugin-active' || result.reason === 'gate' || result.reason === 'stale', value: result };
}
function readingReleaseForSession(S) {
  if (!S || !S.__readingSessionId) return;
  const id = S.__readingSessionId;
  S.__readingSessionId = null;
  try { if (readingPositionStoreInstance) readingPositionStoreInstance.end(id); } catch { /* 退出收尾不反噬 */ }
}

/* 【载入前禁写·2026-10-09】settings.json 在 `loadSettings()` 之前**不许被写**。
 *  起因：改名迁移把老设置拷进新 userData 后，`loadSettings()` 读到的却是应用默认值
 *  （诊断留痕：`settings:load {"bytes":332,"theme":"system","keys":["theme","recent","winBounds"]}`）——
 *  说明有写入者在载入之前用默认值把迁移来的文件覆盖掉了。逐点找写入者容易漏，
 *  改用**状态守卫**根治：载入完成前 `saveSettings()` 直接返回（并留痕一条，便于以后追）。
 *  这一条与"迁移"是配套的：只做迁移、不挡提前写盘，迁移就白做。 */
let settingsLoaded = false;

/* ── 【改名迁移·2026-10-09】产品名从 "MarkPilot CM6" 改成 "MarkPilot" ────────────────
 *  Electron 的 userData 目录是 `%APPDATA%\<产品名>` ⇒ 改名后从 `MarkPilot CM6` 变成 `MarkPilot`，
 *  老用户的 settings.json / recents.json 留在旧目录里——**不迁移就等于"设置全丢"**。
 *  策略（保守）：新目录里**没有** settings.json 而旧目录**有** ⇒ 整目录拷一次；
 *  **旧目录原样保留**（新版万一有问题，退回旧版本设置还在）。
 *  失败一律放行启动：迁移是便利，不是启动的前提。
 *  这一句必须在上面的 `SETTINGS` 常量**之前**执行（那个常量一取就定死了路径）。 */
(function migrateUserDataFromCm6() {
  try {
    const fsSync = require('node:fs');
    const newDir = app.getPath('userData');
    /* 源目录：默认 `%APPDATA%\MarkPilot CM6`。`MP_MIGRATE_FROM` 是**测试缝**——
       因为 Windows 上 Electron 的 `appData` 走 shell API、**不认 APPDATA 环境变量**，
       探针没法用改环境变量的方式隔离源目录（实测：改了 APPDATA 仍读到真实旧目录，
       于是"隔离测试"变成了"拿真实数据测"，期望值当然是错的）。 */
    const oldDir = process.env.MP_MIGRATE_FROM || path.join(app.getPath('appData'), 'MarkPilot CM6');
    if (path.resolve(oldDir) === path.resolve(newDir)) return;
    const settingsNew = path.join(newDir, 'settings.json');
    const settingsOld = path.join(oldDir, 'settings.json');
    if (fsSync.existsSync(settingsNew) || !fsSync.existsSync(settingsOld)) return;
    fsSync.mkdirSync(newDir, { recursive: true });
    fsSync.cpSync(oldDir, newDir, { recursive: true, force: false, errorOnExist: false });
    // 留一条可核对的痕：迁移从哪来、什么时候、**拷完之后 settings.json 是多少字节**
    // （最后这项是关键证据：若 loadSettings 读到的字节数与此不同，就说明"拷贝成功但被谁改写了"）
    let copiedSettingsBytes = -1;
    try { copiedSettingsBytes = fsSync.statSync(path.join(newDir, 'settings.json')).size; } catch { }
    fsSync.writeFileSync(path.join(newDir, 'migrated-from-cm6.txt'),
      `migrated from: ${oldDir}\nat: ${new Date().toISOString()}\ncopiedSettingsBytes: ${copiedSettingsBytes}\n`, 'utf8');
  } catch { /* 迁移失败不挡启动 */ }
})();

const SETTINGS = path.join(app.getPath('userData'), 'settings.json');
/** 应用图标（窗口/任务栏/关于框都用它；便携版内层 exe 资源改不了，窗口图标是最稳的一层）。 */
const APP_ICON = path.join(__dirname, 'build', 'icon.ico');

/* ── Windows 应用标识（AppUserModelID）──────────────────────────────────────
 * 安装版由 NSIS 写进开始菜单快捷方式、便携版与开发态没有快捷方式 ⇒ 三处必须自己落同一个 ID：
 * Windows 靠它把「最近使用的文档」与任务栏跳转列表算到这个应用名下（addRecentDocument 的前提），
 * 否则 shell 只能拿 exe 路径猜身份，同一个应用在不同形态下会变成好几个名字。
 * 取值与 build.appId 一致（package.json）。 */
const APP_USER_MODEL_ID = 'app.personal.markpilot.cm6';
/* 测试隔离：MP_TEST_HOOKS=1 且显式非空 --user-data-dir（私有 profile）的自动化窗口使用
   独立测试 AUMID，且不触碰系统最近文件/跳转列表（见 pushRecent/clearRecent/mpSyncJumpList）。 */
const TEST_APP_USER_MODEL_ID = 'app.personal.markpilot.cm6.test';
function mpTestIsolated() { return MP_TEST_HOOKS === true && app.commandLine.getSwitchValue('user-data-dir') !== ''; }
function mpSetAppUserModelId() {
  const id = mpTestIsolated() ? TEST_APP_USER_MODEL_ID : APP_USER_MODEL_ID;
  try { app.setAppUserModelId(id); }
  catch (e) { dbg('aumid:set-failed', String(e && e.message || e)); }
  return id;
}

/* ── 最近打开（自持久化 MRU，最多 10 条）─────────────────────────────────────
 * 独立落一个 recents.json：它就是"文件 → 最近打开"的唯一真源（设置文件里不再留副本），
 * 验收脚本可以直接读盘对账「顺序 + 内容」，不必猜它藏在哪个字段里。
 * 口令（绝对路径、Windows 大小写不敏感去重、置顶、上限 10、菜单模型）在 shell/recents.js，
 * 那边是纯 Node、可单测；这里只负责"何时落盘、何时重建菜单、何时通知系统"。
 * 升级迁移：3.0.5 及更早把最近打开藏在 settings.json 的 recent 字段里，首启搬过来。 */
const recents = require('./shell/recents');
const RECENTS_FILE = path.join(app.getPath('userData'), 'recents.json');
const RECENT_LIMIT = recents.LIMIT;
const mpPathKey = recents.key;
const mpSaveRecents = (list) => recents.save(RECENTS_FILE, list);
/** 读清单 + 把"该落盘"的情况落一次（旧字段迁移 / 首次建文件）。 */
function mpLoadRecents() {
  const legacy = Array.isArray(state.settings.recent) ? state.settings.recent : [];
  const r = recents.load({ file: RECENTS_FILE, legacy });
  if (r.migrated || r.source === 'empty') {
    try { mpSaveRecents(r.list); }
    catch (e) { dbg('recents:init-save-failed', e.message); }
  }
  dbg('recents:loaded', { source: r.source, count: r.list.length });
  return r.list;
}
/** 记录/置顶一条：路径不存在不记（避免"打开过又删掉"的幽灵条目一进菜单就报错）。 */
function pushRecent(filePath) {
  const cur = Array.isArray(state.settings.recentFiles) ? state.settings.recentFiles : [];
  const r = recents.push(cur, filePath, null, RECENT_LIMIT);
  if (r.skipped) dbg('recent:skip', r.skipped, String(filePath));
  if (r.changed) {
    state.settings.recentFiles = r.list;
    try { mpSaveRecents(r.list); } catch (e) { dbg('recent:save-failed', e.message); }
  }
  if (r.skipped === 'missing') { buildMenu(); return; }   // 死条目照旧灰着，但要重建菜单
  // ① Windows「最近使用的文档」：Recent 文件夹里的 .lnk + 任务栏 Jump List 的"最近"一节
  //    （隔离测试跳过 OS 写入，recents.json/菜单照常）
  if (mpTestIsolated()) dbg('recent:add-skipped-test-isolated', r.list[0]);
  else try { app.addRecentDocument(r.list[0]); dbg('recent:addRecentDocument', r.list[0]); }
  catch (e) { dbg('recent:addRecentDocument-failed', e.message); }
  buildMenu();
}
/** 「清除最近记录」：应用内清单、系统 Recent 列表、以及设置文件里的旧副本一起清干净。 */
function clearRecent() {
  const n = Array.isArray(state.settings.recentFiles) ? state.settings.recentFiles.length : 0;
  state.settings.recentFiles = recents.clear().list;
  try { mpSaveRecents([]); } catch (e) { dbg('recent:clear-save-failed', e.message); }
  /* 隔离测试跳过系统级清理；profile 自身清单已在上面清空并落盘。 */
  if (mpTestIsolated()) dbg('recent:clear-system-skipped-test-isolated');
  else try { app.clearRecentDocuments(); } catch (e) { dbg('recent:clear-system-failed', e.message); }
  // 3.0.5 的旧副本（迁移来源）也清掉：留着的话下次启动会把已清除的条目又搬回来
  if (Array.isArray(state.settings.recent) && state.settings.recent.length) {
    state.settings.recent = [];
    saveSettings();
  }
  dbg('recent:cleared', n);
  buildMenu();
  if (win && !win.isDestroyed()) win.webContents.send('recent', { files: [] });
  return { ok: true, cleared: n };
}
/** 系统级的「最近」一节：只对真正注册过身份的安装版有意义（便携版没有开始菜单快捷方式，
 *  shell 会返回错误码 —— 如实记进日志，不抛给用户）。 */
function mpSyncJumpList() {
  /* 隔离测试（含启动路径）不触碰系统跳转列表，如实回 skipped。 */
  if (mpTestIsolated()) { const skipped = { skipped: 'test-isolated', aumid: TEST_APP_USER_MODEL_ID }; dbg('jumplist:set-skipped-test-isolated', skipped); return skipped; }
  try {
    const r = app.setJumpList([{ type: 'recent' }]);
    dbg('jumplist:set', { result: r, packaged: app.isPackaged });
    return r;
  } catch (e) { dbg('jumplist:set-failed', String(e && e.message || e)); return String(e && e.message || e); }
}

/** 诊断日志（仅当 MP_DEBUG=1 时写盘）：IPC 与文件流程的每一步都留痕，避免"猜时序"。 */
const DBG = !!process.env.MP_DEBUG;
const DBG_FILE = path.join(app.getPath('userData'), 'main-debug.log');
function dbg(...parts) {
  if (!DBG) return;
  try {
    fs.mkdirSync(path.dirname(DBG_FILE), { recursive: true });
    fs.appendFileSync(DBG_FILE, `${new Date().toISOString()} ${parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')}\n`);
  } catch { }
}

/** Application preferences are shared; each window owns its document session. */
const state = { ...createSession(), unresponsiveAt: 0, unresponsiveCount: 0, unresponsiveTotalMs: 0,
  settings: { theme: 'system', recent: [], recentFiles: [], winBounds: null, restoreLast: true, autoUpdate: true, autosaveEnabled: false, autosaveIntervalMs: 30000 } };
let updater, restartForUpdate = false;
const sessions = new Map();
function registerSession(wc, session) { sessions.set(wc.id, session); }
function unregisterSession(wc) { if (wc) sessions.delete(wc.id); }
function sessionOf(wc) {
  const S = wc && !wc.isDestroyed() && sessions.get(wc.id);
  if (!S) throw failure('MP_SESSION_CLOSED', '发起文档操作的窗口已关闭');
  return S;
}
function windowOf(e) {
  const W = e?.sender && BrowserWindow.fromWebContents(e.sender);
  if (!W || W.isDestroyed()) throw failure('MP_SESSION_CLOSED', '发起文档操作的窗口已关闭');
  sessionOf(e.sender); return W;
}
function activeWindow(candidate) {
  const W = candidate || BrowserWindow.getFocusedWindow() || win;
  return W && !W.isDestroyed() && sessions.has(W.webContents.id) ? W : null;
}
function sendTo(W, channel, payload) {
  if (!W || W.isDestroyed() || W.webContents.isDestroyed()) return false;
  W.webContents.send(channel, payload); return true;
}

function loadSettings() {
  try {
    const raw = fs.readFileSync(SETTINGS, 'utf8');
    const parsed = JSON.parse(raw);
    Object.assign(state.settings, parsed);
    settingsLoaded = true;                                   // 从这里起 saveSettings 才允许写盘
    /* 【诊断·2026-10-09】把"读的是哪个文件、多大、读出了什么键"记一行。
       起因：改名迁移时报"设置没活下来"，而只看最终 settings.json 分不清
       "没读到文件"、"读到了但被覆盖"、"读到了但键名不对"——这三种修法完全不同。 */
    dbg('settings:load', { file: SETTINGS, bytes: raw.length, mtimeMs: (() => { try { return fs.statSync(SETTINGS).mtimeMs; } catch { return null; } })(), theme: state.settings.theme, keys: Object.keys(parsed).slice(0, 8) });
  } catch (e) {
    settingsLoaded = true;                                   // 首次运行：文件不存在也算"载入完成"
    dbg('settings:load-failed', { file: SETTINGS, error: String((e && e.message) || e) });
  }
}
/* 【设置真源·S3·基线·2026-10-10】原来这里是 `let lastSettingsWrite = null;` ✗ —— 它只在"本进程
   成功写入过"之后才被赋值 ⇒ **本会话第一次运行时写入**（例如用户改一项设置）时它还是 null
   ⇒ "运行期被外部改过"判不出来 ⇒ 覆盖前**不备份**（实测复现：手改 theme 后被抹成 system 且零备份 ✗）。
   现在**在模块初始化时就种下基线**（此刻磁盘上那份就是用户可能手改的起点）⇒ 之后任何一次写入
   只要发现 mtime/size 变了，就会先备份再覆盖 ✓。文件不存在时保持 null（首次写入不算外部改动 ✓）。 */
let lastSettingsWrite = (() => { try { return fs.statSync(SETTINGS); } catch { return null; } })();
function saveSettings() {
  /* 载入完成前一律不写（见文件头"载入前禁写"）：否则默认值会覆盖刚迁移进来的老设置。
     留痕一条，方便以后追"到底是谁想提前写"。 */
  if (!settingsLoaded) { dbg('settings:save-blocked', { stack: String(new Error().stack || '').split('\n').slice(1, 4).join(' | ') }); return; }
  try {
    fs.mkdirSync(path.dirname(SETTINGS), { recursive: true });
    /* 【设置真源·S3·2026-10-10（settings-truth 族）】运行期手改 settings.json：应用不重读（实测
       `settings:load` 计数 2→2 ✗），而**关窗时**这一次 saveSettings 会把内存整份写回 ⇒ 用户手改的
       字节被**静默抹掉** ✗。这里在覆盖之前先比对磁盘：盘上那份若与我们上次写入的记录不符 ⇒
       ①壳层留痕；②把**盘上那份**先另存为 `settings.json.bak-<时间戳>` 再覆盖 ⇒ 手改不会被无声吞掉。
       正常路径（没有外部改动）零额外开销、不产生备份文件。 */
    let external = false;
    try {
      const stNow = fs.statSync(SETTINGS);
      external = !!(lastSettingsWrite && (stNow.mtimeMs !== lastSettingsWrite.mtimeMs || stNow.size !== lastSettingsWrite.size));
    } catch { external = false; }        // 文件不存在（首次写入）不算外部改动
    if (external) {
      dbg('settings:external-change', { note: '覆盖前先备份', mtimeMs: Date.now() });
      try { fs.copyFileSync(SETTINGS, SETTINGS + '.bak-' + Date.now()); } catch { /* 备份失败不阻断保存 */ }
    }
    /* 【设置真源·S2·2026-10-10（settings-truth 族）】`recentFiles` 只是 `recents.json` 的**镜像**
       （启动时被 `mpLoadRecents()` 整段替换，main.js 里那句 `state.settings.recentFiles = mpLoadRecents()`），
       而 `recent` 是 3.0.5 及更早的旧键（只在迁移时读一次）⇒ 这两个字段写进 settings.json 只会让人
       以为"手改能生效"（普查实测：手改 `recentFiles` 等于没写 ✗）。二者**不再落盘** ⇒ 文件里不再有
       "看着能改、其实无效"的字段；运行时内存镜像与菜单模型不受影响（照旧由 recents.json 驱动）。 */
    const { recentFiles: _deadRecentFiles, recent: _deadRecent, ...persistable } = state.settings;
    fs.writeFileSync(SETTINGS, JSON.stringify(persistable, null, 2), 'utf8');
    try { lastSettingsWrite = fs.statSync(SETTINGS); } catch { /* 记录失败不影响保存结果 */ }
  } catch (e) {
    /* 【数据丢失修复·2026-10-10（corrupt-config A7）】原来是静默吞掉失败且**无返回值** ⇒
       只读 settings.json 时面板改设置"回执成功、磁盘没变、零提示"（OS 拒绝写入，用户以为存住了）。
       现在把失败**返回给调用者**并留痕，由 IPC 如实回报 ⇒ 用户看得见。 */
    dbg('settings:save-failed', { error: String((e && e.message) || e).slice(0, 160) });
    return { ok: false, error: String((e && e.message) || e) };
  }
  return { ok: true };
}

async function readDoc(filePath, S) {
  const doc = await documents.load(S, filePath); pushRecent(doc.filePath); return doc;
}
async function writeDoc(filePath, text, S, metadata) {
  return documents.save(S, { ...metadata, filePath, text });
}
let win = null;
const send = (channel, payload, W = activeWindow()) => sendTo(W, channel, payload);

/* 【S5 折中·2026-10-10（用户批准 ✓）】`send` 只发给**一个**窗口 ✗ ⇒ 改设置时其它已开窗口**不刷新** ✗
   （实测同一份设置下 A `zoom=1` 版心 525px ／ B `zoom=1.5` 版心 351px ✗）。这里补一个**广播**助手 ✓：
   全局观感类设置改完后发给**所有**窗口 ✓；视图类（缩放/滚动）**不广播** ✗ ⇒ 各窗口保持独立 ✓（折中 ✓）。 */
const sendAll = (channel, payload) => {
  for (const w of BrowserWindow.getAllWindows()) {
    try { if (!w.isDestroyed()) w.webContents.send(channel, payload); } catch { /* 忽略单个窗口失败 */ }
  }
};

/** 「文件 → 最近打开」子菜单：最多 10 条，置顶者在前。
 *  文件被删/改名 ⇒ 该条**灰掉**（` (文件不存在)`），不弹错误框、也不静默消失
 *  ——用户看得见"它曾经在、现在没了"，而不是菜单莫名其妙少一项。 */
function recentMenuItems() {
  return recents.menuModel(state.settings.recentFiles || [], (p) => fs.statSync(p).isFile())
    .map((m) => (m.type === 'separator'
      ? { type: 'separator' }
      : {
        id: m.id, label: m.label, sublabel: m.sublabel, enabled: m.enabled,
        click: m.path ? () => { void openDocument(m.path); } : () => clearRecent(),
      }));
}

/* 真链路测试挂点：把菜单项自己的 click 记下来，验收脚本才能"按这个菜单项"而不是另写一条打开路径。
 * 只在 MP_TEST_HOOKS=1 时经 IPC 暴露（见下面的 recent:test-menu-click）。 */
const menuItemClicks = new Map();

/* ── 「文件位置」的路径显示宽度（task-15）──────────────────────────────────────
 * 【为什么要有这个常量】原生菜单**会为了放得下 label 而把自己撑宽**：实测把 122 字符的目录原样塞进
 * label，弹出的「文件」菜单从 465px 被撑到 **800px**（`before-longpath-menu.png`），既突兀、
 * 又会把「复制文件绝对路径」等项挤向屏幕边缘。Windows 原生菜单没有"缩略路径"这回事，
 * 所以**在壳层就把显示用的路径压到预算内**。
 * 【预算怎么定的】实测两档菜单宽度：短路径 465px / 未保存态 385px；减去图标与内边距，文字区约 **380px**。
 * 13px 字号下拉丁约 7px/字、中文约 13px/字 ⇒ 380/7 ≈ 54 个"拉丁字符宽"。取 **46** 留余量
 * （不逼近边缘，避免再被裁）。
 * 【只影响显示】复制值、`state.filePath`、外改探测一律仍用**完整绝对路径**（截断只发生在 label 文本上）。 */
const PATH_DISPLAY_BUDGET = 46;
const MP_ELLIPSIS = '\u2026';                     // …（单个字符；不要用 "..." 白占三位）
/** 路径的"显示宽度"：CJK/全角按 2 计，其余按 1 计 —— 中文路径不能按字符数算（会把菜单挤爆）。 */
function mpPathDisplayWidth(s) {
  let w = 0;
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    w += (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3)
      || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60)
      || (c >= 0xffe0 && c <= 0xffe6) ? 2 : 1;
  }
  return w;
}
/** 长路径压成**中段省略号**：保留 `盘符/根` + 末尾 1~2 段目录（例：`E:\MarkPilot\…\file-menu\fixture`）。
 *  · **短路不动**：整条已放得下、或**只剩最后一两段**时原样返回 —— 绝不出现 `E:\…\b` 这种
 *    "把有用的层次全抹掉"的形态（判据 3 明令禁止）；
 *  · **文件名不进 label**：它继续走 sublabel，这里只处理目录（判据 1）；
 *  · 保留的尾段优先取**末尾两段**（信息量最大），两段都放不下才退到一段。
 *  返回 { text, shortened, full }：`text` 是给菜单看的，`full` 永远是完整目录（复制/探测用它）。 */
function mpShortenDirForMenu(dir, budget = PATH_DISPLAY_BUDGET) {
  const full = String(dir || '');
  if (!full) return { text: '', shortened: false, full };
  if (mpPathDisplayWidth(full) <= budget) return { text: full, shortened: false, full };
  const sepIdx = Math.max(full.lastIndexOf('\\'), full.lastIndexOf('/'));
  if (sepIdx <= 0) return { text: full, shortened: false, full };          // 没有可省的层次
  const sep = full[sepIdx];
  const tail1 = full.slice(sepIdx + 1);                                    // 最后一段（目录名）
  /* 【根怎么取——这里踩过一次】根必须是**路径最前面那个锚**，不是"最后一段分隔符之前"：
   * 早先写成 `head.lastIndexOf(sep)`，对 `E:\a\b\c\d` 会得到 `root = "E:\a\b\"`，
   * 于是 `root + … + 尾段` 比原路径还长（实测 width=82 > 预算 46，L2/L5 变红）。
   * 正确口径：① 盘符形态（`E:` + 分隔符）取盘符；② UNC（`\\server\share\…`）取到 share；③ 其余取开头。 */
  const drv = /^([A-Za-z]:)[\\/]/.exec(full);
  let root, afterRoot;
  if (drv) { root = `${drv[1]}${sep}`; afterRoot = full.slice(drv[0].length); }
  else {
    const unc = /^(\\\\[^\\/]+[\\/][^\\/]+)[\\/]/.exec(full);
    if (unc) { root = `${unc[1]}${sep}`; afterRoot = full.slice(unc[0].length); }
    else { const i = full.search(/[\\/]/); root = i >= 0 ? full.slice(0, i + 1) : ''; afterRoot = i >= 0 ? full.slice(i + 1) : full; }
  }
  const segs = afterRoot.split(/[\\/]+/).filter(Boolean);
  const tail2 = segs.length >= 2 ? `${segs[segs.length - 2]}${sep}${segs[segs.length - 1]}` : tail1;   // 末尾两段
  const text2 = `${root}${MP_ELLIPSIS}${sep}${tail2}`;
  if (mpPathDisplayWidth(text2) <= budget) return { text: text2, shortened: true, full, keptSegments: 2 };
  const text1 = `${root}${MP_ELLIPSIS}${sep}${tail1}`;
  if (mpPathDisplayWidth(text1) <= budget) return { text: text1, shortened: true, full, keptSegments: 1 };
  // 连"根 + … + 最后一段"都放不下：按显示宽度硬砍尾段，但**保住根**（至少还看得出在哪个盘）
  const room = Math.max(4, budget - mpPathDisplayWidth(root) - mpPathDisplayWidth(MP_ELLIPSIS) - 1);
  let cut = '';
  for (const ch of tail1) { if (mpPathDisplayWidth(cut + ch) > room) break; cut += ch; }
  return { text: `${root}${MP_ELLIPSIS}${sep}${cut}`, shortened: true, full, keptSegments: 1, cut: true };
}

/* ── 「文件位置」与「复制文件绝对路径」（3.0.9 · 用户点名）──────────────────────
 * 【为什么要有 fileMenuModel 这个纯函数】菜单文案必须跟着当前文档走，而"当前文档"在主进程里
 * 只有一个真源 `state.filePath`。把"从路径算文案"抽成纯函数，一是**可单测**（不必起 Electron），
 * 二是让菜单项、测试挂点、加速键 click 三条路读**同一个来源**——不会出现"菜单显示 A、复制到 B"。
 * 【绝不能做的事】没有路径时**不许**退回窗口标题（那可能是"未命名"/"新建 Markdown 文档.md"），
 * 更不许复制空串：没有路径就是没有路径，文案与行为都要如实。 */
function fileMenuModel(filePath) {
  const p = typeof filePath === 'string' && filePath.trim() ? filePath : null;
  if (!p) {
    return {
      hasPath: false, dir: null, path: null,
      locationLabel: '文件位置：未保存（尚未指定文件）',
      copyLabel: '复制文件绝对路径（未保存，不可复制）',
      revealLabel: '在资源管理器中显示（未保存，不可用）',
    };
  }
  const abs = path.resolve(p);
  const dir = path.dirname(abs);
  const name = path.basename(abs);
  /* 显示用目录可能是**中段省略**过的（长路径）；`dir`/`path` 始终是完整值：
   * 复制、外改探测、`在资源管理器中显示` 一律用完整值 —— 截断只发生在菜单文案上。 */
  const shown = mpShortenDirForMenu(dir);
  return {
    hasPath: true, dir, path: abs,
    dirShown: shown.text, dirShortened: !!shown.shortened,
    locationLabel: `文件位置：${shown.text}`,
    locationSublabel: name,
    copyLabel: '复制文件绝对路径',
    revealLabel: '在资源管理器中显示',
  };
}
/** 菜单项的 label/enabled 一律从这里取（唯一来源）。 */
function currentFileMenuModel(W = activeWindow()) { return fileMenuModel(W ? sessionOf(W.webContents).filePath : null); }

/** 把「文件位置」这几项**就地**刷成当前文档的值。
 *  【为什么不能只靠 buildMenu 重建】实测：清空路径（Ctrl+N / 关闭文件）后**没有**任何东西重建菜单，
 *  「文件位置」还显示着上一份文档的目录（读数见 probe 的 stale 记录）。而 `menu-will-show` 在
 *  Windows 上对**应用菜单**并不可靠（它是弹窗/上下文菜单那一类事件）——所以这里做两件事：
 *  ① 主动就地改这两项的 label/enabled（不重建整个菜单，代价小、也不会打断正在打开的菜单）；
 *  ② 交给调用方决定要不要顺带 buildMenu()（用于「最近打开」那种整表变化的场景）。
 *  返回值是这次刷进去的模型，便于测试挂点直接断言"菜单上写的 == 状态里的"。 */
function refreshFileMenuItems() {
  const m = currentFileMenuModel();
  try {
    const menu = Menu.getApplicationMenu();
    if (menu) {
      const find = (items, id) => {
        for (const it of items || []) { if (it.id === id) return it; if (it.submenu) { const h = find(it.submenu.items, id); if (h) return h; } }
        return null;
      };
      const loc = find(menu.items, 'menu-file-location');
      if (loc) { loc.label = m.locationLabel; loc.sublabel = m.locationSublabel || ''; }
      const copy = find(menu.items, 'menu-copy-file-path');
      if (copy) copy.label = m.copyLabel;
      const reveal = find(menu.items, 'menu-reveal-in-explorer');
      if (reveal) { reveal.label = m.revealLabel; reveal.enabled = m.hasPath; }
    }
  } catch (e) { dbg('menu:refresh-failed', String((e && e.message) || e)); }
  return m;
}
/** 路径一变就叫一次：标题 + 「文件位置」两项 + 菜单挂点都跟着走。 */
/* 【文件多开·第 2 步·批 B0】参数化：默认值 = 原来的全局 state/win ⇒ **所有既有调用点原样可用**
   （单窗口行为逐字节不变）；批 B 的写入类处理器改成传自己窗口的会话后，
   「改哪个窗口的状态就刷哪个窗口的标题」才成立。菜单仍是应用级（refreshFileMenuItems/buildMenu 不动）。 */
function syncPathUi(S, W) {
  updateTitle(S, W);
  refreshFileMenuItems();
  // 「在资源管理器中显示」的 enabled 也随路径变；buildMenu 会把 menuItemClicks 重新登记一遍，
  // 保证测试挂点点到的永远是**当前生效的那份菜单**里的项。
  try { buildMenu(); } catch (e) { dbg('menu:sync-build-failed', String((e && e.message) || e)); }
}

/** 「复制文件绝对路径」：**主进程**写剪贴板。
 *  为什么不让渲染进程写：引擎有自己的剪贴板出口（复制图片/富文本），渲染侧一写就会与它抢焦点与内容；
 *  壳层要的只是"把路径放进去"，在拥有窗口的主进程里做最干净、也不经过任何页面脚本。
 *  没有路径时**不写**，给出可读原因（对话框），返回 'no-path' 让判据能区分"没复制"和"复制了空串"。 */
function copyCurrentFilePath(W = activeWindow()) {
  const m = currentFileMenuModel(W);
  if (!m.hasPath) {
    dbg('menu:copy-path:no-path');
    if (process.env.MP_TEST_NO_DIALOG !== '1') {
      dialog.showMessageBox(W, { type: 'info', title: '复制文件绝对路径', message: '当前文档还没有保存', detail: '请先保存（Ctrl+S）或另存为，再复制它的绝对路径。' }).catch(() => { });
    }
    return 'no-path';
  }
  /* 菜单直写没有渲染复制事件：用同一 begin/commit core 显式 begin 一次；
     native Edit 菜单的 role:copy/cut 由 preload capture 覆盖，不在这里二次 begin。 */
  const wc = W && !W.isDestroyed() ? W.webContents : null;
  const begun = beginClipboardIntentCore(wc, 'copy');
  if (!begun.ok) { dbg('menu:copy-path:begin-failed', begun.error); return `error:${begun.error}`; }
  const op = openTransactions.get(wc.id);
  if (op && op.phase === 'adopted') {
    /* 同步直写不能 await renderer 结算：terminal canceled 并退休同 token，
       防止 rollback 令一个已经返回 canceled 的 token 复活。 */
    consumeClipboardIntent(wc, begun.token);
    dbg('menu:copy-path:canceled-adopted');
    return 'canceled';
  }
  if (!clipboardIntentCurrent(wc, begun.token)) {
    /* already-returned-canceled 终断：Current 失败即消费捕获同 token，事后 restore 同 docId 也不能复活。 */
    consumeClipboardIntent(wc, begun.token);
    dbg('menu:copy-path:canceled');
    return 'canceled';
  }
  try {
    /* api44: writeText is a Promise — commit through the shared native lane with the
     * SAME real head-guard/consume as every writer (no trivial pass-through): a newer
     * user intent B can still cancel this not-yet-started menu A at the lane head.
     * Menu keeps its no-adoption-wait semantics: adopted at head is terminal canceled
     * for this token. The click path performs no await before enqueue; the outcome is
     * logged here and observed for real via recent:test-copy-path (idle + readText). */
    clipService.enqueueWrite({
      label: 'menu-copy-path', items: clipService.buildItems({ text: m.path }).items,
      guard: () => clipboardIntentIdentity(wc, begun.token)
        ? (openTransactions.get(wc.id) && openTransactions.get(wc.id).phase === 'adopted' ? 'adopted' : 'ok')
        : 'stale',
      consume: () => clipboardIntentCurrent(wc, begun.token) ? consumeClipboardIntent(wc, begun.token) : false,
    }).then((out) => {
      if (out.status === 'committed') dbg('menu:copy-path', m.path);
      else if (out.status === 'failed') dbg('menu:copy-path:failed', out.error || out.status);
      else {
        /* skipped (adopted/stale) or canceled: terminal — retire the same token so a
         * later rollback cannot revive it (consume is a no-op when identity failed). */
        consumeClipboardIntent(wc, begun.token);
        dbg('menu:copy-path:canceled');
      }
    }).catch((e) => { dbg('menu:copy-path:failed', String((e && e.message) || e)); }); /* B1: end-of-chain catch so the fire-and-forget itself never creates an unobserved rejection */
    return m.path;
  } catch (e) {
    dbg('menu:copy-path:failed', String((e && e.message) || e));
    return `error:${(e && e.message) || e}`;
  }
}

function buildMenu() {
  const recents = recentMenuItems();
  const loc = currentFileMenuModel();
  const template = [
    {
      label: '文件',
      submenu: [
        { id: 'menu-new-document', label: '新建', accelerator: 'CmdOrCtrl+N', click: (_item, W) => send('menu', 'new', activeWindow(W)) },
        { label: '打开…', accelerator: 'CmdOrCtrl+O', click: (_item, W) => pickOpen(activeWindow(W)) },
        { label: '最近打开', submenu: recents },
        { type: 'separator' },
        // id 固定：真链路测试直接触发**这个菜单项自己的 click**（与用户点菜单同一条路）
        /* 【P1-5·2026-10-10 由"人类常用操作普查"查出】Ctrl+W 原来**完全无响应**：菜单模板里没有这一项、
     渲染侧也没有 beforeunload（普查用 CDP 与主进程注入两条通道各试多遍：进程存活、窗口数不变、
     文档原样）。补上标准的「关闭窗口」并给加速键 —— 加速键走主进程菜单体系派发，
     不依赖渲染侧是否持焦；`W.close()` 会走既有的关闭处理器（脏文档照旧弹三按钮框）。 */
  { id: 'menu-close-window', label: '关闭窗口', accelerator: 'CmdOrCtrl+W', click: (_item, W) => { const Wc = activeWindow(W); if (Wc) Wc.close(); } },
  { id: 'menu-save', label: '保存', accelerator: 'CmdOrCtrl+S', click: (_item, W) => send('menu', 'save', activeWindow(W)) },
        /* 【3.0.6 修掉的真缺陷】另存为必须和 Ctrl+S 一样**转给渲染进程**去执行。
         * 原实现直接在这里调 pickSaveAs()：它只问了一个目标路径、把主进程的 state.filePath 改了，
         * 渲染进程那边根本不知道 —— 文件**没落盘**、标题不变、"最近打开"也不会记；更糟的是
         * 主进程的路径已经变成新文件，下一次外改探测会拿新文件的 mtime 比旧文件，出现假"外部改动"。
         * 实测证据：按 Ctrl+Shift+S 后 main-debug.log 只有 `pickSaveAs:env`，没有 file:save/doc:saved。 */
        { id: 'menu-save-as', label: '另存为…', accelerator: 'CmdOrCtrl+Shift+S', click: (_item, W) => send('menu', 'saveAs', activeWindow(W)) },
    // Reset the appearance stores in place so the current editing session survives.
    { id: 'menu-reset-all', label: '恢复编辑器外观默认…', click: (_item, W) => send('menu', 'resetAll', activeWindow(W)) },
        { type: 'separator' },
        // 导出为 PDF：壳层入口。渲染侧调 window.mpHost.exportPdf()（引擎侧的 ⋯ 菜单项以后走同一个名字）
        // （id 固定：真链路测试用主进程 CDP 触发这个原生菜单项本身，避免"截图看菜单"这种间接证据）
        { id: 'menu-export-pdf', label: '导出为 PDF…', accelerator: 'CmdOrCtrl+Shift+P', click: (_item, W) => send('menu', 'exportPdf', activeWindow(W)) },
        /* 【发送到公众号草稿箱·3.7.1】只建草稿、由用户自己发布（没有发布/群发入口）。
           菜单项只是**入口**：真正的对话框与正文投影由引擎侧 wechat-draft-dialog.js 提供，
           这里把命令转给渲染侧（与「导出为 PDF」同一条路由）。 */
        { id: 'menu-wechat-draft', label: '发送到公众号草稿箱…', click: (_item, W) => send('menu', 'wechatDraft', activeWindow(W)) },
        { type: 'separator' },
        /* ── 文件位置 / 复制文件绝对路径 / 在资源管理器中显示（3.0.9）────────────────────
         * 【动态性】菜单在启动时构建一次，而"文件位置"必须跟着**当前文档**走：这里的
         * `label/enabled` 都是 `fileMenuModel()` 在**每次 buildMenu() 时现算**的，而 buildMenu() 在
         * 打开/另存为/新建/关闭之后都会被调到（pushRecent 与 doc:saved/doc:path 链路上）。
         * 另外还有一道保险：`menu-will-show` 时重建一次，保证"菜单栏被点开的那一刻"一定是实时值。 */
        { id: 'menu-file-location', label: loc.locationLabel, enabled: false, sublabel: loc.locationSublabel || undefined },
        { id: 'menu-copy-file-path', label: loc.copyLabel, accelerator: 'CmdOrCtrl+Shift+C', enabled: true, click: (_item, W) => copyCurrentFilePath(activeWindow(W)) },
        { id: 'menu-reveal-in-explorer', label: loc.revealLabel, enabled: loc.hasPath, click: () => { const m = currentFileMenuModel(); if (m.hasPath) shell.showItemInFolder(m.path); } },
        { type: 'separator' },
        { label: '关闭文件', click: (_item, W) => send('menu', 'closeFile', activeWindow(W)) },
        { label: '退出', role: 'quit' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', accelerator: 'CmdOrCtrl+Z', click: (_item, W) => send('menu', 'undo', activeWindow(W)) },
        { label: '重做', accelerator: 'CmdOrCtrl+Y', click: (_item, W) => send('menu', 'redo', activeWindow(W)) },
        { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' },
        // Windows: fixed-id item so native Edit→Select All routes through
        // send('menu','selectAll'); registerAccelerator:false keeps Chromium's
        // own Ctrl+A semantics untouched. Other platforms keep the stock role.
        ...(process.platform === 'win32'
          ? [{ id: 'menu-select-all', label: '全选', accelerator: 'CmdOrCtrl+A', registerAccelerator: false, click: (_item, W) => send('menu', 'selectAll', activeWindow(W)) }]
          : [{ role: 'selectAll' }]),
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '切换主题（深/浅）', accelerator: 'CmdOrCtrl+Shift+L', click: (_item, W) => send('menu', 'theme', activeWindow(W)) },
        { type: 'separator' },
        { label: '放大', accelerator: 'CmdOrCtrl+=', click: (_item, W) => send('menu', 'zoomIn', activeWindow(W)) },
        { label: '缩小', accelerator: 'CmdOrCtrl+-', click: (_item, W) => send('menu', 'zoomOut', activeWindow(W)) },
        { label: '重置缩放', accelerator: 'CmdOrCtrl+0', click: (_item, W) => send('menu', 'zoomReset', activeWindow(W)) },
        { type: 'separator' },
        { id: 'menu-reload-view', label: '刷新', accelerator: 'CmdOrCtrl+R', click: (_item, W) => { void reloadEditorView(W || activeWindow()); } },
        { role: 'toggleDevTools' }, { role: 'togglefullscreen' },
      ],
    },
    {
      label: '帮助',
      submenu: [
        { label: '关于 MarkPilot', click: () => dialog.showMessageBox(win, { type: 'info', title: '关于', message: `MarkPilot ${app.getVersion()}`, detail: `编辑内核：CodeMirror 6 + KaTeX\nElectron ${process.versions.electron} / Chromium ${process.versions.chrome}\nNode ${process.versions.node}` }) },
      ],
    },
  ];
  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
  // 挂点登记放在 setApplicationMenu 之后：登记的是**这次真正生效的那份菜单**里的项
  menuItemClicks.clear();
  const walk = (items) => {
    for (const it of items || []) {
      if (it.id && typeof it.click === 'function') menuItemClicks.set(it.id, it.click);
      if (it.submenu) walk(it.submenu.items);
    }
  };
  walk(menu.items);
  /* 保险丝：菜单栏被鼠标点开的那一刻再重建一次 —— 保证"文件位置"显示的一定是实时值，
   * 即便某条改路径的链路忘了调 buildMenu()（例如 doc:path 的边界分支）也不会显示陈旧目录。
   * 注意别在这儿无限递归：重建走的就是这个函数，若 buildMenu 再触发 menu-will-show 就死了；
   * 实测 menu-will-show 只由"菜单被打开"触发，重建本身不会打开菜单。 */
  if (!menu.__mpWillShowHooked) {
    menu.__mpWillShowHooked = true;
    menu.on('menu-will-show', () => { try { buildMenu(); } catch (e) { dbg('menu:will-show-rebuild-failed', String((e && e.message) || e)); } });
  }
}

async function pickOpen(W = activeWindow()) {
  if (!W) return { ok: false, error: '没有可用的编辑窗口' };
  const r = await dialog.showOpenDialog(W, { title: '打开 Markdown',
    filters: [{ name: 'Markdown', extensions: ['md', 'markdown', 'mdx', 'txt'] }, { name: '全部文件', extensions: ['*'] }], properties: ['openFile'] });
  if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
  return openDocument(r.filePaths[0]);
}
let testSaveAsIndex = 0;
async function pickSaveAs(S, W) {
  const request = documents.beginSaveAs(S);
  try {
    if (MP_TEST_HOOKS && process.env.MP_TEST_SAVE_AS_CANCEL === '1') return { ok: false, canceled: true };
    let file = process.env.MP_TEST_SAVE_AS;
    const documentId = request.documentId;
    // Only the owned quality launch may exercise deterministic dialog latency.
    if (MP_TEST_HOOKS && process.env.MP_TEST_SAVE_AS_PLAN) {
      const plans = JSON.parse(process.env.MP_TEST_SAVE_AS_PLAN), index = testSaveAsIndex++;
      const plan = Array.isArray(plans) ? plans[index] : null;
      if (plan?.filePath && typeof plan.filePath === 'string') file = plan.filePath;
      const ms = Math.min(5000,Math.max(0,Number(plan?.delayMs)||0));
      if (ms) { dbg('test:save-as-delay',{index,phase:'before-grant',ms}); await new Promise(resolve=>setTimeout(resolve,ms)); }
    }
    if (!file) {
      const r = await dialog.showSaveDialog(W, { title: '另存为', defaultPath: S.filePath || path.join(app.getPath('documents'), '未命名.md'), filters: [{ name: 'Markdown', extensions: ['md'] }] });
      if (r.canceled || !r.filePath) return { ok: false, canceled: true };
      file = r.filePath;
    }
    if (W.isDestroyed() || S.documentId !== documentId || S.saveAsRequest !== request.serial) return { ok: false, error: '选择路径期间文档或另存为操作已改变', code: 'MP_DOC_MISMATCH' };
    return await documents.grantSaveAs(S, file, request);
  } catch (e) { return { ok: false, error: e.message, code: e.code }; }
}
async function confirmReplace(S, W, closingFile = false) {
  if (!S.dirty) return true;
  if (process.env.MP_TEST_HOOKS === '1' && process.env.MP_TEST_REPLACE_RESPONSE === 'discard') return true;
  if (process.env.MP_TEST_NO_DIALOG === '1') return false;
  const r = await dialog.showMessageBox(W, { type: 'warning', buttons: [closingFile ? '放弃修改并关闭文件' : '放弃修改并打开', '取消'], defaultId: 1, cancelId: 1, message: '还有未保存的修改', detail: S.filePath || '未命名文档' });
  return r.response === 0 && !W.isDestroyed();
}

const openTransactions = new Map();
const {captureExportTarget,publishImage}=require('./shell/export-target');
const heldExportTargets=new Set();
function exportTargetHeld(file){return file && heldExportTargets.has(documents.key(file));}
function chooseExportTarget(file,current) {
  return captureExportTarget(file,{documents,held:heldExportTargets,check(key){
    if(!current())throw failure('MP_EXPORT_STALE','文档已切换或导出已取消');
    for(const doc of sessions.values())if(doc.filePath && (documents.key(doc.filePath)===key || documents.key(doc.filePath)===documents.key(path.resolve(file))))throw failure('MP_EXPORT_TARGET','导出不能覆盖正在编辑的文档，请选择其他路径');
    if(documentOpens.has(key)||[...openTransactions.values()].some(op=>op.targetKey===key || op.candidate?.filePath && documents.key(op.candidate.filePath)===key))throw failure('MP_EXPORT_TARGET','该保存目标正在打开，原文件已保留');
  }});
}
const documentFields = Object.keys(createSession());
async function rendererState(W, method, payload = null) {
  let timer;
  try { return await Promise.race([
    W.webContents.executeJavaScript(`window[${JSON.stringify(method)}]?.(${JSON.stringify(payload)})`),
    new Promise((_, reject) => { timer = setTimeout(() => reject(failure('MP_RENDERER_WAIT', '编辑器未能确认当前稿，操作已取消')), 4000); }),
  ]); } finally { clearTimeout(timer); }
}
ipcMain.on('doc:commit-open', (event, reply = {}) => {
  const op = openTransactions.get(event.sender.id);
  const reject = code => event.returnValue = { ok: false, code };
  if (!op || op.id !== reply.requestId || op.W.isDestroyed()) return reject('MP_OPEN_STALE');
  const S = op.S;
  if (reply.phase === 'reject') { op.settle({ ok: false, code: 'MP_OPEN_NEWER_INPUT', error: '读取期间有新修改，已保留原文档' }); return event.returnValue = { ok: true }; }
  if (reply.phase === 'adopt') {
    if (!op.candidate || op.phase !== 'ready' || S.documentId !== op.origin || reply.documentId !== op.origin) return reject('MP_DOC_MISMATCH');
    if(exportTargetHeld(op.candidate.filePath))return reject('MP_EXPORT_TARGET');
    op.previous = Object.fromEntries(documentFields.map(key => [key, S[key]]));
    Object.assign(S, op.candidate, { pendingSaves: S.pendingSaves, loadRequest: S.loadRequest + 1 });
    // Once the renderer is applying a document, only its synchronous finish or
    // rollback may settle the transaction. A ready-phase timer must not delete
    // the metadata receipt while a large CM state is being mounted.
    clearTimeout(op.timer); op.phase = 'adopted'; return event.returnValue = { ok: true };
  }
  if (reply.phase === 'rollback' && op.phase === 'adopted' && S.documentId === op.candidate.documentId) {
    Object.assign(S, op.previous); op.phase = 'rejected'; op.settle({ ok: false, code: 'MP_OPEN_RENDER', error: '编辑器未接收新文档，已保留原稿' });
    return event.returnValue = { ok: true };
  }
  if (reply.phase === 'finish' && op.phase === 'adopted' && S.documentId === op.candidate.documentId) {
    op.phase = 'committed'; op.settle({ ok: true }); return event.returnValue = { ok: true };
  }
  return reject('MP_OPEN_STALE');
});

async function openPath(p, target = null, closingDocument = null) {
  dbg('openPath:start', p);
  const W = target?.win || activeWindow();
  if (!W) return { ok: false, error: '没有可用的编辑窗口' };
  const S = target?.session || sessionOf(W.webContents);
  if (pdfActive?.owner === W.webContents.id) return { ok: false, error: 'PDF 正在导出，请完成或取消后再打开文档', code: 'MP_EXPORT_BUSY' };
  const prior = openTransactions.get(W.webContents.id);
  if (prior?.phase === 'adopted') return { ok: false, code: 'MP_OPEN_BUSY', error: '正在应用文档，请稍后重试' };
  prior?.settle({ ok: false, code: 'MP_OPEN_STALE', error: '已由新的打开请求替代' });
  let settle;
  const op = { id: crypto.randomUUID(), owner: W.webContents.id, W, S, origin: S.documentId, phase: 'prepare', done: new Promise(resolve => { settle = resolve; }) };
  op.settle = settle; openTransactions.set(W.webContents.id, op);
  const rendererGone = () => {
    if (op.phase === 'adopted' && S.documentId === op.candidate?.documentId) Object.assign(S, op.previous);
    op.phase = 'failed'; op.settle({ ok: false, code: 'MP_SESSION_CLOSED', error: '编辑窗口已关闭或停止响应，打开未完成' });
  };
  W.once('closed', rendererGone); W.webContents.once('render-process-gone', rendererGone);
  try { dbg('openPath:target', { hasTarget: !!target, isPrimary: S === state, sessionPath: S.filePath || null, tag: S.__tag || null, wcId: (W && W.webContents) ? W.webContents.id : null }); } catch { }
  try {
    const prepared = await rendererState(W, 'mpPrepareOpen', { requestId: op.id });
    if (!prepared?.ok || prepared.documentId !== op.origin || openTransactions.get(W.webContents.id) !== op) return { ok: false, code: prepared?.code || 'MP_OPEN_STALE', canceled: true };
    if (closingDocument && (prepared.documentId !== closingDocument.documentId || prepared.revision !== closingDocument.revision)) {
      return { ok: false, code: 'MP_OPEN_NEWER_INPUT', error: '关闭期间有新修改，已保留原文档' };
    }
    if (!(await confirmReplace(S, W, !!closingDocument))) return { ok: false, canceled: true };
    await documents.pending(S);
    const candidate = createSession();
    if (!closingDocument) {
      op.targetKey=documents.key(await documents.canonical(p));
      await documents.load(candidate, p);
    }
    if (W.isDestroyed() || openTransactions.get(W.webContents.id) !== op || S.documentId !== op.origin) return { ok: false, code: 'MP_OPEN_STALE' };
    op.candidate = candidate; op.phase = 'ready';
    const doc = { ...documents.metadata(candidate), loadKind: 'open', requestId: op.id };
    const { text, filePath } = doc;
    dbg('openPath:loaded', { filePath, len: text.length, lines: text.split('\n').length });
    try { dbg('doc:push:openPath', { to: (W && W.webContents) ? W.webContents.id : null, path: (filePath || '').split('\\').pop() || null }); } catch { }
    sendTo(W, 'doc', doc);
    op.timer = setTimeout(() => { if (op.phase === 'ready') { op.phase = 'expired'; op.settle({ ok: false, code: 'MP_OPEN_TIMEOUT', error: '新文档未能开始应用，原稿已保留' }); } }, 5000);
    const accepted = await op.done;
    if (!accepted.ok) return accepted;
    if (S.documentId !== candidate.documentId) return { ok: false, code: 'MP_OPEN_STALE' };
    syncPathUi(S, W);
    if (closingDocument) W.__pendingClose = null;
    else pushRecent(S.filePath);
    dbg('openPath:pushed');
    return { ok: true, documentId: candidate.documentId };
  } catch (e) {
    dbg('openPath:error', e.message);
    if (W && !W.isDestroyed() && process.env.MP_TEST_NO_DIALOG !== '1') {
      // 同步弹窗会把测试脚本卡住（模态框等人点）⇒ 桌面窗口在场时才弹；自动化用 MP_TEST_NO_DIALOG=1 免打扰
      dialog.showErrorBox('打开失败', `${p}\n\n${e.message}`);
    }
    // 顺手把这条死记录从 MRU 里摘掉（菜单里灰着的那一项下次重建就没了），但**不清系统 Recent**
    // ——用户可能只是把文件挪了个位置，系统列表里那条由他自己在资源管理器里处理。
    const d = ['ENOENT','ENOTDIR'].includes(e.code) ? recents.drop(state.settings.recentFiles || [], p, RECENT_LIMIT) : { changed: false };
    if (d.changed) {
      state.settings.recentFiles = d.list;
      try { mpSaveRecents(d.list); } catch (err) { dbg('recent:prune-save-failed', err.message); }
      buildMenu();
    }
    return { ok: false, error: e.message, code: e.code };
  } finally {
    clearTimeout(op.timer); W.removeListener('closed', rendererGone);
    if (!W.isDestroyed()) W.webContents.removeListener('render-process-gone', rendererGone);
    if (openTransactions.get(op.owner) === op) openTransactions.delete(op.owner);
    if (!W.isDestroyed()) void rendererState(W, 'mpCancelOpen', { requestId: op.id }).catch(() => {});
  }
}

/* ── IPC：file:reload（「重新加载文件内容」的上行；3.1.0）────────────────────────
 * 【为什么必须有这条上行】引擎（src-cm6）没有任何读盘能力——0 处 require/process/fs，
 * 它只能通过 host.js 的 up/down 与宿主通信 ⇒ "重新读盘"只能由壳做。而既有的 file:openPath
 * **不能复用**：它走 readDoc()，而 readDoc 结尾会 pushRecent()（把当前文件再插一次 MRU），
 * 且它没有"未保存修改"的确认 ⇒ 语义是"打开"而不是"重载"。
 * 【与 openPath 的三点关键区别】
 *   ① **不 pushRecent**（重载不是"打开"，不该动最近记录，也不该重复置顶）；
 *   ② 脏文档**先确认**，默认按钮是「取消」（破坏性操作不设默认）；
 *   ③ 失败**不摘 MRU**（文件没坏、只是读不到；openPath 那条"摘死记录"的逻辑在这里是错的）。
 * 【并发】同一路径重入**复用上一次的 Promise**（见 reloads），不做任何自动重试。 */
const reloads = new Map();
async function reloadEditorView(W) {
  if (!W || W.isDestroyed()) return { ok: false, code: 'MP_SESSION_CLOSED' };
  const S = sessionOf(W.webContents), documentId = S.documentId;
  await documents.pending(S);
  if (W.isDestroyed() || documentId !== S.documentId) return { ok: false, code: 'MP_DOC_MISMATCH' };
  if (pdfActive?.owner === W.webContents.id) return { ok: false, error: 'PDF 正在导出，请完成或取消后再刷新' };
  if (S.dirty) {
    dbg('doc:reload-confirm', { wcId: W.webContents.id, documentId });
    if (process.env.MP_TEST_NO_DIALOG === '1') return { ok: false, canceled: true };
    const r = await dialog.showMessageBox(W, { type: 'warning', buttons: ['保存并刷新', '取消'], defaultId: 1, cancelId: 1, message: '还有未保存的修改', detail: '刷新前需要保存当前文档。' });
    if (r.response === 0 && !W.isDestroyed() && documentId === S.documentId) sendTo(W, 'menu', 'saveThenReload');
    return { ok: false, canceled: r.response !== 0 };
  }
  W.reload(); return { ok: true };
}
async function reloadDoc(opts, S, W) {
  const p = S.filePath;
  if (!p) return { ok: false, error: '当前文档没有路径，无法重新加载' };
  if (pdfActive?.owner === W.webContents.id) return { ok: false, error: 'PDF 正在导出，请先完成或取消', code: 'MP_EXPORT_BUSY' };
  const requestId = typeof opts.requestId === 'string' ? opts.requestId : null;
  const expected = { documentId: S.documentId, revision: S.revision, filePath: p, loadRequest: S.loadRequest };
  if (opts.documentId && (opts.documentId !== expected.documentId || opts.revision !== expected.revision || opts.filePath !== p)) return { ok: false, code: 'MP_DOC_MISMATCH', error: '文档版本已改变，重载已取消' };
  const pending = reloads.get(S);
  if (pending) return pending.requestId === requestId && pending.path === p ? pending.job : { ok: false, code: 'MP_RELOAD_BUSY', error: '正在读取当前文档' };
  const job = Promise.resolve().then(async () => {
    try {
      /* H2：合法原生确认之前，先核对已入权威的 current head / 同一来源的目标操作是否 clean
         （见 liveSettledClean）——transient dirty 落定后 confirmReplace 自然放行。 */
      if (S.dirty) await liveSettledClean(W && W.webContents, S);
      if (!(await confirmReplace(S, W))) return { ok: false, canceled: true, requestId };
      // Bounded test-only transport/IO delays make revision and response races
      // reproducible while retaining the actual handler and store adoption.
      const pauseForTest = async phase => {
        const key = phase === 'before-read' ? 'MP_TEST_RELOAD_READ_DELAY_MS' : 'MP_TEST_RELOAD_RESPONSE_DELAY_MS';
        const ms = process.env.MP_TEST_HOOKS === '1' ? Math.min(5000, Math.max(0, Number(process.env[key]) || 0)) : 0;
        if (!ms) return;
        dbg('test:reload-delay', { phase, requestId, filePath: p, documentId: S.documentId, ms });
        await new Promise(resolve => setTimeout(resolve, ms));
      };
      await pauseForTest('before-read');
      const doc = await documents.load(S, p, expected);
      const payload = { ...doc, loadKind: 'reload', requestId, requestedPath: p };
      await pauseForTest('after-adopt');
      syncPathUi(S, W); sendTo(W, 'doc', payload);
      return { ok: true, ...payload };
    } catch (e) { return { ok: false, error: e.message, code: e.code }; }
    finally { if (reloads.get(S)?.job === job) reloads.delete(S); }
  });
  reloads.set(S, { job, requestId, path: p }); return job;
}

/* ── 【文件多开·第 3 步·3b】会话工厂与新窗口打开 ──────────────────────────
   文档级字段单独放一个对象；应用级设置（settings/主题/缩放/最近记录）**故意不放进会话**，
   它们本来就该跨窗口共享。 */
function newSession() {
  return createSession();
}
/** 在新窗口里打开一个文件（OS 二次启动、菜单「在新窗口中打开」都走这里）。 */
async function openInNewWindow(filePath) {
  let createdWindow = null;
  try {
    const S = newSession();
    // Read before creating a renderer: an unreadable file leaves every existing
    // window intact and does not create an empty failed document.
    if (filePath) await readDoc(filePath, S);
    if(exportTargetHeld(S.filePath))throw failure('MP_EXPORT_TARGET','导出正在完成保存，请稍后打开此目标');
    const W = createWindow(S);          // 3a 已参数化：窗口与会话一一对应
    createdWindow = W;
    try { S.__tag = 'newwin-' + Date.now(); dbg('newwin:session', { tag: S.__tag, isPrimary: S === state, wcId: W.webContents.id }); } catch { }
    await new Promise((resolve, reject) => {
      const finish = error => {
        clearTimeout(timer); W.removeListener('ready-to-show', ready); W.removeListener('closed', closed);
        W.webContents.removeListener('did-fail-load', failed);
        error ? reject(error) : resolve();
      };
      const ready = () => finish(), closed = () => finish(failure('MP_SESSION_CLOSED', '打开期间窗口已关闭'));
      const failed = (_event, code, description) => finish(failure('MP_WINDOW_LOAD', description || String(code)));
      const timer = setTimeout(() => { finish(failure('MP_WINDOW_LOAD', '编辑窗口启动超时')); if (!W.isDestroyed()) W.destroy(); }, 15000);
      W.once('ready-to-show', ready); W.once('closed', closed); W.webContents.once('did-fail-load', failed);
    });
    dbg('newwin:created', { filePath: filePath || null, sessions: sessions.size });
    return { ok: true, windowId: W.id, documentId: S.documentId };
  } catch (e) {
    if (createdWindow && !createdWindow.isDestroyed()) createdWindow.destroy();
    return { ok: false, error: String((e && e.message) || e), code: e.code };
  }
}
const documentOpens = new Map();
async function openDocument(filePath) {
  try {
    if (typeof filePath !== 'string' || !filePath) throw failure('MP_BAD_PATH', '没有指定文件路径');
    const canonical = await documents.canonical(filePath), key = documents.key(canonical);
    if(exportTargetHeld(key))throw failure('MP_EXPORT_TARGET','导出正在完成保存，请稍后打开此目标');
    if (documentOpens.has(key)) return documentOpens.get(key);
    const job = (async () => {
      for (const W of BrowserWindow.getAllWindows()) {
        if (W.isDestroyed() || !sessions.has(W.webContents.id)) continue;
        const S = sessionOf(W.webContents);
        if (!S.filePath) continue;
        // Sessions own the physical path adopted at load. Resolving that name
        // again could select a different file after a directory was redirected.
        if (documents.key(S.filePath) !== key) continue;
        if (W.isMinimized()) W.restore(); W.show(); W.focus();
        pushRecent(S.filePath);
        return { ok: true, existing: true, windowId: W.id, documentId: S.documentId };
      }
      return openInNewWindow(canonical);
    })();
    documentOpens.set(key, job);
    try { return await job; } finally { if (documentOpens.get(key) === job) documentOpens.delete(key); }
  } catch (error) { return { ok: false, error: error.message, code: error.code }; }
}
function createWindow(session = state) {   // 【文件多开·第 3 步·3a】可指定会话；默认主会话 ⇒ 老行为
  /* 【S6·主窗口语义·2026-10-10（用户批准 ✓）】几何**只记主窗口** ✓：
     · 主窗口 ⇒ 沿用记住的几何 ✓（老行为 ✓）；
     · **非主窗口** ⇒ 用默认尺寸、**不继承**记住的位置 ✗（否则"第二个窗口把主窗口的位置顶掉"，
       看起来像 bug ✗）⇒ 由 `W.center()` 居中 ✓（本函数末尾统一处理 ✓）。 */
  const isPrimaryWin = session === state;
  const b = (isPrimaryWin && state.settings.winBounds) ? state.settings.winBounds : { width: 1180, height: 820 };
  const W = new BrowserWindow({
    width: b.width, height: b.height, x: b.x, y: b.y,
    minWidth: 640, minHeight: 420,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1f2126' : '#ffffff',
    icon: APP_ICON,
    title: 'MarkPilot',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false, // 编辑器不该被后台节流（省电与本应用的"实时感"冲突）
    },
  });
  /* 【多窗口 trace·2026-10-10】每次建窗都留痕：会话是不是主会话、两个 id 各是多少。 */
  const __wcId = W.webContents ? W.webContents.id : null;
  try { dbg("newwin:trace", { winId: W.id, wcId: W.webContents.id, isPrimary: session === state, sessionPath: session.filePath || null, sessionsBefore: sessions.size }); } catch { }
  /* 【文件多开·第 1 步】主窗口会话＝全局 state（本步不改行为）；关闭时注销，避免 id 复用串台。 */
  try {
    registerSession(W.webContents, session);
    W.on("closed", () => {
  try { dbg("win:closed", { wcId: __wcId, remaining: BrowserWindow.getAllWindows().length, globalWinDestroyed: !win || win.isDestroyed(), sessionsLeft: sessions.size }); } catch { }
  /* 【多窗口·2026-10-10 实测】两条修复：
     ① 全局 win 重指到仍活着的窗口 —— 否则 send()/对话框/标题/菜单这些旧路径会打到**已销毁**的窗口；
     ② 用关窗前捕获的 id 注销会话 —— webContents 销毁后取不到 id，会话会泄漏（实测 sessionsLeft 停在 2）。 */
  try { if (!win || win.isDestroyed()) { const alive = BrowserWindow.getAllWindows().filter((x) => !x.isDestroyed()); win = alive.length ? alive[0] : win; } } catch { }
  try { if (__wcId != null) sessions.delete(__wcId); else unregisterSession(W.webContents); } catch { }
  /* live owner 清理：窗口关了，它名下的协同 client 就地 leave（房间最后一个 client
     离开时房间随之回收，未保存草稿不悬空成“永远拒写”的幽灵房间）。 */
  try { liveLeaveOwned(entry => __wcId != null ? entry.senderId === __wcId : entry.sender === W.webContents, 'window-closed'); } catch { }
  try { readingReleaseForSession(session); } catch { /* 阅读位置会话清理不阻塞关窗 */ }
  try { retireClipboardIntentFor(W.webContents); } catch { }
  /* 【公众号草稿·3.7.1】窗口关了就清掉它名下的封面（别的窗口的封面不动）。
     正在发送的那一次由服务层的 alive() 在"建稿前"判死 ⇒ 不会替已关闭的窗口建草稿。 */
  try { wechatDrafts.releaseOwner(String(__wcId)); } catch { /* 清理失败不影响关窗 */ }
});
  } catch (e) { dbg("session:register-failed", String((e && e.message) || e)); }

  W.once('ready-to-show', () => W.show());
  W.on('focus', () => refreshFileMenuItems());
  // 键盘留痕（仅 MP_DEBUG=1）：加速键（Ctrl+Shift+S 之类）到底有没有进到窗口，只看界面看不出来。
  // 只在调试时挂，且只记按键本身，不干预事件。
  if (DBG) {
    W.webContents.on('before-input-event', (_e, input) => {
      if (/^[a-z]$/i.test(input.key || '') && (input.control || input.alt || input.meta)) {
        dbg('key', { key: input.key, control: !!input.control, shift: !!input.shift, alt: !!input.alt, type: input.type });
      }
    });
  }
  if (process.platform === 'win32') require('./shell/opening-wheel.cjs').attach(W);
  W.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // 「无响应」埋点：Electron/Chromium 自己判定渲染进程卡住时会发 unresponsive，恢复时发 responsive。
  // 导出这种重活最容易触发它，所以把次数与总时长记下来，供实测报告直接引用（不靠肉眼猜"卡没卡"）。
  W.on('unresponsive', () => { state.unresponsiveAt = Date.now(); state.unresponsiveCount++; dbg('win:unresponsive'); });
  /* 【崩溃/被杀页留痕·2026-10-09】补这一条的原因：排查"8.5MB 文档滚到底渲染进程消失"时，
     现有埋点只能记"无响应"，**分不清"渲染进程真崩了"与"窗口被别人杀了/被抢锁回收了"**——
     而那次的真相恰恰是后者。有了这条，下次同类现象能一句话定性：
       reason='crashed'/'oom'/'killed'/'clean-exit' + exitCode + 当时的窗口标题（含文档名）。
     oom 是 Chromium 判定内存耗尽时给的 reason，正是我们要抓的那种。 */
  W.webContents.on('render-process-gone', (_e, details) => {
    state.renderGoneCount = (state.renderGoneCount || 0) + 1;
    state.lastRenderGone = { at: Date.now(), reason: details && details.reason, exitCode: details && details.exitCode, title: (() => { try { return W.getTitle(); } catch { return null; } })() };
    dbg('win:render-process-gone', state.lastRenderGone);
    try { retireClipboardIntentFor(W.webContents); } catch { }
  });
  /* copy intent：每个 WebContents 挂一次 did-start-navigation —— 主框架非同文档导航退休起源意图，
     同文档/子框架不退休（见 clipboardIntentOnNavigation 的 legacy/details 双形态解析）。 */
  clipboardIntentOnNavigation(W);
  /* live owner 清理：主框架非同文档导航（reload/整页换址）后，旧页的 live 客户端不可能
     再来 exchange——就地 leave；新页会重新 join。解析口径与 clipboardIntentOnNavigation
     相同（legacy 三参 / details 对象双形态）。 */
  W.webContents.on('did-start-navigation', (_e, ...args) => {
    let isMainFrame = false, isSameDocument = false;
    if (args.length && args[0] && typeof args[0] === 'object') { isMainFrame = !!args[0].isMainFrame; isSameDocument = !!args[0].isSameDocument; }
    else { isSameDocument = !!args[1]; isMainFrame = !!args[2]; }
    if (isMainFrame && !isSameDocument) liveLeaveOwned(entry => entry.sender === W.webContents, 'navigation');
  });
  W.on('responsive', () => {
    if (!state.unresponsiveAt) return;
    const ms = Date.now() - state.unresponsiveAt;
    state.unresponsiveTotalMs += ms;
    state.unresponsiveAt = 0;
    dbg('win:responsive', { ms, count: state.unresponsiveCount });
  });
  /* 【S6·主窗口语义·2026-10-10（用户批准 ✓）】单槽只由**主窗口**写 ✓ —— 原来任何窗口的 resize/move 都写
     同一个 `winBounds` ✗ ⇒ 后动的窗口把先动的覆盖 ✗（实测 A `1000×700@40,60` → B `820×560@300,140`
     ⇒ 只剩一份 ✗）。非主窗口的几何不落盘 ✗（它每次都按默认尺寸居中 ⇒ 不需要记忆 ✓）。 */
  /* 【S6·非主窗口居中·2026-10-10（用户批准 ✓）】非主窗口用默认尺寸 ⇒ 位置也给它一个**明确**的落点：
     居中 ✓（否则落在系统默认位置，多开几个就叠在一起 ✗）。此时窗口还是 show:false ✓ ⇒ 不会看到跳动 ✓。 */
  if (!isPrimaryWin) { try { W.center(); } catch { /* 忽略 */ } }
  W.on('resize', () => { if (!W.isMaximized() && isPrimaryWin) state.settings.winBounds = W.getBounds(); });
  W.on('move', () => { if (!W.isMaximized() && isPrimaryWin) state.settings.winBounds = W.getBounds(); });
  W.on('close', async (e) => {
    const S = sessionOf(W.webContents);
    const allowed = W.__allowClose;
    W.__allowClose = null;
    if (allowed?.documentId === S.documentId && allowed.revision === S.revision && !S.dirty && !S.pendingSaves.size) { saveSettings(); return; }
    e.preventDefault();
    if (W.__closeWaiting) return;
    W.__closeWaiting = true;
    try {
      const initial = await rendererState(W, 'mpCloseState');
      if (!initial?.ok || W.isDestroyed()) return;
      const documentId = S.documentId, revision = S.revision;
      await documents.pending(S);
      if (W.isDestroyed()) return;
      const current = await rendererState(W, 'mpCloseState');
      if (!current?.ok || W.isDestroyed() || S.documentId !== documentId || S.revision !== revision) return;
      if (!S.dirty) { W.__allowClose = { documentId, revision }; W.__closeWaiting = false; W.close(); return; }
      dbg('doc:close-confirm', { wcId: W.webContents.id, documentId, revision, filePath: S.filePath });
      const testResponse = MP_TEST_HOOKS && process.env.MP_TEST_CLOSE_RESPONSE;
      const r = testResponse && /^[012]$/.test(testResponse) ? { response: Number(testResponse) } : await dialog.showMessageBox(W, { type: 'warning', buttons: ['保存并退出', '不保存', '取消'], defaultId: 0, cancelId: 2, message: '还有未保存的修改', detail: S.filePath || '未命名文档' });
      if (W.isDestroyed() || S.documentId !== documentId || S.revision !== revision || r.response === 2) return;
      if (r.response === 0) {
        const intent = W.__pendingClose = { documentId, revision };
        sendTo(W, 'menu', 'saveBeforeClose');
        setTimeout(() => { if (!W.isDestroyed() && W.__pendingClose === intent) W.__pendingClose = null; }, 8000).unref();
      } else W.destroy();
    } catch (error) { dbg('doc:close-handshake-error', error.message); }
    finally { W.__closeWaiting = false; }
  });

  /* 全局 win 保持指向"最新创建的窗口"：既有 50 处 win 引用因此无需改动；
     多窗口下凡是要精确落点的路径（openPath/doc 推送/标题）都已改成按会话取。 */
  win = W;
  return W;
}

// 单实例 + 命令行文件
if (!app.requestSingleInstanceLock()) { app.quit(); }
else {
  app.on('second-instance', (_e, argv, workingDirectory) => {
    const p = argv.find((a) => !a.startsWith('--') && /\.(md|markdown|mdx|txt)$/i.test(a));
    /* 【文件多开·3d·2026-10-10】第二个文件**在新窗口里打开** —— 用户最初报的「打开文件把当前窗口换掉」
       就是这条路径（系统里双击另一个 .md / 命令行再启一次）。
       同时修掉一条回归：改前这里是 `if (win) { if (W.isMinimized()) W.restore(); W.focus(); }`，
       而 `W` 在本作用域不存在（3a 的区块替换范围过大把这段一起改名了）⇒ 第二次启动会抛错。 */
    if (p) { void openDocument(path.resolve(workingDirectory || process.cwd(), p)); return; }
    const alive = BrowserWindow.getAllWindows().filter((x) => !x.isDestroyed());
    if (alive.length) { const w2 = alive[alive.length - 1]; try { if (w2.isMinimized()) w2.restore(); w2.focus(); } catch { /* 忽略 */ } }
  });
  app.whenReady().then(async () => {
    // ① 身份先落（安装版/便携版/开发态三处都走这一条，取值 = build.appId）
    const aumid = mpSetAppUserModelId();
    loadSettings();
/* 【设置真源·S4①·2026-10-10（settings-truth 族）】启动时把持久化的 `theme` 应用到**原生主题**。
   此前全仓 `themeSource` 零命中 ✗ ⇒ 重启后原生主题不跟随 `theme`；而 createWindow 的
   `backgroundColor` 用的是 `nativeTheme.shouldUseDarkColors`（main.js:747）⇒ 窗口底色可能
   与用户所选明暗相反（首启那一帧尤其明显）。这里在载入设置之后立刻设一次；非法值回落 'system'。
   注：`theme` 与 `editor-theme`（引擎配色 id）是**两条独立的轴** —— 后者在用户显式选过配色后优先 ✓。 */
try {
  const _t = String(state.settings.theme || 'system');
  nativeTheme.themeSource = (_t === 'dark' || _t === 'light') ? _t : 'system';
} catch { /* 忽略：原生主题设不上不该影响启动 */ }
    // ② MRU 就位：settings.json 里 3.0.5 的旧副本在这里搬到 recents.json
    state.settings.recentFiles = mpLoadRecents();
    // ③ 任务栏跳转列表：让系统"最近"一节跟着本应用的最近打开走
    const jump = mpSyncJumpList();
    const argvAll = process.argv.slice(1);
    const argvFile = argvAll.find((a) => /\.(md|markdown|mdx|txt)$/i.test(a));
    dbg('ready', { argv: argvAll, argvFile: argvFile || null, aumid, packaged: app.isPackaged, userData: app.getPath('userData'), recents: state.settings.recentFiles, jumpList: jump });
    let initialFile = argvFile ? path.resolve(argvFile) : null;
    /* 【启动打开上次的文件·2026-10-10 用户要求】命令行没带文件、且设置为开 ⇒ 打开 MRU 第一条
       **仍然存在**的文件；一条都不在就保持空白文档（不弹错、不打扰）。
       设置项在「设置 → 启动」里可关（关掉即回到"每次开空白"的老行为）。 */
    if (!initialFile && state.settings.restoreLast !== false) {
      const list = Array.isArray(state.settings.recentFiles) ? state.settings.recentFiles : [];
      const cand = list.find((p) => { try { return !!p && fs.existsSync(p) && fs.statSync(p).isFile(); } catch { return false; } });
      dbg("restore-last", { enabled: true, picked: cand || null, tried: list.slice(0, 3) });
      initialFile = cand || null;
    } else {
      dbg("restore-last", { enabled: false });
    }
    // No editable blank renderer can precede an initial read. Read failures
    // leave a usable blank window and never consume another window's buffer.
    let initialError = null;
    if (initialFile) try { await readDoc(initialFile, state); } catch (error) { initialError = error; dbg('initial-open:error', error.message); }
    const { createUpdater, launchInstall, fetchRelease } = require('./shell/desktop-update');
    const current = app.getVersion(), target = path.dirname(process.execPath);
    const packaged = app.isPackaged && process.platform === 'win32' && process.arch === 'x64' && !MP_TEST_HOOKS;
    const wrapper = process.env.PORTABLE_EXECUTABLE_FILE;
    const portable = packaged && wrapper && path.isAbsolute(wrapper) && /\.exe$/i.test(wrapper) &&
      path.dirname(wrapper) === process.env.PORTABLE_EXECUTABLE_DIR &&
      path.basename(target).toLowerCase() === 'markpilotportable' ? wrapper : null;
    const installed = packaged && !wrapper && !process.env.PORTABLE_EXECUTABLE_DIR &&
      fs.existsSync(path.join(target, 'Uninstall MarkPilot.exe'));
    updater = createUpdater({
      current, automatic: state.settings.autoUpdate !== false, portable: !!portable,
      dir: path.join(app.getPath('userData'), 'desktop-updates'),
      fetch: (url, options) => fetchRelease(net, url, options),
      notify: status => sendAll('update:status', status),
      install: installed || portable ? (asset, restart) => launchInstall(asset, target, current, portable, restart) : null
    });
    createWindow(); buildMenu();
    if (packaged) updater.start();
    if (initialError && process.env.MP_TEST_NO_DIALOG !== '1') void dialog.showMessageBox(win, { type: 'error', message: '打开失败', detail: initialError.message });
  });
  app.on('window-all-closed', () => app.quit());
  // will-quit follows dirty-document confirmation; cancelling a close keeps saving available.
  let workerQuitReady = false, workerQuitPromise = null;
  app.once('quit', (_event, code) => {
    if (workerQuitReady && code === 0) updater?.quit(restartForUpdate);
  });
  app.on('will-quit', event => {
    if (workerQuitReady) return;
    event.preventDefault();
    if (!workerQuitPromise) workerQuitPromise = Promise.all([
      (async()=>{const s=pdfActive;if(s){if(!s.publishing){s.canceled=true;s.abort.abort();s.waiter.resolve({ok:false,canceled:true});}await s.finished.promise;}await pdfProcess.shutdownPdfWorkers();})(),
      require('./shell/safe-file').shutdownFileWorker(),
      /* live 收尾：退出前把本进程名下的协同 client 全部 leave（房间回收、不占 sqlite 租约）；
         从未用过协同时 owners 为空，零开销。 */
      (async()=>{ liveLeaveOwned(() => true, 'app-quit'); })(),
    ])
      .then(results => { if (results[1]?.cleanupError) dbg('file-worker:cleanup-error', results[1]); })
      .catch(error => dbg('file-worker:shutdown-error', String(error)))
      .finally(() => {
        try { if (readingPositionStoreInstance) readingPositionStoreInstance.close(); } catch { /* 位置库关闭失败不阻塞退出 */ }
        workerQuitReady = true; app.quit();
      });
  });
}

/* ── IPC：渲染进程（host.js）↔ 主进程 ── */
/* 【纪律】每个通道只能注册一次。Electron 对重复注册是**抛错**，而这里在模块加载期执行
 * ⇒ 主进程加载失败、窗口一片白，连日志都来不及写（实测踩过：加看门狗时多写一行
 * `handle('file:saveAs', …)` 就这样）。所以统一走 handle()：重复时明确说出是哪个通道。 */
const ipcChannels = new Set();
function handle(channel, handler) {
  if (ipcChannels.has(channel)) throw new Error(`IPC 通道重复注册：${channel}`);
  ipcChannels.add(channel);
  let registered = handler;
  if (channel === 'clipboard:writeImage' && process.env.MP_TEST_HOOKS === '1') {
    let imageSerial = 0;
    registered = function (...args) {
      const seq = ++imageSerial;
      const trace = (kind, result) => {
        try {
          const detail = { seq };
          if (kind === 'settled') {
            const own = name => result && (typeof result === 'object' || typeof result === 'function') ? Object.getOwnPropertyDescriptor(result, name)?.value : undefined;
            kind = own('ok') === true ? 'committed' : own('canceled') === true || own('status') === 'canceled' ? 'canceled' : 'failed';
            if (kind === 'committed') {
              for (const name of ['width', 'height']) { const value = own(name); if (Number.isSafeInteger(value) && value > 0) detail[name] = value; }
            }
          }
          dbg('clipboardImage:' + kind, detail);
        } catch { /* Diagnostics must preserve the original result/error. */ }
      };
      trace('entry');
      let pending;
      try { pending = Reflect.apply(handler, this, args); }
      catch (error) { trace('failed'); throw error; }
      return Promise.resolve(pending).then(result => { trace('settled', result); return result; }, error => { trace('failed'); throw error; });
    };
  }
  ipcMain.handle(channel, registered);
}
handle('app:info', () => ({ name: 'MarkPilot', version: app.getVersion(), platform: process.platform, versions: process.versions }));
// 健康读数：实测脚本用 CDP 从渲染进程读「无响应」次数/累计时长（不靠截图猜）
handle('app:health', () => ({
  unresponsiveCount: state.unresponsiveCount,
  unresponsiveTotalMs: state.unresponsiveTotalMs + (state.unresponsiveAt ? Date.now() - state.unresponsiveAt : 0),
  unresponsiveNow: !!state.unresponsiveAt,
  /* 渲染进程崩溃/被杀留痕（见 render-process-gone 埋点的说明）：0 次 = 这一进程没崩过。 */
  renderGoneCount: state.renderGoneCount || 0,
  lastRenderGone: state.lastRenderGone || null,
  uptimeMs: Math.round(process.uptime() * 1000),
}));
// 渲染进程启动后**主动拉**当前文档：主进程的 openPath 可能早于渲染进程注册监听而把 doc 消息丢掉（实测竞态）。
/* 【文件多开·第 2 步·批 A】文档读取按**发起窗口的会话**取（sessionOf 对未注册窗口保守回落到主会话，
   所以单窗口下行为与改前逐字节一致；多窗口时各读各的）。doc:ready 的推送也改成发给**发起窗口**。 */
handle('doc:current', e => { const S = sessionOf(e.sender); return S.filePath ? documents.metadata(S) : null; });
handle('doc:ready', (e, delivery) => {
  const S = sessionOf(e.sender);
  if (delivery !== 'startup-reply' && S.filePath && !S.dirty) sendTo(windowOf(e), 'doc', documents.metadata(S));
  return documents.metadata(S);
});
/* 阅读位置：路径来自 sessionOf(sender).filePath，渲染侧送来的 path 只用于陈旧校验。 */
handle('reading:get', e => {
  const S = sessionOf(e.sender);
  if (!S.filePath) return { ok: true, value: null };
  const store = readingPositionStore();
  const sessionId = readingSessionIdOf(S);
  const bound = store.begin({ id: sessionId, role: 'desktop', path: S.filePath, pid: process.pid, ttlMs: 120000 });
  if (!bound.ok) return { ok: false, code: 'MP_READING_UNAVAILABLE', error: bound.reason };
  return { ok: true, value: store.load({ path: S.filePath }) };
});
handle('reading:save', (e, payload) => readingSaveForSession(sessionOf(e.sender), payload || {}));
handle('reading:release', e => {
  const S = sessionOf(e.sender);
  readingReleaseForSession(S);
  return { ok: true };
});
ipcMain.on('reading:flush', (e, payload) => {
  try { e.returnValue = readingSaveForSession(sessionOf(e.sender), payload || {}); }
  catch (error) { e.returnValue = { ok: false, error: String(error && error.message || error) }; }
});
handle('view:reload', e => reloadEditorView(windowOf(e)));
handle('file:cancelCloseSave', e => {
  const W = windowOf(e), hadCloseIntent = !!W.__pendingClose;
  W.__pendingClose = null;
  dbg('doc:close-save-cancelled', { wcId: e.sender.id, hadCloseIntent });
  return { ok: true };
});
handle('file:open', e => pickOpen(windowOf(e)));
handle('file:openPath', (e, p) => openPath(p, { win: windowOf(e), session: sessionOf(e.sender) }));
handle('file:openDocument', (_e, p) => openDocument(p));
handle('win:openInNewWindow', (e, p) => openInNewWindow(p === undefined ? sessionOf(e.sender).filePath : p));
handle('file:reload', (e, opts) => reloadDoc(opts || {}, sessionOf(e.sender), windowOf(e)));

/* ── IPC：最近打开（「文件 → 最近打开」的数据面）──────────────────────────────
 *   · recent:list          当前 MRU（含 alive 标记：条目还在不在磁盘上）
 *   · recent:open          按路径打开并置顶（与菜单项同一条 openPath）
 *   · recent:clear         「清除最近记录」
 *   · recent:test-menu-click  真链路测试挂点（只有 MP_TEST_HOOKS=1 才注册）：
 *                             触发**菜单项自己的 click**，不是另写一条打开路径
 */
const MP_TEST_HOOKS = process.env.MP_TEST_HOOKS === '1';
const recentView = () => {
  const files = (state.settings.recentFiles || []).map((p, i) => {
    let alive = false; try { alive = fs.statSync(p).isFile(); } catch { alive = false; }
    return { index: i, path: p, name: path.basename(p), alive };
  });
  return { file: RECENTS_FILE, limit: RECENT_LIMIT, aumid: APP_USER_MODEL_ID, files };
};
handle('recent:list', () => recentView());
handle('recent:open', (_e, p) => openDocument(p));
handle('recent:clear', () => clearRecent());
if (MP_TEST_HOOKS) {
  dbg('test-hooks:on');
  // force=true：连"灰掉的项"也点（验证"菜单建好之后文件才被删"这条竞态：要点得动、但不许崩）
  handle('recent:test-menu-click', (e, id, force) => {
    dbg('test-menu-click', { id, force, forceType: typeof force });
    const click = menuItemClicks.get(String(id || ''));
    if (!click) return { ok: false, error: `没有这个菜单项：${id}`, ids: [...menuItemClicks.keys()] };
    const menu = Menu.getApplicationMenu();
    const find = (items, want) => {
      for (const it of items || []) {
        if (it.id === want) return it;
        if (it.submenu) { const hit = find(it.submenu.items, want); if (hit) return hit; }
      }
      return null;
    };
    const item = menu ? find(menu.items, String(id)) : null;
    if (item && item.enabled === false && !force) return { ok: false, error: '该菜单项已灰掉（不禁用模拟点击）', id: String(id), enabled: false };
    try { click(item, windowOf(e)); return { ok: true, id: String(id), forced: !!force, enabled: item ? item.enabled : null }; }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
  /* 文件相关的菜单读数（3.0.9）：把「文件位置」等项的**实时** label/enabled 直接读出来，
   * 便于判据给"换文件前后"的逐字对比；同时把"重建菜单会不会丢掉实时性"这件事一起量到。 */
  handle('recent:test-file-menu', () => {
    const menu = Menu.getApplicationMenu();
    const find = (items, id) => {
      for (const it of items || []) {
        if (it.id === id) return it;
        if (it.submenu) { const hit = find(it.submenu.items, id); if (hit) return hit; }
      }
      return null;
    };
    const one = (id) => {
      const it = menu ? find(menu.items, id) : null;
      return it ? { id, label: it.label, enabled: it.enabled, sublabel: it.sublabel || null, accelerator: it.accelerator || null } : null;
    };
    const m = currentFileMenuModel();
    return {
      stateFilePath: state.filePath,
      /* `dir` / `path` 是**完整值**（复制与外改探测用的就是它们）；`dirShown` 是**菜单上真正显示的**
       * （长路径会被中段省略）。判据要能一次拿到两边，才能证明"显示省略了、复制仍完整"。 */
      model: {
        hasPath: m.hasPath, dir: m.dir, path: m.path,
        dirShown: m.dirShown || null, dirShortened: !!m.dirShortened,
        locationLabel: m.locationLabel, locationSublabel: m.locationSublabel || null,
      },
      items: { location: one('menu-file-location'), copy: one('menu-copy-file-path'), reveal: one('menu-reveal-in-explorer') },
    };
  });
  /* 真点击的挂点：直接调**菜单项自己的 click**（与用户点菜单同一条代码路径）。
   * 【为什么返回里要带 `clipboardText` 而不是靠 click 的返回值】实测：Electron 的
   * `menuItem.click()` 返回 `undefined`（它忽略回调的返回值）——所以"点了之后剪贴板里到底是什么"
   * 只能**自己去读**（`clipboard.readText()`），不能把 click 的返回值当成结果。 */
  handle('recent:test-copy-path', async () => {
    const it = (() => {
      const menu = Menu.getApplicationMenu();
      const find = (items, id) => {
        for (const x of items || []) { if (x.id === id) return x; if (x.submenu) { const h = find(x.submenu.items, id); if (h) return h; } }
        return null;
      };
      return menu ? find(menu.items, 'menu-copy-file-path') : null;
    })();
    if (!it || typeof it.click !== 'function') return { ok: false, error: '没有找到 menu-copy-file-path 菜单项' };
    const ret = it.click();                                  // Electron 忽略返回值，这里只记录它
    /* api44: the click only ENQUEUES the native write; await the shared lane to drain,
     * then await readText for the real clipboard content — never a Promise in the reply. */
    await clipService.idle();
    let after = null;
    try { after = await clipboard.readText(); } catch { after = null; }
    return { ok: true, returned: ret === undefined ? null : ret, menuEnabled: it.enabled, stateFilePath: state.filePath, clipboardText: typeof after === 'string' ? after : null };
  });
  /* 把**当前生效的「文件」子菜单**原样弹出来（原生菜单，供桌面抓屏取证）。
   * 【为什么需要这条】CDP 拍不到原生菜单；Windows 上程序化打开菜单栏也不可用 —— 实测三条都被否掉：
   *   ① `sendInputEvent` 注入 Alt+F（单次与两段式）⇒ 不出现菜单弹窗（裸 Win32 找不到 #32768）；
   *   ② UI Automation 遍历窗口可访问性树 ⇒ 只有 2 个元素，没有「文件」菜单项（Electron 的菜单栏
   *      是自绘的非客户区，不在 UIA 树里）；
   *   ③ 合成鼠标点击菜单栏属于"接管鼠标"，本轮没有授权，不做。
   * 所以这里用 Electron 自己的菜单 API 弹出**同一批 MenuItem 对象**（同一个数组、同一些 click 回调），
   * 菜单上写的就是应用菜单里的实时文案。**口径**：它是"同一个子菜单的原生呈现"，
   * 不是"点了菜单栏上的文件"——判据里按这个口径记账，不冒充后者。 */
  handle('recent:test-popup-file-menu', (e, opts = {}) => {
    /* 取证用：临时把 state.filePath 换成另一个路径，好让菜单上用**这份**路径的文案（拍长路径/短路径
     * 都不必真去开文件）。只影响这一次 popup 的文案，用完立刻还原，不落盘、不碰最近记录。
     * 【判据用 `in` 不用 `!== undefined`】`page.evaluate` 传 `{ filePathOverride: null }` 时字段可能被当成
     * "缺省"而丢掉 —— 早先那版就是这么漏掉覆盖的（P5 读到的是**旧文档**的长路径标签）。"显式 null"与"没给" 必须分清。 */
    const prevPath = state.filePath;
    if (opts && 'filePathOverride' in opts) {
      state.filePath = opts.filePathOverride || null;
      try { refreshFileMenuItems(); } catch { /* 尽力而为 */ }
      dbg('test-popup:override', { to: state.filePath });
    }
    try { buildMenu(); } catch (e2) { dbg('test-popup:build-failed', String((e2 && e2.message) || e2)); }
    const appMenu = Menu.getApplicationMenu();
    const file = appMenu && appMenu.items.find((it) => it.label === '文件');
    if (!file || !file.submenu) return { ok: false, error: '没有找到「文件」子菜单' };
    const items = file.submenu.items;                      // ← 当前生效的那批 MenuItem（不是副本）
    const labels = items.map((it) => ({ id: it.id || null, label: it.label, enabled: it.enabled, type: it.type || 'normal' }));
    const w = BrowserWindow.fromWebContents(e.sender) || (win && !win.isDestroyed() ? win : BrowserWindow.getFocusedWindow());
    if (!w) return { ok: false, error: 'no-window' };
    /* 取证时把窗口挪到屏幕左上：`popup()` 在鼠标位置弹出，窗口贴右缘时菜单会被屏幕边裁掉
     * （第一轮实测：只露出一条边）。移动窗口不代表"点菜单栏"，只是给取证腾地方。 */
    if (opts.moveWindow) {
      try { w.setBounds({ x: Number(opts.x) || 60, y: Number(opts.y) || 60, width: w.getBounds().width, height: w.getBounds().height }); } catch { /* 尽力而为 */ }
    }
    const popup = Menu.buildFromTemplate(items.map((it) => (it.type === 'separator' ? { type: 'separator' } : it)));
    // Electron 的 popup 支持显式 x/y；给了就按坐标弹（取证可复现），没给就按默认（鼠标位置）
    const popts = { window: w };
    if (Number.isFinite(opts.popupX) && Number.isFinite(opts.popupY)) { popts.x = Math.round(opts.popupX); popts.y = Math.round(opts.popupY); }
    popup.popup(popts);
    dbg('test-popup-file-menu', { count: items.length, bounds: opts.moveWindow ? w.getBounds() : null, popts: { x: popts.x, y: popts.y } });
    const out = { ok: true, items: labels, bounds: w.getBounds(), popupAt: { x: popts.x || null, y: popts.y || null }, note: '用 Electron 菜单 API 弹出当前子菜单；这是"同一子菜单的原生呈现"，不是点击菜单栏' };
    if (opts && 'filePathOverride' in opts) {                 // 还原：覆盖只用于这一次弹菜单
      state.filePath = prevPath;
      try { syncPathUi(sessionOf(e.sender), w); } catch { /* 尽力而为 */ }
      out.restoredPath = prevPath;
    }
    return out;
  });
  handle('recent:test-menu-list', () => {
    const menu = Menu.getApplicationMenu();
    const find = (items, label) => {
      for (const it of items || []) {
        if (it.label === label) return it;
        if (it.submenu) { const hit = find(it.submenu.items, label); if (hit) return hit; }
      }
      return null;
    };
    const file = find(menu ? menu.items : [], '文件');
    const recent = file && file.submenu ? find(file.submenu.items, '最近打开') : null;
    const items = recent && recent.submenu ? recent.submenu.items : [];
    return {
      ids: [...menuItemClicks.keys()],
      items: items.map((it) => ({ id: it.id || null, label: it.label, enabled: it.enabled, type: it.type || 'normal' })),
      fileItems: (file && file.submenu ? file.submenu.items : []).map((it) => ({ id: it.id || null, label: it.label, enabled: it.enabled, accel: it.accelerator || null, type: it.type || 'normal' })),
    };
  });
  /* 诊断：从**主进程**注入一次按键（webContents.sendInputEvent）。
   * 用途：CDP 注入的键在 Electron 里既不触发加速键、也不落 before-input-event（实测），
   * 于是"加速键是不是好的"用 CDP 根本测不出来——只有主进程这条注入路径能把这个问题问清楚。 */
  /* 诊断：从**主进程**注入一次按键（webContents.sendInputEvent）。
   * 用途：CDP 注入的键在 Electron 里既不触发加速键、也不落 before-input-event（实测），
   * 于是"加速键是不是好的"用 CDP 根本测不出来——只有主进程这条注入路径能把这个问题问清楚。 */
  handle('recent:test-send-key', async (e, payload = {}) => {
    const w = BrowserWindow.fromWebContents(e.sender) || win;
    if (!w) return { ok: false, error: 'no-window' };
    /* 【为什么要先 focus，而且要**等到真的拿到焦点**】加速键是**窗口级**的：窗口没有系统焦点时，
     * 注入的键不触发菜单加速键，而是落进渲染进程（实测：剪贴板里出现 Chromium 自己的
     * `Chromium internal source URL` 口味 ⇒ 那次按键被页面当成普通选择复制处理了）。
     * `focus()` 是异步生效的，紧接着注入会输在时序上（实测同一份代码一次绿一次红）。
     * 真人按键本来也要求窗口在前台，所以这里等到 `isFocused()` 为真再注入——补前提，不是绕过判据。 */
    const wasFocused = w.isFocused();
    try { if (w.isMinimized()) w.restore(); w.show(); w.focus(); } catch { /* 尽力而为 */ }
    let waitedMs = 0;
    while (!w.isFocused() && waitedMs < 1500) { await new Promise((r) => setTimeout(r, 50)); waitedMs += 50; }
    const focused = w.isFocused();
    const input = { type: payload.type || 'keyDown', keyCode: payload.keyCode || 'S', modifiers: payload.modifiers || ['control', 'shift'] };
    try { w.webContents.sendInputEvent(input); w.webContents.sendInputEvent({ ...input, type: 'char' }); w.webContents.sendInputEvent({ ...input, type: 'keyUp' }); }
    catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
    return { ok: true, input, wasFocused, focused, focusWaitedMs: waitedMs };
  });
}
// 看门狗：任何被包住的 IPC 调用超过 8 秒没回来就记一笔（含 IPC 名与已等时长）。
// 这不是业务逻辑，是**诊断留痕**：自动化里"某条通道挂着不回来"最难查（实测：原生「另存为」框
// 没人点 ⇒ 那条 invoke 永远不回 ⇒ 整轮静默挂死），日志里必须先有它。
// 【纪律】同一个通道只能注册一次：这里包了就不能再写一行 ipcMain.handle（会
// "Attempted to register a second handler" 直接让主进程加载失败、窗口一片白）。
const ipcSlowness = new Set();
function watchIpc(channel, handler) {
  ipcMain.handle(channel, async (e, ...args) => {
    const t0 = Date.now();
    const timer = setTimeout(() => { if (!ipcSlowness.has(channel)) { ipcSlowness.add(channel); dbg('ipc:slow-start', { channel, waitedMs: Date.now() - t0 }); } }, 8000);
    try { return await handler(e, ...args); }
    finally { clearTimeout(timer); if (ipcSlowness.delete(channel)) dbg('ipc:slow-end', { channel, ms: Date.now() - t0 }); }
  });
}
watchIpc('file:saveAs', e => pickSaveAs(sessionOf(e.sender), windowOf(e)));
handle('file:prepareOverwrite', async (e, expected) => {
  const owner=e.sender,S=sessionOf(owner);
  try {return await documents.grantOverwrite(S,expected,()=>!owner.isDestroyed()&&sessions.get(owner.id)===S);}
  catch(error){return {ok:false,code:error.code,error:error.message};}
});
handle('file:requestSave', e => { sendTo(windowOf(e), 'menu', 'save'); return { ok: true }; });
/* ── IPC：live 协同（desktop/API.md §3）：四条 transport 通道 + file:save 的 live/external 写入 ──
 * 权威实现在 shell/live-documents.js（跨进程共享房间，sqlite 记账）。这一段只做三件事：
 *   ① transport：join/exchange/leave/refresh 四条 invoke，错误一律 { ok:false, error, code }，
 *      不跨 IPC 抛异常（§3.1）；
 *   ② 归属校验：client 绑定创建它的 webContents + 会话对象 + documentId + 主框架，
 *      换文档/重载/关窗后旧 client 一律失效——renderer 不能自述任意路径加入房间，
 *      也不能拿别的窗口的 client 读草稿（窗口代际绑定）；
 *   ③ file:save 两条 lane（§3.3）：带 metadata.live 且目标就是协同房间那份文件 ⇒
 *      LiveDocuments.save（房间 CAS + writer 内真正的 store.save）；目标文件有活跃房间
 *      但没有 live 凭据 ⇒ LiveDocuments.external 包住 writeDoc（房间有未保存协同草稿时
 *      拒绝写入 MP_FILE_CONFLICT、两边保留；房间干净则放行并 adopt 磁盘）。
 *      无房间时保持原有保存路径逐字节不变（普通未命名文档的原保存不取消）。 */
let liveDocumentsService;                       // undefined=未探测；null=不可用（模块缺失不拖垮主进程）
function liveService() {
  if (liveDocumentsService === undefined) {
    try {
      const { LiveDocuments } = require('./shell/live-documents');
      liveDocumentsService = new LiveDocuments();
    } catch (e) {
      liveDocumentsService = null;
      dbg('live:service-unavailable', String((e && e.message) || e));
    }
  }
  return liveDocumentsService;
}
const liveOwners = new Map();                   // client -> { senderId, sender, session, documentId, mainFrame, file, fileKey, version }
const LIVE_UNAVAILABLE = { ok: false, error: '本版本未提供协同编辑支持', code: 'MP_LIVE_UNAVAILABLE' };
function liveReply(err) { return { ok: false, error: String((err && err.message) || err), code: err && err.code }; }
/* 宽松归属（只看窗口存活与所有权）：供 leave 这类“尽力而为”的清理通道使用。 */
function liveEntryOwned(sender, client) {
  const entry = typeof client === 'string' ? liveOwners.get(client) : null;
  if (!entry || entry.sender !== sender) return null;
  try { if (!sender || sender.isDestroyed()) return null; } catch { return null; }
  return entry;
}
/* 真实主框架校验：事件必须来自该 webContents **当前**的主框架——子框架不允许使用协同通道，
 * 也不允许拿旧代页面的 frame 冒充（frame 对象在整页导航后必不相等）。 */
function liveMainFrameOk(e) {
  try { return !!(e && e.sender && e.senderFrame && e.senderFrame === e.sender.mainFrame); } catch { return false; }
}
/* 严格归属：窗口 + 会话对象 + documentId + 会话路径 + 主框架都未变，client 才可用（窗口代际绑定）。
 * 路径这条覆盖「另存为换了目标但 documentId 未变」——旧 token 必须随之失效。 */
function liveEntryFor(sender, client) {
  const entry = liveEntryOwned(sender, client);
  if (!entry) return null;
  if (sessions.get(sender.id) !== entry.session) return null;      // 会话已换绑
  if (entry.session.documentId !== entry.documentId) return null;  // 文档已切换（open/reload/replace）
  if (!entry.session.filePath || documents.key(entry.session.filePath) !== entry.fileKey) return null; // 另存为换了路径
  let frame = null; try { frame = sender.mainFrame; } catch { frame = null; }
  if (!frame || frame !== entry.mainFrame) return null;            // 页面已重载/换代
  return entry;
}
/* join 的两个 await（canonical / 权威 join）之后逐一复验捕获快照；返回失效原因或 null。 */
function liveJoinStaleReason(c) {
  try {
    if (!c.sender || c.sender.isDestroyed()) return 'sender-closed';
    if (sessions.get(c.senderId) !== c.session) return 'session-rebound';
    if (c.session.documentId !== c.documentId) return 'document-switched';
    if (!c.session.filePath || documents.key(c.session.filePath) !== documents.key(c.filePath)) return 'path-changed';
    if (((c.session.baseline && c.session.baseline.sha256) || null) !== c.baselineSha) return 'baseline-changed';
    let frame = null; try { frame = c.sender.mainFrame; } catch { frame = null; }
    if (!frame || frame !== c.mainFrame) return 'frame-changed';
  } catch { return 'check-failed'; }
  return null;
}
/* owner 清理：关窗 / 主框架整页导航 / 退出时，把该窗口名下的 client 全部 leave
 * （房间最后一个 client 离开时房间随之回收，草稿不悬空）。 */
function liveLeaveOwned(filter, why) {
  for (const [client, entry] of [...liveOwners]) {
    if (!filter(entry)) continue;
    liveOwners.delete(client);
    if (liveDocumentsService) { try { liveDocumentsService.leave(client); } catch (e) { dbg('live:retire-leave-error', String((e && e.message) || e)); } }
    dbg('live:retired', { why, epoch: entry.epoch });
  }
}
function liveRoomActive(fileKey) {
  for (const entry of liveOwners.values()) if (entry.fileKey === fileKey) return true;
  return false;
}
/* 主进程亲历的「authority 已保存」标记：只有主进程自己经手的房间头 version===savedVersion 才记
 * （已验证 live save 的回执、peer exchange 的头、外改采用后的头）。renderer 的任何自称都不产
 * 生 cleanAt——它是 doc:dirty 干净校准的唯一权威证据源。 */
function liveNoteHead(entry, head) {
  if (!entry || !head || head.epoch !== entry.epoch) return;
  if (Number.isSafeInteger(head.version) && head.version === head.savedVersion) entry.cleanAt = { epoch: entry.epoch, version: head.version };
}
/* 任一房间写入成功后，把同一文件其它窗口会话的 savedText/baseline 对齐新盘态（§3.3 末条）：
 * 它们随后的普通保存 / 外改探测才不会把“同房他窗刚保存的内容”误判成外部改动。 */
async function liveAlignSiblingSessions(target, saverSession) {
  try {
    const canonical = await documents.canonical(target), key = documents.key(canonical);
    const siblings = [...sessions.values()].filter(S => S !== saverSession && S.filePath && documents.key(S.filePath) === key);
    if (!siblings.length) return;
    const snap = await documents.snapshot(canonical, { allowMissing: true });
    if (!snap) return;
    const decoded = require('./shell/text-codec').decodeDocument(snap.bytes, canonical);
    for (const S of siblings) {
      S.savedText = decoded.text; S.baseline = snap.baseline; S.diskMtime = snap.baseline.mtimeMs;
      S.bom = decoded.bom; S.eol = decoded.eol; S.encoding = decoded.encoding;
    }
    dbg('live:aligned-siblings', { key, count: siblings.length });
  } catch (e) { dbg('live:align-siblings-error', String((e && e.message) || e)); }
}
/* 本窗口对某文件的健康 live 租约（外改探测改走权威采用时用）。 */
function liveLeaseFor(sender, filePath) {
  if (!sender || typeof filePath !== 'string' || !filePath) return null;
  const key = documents.key(filePath);
  for (const [client, entry] of liveOwners) {
    if (entry.sender !== sender || entry.fileKey !== key) continue;
    if (liveEntryFor(sender, client)) return { client, entry };
  }
  return null;
}
/* CM Live 外改采用（transport overlay 契约）：盘变 ⇒ 经 provider 的 external 以「无操作 writer」
 * 走一次跨进程 CAS——房间干净时把盘差收编为 'disk' 远端增量（peers 经 exchange 回放）；
 * 盘与未保存协同草稿均已改变 ⇒ MP_FILE_CONFLICT（渲染侧按共享冲突 UI 呈现）；
 * 盘未变 ⇒ 零写入，只回房间头。文件缺失/读取不稳时不采用，如实回 missing/changed。 */
async function liveAdoptExternal(client, entry) {
  const svc = liveService();
  if (!svc) return null;
  const head = svc.exchange(client, { epoch: entry.epoch, version: entry.version });
  if (Number.isSafeInteger(head.version)) entry.version = head.version;
  liveNoteHead(entry, head);
  let snap = null;
  try { snap = await documents.snapshot(entry.file, { allowMissing: true }); } catch (err) { snap = null; }
  if (!snap) return { changed: true, missing: true, head };
  if (snap.baseline.sha256 === head.diskHash) return { changed: false, head };
  await svc.external(entry.file, async () => ({ ok: true, adopted: true }));
  const after = svc.exchange(client, { epoch: entry.epoch, version: entry.version });
  if (Number.isSafeInteger(after.version)) entry.version = after.version;
  liveNoteHead(entry, after);
  return { changed: true, head: after };
}
/* H2 边界（reload-overlap-h2-slot）：点击触发的 focus watcher 让「外改采用 + 远端应用」先后
 * 到达——主进程可能先收 transient markDirty(true)，clean 校准晚一个节拍。原生未保存确认之前
 * 用它核对该来源已入权威的 current head 是否 clean：
 *   租约有效 + 房间此刻 version===savedVersion 且与 entry/cleanAt 完全一致 + 校准后无新输入
 *   （entry.cleanRevision === S.revision）⇒ 有界等待（≤400ms、40ms 节拍）dirty 落定，落定即真干净；
 *   房间不干净 / 版本已前进 / revision 已前进 / 超时 ⇒ 返回 false，原生确认照旧——真实新输入
 *   绝不压制，重载权限与确认语义不变。 */
async function liveSettledClean(sender, S) {
  const lease = liveLeaseFor(sender, S.filePath);
  if (!lease) return false;
  const { entry } = lease;
  const svc = liveService();
  if (!svc) return false;
  const deadline = Date.now() + 400;
  for (;;) {
    let evidenceOk = false;
    try {
      const head = svc.exchange(lease.client, { epoch: entry.epoch, version: entry.version });
      if (Number.isSafeInteger(head.version)) entry.version = head.version;
      liveNoteHead(entry, head);
      evidenceOk = head.epoch === entry.epoch && head.version === head.savedVersion
        && !!entry.cleanAt && entry.cleanAt.version === entry.version
        && entry.cleanRevision === S.revision;
    } catch (err) { return false; }
    if (evidenceOk && !S.dirty) return true;
    if (!evidenceOk || Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}
handle('live:join', async (e, payload = {}) => {
  const svc = liveService();
  if (!svc) return { ...LIVE_UNAVAILABLE };
  try {
    if (!liveMainFrameOk(e)) return { ok: false, error: '协同通道只接受主框架调用', code: 'MP_LIVE_SESSION' };
    const S = sessionOf(e.sender);
    if (typeof payload.filePath !== 'string' || !payload.filePath || typeof payload.text !== 'string')
      return { ok: false, error: '缺少文件路径或正文，无法加入协同', code: 'MP_LIVE_JOIN' };
    if (payload.rawSha !== undefined && typeof payload.rawSha !== 'string')
      return { ok: false, error: '磁盘校验值形状无效', code: 'MP_LIVE_JOIN' };
    /* 归属校验（§3.1）：只能加入**本窗口会话已打开**的那份文档——renderer 不能自述任意路径，
       也就读不到本窗口没打开的文件的草稿。 */
    /* 先捕获快照再 await（sender/主框架/会话对象/documentId/路径/基线 hash）：canonical 与权威
       join 期间文档可能被换掉；join 完成后逐一复验，失效就立刻 leave 新 token——
       绝不把新 client 绑到已变化的文档上。 */
    const captured = { sender: e.sender, senderId: e.sender.id, session: S, documentId: S.documentId,
      filePath: S.filePath, baselineSha: (S.baseline && S.baseline.sha256) || null, mainFrame: e.sender.mainFrame };
    const file = await documents.canonical(payload.filePath), key = documents.key(file);
    if (!S.filePath || documents.key(S.filePath) !== key)
      return { ok: false, error: '只能加入当前窗口已打开文档的协同', code: 'MP_DOC_MISMATCH' };
    const joined = await svc.join(payload.filePath, payload.text, payload.rawSha);
    const stale = liveJoinStaleReason(captured);
    if (stale) {
      try { svc.leave(joined.client); } catch (err) { dbg('live:join:stale-leave-error', String((err && err.message) || err)); }
      dbg('live:join:stale', { reason: stale });
      return { ok: false, error: '加入协同期间文档已变化，已退出房间并保留当前稿，请重试', code: 'MP_DOC_MISMATCH' };
    }
    liveOwners.set(joined.client, { senderId: captured.senderId, sender: captured.sender, session: captured.session,
      documentId: captured.documentId, mainFrame: captured.mainFrame, file, fileKey: key, epoch: joined.epoch, version: joined.version });
    dbg('live:join', { client: String(joined.client).slice(0, 8), epoch: joined.epoch, version: joined.version });
    return { ok: true, ...joined };
  } catch (err) { dbg('live:join:error', { error: String((err && err.message) || err) }); return liveReply(err); }
});
handle('live:exchange', async (e, payload = {}) => {
  const svc = liveService();
  if (!svc) return { ...LIVE_UNAVAILABLE };
  try {
    if (!liveMainFrameOk(e)) return { ok: false, error: '协同通道只接受主框架调用', code: 'MP_LIVE_SESSION' };
    const entry = liveEntryFor(e.sender, payload.client);
    if (!entry) return { ok: false, error: '协同会话不属于当前窗口或已失效', code: 'MP_LIVE_SESSION' };
    const request = payload.request;
    if (!request || typeof request !== 'object' || request.epoch !== entry.epoch || !Number.isSafeInteger(request.version))
      return { ok: false, error: '协同请求的会话标识无效', code: 'MP_LIVE_SESSION' };
    const head = svc.exchange(payload.client, request);
    if (Number.isSafeInteger(head.version)) entry.version = head.version;
    liveNoteHead(entry, head);
    return { ok: true, ...head };
  } catch (err) { return liveReply(err); }
});
handle('live:leave', (e, client) => {
  const svc = liveService();
  if (!svc) return { ok: true, noop: true };
  try {
    if (!liveMainFrameOk(e)) return { ok: false, error: '协同通道只接受主框架调用', code: 'MP_LIVE_SESSION' };
    const entry = liveEntryOwned(e.sender, client);
    if (!entry) return { ok: false, error: '协同会话不属于当前窗口或已失效', code: 'MP_LIVE_SESSION' };
    liveOwners.delete(client);
    try { svc.leave(client); } catch (err) { dbg('live:leave-error', String((err && err.message) || err)); }
    return { ok: true };
  } catch (err) { return liveReply(err); }
});
handle('live:refresh', async (e, payload = {}) => {
  const svc = liveService();
  if (!svc) return { ...LIVE_UNAVAILABLE };
  try {
    if (!liveMainFrameOk(e)) return { ok: false, error: '协同通道只接受主框架调用', code: 'MP_LIVE_SESSION' };
    const entry = liveEntryFor(e.sender, payload.client);
    if (!entry) return { ok: false, error: '协同会话不属于当前窗口或已失效', code: 'MP_LIVE_SESSION' };
    if (payload.epoch !== entry.epoch) return { ok: false, error: '协同会话标识不匹配', code: 'MP_LIVE_SESSION' };
    if (typeof svc.refresh === 'function') {
      const out = await svc.refresh(payload.client, payload.epoch);
      if (out && Number.isSafeInteger(out.version)) entry.version = out.version;
      liveNoteHead(entry, out);
      return { ok: true, ...out };
    }
    /* authority 未提供 refresh 时的主进程回退：只读 exchange 拿房间头 + 真实盘字节 hash 对账。
     * 比 { ok:true, unsupported:true } 让宿主退回 mtime 探测更强；错误仍走 { ok:false, code }。 */
    const head = svc.exchange(payload.client, { epoch: entry.epoch, version: entry.version });
    if (Number.isSafeInteger(head.version)) entry.version = head.version;
    liveNoteHead(entry, head);
    let snap = null, unstable = false;
    try { snap = await documents.snapshot(entry.file, { allowMissing: true }); }
    catch (err) { unstable = true; }
    const changed = unstable || !snap || snap.baseline.sha256 !== head.diskHash;
    dbg('live:refresh', { changed, unstable });
    return { ok: true, changed, missing: !snap && !unstable, ...(snap ? { mtimeMs: snap.baseline.mtimeMs, size: snap.baseline.size } : {}), epoch: head.epoch, version: head.version, savedVersion: head.savedVersion, diskHash: head.diskHash };
  } catch (err) { return liveReply(err); }
});
const MP_STORE_UNAVAILABLE = 'MP_STORE_UNAVAILABLE';
function classifyStoreError(error) {
  const errcode = Number(error && error.errcode);
  if (!Number.isInteger(errcode)) return null;
  const storePrimary = errcode & 0xff;
  if (storePrimary !== 11 && storePrimary !== 26) return null;
  return { code: MP_STORE_UNAVAILABLE, storePrimary, errcode,
    errstr: String(error.errstr || error.message || '') };
}
handle('file:save', async (e, { filePath, text, ...metadata }) => {
  let writerEntered = false;
  try {
    if (metadata.automatic && state.settings.autosaveEnabled !== true) return { ok: false, code: 'MP_AUTOSAVE_DISABLED' };
    const S = sessionOf(e.sender);
    const owner=e.sender;
    const { live: liveMeta, ...rest } = metadata;
    const ownerCurrent=()=>!owner.isDestroyed()&&sessions.get(owner.id)===S;
    const targetKey = documents.key(await documents.canonical(filePath));
    const grantLane = rest.saveAsToken !== undefined && rest.saveAsToken !== null;
    /* 「保留我的修改」专用车道：一次性覆盖 grant（overwriteRevision）且目标就是本文档自己的
     * 文件时，才可能把本房间的未保存草稿写盘。前提还要有**本窗在该文件房间里的健康 live
     * 租约**——别窗/插件的草稿、或本窗从未加入的房间，一律仍走 external 的草稿保护拒绝。
     * shell/live-documents.js 在写盘前再核正文==房间权威正文，落后即失败，草稿不动。 */
    const overwriteGrant = grantLane && !!S.saveAsGrant && S.saveAsGrant.overwriteRevision !== undefined
      && !!S.filePath && documents.key(S.filePath) === targetKey;
    const keepLease = overwriteGrant ? liveLeaseFor(owner, S.filePath) : null;
    let r, liveLaneUsed = false;
    if (liveMeta !== undefined && liveMeta !== null && !grantLane) {
      /* 带 live 凭据的保存（§3.3）：凭据非法一律**拒绝**，绝不静默降级成普通保存——那会绕开
       * 协同房间误写他窗草稿；全部校验通过才走权威 CAS 保存（writer 内是真正的 store.save）。 */
      const svc = liveService();
      if (!liveMainFrameOk(e)) return { ok: false, error: '协同保存只接受主框架调用，修改已保留', code: 'MP_LIVE_SESSION' };
      if (!svc) return { ...LIVE_UNAVAILABLE };
      const shapeOk = typeof liveMeta === 'object' && typeof liveMeta.client === 'string' && !!liveMeta.client
        && typeof liveMeta.epoch === 'string' && !!liveMeta.epoch && Number.isSafeInteger(liveMeta.version);
      if (!shapeOk) return { ok: false, error: '协同保存凭据形状无效，修改已保留；请同步后重试', code: 'MP_LIVE_SESSION' };
      const entry = liveEntryFor(owner, liveMeta.client);
      if (!entry) return { ok: false, error: '协同会话不属于当前窗口或已失效，修改已保留；请同步后重试', code: 'MP_LIVE_SESSION' };
      if (liveMeta.epoch !== entry.epoch) return { ok: false, error: '协同保存的会话标识不匹配，修改已保留；请同步后重试', code: 'MP_LIVE_SESSION' };
      if (entry.fileKey !== targetKey) return { ok: false, error: '保存目标与协同房间不是同一文件；换路径保存请走另存为', code: 'MP_SAVE_TARGET' };
      const out = await svc.save(liveMeta.client, { epoch: liveMeta.epoch, version: liveMeta.version, text }, async ({ diskHash }) => {
        writerEntered = true;
        /* 写入前把会话 baseline 对齐权威担保的盘态（§3.3）：同房他窗刚保存的内容不误判外改。 */
        if (typeof diskHash === 'string' && S.baseline && S.baseline.sha256 !== diskHash) {
          try {
            const snap = await documents.snapshot(entry.file, { allowMissing: true });
            if (snap && snap.baseline.sha256 === diskHash) { S.baseline = snap.baseline; S.diskMtime = snap.baseline.mtimeMs; }
          } catch (err) { dbg('live:save-baseline-align-error', String((err && err.message) || err)); }
        }
        return writeDoc(filePath, text, S, { ...rest, ownerCurrent });
      });
      if (!out || out.ok === false) return out;                    // writer 回执原样透传（含失败，可读）
      if (Number.isSafeInteger(out.version)) entry.version = out.version;
      liveNoteHead(entry, out);
      r = { ...out, liveVersion: out.version };                    // 原 writer 回执 + live 头（liveVersion/savedVersion/diskHash/epoch）
      liveLaneUsed = true;
    } else {
      const svc = liveService();
      const writer = () => { writerEntered = true; return writeDoc(filePath, text, S, { ...rest, ownerCurrent }); };
      if (liveMeta && grantLane) dbg('live:save-as-grant-lane', { note: '源房间租约不是目标凭据；目标由一次性 grant + 跨进程 external CAS 把关' });
      /* 无本房凭据（含另存为：源房间 token 不当作目标凭据）⇒ 一律经共享 external/跨进程写锁：
       * 目标房间有未保存协同草稿（**含仅插件进程持有的房间**）⇒ 拒写 MP_FILE_CONFLICT、两边保留
       * （grant 未消费，源脏稿与目标草稿都原样）；干净/无房 ⇒ 原样写盘并 adopt 磁盘。
       * 唯一例外是本窗对**本文件**房间的显式保留：传 keepMineText 让权威确认正文一致后把自己
       * 的草稿落盘并清房；正文落后/成员失效仍是明确失败，不会静默降级为裸写。 */
      const keepMine = keepLease ? { client: keepLease.client, keepMineText: text } : null;
      r = svc ? await svc.external(filePath, writer, keepMine || {}) : await writer();
      if (keepMine && r && r.ok !== false && Number.isSafeInteger(r.liveVersion)) {
        keepLease.entry.version = r.liveVersion;
        liveNoteHead(keepLease.entry, r);
      }
      if (r && r.ok !== false && grantLane) {
        /* 另存成功落到新目标：本窗口绑在**其它**文件的 live 租约就地退役（旧房间 client leave、
           按最后离场回收；新目标的绑定由渲染侧重绑 join 完成——不保留原页 token）。 */
        liveLeaveOwned(entry => entry.sender === owner && entry.fileKey !== targetKey, 'save-as-moved');
      }
    }
    if (r.current) syncPathUi(S, windowOf(e));
    if (r.ok !== false && (liveLaneUsed || liveRoomActive(targetKey))) void liveAlignSiblingSessions(filePath, S);
    dbg('file:save', { filePath, bytes: r.bytes, live: liveLaneUsed });
    return r;
  }
  catch (e) {
    dbg('file:save:error', { filePath, error: e.message });
    const store = classifyStoreError(e);
    if (store) {
      const prewrite = !writerEntered;
      dbg('file:save:store-unavailable', { filePath, storePrimary: store.storePrimary, errcode: store.errcode,
        errstr: store.errstr, writerEntered, prewrite });
      return { ok: false, error: e.message, code: store.code, storePrimary: store.storePrimary,
        errcode: store.errcode, errstr: store.errstr, sqliteCode: e.code, writeStarted: !prewrite };
    }
    return { ok: false, error: e.message, code: e.code };
  }
});
handle('file:stat', async (_e, p) => { try { const st = await fsp.stat(p); return { ok: true, mtimeMs: st.mtimeMs, size: st.size }; } catch (e) { return { ok: false, error: e.message }; } });
handle('file:exists', async (_e, p) => { try { await fsp.access(p); return true; } catch { return false; } });
// 读本地文件为 base64：导出公式排版要把 KaTeX 字体内联进导出件，而 Chromium 禁 fetch(file://)
// ⇒ 本地资源一律走宿主 fs 通道（asar 感知），与「导出为文件夹」复制图片是同一条设计。
/* ── 图片策略（3.1.0）：选文件 / 读字节 / 落 assets / 从浏览器抓图 ────────────────
 * 接口与 dsh-markpilot（引擎侧）书面敲定，名字与形状不另起一套：
 *   image:pick          选图（单/多选）⇒ 绝对路径列表
 *   file:readBase64     既有通道，**补 mime**（bytes 本来就有）
 *   image:saveToAssets  srcPath 或 base64 二选一 ⇒ 落 <文档目录>\assets\ ⇒ 相对路径
 *   image:base64ToFile  纯 base64（"抽出到 assets"用）⇒ 临时文件 ⇒ 绝对路径
 *   image:download      从浏览器打开：**主进程代取**（渲染进程零网络，connect-src 保持 'none'）
 * 上限的用意：图片是二进制大件，绝不能让"整份塞进渲染进程内存"变成默认路径。
 * 失败一律**返回可读原因 + code**，不抛异常、不弹模态框、不静默。 */
const IMG_MAX_BYTES = 32 * 1024 * 1024;          // 单张硬上限 32 MiB
const IMG_EXT_MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  bmp: 'image/bmp', svg: 'image/svg+xml', ico: 'image/x-icon', avif: 'image/avif', tif: 'image/tiff', tiff: 'image/tiff',
};
const imgMimeOf = (p) => IMG_EXT_MIME[String(path.extname(String(p || '')).slice(1).toLowerCase())] || 'application/octet-stream';
/** 把 fs 错误翻成人话（带 code，便于上游判类型）。 */
function imgFsError(e, p) {
  const code = (e && e.code) || null;
  const map = {
    ENOENT: '文件不存在', EACCES: '没有读取权限', EPERM: '系统拒绝了这次操作', EISDIR: '这是一个目录，不是图片',
    ENOSPC: '磁盘空间不足', EBUSY: '文件被其它程序占用', EEXIST: '目标文件已存在',
  };
  return { ok: false, error: `${map[code] || '读取失败'}：${p}${code ? `（${code}）` : ''}`, code };
}
/** 文件名净化：只留 basename，砍掉任何路径成分与危险字符（引擎给的名字不可信）。 */
function imgSafeName(name, fallback = 'image.png') {
  const base = path.basename(String(name || '')).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  return base && base !== '.' && base !== '..' ? base.slice(0, 120) : fallback;
}
const imgSha1 = (buf) => crypto.createHash('sha1').update(buf).digest('hex');
/** 原子写：临时文件 + rename（assets 里的图不该出现半截文件）。 */
async function imgAtomicWrite(target, buf) {
  const tmp = `${target}.mp-tmp-${process.pid}-${crypto.randomUUID()}`;
  try { await fsp.writeFile(tmp, buf, { flag: 'wx' }); await fsp.rename(tmp, target); }
  finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
}
/** Stage all bytes first; exclusive copy never replaces an existing asset. */
async function imgExclusiveWrite(target, buf) {
  const tmp = `${target}.mp-tmp-${process.pid}-${crypto.randomUUID()}`;
  try {
    await fsp.writeFile(tmp, buf, { flag: 'wx' });
    await fsp.copyFile(tmp, target, fs.constants.COPYFILE_EXCL);
  } finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
}
/** 先 stat 再读：超过上限**根本不读进内存**（这是"大文件别塞内存"的落点）。 */
async function imgReadCapped(p) {
  const st = await fsp.stat(p).catch((e) => { throw Object.assign(e, { __img: imgFsError(e, p) }); });
  if (!st.isFile()) return { ok: false, error: `这是一个目录，不是图片：${p}`, code: 'EISDIR' };
  if (st.size > IMG_MAX_BYTES) {
    return { ok: false, error: `图片过大：${p} 有 ${(st.size / 1048576).toFixed(1)} MB，超过单张 ${IMG_MAX_BYTES / 1048576} MB 上限`, code: 'E_TOO_LARGE', bytes: st.size };
  }
  const buf = await require('./shell/capped-read').readCappedFile(p,IMG_MAX_BYTES);
  return { ok: true, buf, bytes: buf.length, mime: imgMimeOf(p) };
}
/** 落盘到 <文档目录>/assets/ 并回相对路径（重名去重规则由引擎定、这里执行）：
 *  同名 + 字节相同 ⇒ 复用已有文件；同名 + 字节不同 ⇒ a-1.png、a-2.png… */
async function imgSaveToAssets({ docPath, srcPath, base64, dataUri, mime, fileName } = {}) {
  if (!docPath || typeof docPath !== 'string') return { ok: false, error: '缺少 docPath（不知道文档在哪，无法决定 assets 落点）' };
  const docDir = path.dirname(path.resolve(docPath));
  const assetsDir = path.join(docDir, 'assets');
  let buf = null, from = null;
  if (srcPath && typeof srcPath === 'string') {
    const r = await imgReadCapped(srcPath).catch((e) => (e && e.__img) || { ok: false, error: String((e && e.message) || e) });
    if (!r.ok) return r;
    buf = r.buf; from = srcPath;
  } else if(typeof dataUri==='string') {
    try {
      ({buf,mime}=require('./shell/data-image-bytes').decodeAssetImage(dataUri));
      from='(data URI)';
    }catch(error){return {ok:false,error:error.message,code:error.code||'E_DATA_IMAGE'};}
  } else if (typeof base64 === 'string' && base64) {
    if(base64.length>Math.ceil(IMG_MAX_BYTES/3)*4)return {ok:false,error:'图片编码超过单张32 MB上限',code:'E_TOO_LARGE'};
    buf = Buffer.from(base64, 'base64');
    if (!buf.length) return { ok: false, error: 'base64 解出来是空的（传入内容可能被截断）' };
    if (buf.length > IMG_MAX_BYTES) return { ok: false, error: `图片过大：${(buf.length / 1048576).toFixed(1)} MB，超过单张 ${IMG_MAX_BYTES / 1048576} MB 上限`, code: 'E_TOO_LARGE' };
    from = '(base64)';
  } else {
    return { ok: false, error: 'srcPath 与 base64 必须给一个' };
  }
  const fallbackExt = (Object.keys(IMG_EXT_MIME).find((k) => IMG_EXT_MIME[k] === mime) || 'png');
  const wantName = imgSafeName(fileName || (srcPath ? path.basename(srcPath) : `image-${Date.now()}.${fallbackExt}`), `image-${Date.now()}.${fallbackExt}`);
  const ext = path.extname(wantName);
  const stem = ext ? wantName.slice(0, -ext.length) : wantName;
  try {
    await fsp.mkdir(assetsDir, { recursive: true });
    const sha = imgSha1(buf);
    let candidate = wantName, renamed = false, reused = false;
    for (let i = 0; ; i++) {
      const target = path.join(assetsDir, candidate);
      let existing = null;
      try { existing = await fsp.readFile(target); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      if (existing === null) {
        try { await imgExclusiveWrite(target, buf); }
        catch (e) { if (e.code === 'EEXIST') { i--; continue; } throw e; }
        dbg('img:saveToAssets', { from, target, bytes: buf.length, renamed });
        return { ok: true, relPath: `assets/${encodeURIComponent(candidate).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`, absPath: target, renamed, reused: false, bytes: buf.length, mime: mime || imgMimeOf(candidate) };
      }
      if (imgSha1(existing) === sha && existing.equals(buf)) { dbg('img:saveToAssets:reuse', { from, target }); return { ok: true, relPath: `assets/${encodeURIComponent(candidate).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`, absPath: target, renamed, reused: true, bytes: buf.length, mime: mime || imgMimeOf(candidate) }; }
      if (i > 99) return { ok: false, error: `同名文件太多（试到 ${candidate}），请换个文件名` };
      candidate = `${stem}-${i + 1}${ext}`;
      renamed = true;
    }
  } catch (e) {
    const f = imgFsError(e, assetsDir);
    dbg('img:saveToAssets:error', { assetsDir, error: f.error });
    return f;
  }
}
/** 从浏览器抓图：**主进程代取**（渲染进程零网络）。同一 URL 命中本地缓存，不重复下载。 */
async function imgDownload({ url, fileNameHint } = {}) {
  let u = null;
  try { u = new URL(String(url || '')); } catch { return { ok: false, error: `不是合法的图片地址：${String(url || '').slice(0, 120)}` }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: `只支持 http/https 图片地址，收到的是 ${u.protocol}` };
  const ext = (path.extname(u.pathname).slice(1).toLowerCase() || 'png').replace(/[^a-z0-9]/g, '') || 'png';
  const slug = imgSafeName(decodeURIComponent(path.basename(u.pathname) || 'image'), `image.${ext}`).replace(/\.[^.]*$/, '') || 'image';
  const cacheDir = path.join(app.getPath('userData'), 'image-cache');
  const target = path.join(cacheDir, `${crypto.createHash('sha1').update(u.href).digest('hex').slice(0, 12)}-${slug.slice(0, 60)}.${ext}`);
  if (fs.existsSync(target)) {
    const st = fs.statSync(target);
    if (!st.isFile()) return { ok: false, error: '图片缓存不是文件', code: 'EISDIR' };
    if (st.size > IMG_MAX_BYTES) return { ok: false, error: '图片缓存超过单张32 MB上限', code: 'E_TOO_LARGE', bytes: st.size };
    return { ok: true, absPath: target, cachePath: target, mime: imgMimeOf(target), bytes: st.size, fromCache: true, url: u.href };
  }
  try { await fsp.mkdir(cacheDir, { recursive: true }); } catch (e) { return imgFsError(e, cacheDir); }
  let res = null, buf = null;
  const controller=new AbortController(),deadline=setTimeout(()=>controller.abort(),30000);
  try {
    res = await net.fetch(u.href, { redirect: 'follow', signal:controller.signal });
    if (!res.ok) return { ok: false, error: `下载失败：HTTP ${res.status} ${res.statusText}（${u.href}）`, code: `HTTP_${res.status}` };
    buf = await require('./shell/capped-read').readCappedResponse(res,IMG_MAX_BYTES);
  } catch (e) {
    return { ok: false, error: `下载失败：${(e && e.message) || e}（${u.href}）`, code: (e && e.code) || 'E_NET' };
  } finally {clearTimeout(deadline);controller.abort();}
  if (buf.length > IMG_MAX_BYTES) return { ok: false, error: `图片过大：${(buf.length / 1048576).toFixed(1)} MB，超过单张 ${IMG_MAX_BYTES / 1048576} MB 上限`, code: 'E_TOO_LARGE' };
  if (!buf.length) return { ok: false, error: `下载回来的内容是空的（${u.href}）` };
  try { await imgAtomicWrite(target, buf); } catch (e) { return imgFsError(e, target); }
  const declared = (res && res.headers.get('content-type') || '').split(';')[0].trim();
  dbg('img:download', { url: u.href, target, bytes: buf.length, fromCache: false });
  return { ok: true, absPath: target, cachePath: target, mime: (declared.startsWith('image/') ? declared : imgMimeOf(target)), bytes: buf.length, fromCache: false, url: u.href };
}
handle('file:readBase64', async (_e, p, options = {}) => {
  try {
    if (typeof p !== 'string' || !p) return { ok: false, error: 'bad-path' };
    const st = await fsp.stat(p);                                  // 先 stat：超限就不读进内存
    if (!st.isFile()) return { ok: false, error: `不是文件：${p}`, code: 'EISDIR' };
    const limit = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0 ? Math.min(IMG_MAX_BYTES, options.maxBytes) : IMG_MAX_BYTES;
    if (st.size > limit) return { ok: false, error: `文件过大：${(st.size / 1048576).toFixed(1)} MB > ${(limit / 1048576).toFixed(1)} MB`, code: 'E_TOO_LARGE', bytes: st.size };
    const buf = await require('./shell/capped-read').readCappedFile(p,limit);
    return { ok: true, base64: buf.toString('base64'), bytes: buf.length, mime: imgMimeOf(p), path: path.resolve(p) };
  } catch (e) { const f = imgFsError(e, p); return { ok: false, error: f.error, code: f.code }; }
});
/* 选图：原生多选文件框 ⇒ 绝对路径列表（顺序＝选择顺序）。
 * MP_TEST_PICK_IMAGES（`;` 分隔）在自动化里替掉原生框 —— **只影响"路径从哪来"**，
 * 后面的读字节/落盘/插入全走真链路；设了这个变量却没给值时**直接报错**，
 * 免得"以为在测预置，实际弹出原生框把整轮挂死"（这条坑本轮踩过一次）。 */
handle('image:pick', async (_e, opts = {}) => {
  const preset = process.env.MP_TEST_PICK_IMAGES;
  if (preset !== undefined) {
    const files = String(preset).split(';').map((s) => s.trim()).filter(Boolean).map((s) => path.resolve(s));
    if (!files.length) return { ok: false, error: 'MP_TEST_PICK_IMAGES 设了但没给路径（自动化里会直接失败，而不是弹原生框）' };
    dbg('image:pick:preset', files);
    return { ok: true, files, preset: true };
  }
  const r = await dialog.showOpenDialog(win, {
    title: String(opts.title || '插入图片'),
    buttonLabel: '插入',
    properties: opts.multiple === false ? ['openFile'] : ['openFile', 'multiSelections'],
    filters: [
      { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'] },
      { name: '全部文件', extensions: ['*'] },
    ],
  });
  if (r.canceled || !r.filePaths.length) { dbg('image:pick:canceled'); return { ok: false, canceled: true }; }
  dbg('image:pick', r.filePaths);
  return { ok: true, files: r.filePaths };
});
// Name allocation and write receipts are serial across all editor windows.
let imageAssetsQueue = Promise.resolve();
handle('image:saveToAssets', (event, opts = {}) => {
  const result = imageAssetsQueue.then(async () => {
    const delay = process.env.MP_TEST_HOOKS === '1' ? Math.min(5000, Math.max(0, Number(process.env.MP_TEST_IMAGE_DELAY_MS) || 0)) : 0;
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    if (Object.hasOwn(opts, 'expectedDocumentId')) {
      const session = sessionOf(event.sender);
      if (event.sender.isDestroyed() || session.documentId !== opts.expectedDocumentId || session.filePath !== opts.docPath)
        return { ok:false, code:'MP_IMAGE_DOCUMENT_CHANGED', error:'文档已变化，图片操作已取消' };
    }
    return imgSaveToAssets(opts);
  });
  imageAssetsQueue = result.catch(() => {});
  return result;
});
handle('image:backupEmbedded', (event, opts = {}) => {
  const session = sessionOf(event.sender), documentId = session.documentId, filePath = session.filePath;
  const current = () => !event.sender.isDestroyed() && session.documentId === documentId && session.filePath === filePath;
  if (!filePath || opts.documentId !== documentId || opts.filePath !== filePath ||
      !Array.isArray(opts.sources) || !opts.sources.length || opts.sources.length > 4096 || opts.sources.some(src => typeof src !== 'string' || !/^data:image\//i.test(src)))
    return { ok: false, error: '文档已变化或图片数据无效，请重新操作。' };
  let plans;
  try { plans = require('./shell/data-images.cjs').planDataImages(opts.sources); }
  catch (error) { return { ok: false, error: error.message }; }
  const result = imageAssetsQueue.then(async () => {
    const files = [];
    try {
      for (const plan of plans.values()) {
        if (!current()) throw new Error('文档已变化，原操作已取消。');
        const bytes = Buffer.concat([...exporter.dataImageChunks(plan)]);
        if (bytes.length !== plan.bytes) throw new Error('图片解码校验失败。');
        const digest = crypto.createHash('sha256').update(bytes).digest('hex');
        const receipt = await imgSaveToAssets({ docPath: filePath, base64: bytes.toString('base64'),
          mime: plan.src.slice(5, plan.src.indexOf(',')).split(';')[0].toLowerCase(), fileName: 'embedded-image-' + digest.slice(0, 16) + plan.ext });
        if (!receipt.ok) throw new Error(receipt.error || '图片写入失败。');
        files.push({ path: receipt.absPath, relativePath: receipt.relPath, reused: receipt.reused, sha256: digest, bytes: bytes.length });
        if (!current()) throw new Error('文档已变化，原操作已取消。');
        if (!(await fsp.readFile(receipt.absPath)).equals(bytes)) throw new Error('备份文件校验失败。');
        if (!current()) throw new Error('文档已变化，原操作已取消。');
      }
      return { ok: true, documentId, filePath, files };
    } catch (error) { return { ok: false, error: error.message, files }; }
  });
  imageAssetsQueue = result.catch(() => {});
  return result;
});
handle('image:base64ToFile', async (_e, { base64, mime, fileName } = {}) => {
  if (typeof base64 !== 'string' || !base64) return { ok: false, error: 'base64 为空' };
  const buf = Buffer.from(base64, 'base64');
  if (!buf.length) return { ok: false, error: 'base64 解出来是空的（传入内容可能被截断）' };
  if (buf.length > IMG_MAX_BYTES) return { ok: false, error: `图片过大：${(buf.length / 1048576).toFixed(1)} MB > ${IMG_MAX_BYTES / 1048576} MB`, code: 'E_TOO_LARGE' };
  const ext = (Object.keys(IMG_EXT_MIME).find((k) => IMG_EXT_MIME[k] === mime) || 'png');
  const dir = path.join(app.getPath('userData'), 'image-cache');
  const target = path.join(dir, `${imgSafeName(fileName || `pasted-${Date.now()}.${ext}`)}`);
  try { await fsp.mkdir(dir, { recursive: true }); await imgAtomicWrite(target, buf); }
  catch (e) { return imgFsError(e, target); }
  return { ok: true, absPath: target, tempPath: target, bytes: buf.length, mime: mime || imgMimeOf(target) };
});
handle('image:download', (_e, opts = {}) => imgDownload(opts));

/* ── 微信公众号草稿（3.7.1）──────────────────────────────────────────────────
 * 目标：把当前文档发到公众号**草稿箱**，由用户自己到后台确认并发布。
 * 硬边界（逐条都在 `shell/wechat-draft-service.js` 与单测里）：
 *  · 只调 draft/add，**没有任何发布/群发/删除入口**（接口表见 shell/wechat-api.js）；
 *  · appid 明文 + secret 经系统密钥库加密后才落盘（safeStorage 不可用就拒绝保存）；
 *    渲染进程只拿到配置状态，永远拿不到 secret；诊断日志经 sanitize 丢弃 secret/token；
 *  · 渲染进程零网络（CSP `connect-src 'none'`），请求全部由主进程发出；
 *  · **本工具不是 URL 下载器**：读图只接受本地路径/data:，http(s) 一律拒绝（见 wxReadImage），
 *    正文里残留外链图在服务层 preflight 被拦下；
 *  · 结果不明确（超时/网络中断/回包无法解析）⇒ 留 pending、不自动重试，直到用户核对草稿箱后确认。
 * 隔离测试：`MP_TEST_HOOKS=1` 且 `MP_WX_BASE_URL` 指向 loopback 时才改打本机假传输
 * （resolveBaseUrl 里的唯一例外）；正式启动永远官方域名。 */
const wechatCredentials = require('./shell/wechat-credentials').createWechatCredentials({
  dir: path.join(app.getPath('userData'), 'wechat'),
  safeStorage: {
    isEncryptionAvailable: () => { try { return safeStorage.isEncryptionAvailable(); } catch { return false; } },
    encryptString: (s) => safeStorage.encryptString(s),
    decryptString: (b) => safeStorage.decryptString(b),
  },
});

/* 【选区 AI 润色·3.7.2】宿主服务：只把**选区**发出去，返回值里带稳定 code 供渲染侧分支。
   无顶层副作用（纯函数集合），放在这里与其它 shell 模块同区。 */
const aiRewrite = require('./shell/ai-rewrite');
const wechatNet = require('./shell/wechat-transport').resolveBaseUrl({ env: process.env });
const wechatDrafts = require('./shell/wechat-draft-service').createWechatDraftService({
  credentials: wechatCredentials,
  transport: require('./shell/wechat-transport').createNetTransport({ net, base: wechatNet.base }),
  readImage: (src, opts) => wxReadImage(src, opts),
  inspectImage: async ({ bytes }) => wxInspectImage(bytes),
  dir: path.join(app.getPath('userData'), 'wechat'),
  baseUrl: wechatNet.base,
  log: (event, detail) => dbg('wx:' + event, detail || {}),
});
if (wechatNet.mock) dbg('wx:mock-transport', { base: wechatNet.base });
/* 【公众号草稿·3.7.1】wx:* 的**身份门槛**（每个通道都过一遍，不靠 handle() 本身）。

 * handle() 只负责"注册一次"，**不做任何身份判断**（实测确认：它内部就是 ipcMain.handle）。
 * 而 wx:* 是本应用里少见的"会碰凭据、会发网络、会在远端留下东西"的通道 ⇒ 必须显式判定：
 *   ① 发起 webContents 必须是**本进程创建的编辑窗口**（sessions 里有绑定会话的窗口，且窗口
 *      自己的 webContents 就是发送者、窗口没销毁、不是隐藏打印窗口）；
 *   ② 请求必须来自该 webContents 的**当前主框架**（子框架/已导航的旧页面一律拒绝）；
 *   ③ 页面必须是本应用的编辑页（file:// 下的 renderer/index.html），不接受任何外部/内嵌页面；
 *   ④ 窗口内只能有一个发起者：同一窗口同一时刻只允许一条 wx:* 在跑（见 wxOwnerGate）。
 * 判定全在主进程用一个只读描述符 wxTrust(e) 完成，返回值里带 owner 描述（id + docDir + alive），
 * 后续读图/封面/建稿都用它，而不是任何"最近一个文档目录"之类的全局状态。 */
const WX_EDITOR_PAGE = path.join(__dirname, 'renderer', 'index.html');
function wxFrameDesc(e) {
  try {
    const frame = e && e.senderFrame;
    if (!frame || !e.sender || frame !== e.sender.mainFrame) return null;
    const url = new URL(frame.url);
    if (url.protocol !== 'file:') return null;
    const here = fileURLToPath(url);
    return path.resolve(here) === path.resolve(WX_EDITOR_PAGE) ? { url: url.href } : null;
  } catch { return null; }
}
/** 受信窗口判定：返回 { ok, sender, win, session, frameUrl } 或 { ok:false, code, error }。
 *  拒绝原因分两类：MP_WX_WINDOW（窗口层：已关闭/不可见/不是本应用的编辑窗口/没有会话绑定）、
 *  MP_WX_FRAME（页面层：不是当前主框架，或页面不是编辑器页）。 */
function wxTrust(e) {
  const sender = e && e.sender ? e.sender : null;
  if (!sender) return { ok: false, code: 'MP_WX_WINDOW', error: '请求没有来源窗口' };
  let destroyed = false;
  try { destroyed = sender.isDestroyed(); } catch { destroyed = true; }
  if (destroyed) return { ok: false, code: 'MP_WX_WINDOW', error: '发起窗口已经关闭' };
  const W = BrowserWindow.fromWebContents(sender);
  if (!W || W.isDestroyed() || W.webContents !== sender) return { ok: false, code: 'MP_WX_WINDOW', error: '发起者不是本应用的编辑窗口' };
  /* 只允许"应用自己的页面"：内容被换成别的页面（哪怕同 file: 协议）也拒绝。 */
  if (W.isVisible && !W.isVisible()) return { ok: false, code: 'MP_WX_WINDOW', error: '发起窗口当前不可见' };
  /* 打印/PDF 的隐藏窗口没有会话绑定：sessions 里查不到 ⇒ 一律拒绝（它们也不该发 wx:*）。 */
  const session = sessions.get(sender.id);
  if (!session) return { ok: false, code: 'MP_WX_WINDOW', error: '发起窗口没有绑定的文档会话' };
  const frame = wxFrameDesc(e);
  if (!frame) return { ok: false, code: 'MP_WX_FRAME', error: '只接受编辑器主框架发起的请求' };
  return { ok: true, sender, win: W, session, frameUrl: frame.url };
}
/** 受信身份描述符：交给服务层做封面隔离与相对路径解析（**绑窗口**，不是全局目录）。 */
function wxOwnerOf(trust) {
  const sender = trust.sender, session = trust.session;
  return {
    id: String(sender.id),
    docDir: () => (session.filePath ? path.dirname(path.resolve(session.filePath)) : null),
    alive: () => {
      try {
        if (sender.isDestroyed()) return false;
        if (!sender.mainFrame || sender.mainFrame !== trust.frame) return false;
        return sessions.get(sender.id) === session && session.documentId === trust.documentId;
      } catch { return false; }
    },
  };
}
/** 每个 wx:* 处理器的统一外壳：先过身份门槛，再统一 try/catch 成 {ok:false,code,error}。 */
function wxHandle(channel, handler) {
  handle(channel, async (e, ...args) => {
    const trust = wxTrust(e);
    if (!trust.ok) { dbg('wx:denied', { channel, code: trust.code }); return { ok: false, code: trust.code, error: trust.error }; }
    trust.frame = e.senderFrame;
    trust.documentId = trust.session.documentId;
    try { return await handler(trust, ...args); }
    catch (error) {
      dbg('wx:error', { channel, error: String((error && error.message) || error) });
      return { ok: false, code: 'MP_WX_INTERNAL', error: String((error && error.message) || error) };
    }
  });
}

/* ───────────────── 选区 AI 润色·3.7.2：可信端点配置 ─────────────────
 *
 * 为什么需要这一层：内置服务（deepseek/openai/anthropic）用**各自 origin 的密钥**，
 * 密钥只从该服务自己的环境变量取；而自建/本地网关没有内置凭据，必须由**可信配置文件**
 * 显式给出端点、模型与（可空的）密钥。渲染侧与普通 settings.json **都不能**提供这些值
 * （否则改个 baseURL 就能把全机密钥发到任意主机）。
 *
 * 可信配置文件位置（`userData` 目录，普通 settings.json **之外**）：
 *     <userData>/ai-rewrite.json
 * 结构（UTF-8 JSON）：
 *     { "baseURL": "http://127.0.0.1:18080",   // 远程必须 https；http 只允许回环
 *       "model":   "local-fixture",            // 必填
 *       "apiKey":  "" }                        // 可空：本地推理通常不要密钥
 * userData 的实际路径可由「设置 → 关于」或主进程日志确认（Electron 默认在
 * `%APPDATA%/MarkPilot`，便携版在解压目录旁的 userData）。
 *
 * 优先级：环境变量（供隔离验收临时指向本机假 provider）> 可信配置文件 > 不配置。
 * 环境变量：MP_AI_CUSTOM_BASE_URL / MP_AI_CUSTOM_MODEL / MP_AI_CUSTOM_API_KEY
 *          MP_AI_PROVIDER（可选，仅用于把默认 provider 切成 custom）
 */
const AI_CONFIG_FILE = path.join(app.getPath('userData'), 'ai-rewrite.json');
let aiConfigCache = { at: 0, value: null, error: null };
function readTrustedAiConfig() {
  const now = Date.now();
  /* 5 秒缓存：面板可能连点，但改完配置文件不必重启应用。 */
  if (now - aiConfigCache.at < 5000) return aiConfigCache;
  let value = null, error = null;
  try {
    const raw = fs.readFileSync(AI_CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    const baseURL = String(parsed && parsed.baseURL || '').trim();
    const model = String(parsed && parsed.model || '').trim();
    const apiKey = String(parsed && parsed.apiKey || '').trim();
    if (baseURL && model) value = { baseURL, model, apiKey, source: 'file' };
    else error = { code: 'MP_AI_CONFIG_INCOMPLETE', message: 'ai-rewrite.json 需要 baseURL 与 model' };
  } catch (e) {
    if (e && e.code !== 'ENOENT') error = { code: 'MP_AI_CONFIG_READ', message: '读取 ai-rewrite.json 失败：' + String(e.message || e) };
  }
  aiConfigCache = { at: now, value, error };
  return aiConfigCache;
}
/** 可信自定义端点：环境变量优先（隔离验收用），其次可信配置文件。 */
function trustedCustomEndpoint() {
  const envBase = String(process.env.MP_AI_CUSTOM_BASE_URL || '').trim();
  const envModel = String(process.env.MP_AI_CUSTOM_MODEL || '').trim();
  if (envBase && envModel) {
    return { ok: true, endpoint: { baseURL: envBase, model: envModel, apiKey: String(process.env.MP_AI_CUSTOM_API_KEY || '').trim(), source: 'env' } };
  }
  const fromFile = readTrustedAiConfig();
  if (fromFile.value) return { ok: true, endpoint: fromFile.value };
  if (fromFile.error) return { ok: false, error: fromFile.error };
  return { ok: true, endpoint: null };
}
/** AI 通道的身份门槛：**直接复用 wx 那四条判据**（同一个编辑窗口/主框架/编辑页/会话绑定），
 *  只把拒绝码换成 MP_AI_* 前缀，便于用户与日志区分"是 AI 通道拒的"。 */
function aiTrust(e) {
  const trust = wxTrust(e);
  if (trust.ok !== true) {
    return {
      ok: false,
      code: String(trust.code || 'MP_AI_WINDOW').replace(/^MP_WX_/, 'MP_AI_'),
      error: String(trust.error || '发起者不是受信的编辑窗口'),
    };
  }
  return { ok: true, owner: { id: String(trust.sender.id), session: trust.session, win: trust.win } };
}
const aiRewriteService = aiRewrite.registerAiRewrite({
  ipcMain,
  authorize: aiTrust,
  /* 每次调用现读：用户在设置里换 provider / 改超时，下一次润色立即生效，不必重启。 */
  readSettings: () => {
    const custom = trustedCustomEndpoint();
    /* provider 解析顺序（**每一档都是用户可操作、可预期的**）：
       ① 环境变量 MP_AI_PROVIDER（隔离验收/高级用户）
       ② 设置里的 aiRewriteProvider（应用内可写，非秘密）
       ③ 若已配置可信自定义端点 ⇒ custom（配了端点却用不到是最大的困惑源）
       ④ 否则 deepseek（内置服务，密钥取 DEEPSEEK_API_KEY） */
    const envProvider = String(process.env.MP_AI_PROVIDER || '').trim().toLowerCase();
    const settingProvider = String(state.settings.aiRewriteProvider || '').trim().toLowerCase();
    const provider = envProvider || settingProvider || (custom.endpoint ? 'custom' : 'deepseek');
    return { ...state.settings, aiRewriteProvider: provider };
  },
  /* 函数形态：每次调用现读可信端点文件，改完不必重启；结构非法会在调用时如实回报。 */
  customEndpoint: () => trustedCustomEndpoint(),
  env: process.env,
  fetchImpl: (url, init) => net.fetch(url, init),
  log: { warn: (...args) => dbg('ai:rewrite', ...args) },
});
/* 窗口销毁 ⇒ 收掉该窗口名下所有在途请求：否则"关窗后请求还在跑"会白烧额度并留下未决 promise。 */
app.on('web-contents-created', (_e, wc) => {
  try { wc.once('destroyed', () => { try { aiRewriteService.sweepOwner(String(wc.id)); } catch { /* 已收 */ } }); } catch { /* 忽略 */ }
});

/** 读一张**本地**图片（data: 或本地路径）。http(s) 一律拒绝：不把远程 URL 变成宿主下载器。
 *  相对地址按**发起窗口自己的文档目录**解析（owner.docDir()），不用任何全局"最近目录"。 */
async function wxReadImage(src, { owner, base64 = false } = {}) {
  const value = String(src == null ? '' : src);
  if (!value) return { ok: false, error: '图片地址为空' };
  if (/^(?:https?:)?\/\//i.test(value)) return { ok: false, code: 'MP_WX_IMAGE_REMOTE', error: '不接受远程图片地址（本工具不会替你下载外链图）' };
  let buf = null, mime = null, name = null;
  if (/^data:/i.test(value)) {
    try {
      const r = require('./shell/data-image-bytes').decodeAssetImage(value);
      buf = r.buf; mime = r.mime;
      name = 'inline.' + ((Object.keys(IMG_EXT_MIME).find((k) => IMG_EXT_MIME[k] === mime)) || 'png');
    } catch (error) { return { ok: false, code: error.code || 'E_DATA_IMAGE', error: error.message }; }
  } else {
    let file = null;
    if (/^file:/i.test(value)) { try { file = fileURLToPath(value); } catch { file = null; } }
    else if (/^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value)) file = value;
    else {
      const dir = owner && typeof owner.docDir === 'function' ? owner.docDir() : null;
      if (dir) {
        try { file = path.resolve(dir, decodeURIComponent(value)); } catch { file = path.resolve(dir, value); }
      }
    }
    if (!file) return { ok: false, code: 'MP_WX_IMAGE_READ', error: `无法定位本地图片（请先保存文档，或改用完整路径）：${value.slice(0, 120)}` };
    const capped = await imgReadCapped(file).catch((e) => (e && e.__img) || { ok: false, error: String((e && e.message) || e) });
    if (!capped.ok) return capped;
    buf = capped.buf; mime = capped.mime; name = path.basename(file);
  }
  if (!buf || !buf.length) return { ok: false, code: 'MP_WX_IMAGE_READ', error: '图片内容为空' };
  return { ok: true, bytes: buf, mime: String(mime || '').toLowerCase(), name: name || 'image.png' };
}
/** 图片可解码校验（封面必须真能被解码；损坏的图上传上去只会变成碎图）。 */
async function wxInspectImage(bytes) {
  try {
    const img = nativeImage.createFromBuffer(bytes);
    if (img.isEmpty()) return { ok: false, error: '不是可识别的图片（微信只支持 JPG/PNG）' };
    const size = img.getSize();
    if (!size || !size.width || !size.height) return { ok: false, error: '图片尺寸为 0' };
    return { ok: true, width: size.width, height: size.height };
  } catch (error) { return { ok: false, error: String((error && error.message) || error) }; }
}
/* ── wx:* 通道（每个都过 wxTrust 身份门槛；见上面的 wxHandle/wxTrust）──────────
 * 并发：① 服务层自己有一条 createDraft 闸门（同进程内一次只跑一个）；
 *       ② 主进程再加一条"跨窗口"闸门：同一时刻只允许一个窗口在发送，避免两窗口各建一篇重复草稿。
 * 关窗：窗口关闭时清掉它名下的封面（releaseOwner），不碰别的窗口。
 * 失败退出：任何 wx:* 抛错都被 wxHandle 统一包成 { ok:false, code:'MP_WX_INTERNAL' }，
 *   渲染侧拿到的是可读错误，不会挂死；建稿的"结果不明确"仍由服务层的 pending 负责。 */
wxHandle('wx:status', (trust) => wechatDrafts.status(wxOwnerOf(trust)));
wxHandle('wx:configure', (_trust, payload) => {
  const r = wechatDrafts.configure({ appId: payload && payload.appId, secret: payload && payload.secret });
  /* 只记 appId 与结果码；secret 绝不进日志。 */
  dbg('wx:configure', { ok: !!r.ok, appId: r.appId || null, code: r.ok ? null : r.code });
  return r;
});
wxHandle('wx:clear', (trust) => { const r = wechatDrafts.clear(wxOwnerOf(trust)); dbg('wx:clear', { ok: !!r.ok }); return r; });
wxHandle('wx:verify', async () => {
  const r = await wechatDrafts.verify();
  dbg('wx:verify', { ok: !!r.ok, stage: r.stage || null, errcode: r.errcode || null, total: r.total });
  return r;
});
wxHandle('wx:pickCover', async (trust) => {
  const owner = wxOwnerOf(trust);
  const W = trust.win;
  const preset = process.env.MP_TEST_WX_COVER;
  let r;
  if (preset !== undefined && MP_TEST_HOOKS) {
    /* 自动化缝：只有 MP_TEST_HOOKS=1 才认这个变量（否则当作没设，弹原生框）。 */
    const files = String(preset).split(';').map((s) => s.trim()).filter(Boolean).map((s) => path.resolve(s));
    if (!files.length) return { ok: false, error: 'MP_TEST_WX_COVER 设了但没给路径（自动化里会直接失败，而不是弹原生框）' };
    r = { canceled: false, filePaths: [files[0]] };
  } else r = await dialog.showOpenDialog(W, wxCoverDialogOptions());
  if (!r || r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
  /* 选中之后窗口/文档可能已经变了：再验一次身份再入库。 */
  if (!owner.alive()) return { ok: false, code: 'MP_WX_OWNER_GONE', error: '窗口或文档在选图期间发生了变化，请重新打开对话框' };
  const chosen = path.resolve(r.filePaths[0]);
  const picked = await wechatDrafts.putCover({ src: chosen }, owner);
  if (!picked.ok) { dbg('wx:cover-failed', { code: picked.code || null }); return picked; }
  /* 预览用 data URL 回给渲染侧（只回这一张**用户自己选的**图，不回磁盘其它内容）。 */
  let dataUrl = null;
  try {
    const buf = await fsp.readFile(chosen);
    if (buf.length <= 12 * 1024 * 1024) dataUrl = `data:${picked.mime};base64,${buf.toString('base64')}`;
  } catch { dataUrl = null; }
  return { ...picked, dataUrl, path: chosen };
});
function wxCoverDialogOptions() {
  return { title: '选择公众号封面', buttonLabel: '用作封面', properties: ['openFile'],
    filters: [{ name: '图片（JPG/PNG）', extensions: ['png', 'jpg', 'jpeg'] }] };
}
let wxCreateOwner = null;
wxHandle('wx:createDraft', async (trust, payload = {}) => {
  const owner = wxOwnerOf(trust);
  const session = trust.session;
  const documentId = session.documentId, filePath = session.filePath;
  if (wxCreateOwner != null && wxCreateOwner !== owner.id) {
    return { ok: false, code: 'MP_WX_BUSY', error: '另一个窗口正在发送到公众号草稿箱，请等它结束' };
  }
  wxCreateOwner = owner.id;
  try {
    const r = await wechatDrafts.createDraft({
      title: payload.title, html: payload.html, images: Array.isArray(payload.images) ? payload.images : [],
      coverId: payload.coverId, acknowledgeUncertain: payload.acknowledgeUncertain === true,
      author: typeof payload.author === 'string' ? payload.author : null,
      /* 发送期间文档被切换/关闭 ⇒ 在回执里标注出来，用户知道"发出去的是哪一份"。 */
      isCurrent: () => {
        try { return !trust.sender.isDestroyed() && trust.sender.mainFrame === trust.frame && session.documentId === documentId && session.filePath === filePath; }
        catch { return false; }
      },
    }, owner);
    const current = (() => { try { return !trust.sender.isDestroyed() && trust.sender.mainFrame === trust.frame && session.documentId === documentId; } catch { return false; } })();
    dbg('wx:createDraft', { ok: !!r.ok, stage: r.stage || null, code: r.code || null, mediaId: r.mediaId || null,
      images: r.uploaded ? r.uploaded.images : null, uncertain: !!r.uncertain, current });
    /* 发送期间文档被切走：结果照实返回（草稿可能已建），但明确告诉用户"发出去的是旧文档"。 */
    return current ? r : { ...r, documentChanged: true };
  } finally { if (wxCreateOwner === owner.id) wxCreateOwner = null; }
});
wxHandle('wx:acknowledge', () => wechatDrafts.acknowledgeUncertain());

/* 【选区 AI 润色·3.7.2】ai:rewrite / ai:rewrite-cancel / ai:status 由
   aiRewriteService（上面的 registerAiRewrite）注册，三条都过 aiTrust 那套可信窗口/主框架判据。
   这里不再重复注册（handle() 对重复通道会抛错），只补一条**只读诊断**通道给设置页：
   它告诉用户"现在到底会打哪个服务、配置文件在哪"，且永不回显密钥。 */
handle('ai:diag', () => {
  try {
    const custom = trustedCustomEndpoint();
    const envProvider = String(process.env.MP_AI_PROVIDER || '').trim().toLowerCase();
    const settingProvider = String(state.settings.aiRewriteProvider || '').trim().toLowerCase();
    const provider = envProvider || settingProvider || (custom.endpoint ? 'custom' : 'deepseek');
    return {
      ok: true,
      provider,
      providerSource: envProvider ? 'env' : settingProvider ? 'settings' : custom.endpoint ? 'custom-configured' : 'default',
      customEndpointSource: custom.endpoint ? custom.endpoint.source : null,
      customEndpointConfigured: !!custom.endpoint,
      configFile: AI_CONFIG_FILE,
      builtinEnv: { deepseek: 'DEEPSEEK_API_KEY', openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY' },
    };
  } catch (error) {
    return { ok: false, code: 'internal', message: String((error && error.message) || error) };
  }
});


// 全屏切换（工具栏「全屏」按钮）：返回新状态，渲染侧据此提示（插件形态没有这条通道，会如实提示"需要桌面版"）
handle('win:fullscreen', (e) => {
  try {
    const w = BrowserWindow.fromWebContents(e.sender) || BrowserWindow.getFocusedWindow();
    if (!w) return { ok: false, error: 'no-window' };
    const to = !w.isFullScreen();
    w.setFullScreen(to);
    return { ok: true, fullscreen: to };
  } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
});
handle('shell:openExternal', (_e, url) => { try { shell.openExternal(String(url)); return true; } catch { return false; } });
/* 【导出后可点链接·2026-10-09 用户要求】导出完给一个能点的「打开所在文件夹」：
   showItemInFolder 会打开资源管理器并**选中该文件**（比只打开目录更好找）。
   文件若已被移走/改名，则退而打开它所在的目录；目录也没了才回错误 —— 不弹模态框、不静默。 */
/* 【剪贴板写入·2026-10-10】主进程直接写系统剪贴板：渲染进程的 navigator.clipboard 需要手势/权限，
   实测在"点 ⋮ 菜单 → 点复制项"这条路上会失败（哨兵值原样留在剪贴板里 ⇒ 用户粘到的是旧内容）。
   clipboard.write 由主进程执行，支持 text + html 两种口味，是 Electron 里最可靠的一条。 */
/* 【右键菜单·粘贴·2026-10-10】渲染进程里 execCommand("paste") 在 Electron 中不可靠（多数情况下被拒），
   右键菜单的「粘贴」必须由主进程执行。返回是否成功，失败不静默。 */
handle('edit:paste', e => {
  try {
    const w = windowOf(e);
    if (!w) return { ok: false, error: "no-window" };
    w.webContents.paste();
    return { ok: true };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
handle('edit:history', (e, cmd) => {
  if (cmd !== 'undo' && cmd !== 'redo') return { ok: false, error: 'invalid-command' };
  try {
    const w = windowOf(e);
    w.webContents[cmd]();
    return { ok: true };
  } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
});
handle('edit:selectAll', e => {
  try {
    const w = windowOf(e);
    if (!w) return { ok: false, error: "no-window" };
    w.webContents.selectAll();
    return { ok: true };
  } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
});
/* 【通用设置通道·2026-10-10】渲染侧只允许改这几个键（白名单）：
   设置面板要加的开关会越来越多，但**不能**给渲染侧一个万能写入口 —— 
   state.settings 里有 recentFiles/winBounds 这类壳层自己维护的字段，被渲染侧覆盖会丢数据。 */
const SETTING_WRITABLE = new Set(['restoreLast', 'theme', 'autosaveEnabled', 'autosaveIntervalMs', 'autoUpdate']);
handle('update:status', e => { windowOf(e); return updater.status(); });
handle('update:check', e => { windowOf(e); return updater.check(); });
handle('update:install', e => { windowOf(e); return updater.update(); });
handle('update:restart', async e => {
  windowOf(e);
  if (!updater.status().scheduled || restartForUpdate) return false;
  const windows = BrowserWindow.getAllWindows().filter(w => sessions.has(w.webContents.id));
  const docs = await Promise.all(windows.map(w => rendererState(w, 'mpCloseState')));
  if (docs.some(doc => !doc?.ok || doc.dirty) ||
      [...sessions.values()].some(s => s.dirty || s.pendingSaves.size) || !updater.status().scheduled) return false;
  restartForUpdate = true;
  // Use each window's normal closing handshake. A veto cancels the restart.
  setImmediate(() => { for (const w of windows) if (!w.isDestroyed()) w.close(); });
  setTimeout(() => { if (sessions.size) restartForUpdate = false; }, 5000).unref();
  return true;
});
/* 【文件多开·第 1 步】会话读数（只读）：给探针与后续步骤当验收口。 */
/* 【只读调试口·S4①·2026-10-10（settings-truth 族）】原生主题的**真源读数**（主进程侧）。
   复核"启动时 theme 是否落到 nativeTheme"必须读这里 —— 渲染侧的 `matchMedia('(prefers-color-scheme: dark)')`
   会被本应用自己的 CSS color-scheme / 渲染侧 dark 类干扰（实测：theme:'dark' 的 profile 里它仍是 false ✗）。
   只读、零副作用，与 debug:sessions 同类。 */
handle('debug:native-theme', () => ({ source: nativeTheme.themeSource, dark: nativeTheme.shouldUseDarkColors }));
handle('debug:sessions', (e) => {
  try {
    const me = e && e.sender ? e.sender.id : null;
    return {
      total: sessions.size,
      ids: [...sessions.keys()],
      mine: me,
      mineIsPrimary: me != null && sessions.get(me) === state,
      filePath: state.filePath || null,
      /* 【诊断·2026-10-10】会话表全貌：每个 webContents id 绑到哪个会话（含其 filePath、是否主会话）。
         多窗口缺陷定位用：一眼看出"新窗口是绑到了主会话，还是绑了空会话"。 */
      detail: [...sessions.entries()].map(([id, s]) => ({ id, filePath: (s && s.filePath) || null, isPrimary: s === state })),
    };
  } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
});
handle('setting:get', (_e, key) => {
  const k = String(key || ''), policy = require('./shell/save-policy').normalize(state.settings.autosaveEnabled, state.settings.autosaveIntervalMs);
  return { key: k, value: k === 'autosaveEnabled' ? policy.enabled : k === 'autosaveIntervalMs' ? policy.intervalMs : state.settings[k] };
});
handle('setting:set', (_e, payload = {}) => {
  const k = String(payload.key || '');
  if (!SETTING_WRITABLE.has(k)) return { ok: false, error: 'readonly-key', key: k };
  const existed = Object.hasOwn(state.settings, k), previous = state.settings[k];
  if ((k === 'autosaveEnabled' || k === 'autoUpdate') && typeof payload.value !== 'boolean') return { ok: false, error: 'invalid-value', key: k };
  if (k === 'autosaveIntervalMs' && (!Number.isFinite(payload.value) || payload.value < 1000 || payload.value > 3600000)) return { ok: false, error: 'invalid-value', key: k };
  state.settings[k] = payload.value;
  /* 【数据丢失修复·2026-10-10（corrupt-config A7）】原来无条件 `return { ok: true }` ⇒
     只读 settings.json 时面板改设置"**回执成功、磁盘没变、零提示**"（OS 拒绝写入）。
     现在让写盘结果说话：失败即如实回报，用户看得见。 */
  const w = saveSettings();
  dbg("setting:set", { key: k, value: payload.value, wrote: !!(w && w.ok) });
  if (w && w.ok === false) {
    if (existed) state.settings[k] = previous; else delete state.settings[k];
    return { ok: false, error: 'write-failed', key: k, detail: w.error || '无法写入设置文件' };
  }
  /* 【S5 折中·2026-10-10（用户批准 ✓）】写盘成功后，**全局观感类**设置广播到所有窗口 ✓ ⇒ 其它已开窗口
     的面板/正文立即跟上 ✓（原来只有发起操作的那个窗口重算 ✗）。**`zoom` 明确排除** ✗ —— 视图类保持
     各窗口独立 ✓（折中的关键：缩放/滚动不互相干扰 ✓）。渲染侧收到后用**既有 applier** 应用 ✓
     （引擎的 `window.mpEngine.applyPrefs()` 与主题的 `themeGet/applyTheme` ✓，不新写第二份 ✗）。 */
  if (k === 'autoUpdate') updater.mode(payload.value);
  const GLOBAL_LOOK = new Set(['theme', 'fontFamily', 'fontSize', 'lineHeight', 'mathScale', 'autosaveEnabled', 'autosaveIntervalMs']);
  if (GLOBAL_LOOK.has(k)) { try { sendAll('setting', { key: k, value: state.settings[k], savePolicy: require('./shell/save-policy').normalize(state.settings.autosaveEnabled, state.settings.autosaveIntervalMs) }); } catch { /* 忽略 */ } }
  return { ok: true, key: k, value: payload.value };
});
/* 【图片右键·2026-10-10 用户报"图片右键没反应"】Typora 的图片右键有「复制图片 / 另存为图片」等；
   本仓此前**根本没实现**（全仓无任何图片右键菜单），所以右键图片什么都不发生。
   这里补壳层两个通道：图片进剪贴板（nativeImage）与另存为（保存对话框 + 原样落盘）。 */
/* 【尺子·2026-10-10】读系统剪贴板里有没有位图：渲染进程的 navigator.clipboard.read()
   不保证报告 OS 剪贴板的 image 口味（实测复制图片后那里只有 text/plain），
   壳层的 clipboard.readImage() 才是权威读数。 */
handle('clipboard:hasImage', async () => {
  try {
    /* api44: readImage() is removed — the service awaits public read()/readText()
     * and preserves the historical {ok,hasImage,width,height,textLen} reply shape. */
    return await clipService.readInfo();
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
async function imgSourceBytes(src, docPath) {
  const value = String(src || '');
  if (!value) return { ok: false, error: '图片地址为空' };
  if (/^data:/i.test(value)) {
    try { return require('./shell/data-image-bytes').decodeAssetImage(value); }
    catch (error) { return {ok:false,error:error.message,code:error.code||'E_DATA_IMAGE'}; }
  }
  if (/^https?:/i.test(value)) {
    const downloaded = await imgDownload({ url: value });
    if (!downloaded.ok) return downloaded;
    return imgReadCapped(downloaded.absPath);
  }
  let file;
  if (/^file:/i.test(value)) file = fileURLToPath(value);
  else if (path.isAbsolute(value)) file = value;
  else {
    if (!docPath) return { ok: false, error: '请先保存文档，或使用完整图片地址' };
    const base = pathToFileURL(path.dirname(path.resolve(docPath)) + path.sep);
    file = fileURLToPath(new URL(value.replace(/\\/g, '/'), base));
  }
  return imgReadCapped(file);
}
// nativeImage decodes PNG/JPEG. Chromium supplies the raster for other editor
// formats such as WebP; the source file remains unchanged when saving it.
async function imgForClipboard(sender, source) {
  let image = nativeImage.createFromBuffer(source.buf);
  if (!image.isEmpty()) return image;
  const decode = async (dataURL, maxBytes) => {
    const img = new Image(); img.src = dataURL; await img.decode();
    if (!img.naturalWidth || !img.naturalHeight || img.naturalWidth * img.naturalHeight > 64000000) throw new Error('图片为空或像素过大');
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
    canvas.getContext('2d').drawImage(img, 0, 0);
    const png = canvas.toDataURL('image/png');
    if (png.length > maxBytes * 4 / 3 + 128) throw new Error('图片无法复制或超过大小上限');
    return png;
  };
  const dataURL = `data:${source.mime || 'image/png'};base64,${source.buf.toString('base64')}`;
  let timer;
  try {
    const png = await Promise.race([
      sender.executeJavaScript(`(${decode.toString()})(${JSON.stringify(dataURL)},${IMG_MAX_BYTES})`),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('图片解码超时')), 10000); }),
    ]);
    if (typeof png !== 'string' || !png.startsWith('data:image/png;base64,') || png.length > IMG_MAX_BYTES * 4 / 3 + 128) throw new Error('图片无法复制或超过大小上限');
    image = nativeImage.createFromBuffer(Buffer.from(png.slice(png.indexOf(',') + 1), 'base64'));
    return image;
  } finally { clearTimeout(timer); }
}
handle('clipboard:writeImage', async (e, payload = {}, token) => {
  try {
    const requestFrame = e.senderFrame;
    /* 入口：identity + 实际事件 frame（subframe 不写、不消费主 frame A），随后 await exact adoptedGate；
       等待前不用 docId 判死 origin。 */
    if (!clipboardIntentIdentity(e.sender, token)) return clipboardIntentCanceled();
    if (!clipboardIntentFrameOk(e.sender, requestFrame)) return clipboardIntentRejectFrame(e.sender, requestFrame, token);
    if ((await adoptedGate(e.sender, token)) !== 'proceed') return clipboardIntentCanceled();
    if (!clipboardIntentFrameOk(e.sender, requestFrame)) return clipboardIntentRejectFrame(e.sender, requestFrame, token);
    if (!clipboardIntentCurrent(e.sender, token)) return clipboardIntentTerminate(e.sender, token);
    /* 结算后才捕获 origin docPath：adopted 期间不会拿临时 candidate 目录解析同名相对图；
       rollback 后仍按 origin 目录读图。 */
    const docPath = sessionOf(e.sender).filePath;
    const source = await imgSourceBytes(payload.src, docPath);
    /* source await 后：先验 frame/identity（不先 return source error）→ gate settle → frame+fullCurrent */
    if (!clipboardIntentIdentity(e.sender, token)) return clipboardIntentCanceled();
    if (!clipboardIntentFrameOk(e.sender, requestFrame)) return clipboardIntentRejectFrame(e.sender, requestFrame, token);
    if (e.sender.isDestroyed()) return clipboardIntentCanceled();
    if ((await adoptedGate(e.sender, token)) !== 'proceed') return clipboardIntentCanceled();
    if (!clipboardIntentFrameOk(e.sender, requestFrame)) return clipboardIntentRejectFrame(e.sender, requestFrame, token);
    if (!clipboardIntentCurrent(e.sender, token)) return clipboardIntentTerminate(e.sender, token);
    if (!source.ok) return source;
    const img = await imgForClipboard(e.sender, source);
    /* 解码后同样 settle + fullCurrent，再到同步 consume/writeImage（相邻无 await；178 decoder/budget 原样保留） */
    if (!clipboardIntentIdentity(e.sender, token)) return clipboardIntentCanceled();
    if (!clipboardIntentFrameOk(e.sender, requestFrame)) return clipboardIntentRejectFrame(e.sender, requestFrame, token);
    if (e.sender.isDestroyed()) return clipboardIntentCanceled();
    if ((await adoptedGate(e.sender, token)) !== 'proceed') return clipboardIntentCanceled();
    if (!clipboardIntentFrameOk(e.sender, requestFrame)) return clipboardIntentRejectFrame(e.sender, requestFrame, token);
    if (!clipboardIntentCurrent(e.sender, token)) return clipboardIntentTerminate(e.sender, token);
    if (!img || img.isEmpty()) return { ok: false, error: "bad-image" };
    /* api44: clipboard.writeImage() is removed. Build allowlisted items from the
     * validated NativeImage (toPNG) BEFORE enqueue; the shared lane holds only the
     * native write promise, head-guard re-verifies synchronously, consume+write are
     * adjacent. Adopted-at-head: the lane is released and the adoption settles
     * OUTSIDE the lane (never awaited on the lane); the loop then re-enqueues and
     * re-settles each further genuinely-adopted event the same way — no fixed
     * retry count is claimed. */
    const built = clipService.buildItems({ png: img.toPNG() });
    if (!built.ok) return { ok: false, error: built.error };
    const size = img.getSize();
    for (;;) {
      const out = await clipService.enqueueWrite({
        label: 'clipboard:writeImage', items: built.items,
        guard: () => clipboardIntentIdentity(e.sender, token) && clipboardIntentFrameOk(e.sender, requestFrame)
          ? (openTransactions.get(e.sender.id) && openTransactions.get(e.sender.id).phase === 'adopted' ? 'adopted' : 'ok')
          : 'stale',
        consume: () => clipboardIntentCurrent(e.sender, token) ? consumeClipboardIntent(e.sender, token) : false,
      });
      if (out.status === 'committed') break;
      /* canceled (head consume() false) and stale both follow the ORIGINAL terminal
       * contract: retire the captured same token via clipboardIntentTerminate —
       * consume only applies while identity still matches, so a newer B is never
       * swallowed and a rollback cannot revive this token. */
      if (out.status === 'canceled') return clipboardIntentTerminate(e.sender, token);
      if (out.status === 'failed') return { ok: false, failed: true, status: 'failed', error: out.error };
      if (out.reason === 'stale') return clipboardIntentTerminate(e.sender, token);
      if (e.sender.isDestroyed()) return clipboardIntentCanceled();
      if ((await adoptedGate(e.sender, token)) !== 'proceed') return clipboardIntentCanceled();
      if (!clipboardIntentFrameOk(e.sender, requestFrame)) return clipboardIntentRejectFrame(e.sender, requestFrame, token);
    }
    /* post-commit: intent/document must still be ours IGNORING the consumed flag
     * (clipboardIntentCurrent is unusable after consume by design); a superseded
     * old token keeps the existing canceled shape so the source text is preserved. */
    if (!clipboardIntentOwnerIntactAfterConsume(e.sender, token)) return clipboardIntentCanceled();
    return { ok: true, width: size.width, height: size.height };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
handle('image:saveAs', async (e, payload = {}) => {
  try {
    const owner = BrowserWindow.fromWebContents(e.sender), session = sessionOf(e.sender);
    const docPath=session.filePath, docId=session.documentId, frame=e.sender.mainFrame;
    const current=()=>!!owner && !owner.isDestroyed() && !e.sender.isDestroyed() && e.sender.mainFrame===frame && sessions.get(e.sender.id)===session && session.documentId===docId && session.filePath===docPath;
    const suggest = imgSafeName(payload.fileName || 'image.png');
    const source = await imgSourceBytes(payload.src, docPath);
    if (!source.ok) return source;
    let r;
    if (MP_TEST_HOOKS && process.env.MP_TEST_IMAGE_SAVE_AS) r = { canceled: false, filePath: path.resolve(process.env.MP_TEST_IMAGE_SAVE_AS) };
    else if (process.env.MP_TEST_NO_DIALOG === '1') r = { canceled: true };
    else r = await dialog.showSaveDialog(owner, { title: "图片另存为", defaultPath: path.join(app.getPath("pictures"), suggest) });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    const grant=await chooseExportTarget(r.filePath,current);
    await publishImage(grant,source.buf);
    return { ok: true, path: r.filePath, bytes: source.bytes };
  } catch (e) { return { ok: false, error: String((e && e.message) || e),code:e.code }; }
});
let clipboardWriteSerial = 0;
/* ── copy intent（host178v2）：应用全局唯一最新意图 ─────────────────────────────
 * 一个 app 级 latest：不透明 UUID token + 单调诊断序号 epoch，绑定 begin 时刻的
 * exact sender + sender.mainFrame + 已注册 session 对象 + 其 documentId。
 * begin 严格只认裸 'copy'|'cut'（非法 begin 不换 epoch/token、不退休旧 A）；
 * commit 只收第三参 token 字符串、绝不 mint；validate+consume+OS 写盘相邻、其间无 await；
 * 写盘抛错 = failed 而非 success；一次事件各分支共享同一 token，commit 不再推进 epoch。 */
const clipboardIntent = { epoch: 0, token: null, kind: null, sender: null, mainFrame: null, session: null, documentId: null, consumed: false };
function clipboardWindowOf(sender) {
  if (!sender || sender.isDestroyed()) return null;
  const W = BrowserWindow.fromWebContents(sender);
  return W && !W.isDestroyed() && W.webContents === sender ? W : null;
}
/* identity：只验 token 存在/未消费/未换主 —— 不含 docId。adopted 期间 documentId
 * 是临时 candidate，任何提前用存储 docId 判死的检查都会让 rollback 可提交的 origin A 白死。 */
function clipboardIntentIdentity(sender, token) {
  const I = clipboardIntent;
  return typeof token === 'string' && !!token && I.token === token && !I.consumed && I.sender === sender;
}
/* frame 门禁（B2）：实际事件 frame 必须 === 当前 mainFrame === begin 时捕获的 frame。
 * subframe 即使知道 token 也不写、也不消费主 frame A。 */
function clipboardIntentFrameOk(sender, frame) {
  const I = clipboardIntent;
  return !!sender && !!frame && frame === sender.mainFrame && frame === I.mainFrame;
}
/* current：最终写盘前的全量校验 —— token/sender/窗口/session 对象/documentId/mainFrame。
 * mainFrame 与 begin 时捕获的对象比较（非同文导航后 webContents.mainFrame 是新实例 ⇒ 必不相等），
 * 不是 sender.mainFrame !== sender.mainFrame 这类恒假比较。 */
function clipboardIntentCurrent(sender, token) {
  const I = clipboardIntent;
  if (!clipboardIntentIdentity(sender, token)) return false;
  if (!clipboardWindowOf(sender)) return false;
  if (!sender.mainFrame || (typeof sender.mainFrame.isDestroyed === 'function' && sender.mainFrame.isDestroyed())) return false;
  if (I.mainFrame !== sender.mainFrame) return false;
  const S = sessions.get(sender.id);
  if (!S || S !== I.session) return false;
  if (S.documentId !== I.documentId) return false;
  return true;
}
/* post-commit owner check (api44): after a committed native write the token is
 * already consumed, so clipboardIntentCurrent would always fail by design. This
 * variant repeats the captured-owner/current-document verification while
 * deliberately ignoring ONLY the consumed flag: token still ours, sender alive,
 * frame still the captured mainFrame, session object and documentId unchanged.
 * Any mismatch returns false and callers reply with the existing canceled shape
 * (source text preserved; a superseded old token never speaks for the present). */
function clipboardIntentOwnerIntactAfterConsume(sender, token) {
  const I = clipboardIntent;
  if (typeof token !== 'string' || !token || I.token !== token || I.sender !== sender) return false;
  if (!clipboardWindowOf(sender)) return false;
  if (!sender.mainFrame || (typeof sender.mainFrame.isDestroyed === 'function' && sender.mainFrame.isDestroyed())) return false;
  if (I.mainFrame !== sender.mainFrame) return false;
  const S = sessions.get(sender.id);
  if (!S || S !== I.session) return false;
  if (S.documentId !== I.documentId) return false;
  return true;
}
/* begin core：严格只认 'copy'|'cut'，非法 kind 直接拒绝且不动 state；随后完整校验发起者，
 * 全部通过才替换 latest（epoch+1 使旧 A 自动失效）。 */
function beginClipboardIntentCore(wc, kind) {
  if (kind !== 'copy' && kind !== 'cut') return { ok: false, error: 'bad-kind' };
  if (!wc || wc.isDestroyed()) return { ok: false, error: 'sender-closed' };
  const W = BrowserWindow.fromWebContents(wc);
  if (!W || W.isDestroyed() || W.webContents !== wc) return { ok: false, error: 'window-owner-missing' };
  const S = sessions.get(wc.id); if (!S) return { ok: false, error: 'session-unregistered' };
  if (!wc.mainFrame) return { ok: false, error: 'non-main-frame' };
  clipboardIntent.epoch++;
  clipboardIntent.token = crypto.randomUUID();
  clipboardIntent.kind = kind;
  clipboardIntent.sender = wc;
  clipboardIntent.mainFrame = wc.mainFrame;
  clipboardIntent.session = S;
  clipboardIntent.documentId = S.documentId;
  clipboardIntent.consumed = false;
  return { ok: true, token: clipboardIntent.token, epoch: clipboardIntent.epoch };
}
/* consume：只消费 captured 与 current 是同一个的 token；stale A 的取消绝不能吞掉当前 B。 */
function consumeClipboardIntent(sender, token) {
  const I = clipboardIntent;
  if (!clipboardIntentIdentity(sender, token)) return false;
  I.consumed = true;
  return true;
}
function retireClipboardIntentFor(wc) {
  const I = clipboardIntent;
  if (wc && I.sender === wc) I.consumed = true;
}
/* adopted gate：异步 writer 最终提交时若 open 处于 adopted（documentId 已是临时 candidate），
 * 先 await 那一个 exact op.done，再交回全量校验判当前 token/session/doc/frame ——
 * finish ⇒ docId 已切换 ⇒ canceled；rollback ⇒ origin 还原 ⇒ 可提交。不在等待前用存储 docId 判死。 */
async function adoptedGate(sender, token) {
  const op = openTransactions.get(sender.id);
  if (!op || op.phase !== 'adopted') return 'proceed';
  if (!clipboardIntentIdentity(sender, token)) return 'canceled';
  await op.done;
  return 'proceed';
}
function clipboardIntentCanceled() { return { ok: false, canceled: true, status: 'canceled' }; }
/* already-returned-canceled 终断：Current 全量失败（token 仍是 current 的合法 origin）时
 * 消费捕获同 token 再返回 canceled —— 事后手动 restore 同 docId 也不能令已返回 canceled 的 token 复活；
 * identity 已失败（stale）时 consume 自动不生效、不会伤 B；子 frame 门禁走普通 canceled、不消费 A。 */
function clipboardIntentTerminate(sender, token) {
  consumeClipboardIntent(sender, token);
  return clipboardIntentCanceled();
}
/* A foreign event cannot retire A. The original captured frame that has become invalid
 * is terminal: consume only the matching identity, never a newer B. */
function clipboardIntentRejectFrame(sender, frame, token) {
  if (clipboardIntentIdentity(sender, token) && frame && frame === clipboardIntent.mainFrame)
    return clipboardIntentTerminate(sender, token);
  return clipboardIntentCanceled();
}
/* begin IPC（wire178：通道 clipboard:beginIntent，payload 为裸 'copy'|'cut' 字符串，
 * 返回 {ok,token,epoch}）：preload capture / 显式命令共用。native Edit 菜单 role:copy/cut
 * 由 capture 覆盖，不在这里二次 begin。 */
ipcMain.on('clipboard:beginIntent', (event, kind) => {
  const reject = (error) => { try { event.returnValue = { ok: false, error }; } catch { } };
  try {
    if (!event || !event.sender || event.sender.isDestroyed()) return reject('sender-closed');
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return reject('begin-non-main-frame');
    event.returnValue = beginClipboardIntentCore(event.sender, kind);
  } catch (e) { reject(String((e && e.message) || e)); }
});
/* 主框架非同文档导航 ⇒ 退休起源意图；同文档(hash/history)/子框架不退休。
 * Electron33 实际 legacy 形态 (url, isInPlace, isMainFrame, …)，现代 details 对象仅在其出现时使用。 */
function clipboardIntentOnNavigation(W) {
  W.webContents.on('did-start-navigation', (_e, ...args) => {
    let isMainFrame = false, isSameDocument = false;
    if (args.length && args[0] && typeof args[0] === 'object') { isMainFrame = !!args[0].isMainFrame; isSameDocument = !!args[0].isSameDocument; }
    else { isSameDocument = !!args[1]; isMainFrame = !!args[2]; }
    if (isMainFrame && !isSameDocument) retireClipboardIntentFor(W.webContents);
  });
}
const { rememberImageSource, recoverImageSource } = require('./shell/clipboard-image-source.cjs');
ipcMain.on('clipboard:rememberImageSource', (event, token, payload) => {
  let result = null;
  try {
    if (event.senderFrame && event.senderFrame === event.sender.mainFrame && clipboardIntentCurrent(event.sender, token))
      result = rememberImageSource(sessions.get(event.sender.id).filePath, payload);
  } catch { /* No origin can be registered for this transfer. */ }
  event.returnValue = result;
});
ipcMain.on('clipboard:recoverImageSource', (event, id, length, hash) => {
  let result = null;
  try {
    const session = sessions.get(event.sender.id);
    if (session && event.senderFrame && event.senderFrame === event.sender.mainFrame)
      result = recoverImageSource(session.filePath, id, length, hash);
  } catch { /* Unknown/invalid transfer leaves the destination untouched. */ }
  event.returnValue = result;
});
const CLIPBOARD_IMAGE_SYNC_MAX_BYTES = 48 * 1024 * 1024;
const CLIPBOARD_IMAGE_SYNC_MAX_PIXELS = 64000000;
ipcMain.on('clipboard:writeImageSync', async (event, payload = {}, token) => {
  const reject = (error) => { try { event.returnValue = { ok: false, error }; } catch { } };
  try {
    if (!event || !event.sender || event.sender.isDestroyed()) return reject('sender-closed');
    const W = BrowserWindow.fromWebContents(event.sender);
    if (!W || W.isDestroyed() || W.webContents !== event.sender) return reject('window-owner-missing');
    if (!sessions.has(event.sender.id)) return reject('session-unregistered');
    const rejectCanceled = () => { try { event.returnValue = { ok: false, canceled: true, status: 'canceled' }; } catch { } };
    const payloadToken = typeof token === 'string' ? token : null;
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
      const r = clipboardIntentRejectFrame(event.sender, event.senderFrame, payloadToken);
      try { event.returnValue = r; } catch { }
      return;
    }
    if (!clipboardIntentIdentity(event.sender, payloadToken)) return rejectCanceled();
    const adoptedOp = openTransactions.get(event.sender.id);
    if (adoptedOp && adoptedOp.phase === 'adopted') {
      /* 同步桥不能 await renderer 结算：terminal canceled 并退休同 token，
         防止 rollback 令一个已经返回 canceled 的 token 复活；不消费当前 B。 */
      consumeClipboardIntent(event.sender, payloadToken);
      return rejectCanceled();
    }
    if (!clipboardIntentCurrent(event.sender, payloadToken)) {
      /* already-returned-canceled 终断：Current 失败即消费捕获同 token（sync 无 await，identity 刚验过）。 */
      consumeClipboardIntent(event.sender, payloadToken);
      return rejectCanceled();
    }
    if (!payload || typeof payload !== 'object') return reject('bad-payload');
    if (payload.url !== undefined || payload.dataUrl !== undefined || payload.path !== undefined) return reject('external-image-string-not-accepted');
    if (typeof payload.text !== 'string' || typeof payload.html !== 'string') return reject('bad-text-html');
    if (typeof payload.mime !== 'string' || !/^image\//i.test(payload.mime) || /svg/i.test(payload.mime)) return reject('bad-mime');
    const b = payload.bytes;
    if (!b || !ArrayBuffer.isView(b) || !(Buffer.isBuffer(b) || b instanceof Uint8Array) || b instanceof DataView) return reject('bad-bytes-type');
    if (!Number.isInteger(b.byteOffset) || !Number.isInteger(b.byteLength) || b.byteOffset < 0 || b.byteLength <= 0 || b.byteOffset + b.byteLength > b.buffer.byteLength) return reject('bad-bytes-range');
    let rasterBuf = null;
    if (payload.raster !== undefined) {
      const r = payload.raster;
      if (!r || typeof r !== 'object') return reject('bad-raster');
      if (r.mime !== 'image/png') return reject('bad-raster-mime');
      const rb = r.bytes;
      if (!rb || !ArrayBuffer.isView(rb) || !(Buffer.isBuffer(rb) || rb instanceof Uint8Array) || rb instanceof DataView) return reject('bad-raster-bytes-type');
      if (!Number.isInteger(rb.byteOffset) || !Number.isInteger(rb.byteLength) || rb.byteOffset < 0 || rb.byteLength < 8 || rb.byteOffset + rb.byteLength > rb.buffer.byteLength) return reject('bad-raster-bytes-range');
      const png = Buffer.from(rb.buffer, rb.byteOffset, rb.byteLength);
      if (png.length < 8 || png[0] !== 0x89 || png[1] !== 0x50 || png[2] !== 0x4e || png[3] !== 0x47 || png[4] !== 0x0d || png[5] !== 0x0a || png[6] !== 0x1a || png[7] !== 0x0a) return reject('bad-raster-magic');
      rasterBuf = png;
    }
    const textHtmlBytes = Buffer.byteLength(payload.text, 'utf8') + Buffer.byteLength(payload.html, 'utf8');
    if (textHtmlBytes > CLIPBOARD_IMAGE_SYNC_MAX_BYTES) return reject('text-html-too-large');
    const encoded = textHtmlBytes + b.byteLength + (rasterBuf ? rasterBuf.byteLength : 0);
    if (encoded > CLIPBOARD_IMAGE_SYNC_MAX_BYTES) return reject('payload-too-large');
    const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
    let image = nativeImage.createFromBuffer(buf);
    if (image.isEmpty() && rasterBuf) image = nativeImage.createFromBuffer(rasterBuf);
    if (image.isEmpty()) return reject('bad-image');
    const size = image.getSize();
    if (!size.width || !size.height || size.width * size.height > CLIPBOARD_IMAGE_SYNC_MAX_PIXELS || size.width > 32768 || size.height > 32768) return reject('image-too-large');
    /* api44 sync bridge: clipboard.write({text,html,image}) is removed. Build the
     * allowlisted items (image/png from the validated NativeImage.toPNG()), then
     * commit on the shared native lane. The lane holds ONLY the native write
     * promise — the Electron 44 wrapper is native-only with no renderer callbacks,
     * so awaiting it cannot deadlock a sendSync-blocked renderer, and event.returnValue
     * is assigned strictly AFTER the native outcome; every path replies exactly once,
     * with no timeout that could fake a failure while a real write still lands late. */
    const built = clipService.buildItems({ text: payload.text, html: payload.html || undefined, png: image.toPNG() });
    if (!built.ok) return reject(built.error);
    const out = await clipService.enqueueWrite({
      label: 'clipboard:writeImageSync', items: built.items,
      guard: () => clipboardIntentIdentity(event.sender, payloadToken) && clipboardIntentFrameOk(event.sender, event.senderFrame)
        ? (openTransactions.get(event.sender.id) && openTransactions.get(event.sender.id).phase === 'adopted' ? 'adopted' : 'ok')
        : 'stale',
      consume: () => clipboardIntentCurrent(event.sender, payloadToken) ? consumeClipboardIntent(event.sender, payloadToken) : false,
    });
    if (out.status === 'committed') {
      if (!clipboardIntentOwnerIntactAfterConsume(event.sender, payloadToken)) return rejectCanceled();
      event.returnValue = { ok: true, width: size.width, height: size.height };
      return;
    }
    if (out.status === 'failed') { event.returnValue = { ok: false, failed: true, status: 'failed', error: out.error }; return; }
    /* skipped (adopted/stale) or canceled: terminal canceled — consume/retire the
     * same token (a no-op when identity already failed) so a later rollback cannot
     * revive a token this bridge already answered canceled; the current B is never
     * swallowed. */
    consumeClipboardIntent(event.sender, payloadToken);
    rejectCanceled();
  } catch (e) { reject(String((e && e.message) || e)); }
});
handle('clipboard:write', async (_e, p, token) => {
  const requestFrame = _e.senderFrame;
  const seq = ++clipboardWriteSerial;
  const canceled = () => { dbg('clipboardWrite:canceled', { seq }); return { ok: false, canceled: true, status: 'canceled' }; };
  const terminate = () => { const r = clipboardIntentTerminate(_e.sender, token); dbg('clipboardWrite:canceled', { seq }); return r; };
  const failed = (e) => { dbg('clipboardWrite:failed', { seq, error: String((e && e.message) || e) }); return { ok: false, failed: true, status: 'failed', error: String((e && e.message) || e) }; };
  try {
    /* 入口 identity + 实际事件 frame（不含 docId）：adopted 期间存储 docId 是临时 candidate，不能提前判死；
       新 B 已换主或 subframe 时立即失效，不等待 open 结算也不 mint、不消费 A。 */
    if (!clipboardIntentIdentity(_e.sender, token)) return canceled();
    if (!clipboardIntentFrameOk(_e.sender, requestFrame)) { const r = clipboardIntentRejectFrame(_e.sender, requestFrame, token); dbg('clipboardWrite:canceled', { seq }); return r; }
    if ((await adoptedGate(_e.sender, token)) !== 'proceed') return canceled();
    if (!clipboardIntentFrameOk(_e.sender, requestFrame)) { const r = clipboardIntentRejectFrame(_e.sender, requestFrame, token); dbg('clipboardWrite:canceled', { seq }); return r; }
    if (!clipboardIntentCurrent(_e.sender, token)) return terminate();
    const text = String((p && p.text) || '');
    const html = (p && p.html) ? String(p.html) : '';
    if (!text && !html) return { ok: false, error: "empty" };
    const delay = Number(process.env.MP_TEST_CLIPBOARD_DELAY_MS);
    if (process.env.MP_TEST_HOOKS === '1' && Number.isFinite(delay) && delay > 0 && delay <= 5000) {
      dbg('clipboardWrite:start', { seq, ms: delay });
      await new Promise(resolve => setTimeout(resolve, delay));
      /* delay 之后必须再次 identity+frame → gate settle → frame+全量校验 current：期间新 B 可能已 begin。 */
      if (!clipboardIntentIdentity(_e.sender, token)) return canceled();
      if (!clipboardIntentFrameOk(_e.sender, requestFrame)) { const r = clipboardIntentRejectFrame(_e.sender, requestFrame, token); dbg('clipboardWrite:canceled', { seq }); return r; }
      if ((await adoptedGate(_e.sender, token)) !== 'proceed') return canceled();
      if (!clipboardIntentFrameOk(_e.sender, requestFrame)) { const r = clipboardIntentRejectFrame(_e.sender, requestFrame, token); dbg('clipboardWrite:canceled', { seq }); return r; }
      if (!clipboardIntentCurrent(_e.sender, token)) return terminate();
    }
    /* api44: clipboard.write({text,html}) object form is removed (it produces a
     * REJECTED un-awaited Promise — the r2a false-ack root cause). Build allowlisted
     * items, then commit through the shared native lane: head-guard re-verifies
     * identity/frame/adopted synchronously; consume and the single awaited native
     * write are adjacent with no await between; ONLY the native write promise
     * occupies the lane. Adopted-at-head releases the lane, settles the adoption
     * OUTSIDE it, then re-enqueues; each further genuinely-adopted event is
     * re-settled the same way — no fixed retry count is claimed, and the renderer
     * is never awaited inside the lane. */
    const built = clipService.buildItems({ text: text || undefined, html: html || undefined });
    if (!built.ok) return failed(new Error(built.error));
    for (;;) {
      const out = await clipService.enqueueWrite({
        label: 'clipboard:write#' + seq, items: built.items,
        guard: () => clipboardIntentIdentity(_e.sender, token) && clipboardIntentFrameOk(_e.sender, requestFrame)
          ? (openTransactions.get(_e.sender.id) && openTransactions.get(_e.sender.id).phase === 'adopted' ? 'adopted' : 'ok')
          : 'stale',
        consume: () => clipboardIntentCurrent(_e.sender, token) ? consumeClipboardIntent(_e.sender, token) : false,
      });
      if (out.status === 'committed') break;
      /* canceled (head consume() false) and stale both follow the ORIGINAL terminal
       * contract: retire the captured same token via terminate() — consume only
       * applies while identity still matches, so a newer B is never swallowed and a
       * rollback cannot revive this token. */
      if (out.status === 'canceled') return terminate();
      if (out.status === 'failed') return failed(new Error(out.error));
      if (out.reason === 'stale') return terminate();
      if (_e.sender.isDestroyed()) return canceled();
      if ((await adoptedGate(_e.sender, token)) !== 'proceed') return canceled();
      if (!clipboardIntentFrameOk(_e.sender, requestFrame)) { const r = clipboardIntentRejectFrame(_e.sender, requestFrame, token); dbg('clipboardWrite:canceled', { seq }); return r; }
    }
    /* post-commit owner check IGNORING the consumed flag (clipboardIntentCurrent
     * is unusable after consume by design); a superseded old token keeps the
     * existing canceled shape so the source text is preserved. */
    if (!clipboardIntentOwnerIntactAfterConsume(_e.sender, token)) return canceled();
    dbg('clipboardWrite:committed', { seq, bytes: text.length, hasHtml: !!html });
    return { ok: true, bytes: text.length, hasHtml: !!html };
  } catch (e) { return failed(e); }
});
handle('shell:showItem', (_e, p) => {
  try {
    const target = String(p || "");
    if (!target) return { ok: false, error: "no-path" };
    if (fs.existsSync(target)) { shell.showItemInFolder(target); return { ok: true, opened: "item", path: target }; }
    const dir = path.dirname(target);
    if (fs.existsSync(dir)) { void shell.openPath(dir); return { ok: true, opened: "dir", dir }; }
    return { ok: false, error: "not-found", path: target };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
handle('theme:get', () => ({ mode: state.settings.theme, dark: state.settings.theme === 'dark' || (state.settings.theme === 'system' && nativeTheme.shouldUseDarkColors) }));
handle('theme:set', (_e, mode) => {
  state.settings.theme = mode === 'dark' || mode === 'light' ? mode : 'system';
  saveSettings();
  nativeTheme.themeSource = state.settings.theme === 'system' ? 'system' : state.settings.theme;
  const dark = state.settings.theme === 'dark' || (state.settings.theme === 'system' && nativeTheme.shouldUseDarkColors);
  send('theme', { mode: state.settings.theme, dark });
  return { mode: state.settings.theme, dark };
});
/* 【Typora 社区主题·2026-10-09】选一个 .css 读回全文交给渲染侧。
   为什么默认目录指向 Typora 自己的主题目录：用户想装的通常就是他已经在 Typora 里用的那一份，
   直接停在那儿少点几次。读回上限 4MB（正常人写的主题几百 KB；再大基本是误选）。 */
handle('theme:read', () => appearance.read());
handle('theme:save', (_e, payload) => {
  const r = appearance.save(payload);
  if (r.ok) sendAll('appearance', { revision:r.revision });
  return r;
});
handle('theme:remove', () => {
  const r = appearance.remove();
  if (r.ok) sendAll('appearance', { revision:r.revision });
  return r;
});
handle('font:read', () => appearance.readFonts());
handle('font:save', (_e, patch) => {
  const r = appearance.saveFonts(patch);
  if (r.ok) sendAll('appearance', { revision:r.revision });
  return r;
});
handle('theme:pickCss', async (e) => {
  if (MP_TEST_HOOKS) { const delay=Math.min(1000,Math.max(0,Number(process.env.MP_TEST_THEME_PICK_DELAY_MS)||0)); if(delay) await new Promise(resolve=>setTimeout(resolve,delay)); }
  const testFile = MP_TEST_HOOKS && Object.hasOwn(process.env, 'MP_TEST_THEME_CSS') ? process.env.MP_TEST_THEME_CSS : null;
  const r = testFile !== null ? { canceled:!testFile, filePaths:testFile ? [testFile] : [] } : await dialog.showOpenDialog(windowOf(e), {
    title: '选择 Typora 主题 CSS',
    defaultPath: path.join(app.getPath('appData'), 'Typora', 'themes'),
    filters: [{ name: 'Typora 主题 CSS', extensions: ['css'] }],
    properties: ['openFile'],
  });
  if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
  const file = r.filePaths[0];
  try {
    if (path.extname(file).toLowerCase() !== '.css') return { ok:false, error:'请选择 .css 主题文件' };
    const st = await fsp.stat(file);
    if (st.size > 4 * 1024 * 1024) return { ok: false, error: '主题文件超过 4 MB（请确认选的是 .css）' };
    const raw = await fsp.readFile(file);
    const text = new TextDecoder('utf-8', {fatal:true,ignoreBOM:true}).decode(raw);
    return { ok: true, path: file, name: path.basename(file, path.extname(file)), text };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
handle('doc:dirty', (e, payload) => {
  const S = sessionOf(e.sender), W = windowOf(e);
  let accepted;
  if (typeof payload === 'boolean' && MP_TEST_HOOKS) { S.dirty = payload; accepted = true; }
  else {
    accepted = documents.markDirty(S, payload || {});
    /* CM Live 干净校准（peer-overlap / reload-overlap 阻断修复）：renderer 自称 liveClean 不
       直接采信，主进程证据链齐全才对齐 lastSavedRevision——
         ① client 严格归属（liveEntryFor：窗口/会话对象/documentId/会话路径/主框架全未变）；
           对象式 liveClean:{client,epoch,version} 逐字段与 entry 比对；布尔式 liveClean:true
           不提供任何待信事实，client 由主进程按会话路径自行查找（liveLeaseFor）；
         ② 主进程亲历的 cleanAt（version===savedVersion 的房间头，由已验证 live save /
            peer exchange / 外改采用产生），且 cleanAt.version === entry.version（房间此刻干净）；
         ③ 自称版本必须与 cleanAt/entry 完全一致——房间有任何更新活动或 renderer 落后一轮，
           一律视为竞态，保守不校准；
         ④ payload.revision 与校准时刻的 S.revision 一致且不回退（新输入竞态保守）。
       校准 ⇒ S.dirty=false、S.lastSavedRevision=S.revision：随后 syncDirty(false) 自然保持
       干净（revision===lastSavedRevision），新输入立刻恢复脏标；任何不满足 ⇒ 原 dirty 数学
       原样，不削弱未保存/外改保护。 */
    const lc = payload && payload.liveClean;
    if (accepted && payload && payload.dirty === false && (lc === true || (lc && typeof lc === 'object'))) {
      let entry = null;
      if (typeof lc.client === 'string') entry = liveEntryFor(e.sender, lc.client);
      else if (lc === true) { const lease = liveLeaseFor(e.sender, S.filePath); entry = lease && lease.entry; }
      const clean = entry && entry.cleanAt;
      const epochOk = !entry || !lc.epoch || typeof lc.epoch !== 'string' || lc.epoch === entry.epoch;
      const versionOk = !Number.isSafeInteger(lc.version) || lc.version === clean?.version;
      if (entry && clean && epochOk && versionOk && clean.epoch === entry.epoch
        && clean.version === entry.version
        && Number.isSafeInteger(payload.revision) && payload.revision === S.revision
        && payload.revision >= S.lastSavedRevision) {
        S.lastSavedRevision = S.revision; S.dirty = false;
        entry.cleanRevision = S.revision;                           // 校准时刻的 local revision：H2 落定核对用
        dbg('live:clean-calibrated', { epoch: entry.epoch, version: clean.version, revision: S.revision });
      }
    }
  }
  updateTitle(S, W); return { ok: accepted, documentId: S.documentId, revision: S.revision, dirty: S.dirty };
});
handle('doc:path', (e, filePath, metadata = {}) => {
  const S = sessionOf(e.sender), W = windowOf(e);
  if (filePath === null) {
    if (metadata.documentId !== S.documentId) return { ok: false, code: 'MP_DOC_MISMATCH' };
    if (pdfActive?.owner === e.sender.id) return { ok: false, error: 'PDF 正在导出，请完成或取消后再新建文档' };
    if (!Number.isSafeInteger(metadata.revision)) return { ok: false, code: 'MP_DOC_MISMATCH' };
    return openPath(null, {win: W, session: S}, {documentId: metadata.documentId, revision: metadata.revision});
  } else if (filePath !== S.filePath || (metadata.documentId && metadata.documentId !== S.documentId)) return { ok: false, code: 'MP_DOC_MISMATCH' };
  syncPathUi(S, W); return { ok: true, ...documents.metadata(S) };
});
handle('doc:saved', (e, receipt = {}) => {
  const S = sessionOf(e.sender), W = windowOf(e), saved = S.lastSave;
  if (!saved || receipt.saveId !== saved.id || receipt.documentId !== S.documentId || receipt.revision !== saved.revision || receipt.filePath !== S.filePath) return false;
  syncPathUi(S, W); pushRecent(S.filePath);
  if (W.__pendingClose?.documentId === S.documentId && W.__pendingClose.revision === S.revision && !S.dirty && !S.pendingSaves.size) { W.__pendingClose = null; W.close(); }
  return true;
});
handle('doc:outside-change', async (e, { filePath }) => {
  try {
    const S = sessionOf(e.sender);
    /* CM Live（transport overlay 契约）：本窗口持有该文件的健康 live 租约时，外改探测改走
       权威采用——盘变由房间以远端增量收编（peers 回放为共享编辑）；盘与未保存协同草稿均已
       改变 ⇒ MP_FILE_CONFLICT；未变只回房间头。无租约/失败回退原 mtime/hash 探测。 */
    const lease = liveLeaseFor(e.sender, filePath);
    if (lease) {
      try {
        const adopted = await liveAdoptExternal(lease.client, lease.entry);
        if (adopted && adopted.head && adopted.head.epoch === lease.entry.epoch) {
          return { changed: !!adopted.changed, ...(adopted.missing ? { missing: true } : {}),
            live: { epoch: adopted.head.epoch, version: adopted.head.version, savedVersion: adopted.head.savedVersion, diskHash: adopted.head.diskHash } };
        }
      } catch (err) {
        if (err && err.code === 'MP_FILE_CONFLICT') return { changed: false, error: err.message, code: 'MP_FILE_CONFLICT' };
        dbg('live:outside-adopt-error', { error: String((err && err.message) || err), code: err && err.code });
      }
    }
    return await documents.outsideChange(S, filePath);
  }
  catch (err) { return { changed: false, error: err.message }; }
});

/* ── IPC：导出为文件夹（图片外链，不内联） ──────────────────────────────
 * 通道划分：
 *   export:pickFolder      选目标文件夹（MP_EXPORT_DIR 环境变量可跳过弹窗，供自动化/回归用）
 *   export:prepareAssets   逐张复制图片进 <dir>/assets/，边复制边回报进度；单张失败只降级那一条
 *   export:begin/append/finish/abortHtml   HTML 分块流式落盘（渲染进程不攒整篇字符串）
 */
const exportWriters = new Map();
/** 当前 PDF 导出会话（staging 目录 + 取消位 + 等渲染侧交 HTML 的承诺）；null = 没有 PDF 导出在进行 */
let pdfActive = null;
let pdfSeq = 0;
function pdfStage(e, dir, pdfSessionId) {
  const resolved = typeof dir === 'string' ? path.resolve(dir) : null;
  // Windows may supply TEMP in 8.3 form. Recognize both spellings, while the
  // owned session itself always uses the canonical root captured at creation.
  const reserved = resolved && [pdfActive?.tempRoot || fs.realpathSync.native(app.getPath('temp')), app.getPath('temp')].some(root => {
    const rel = path.relative(root, resolved);
    return rel && !path.isAbsolute(rel) && rel.split(path.sep)[0].toLowerCase().startsWith('markpilot-pdf-');
  });
  if (pdfSessionId === undefined && !reserved) return null;
  const s = pdfActive;
  if (!s || s.canceled || s.closing || s.owner !== e.sender.id || pdfSessionId !== s.id || !resolved || !s.dir || path.relative(s.dir, resolved) !== '') {
    throw failure('MP_EXPORT_CANCELED', 'PDF 导出已结束或取消');
  }
  return s;
}
handle('doc:info', (e) => { const S = sessionOf(e && e.sender); try { dbg('doc:info:read', { wcId: e && e.sender ? e.sender.id : null, isPrimary: S === state, path: (S.filePath || '').split('\\').pop() || null, mapSize: sessions.size }); } catch { } return { filePath: S.filePath, documentId: S.documentId, name: S.filePath ? path.basename(S.filePath) : null }; });
handle('export:pickFolder', async (e, opts = {}) => {
  const S = sessionOf(e.sender), W = windowOf(e);
  if (opts.pdfSessionId !== undefined) {
    if (!pdfActive || pdfActive.canceled || pdfActive.closing || pdfActive.owner !== e.sender.id || pdfActive.id !== opts.pdfSessionId) return { ok: false, canceled: true, code: 'MP_EXPORT_CANCELED', error: 'PDF 导出已结束或取消' };
    if (!pdfActive.dir || pdfActive.pickUsed) return { ok: false, error: 'PDF 正在导出，请稍后再导出文件夹' };
    pdfActive.pickUsed = true; return { ok: true, dir: pdfActive.dir, staging: true };
  }
  if (pdfActive?.owner === e.sender.id) return { ok: false, error: 'PDF 正在导出，请稍后再导出文件夹' };
  const envDir = process.env.MP_EXPORT_DIR;
  if (envDir) { try { await fsp.mkdir(envDir, { recursive: true }); return { ok: true, dir: envDir, auto: true }; } catch (err) { return { ok: false, error: err.message }; } }
  const base = S.filePath ? path.dirname(S.filePath) : app.getPath('documents');
  const r = await dialog.showOpenDialog(W, { title: '导出为文件夹（图片放进 assets/）', defaultPath: opts.defaultPath || base, buttonLabel: '导出到此文件夹', properties: ['openDirectory', 'createDirectory'] });
  return r.canceled || !r.filePaths[0] ? { ok: false, canceled: true } : { ok: true, dir: r.filePaths[0] };
});
handle('export:prepareAssets', async (e, { dir, docPath, refs, concurrency, pdfSessionId } = {}) => {
  const S = sessionOf(e.sender), W = windowOf(e);
  if (!dir) return { ok: false, error: '缺少目标文件夹' };
  try {
    const stage = pdfStage(e, dir, pdfSessionId);
    const pending = exporter.prepareAssets({ dir, docPath: docPath || S.filePath, refs, concurrency, onProgress: p => sendTo(W, 'export:progress', p), ...(stage ? { dataImages: true, isCanceled: () => stage.canceled || stage.closing } : {}) });
    stage?.assetJobs.add(pending);
    try { return await pending; } finally { stage?.assetJobs.delete(pending); }
  } catch (err) { return { ok: false, error: err.message }; }
});
function ownedWriter(e, id) { const w = exportWriters.get(id); return w?.owner === e.sender.id ? w : null; }
handle('export:beginHtml', (e, { dir, name, pdfSessionId } = {}) => {
  sessionOf(e.sender);
  try {
    const stage = pdfStage(e, dir, pdfSessionId);
    if (stage?.htmlWriterCreated) return { ok: false, error: 'PDF 的 HTML 已在生成' };
    const writer = exporter.createHtmlWriter({ dir, name });
    if (stage) { stage.htmlWriterCreated = true; stage.htmlWriter = writer; }
    exportWriters.set(writer.id, { owner: e.sender.id, writer });
    return { ok: true, id: writer.id, file: writer.file };
  } catch (err) { return { ok: false, error: err.message }; }
});
handle('export:appendHtml', async (e, { id, text } = {}) => {
  const entry = ownedWriter(e, id);
  if (!entry) return { ok: false, error: '写流不属于当前窗口或已结束' };
  try { return { ok: true, ...(await entry.writer.write(text)) }; }
  catch (err) { exportWriters.delete(id); await entry.writer.abort().catch(() => {}); return { ok: false, error: err.message }; }
});
handle('export:finishHtml', async (e, { id } = {}) => {
  const entry = ownedWriter(e, id);
  if (!entry) return { ok: false, error: '写流不属于当前窗口或已结束' };
  exportWriters.delete(id);
  try { return await entry.writer.finish(); } catch (err) { await entry.writer.abort().catch(() => {}); return { ok: false, error: err.message }; }
});
handle('export:abortHtml', async (e, { id } = {}) => {
  const entry = ownedWriter(e, id);
  if (!entry) return { ok: false, error: '写流不属于当前窗口或已结束' };
  exportWriters.delete(id); return entry.writer.abort();
});

/* ── IPC：导出为 PDF（复用文件夹版 HTML → 从磁盘上的本地 HTML 打印） ──────────────
 * 为什么不是"直出 PDF"：v2.3.3 的崩法是**整篇 HTML + 全部图片 base64 内联进渲染进程**
 * （同一份图 5–6 份内存副本，696KB 源把 worker RSS 推到 2608MB）。这里反过来：
 *   ① 主进程建 staging 目录 → 引擎跑**同一条**「导出为文件夹」流程（assets/ 相对路径 + 分块写流）
 *      ——这条路的产物已经在便携 EXE 上跑通过（606KB HTML/6.4MB 图，62–77ms）；
 *   ② 打印窗口是**独立隐藏窗口**，`loadFile` 这份本地 HTML，图片由 Chromium 从磁盘异步读；
 *   ③ `printToPDF` → Buffer → 1MB 分片流式写盘（临时文件 + rename）。
 * 渲染进程全程只经手「图片地址清单」与 256KB 的 HTML 块，不持有 base64，也不持有整篇 HTML。
 *
 * 通道：
 *   export:pdf        一次完整流程（选目标 → staging → 要 HTML → 打印 → 写盘 → 清理）；
 *                     返回 {ok,file,bytes,pages,ms,printMs,phases,html,images,gate}
 *   export:pdfCancel  置取消位：阶段边界中断、删半成品 PDF、删 staging
 *   export:htmlDone   渲染侧（host.js 用引擎的文件夹导出写完 HTML 后）回报结果
 * 下行：export:make-html（请渲染侧去写 HTML）；上行：export:progress（复用既有进度通道）
 */
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/** 公式 CSS 的**壳层兜底**（已实现、实测有回归，**默认不启用**；留着是给引擎侧做参考 + 单元可测）。
 *
 *  背景实测：引擎的 buildMathCss() 走 fetch 取 CSS，桌面壳是 file:// 页面，Chromium 禁止 file:// fetch
 *  ⇒ 返回空串（mathCssStat 报 `css-fetch: Failed to fetch`），导出 HTML 里只有 `.katex` 标记没有排版规则。
 *  壳层试过两条兜底路：
 *    ① 把 `url("fonts/…")` 改写成应用内 fonts/ 的绝对 file:// URL → 跨文件字体请求被 CORS 拒，
 *       而 @font-face 的 block 期内文字**不可见**，打印正好落在 block 期 ⇒ 公式整片变空白（有图为证）；
 *    ② 把 20 个 woff2 内联成 data: URL（367KB CSS）→ 同样得到"公式不可见"的渲染结果。
 *  结论：KaTeX 的 HTML 输出依赖 CSS + 字体两件套同时到位，壳层在打印窗口里补不齐（`vlist` 定位也依赖字体度量）。
 *  正确做法在引擎侧：导出时就把 KaTeX CSS 与字体（data: 或随 assets/ 一起落盘）一次做对——编辑器里本来就能排版。
 *  在没有引擎 CSS 的情况下，PDF 里公式是"KaTeX 标记的纯文本形态"：可读、不溢出（见报告视觉判读）。
 */
function mathCssFallback() {
  if (mathCssFallbackCache !== null) return mathCssFallbackCache;
  try {
    const css = fs.readFileSync(path.join(__dirname, 'renderer', 'cm6', 'app.css'), 'utf8');
    const fontDir = path.join(__dirname, 'renderer', 'cm6', 'fonts');
    mathCssFallbackCache = pdfExporter.extractKatexCss(css, { fontDir });
    dbg('mathCssFallback', { bytes: mathCssFallbackCache.length, fontDir });
  } catch (e) {
    mathCssFallbackCache = '';
    dbg('mathCssFallback:error', e.message);
  }
  return mathCssFallbackCache;
}
handle('export:pdf', async (e, opts = {}) => {
  const S = sessionOf(e.sender), W = windowOf(e), t0 = Date.now();
  if (pdfActive) return { ok: false, error: '已有一个 PDF 导出在进行中' };
  const stem = S.filePath ? path.basename(S.filePath, path.extname(S.filePath)) : '未命名';
  const session = { id: 'pdf-' + process.pid + '-' + (++pdfSeq), owner: e.sender.id, documentId: S.documentId, canceled: false, waiter: deferred(), finished:deferred(),abort:new AbortController(),publishing:false,phases: [], dir: null, assetJobs: new Set(), htmlWriter: null };
  pdfActive = session; // Reserve before the first dialog or filesystem await.
  const progress = p => sendTo(W, 'export:progress', p);
  const ownerClosed = () => { if(session.publishing)return;session.canceled = true;session.abort.abort();session.waiter.resolve({ ok: false, canceled: true }); };
  W.once('closed', ownerClosed);
  let dir = null, outFile = opts.outFile || process.env.MP_EXPORT_PDF || null, htmlTimer;
  const mem = pdfExporter.memorySampler(app, { intervalMs: 200 });
  const cleanupStaging = async () => {
    session.closing = true;
    if (!dir) return;
    const target = path.resolve(dir), parent = session.tempRoot;
    if (!parent || path.dirname(target) !== parent || !path.basename(target).startsWith('markpilot-pdf-') || await fsp.realpath(target) !== target) throw new Error('PDF 临时目录超出清理范围');
    await Promise.allSettled([...session.assetJobs]);
    if (session.htmlWriter) {
      const entry = exportWriters.get(session.htmlWriter.id);
      if (entry?.owner === session.owner && entry.writer === session.htmlWriter) exportWriters.delete(session.htmlWriter.id);
      await session.htmlWriter.abort({ remove: !process.env.MP_KEEP_STAGING });
    }
    if (process.env.MP_KEEP_STAGING) return;
    // A terminated Windows print process may release its directory handle a
    // moment after exit. Bound retries so a completed cancel stays a cancel.
    await fsp.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  };
  try {
    progress({ phase: 'pick' });
    if (!outFile) {
      const base = S.filePath ? path.dirname(S.filePath) : app.getPath('documents');
      const r = await dialog.showSaveDialog(W, { title: '导出为 PDF', defaultPath: path.join(base, stem + '.pdf'), filters: [{ name: 'PDF', extensions: ['pdf'] }] });
      if (r.canceled || !r.filePath) { progress({ phase: 'canceled' }); return { ok: false, canceled: true }; }
      outFile = r.filePath;
    }
    if (session.canceled || S.documentId !== session.documentId) { progress({ phase: 'canceled' }); return { ok: false, canceled: true }; }
    outFile = path.resolve(outFile);
    const outputGrant=await chooseExportTarget(outFile,()=>!session.canceled && !e.sender.isDestroyed() && S.documentId===session.documentId);
    await fsp.mkdir(path.dirname(outFile), { recursive: true });
    session.tempRoot = await fsp.realpath(app.getPath('temp'));
    dir = await fsp.mkdtemp(path.join(session.tempRoot, 'markpilot-pdf-')); session.dir = dir;
    mem.start();
    // ③ 请渲染侧用**引擎自己的**文件夹导出流程把 HTML + assets/ 写到 staging
    sendTo(W, 'export:make-html', { id: session.id, documentId: session.documentId, stageDir: dir, name: stem });
    const html = await Promise.race([
      session.waiter.promise,
      new Promise(r => { htmlTimer = setTimeout(() => r({ ok: false, error: '等渲染侧生成 HTML 超时' }), pdfExporter.GATE.HTML_WAIT_MS); }),
    ]);
    if (session.canceled) { await cleanupStaging(); progress({ phase: 'canceled' }); return { ok: false, canceled: true, ms: Date.now() - t0 }; }
    if (!html || !html.ok || !html.file) {
      await cleanupStaging();
      const error = (html && html.error) || '未拿到本地 HTML（引擎的文件夹导出没写出文件）';
      dbg('export:pdf:no-html', error);
      progress({ phase: 'error', error });
      return { ok: false, error, ms: Date.now() - t0 };
    }
    const htmlStat = await fsp.stat(html.file).catch(() => null);
    if (!htmlStat || !htmlStat.size) { await cleanupStaging(); return { ok: false, error: 'staging HTML 不存在或为空' }; }
    dbg('export:pdf:html-ready', { file: html.file, bytes: htmlStat.size, mathCssBytes: (html.mathCss || '').length, ms: Date.now() - t0 });

    // ④ 打印：隐藏窗口 loadFile → 图片 decode 完 → printToPDF → 分片写盘（实现在 export-pdf.js）
    progress({ phase: 'load', file: html.file, bytes: htmlStat.size });
    // 公式 CSS：引擎给的就用引擎的；给不出来（file:// 下 fetch 失败）就用壳层从 app.css 摘的兜底
    const engineCss = typeof html.mathCss === 'string' && html.mathCss.length ? html.mathCss : '';
    // 公式 CSS：**只用引擎给的**。壳层兜底（mathCssFallback）实测有回归（公式在打印里整片不可见），默认关闭。
    const extraCss = engineCss;
    session.mathCssSource = engineCss ? 'engine' : 'none';
    dbg('export:pdf:mathCss', { source: session.mathCssSource, bytes: extraCss.length });
    const r = await pdfProcess.printInWorker({
      app,BrowserWindow, ipcMain, htmlFile: html.file, outFile,signal:session.abort.signal,onPublishing:()=>{session.publishing=true;},
      outputGrant,validateTarget:outputGrant.validate,withPublication:outputGrant.withPublication,commitPublication:outputGrant.commitPublication,
      extraCss,
      /* 【诊断口·2026-10-11】export-pdf.js 的 `o.css` 注释里写明"undefined=用 PRINT_CSS，''/null=不注入"，
         但主进程一直没把它透进来 ✗ ⇒ 只能改代码才能做"打印期样式"的对照臂 ✗。
         补上这一行：`opts.css` 透传 ✓（**只影响打印期注入的样式**，不动磁盘 HTML ✓；
         与 MP_PDF_SHOW / MP_KEEP_STAGING 同族，都是诊断用 ✓）。 */
      ...(opts && 'css' in opts ? { css: opts.css } : {}),
      /* 【KP 排版预算】源 Markdown 长度由渲染侧随 htmlDone 带过来（与 2.x 线同一口径：
         源 ≥300KB 或可排块 ≥1800 就整体跳过精细断行，回退 CSS 两端对齐）。取不到就传 0
         ⇒ 只由"块数"这一个闸门决定，不会因为拿不到长度而误开。 */
      sourceBytes: Number(html.sourceBytes) || 0,
      /* 诊断：把打印窗口显示出来（`MP_PDF_SHOW=1`）。正式路径永远隐藏；这一条只为视觉取证
         ——隐藏窗口无法截图，"排版到底长什么样"必须能被人看见一次。 */
      ...(process.env.MP_PDF_SHOW === '1' ? { showWindow: true } : {}),
      isCanceled: () => session.canceled,
      onPhase: (p) => { session.phases.push(p); progress({ phase: p.phase, ms: p.ms, bytes: p.bytes, done: p.done, pages: p.pages }); },
    });
    if (r.canceled) {
      await cleanupStaging();
      progress({ phase: 'canceled' });
      return { ok: false, canceled: true, worker:r.worker||null,ms: Date.now() - t0, phases: session.phases };
    }
    const imgPhase = session.phases.find((p) => p.phase === 'images') || {};
    const memReport = {...mem.stop(),scope:process.platform==='win32'?'editor-processes':'application-processes'};
    const result = {
      ok: true, file: outFile, bytes: r.bytes, pages: r.pages,
      ms: Date.now() - t0, printMs: r.ms, chunks: r.chunks,
      html: { file: html.file, bytes: htmlStat.size, relImages: r.html.relImages, dataImages: r.html.dataImages, remoteImages: r.html.remoteImages, tables: r.html.tables, mathBlocks: r.html.mathBlocks },
      images: { total: imgPhase.images, complete: imgPhase.complete, natural: imgPhase.natural, broken: imgPhase.broken, ms: imgPhase.ms },
      gate: r.gate, memory: memReport, phases: session.phases,
      kp: r.kp || null,          // Knuth–Plass 排版统计（applied/lines/blocks/budgetSkipped/error）
      worker:r.worker||null,
      /* 公式 CSS 的来源与字节数：此前这条链静默丢失 mathCss（PDF 里公式没排版），
         把这两项放进结果里，探针/报告能直接断言"引擎的公式样式确实进了打印窗口"。 */
      mathCss: { source: session.mathCssSource, bytes: extraCss.length },
    };
    dbg('export:pdf:done', { file: outFile, bytes: r.bytes, pages: r.pages, ms: result.ms, printMs: r.ms, images: result.images, memPeakMB: memReport.peakMB });
    progress({ phase: 'cleanup' });
    await cleanupStaging();
    progress({ phase: 'done', file: outFile, bytes: r.bytes, pages: r.pages, ms: result.ms });
    return result;
  } catch (err) {
    dbg('export:pdf:error', err.message);
    if(!err.preserveStage)await cleanupStaging().catch(e => dbg('export:pdf:cleanup-error', e.message));
    progress({ phase: 'error', error: err.message });
    return { ok: false, error: err.message, code: err.code, worker:err.worker||null,ms: Date.now() - t0, phases: session.phases };
  } finally {
    clearTimeout(htmlTimer); W.removeListener('closed', ownerClosed);
    if (pdfActive === session) pdfActive = null;
    mem.stop();
    session.finished.resolve();
  }
});
handle('export:pdfCancel', e => {
  if (!pdfActive) return { ok: false, error: '没有进行中的 PDF 导出' };
  if (pdfActive.owner !== e.sender.id) return { ok: false, error: 'PDF 导出不属于当前窗口' };
  if(pdfActive.publishing)return {ok:false,publishing:true,error:'PDF 正在完成保存'};
  pdfActive.canceled = true;
  pdfActive.abort.abort();
  dbg('export:pdf:cancel', { id: pdfActive.id });
  try { pdfActive.waiter.resolve({ ok: false, canceled: true }); } catch { /* 已 resolve */ }
  return { ok: true, id: pdfActive.id };
});
handle('export:htmlDone', (e, o = {}) => {
  const s = pdfActive;
  if (!s || o.id !== s.id || s.owner !== e.sender.id) return { ok: false, error: 'PDF 会话不存在（可能已结束）' };
  if (o.ok && (!s.dir || !o.file || path.dirname(path.resolve(o.file)) !== s.dir)) return { ok: false, error: 'PDF 的 HTML 不属于本次临时目录' };
  dbg('export:htmlDone', { id: o.id, ok: !!o.ok, file: o.file || null, error: o.error || null });
  /* 【★ 2026-10-09 修·丢字段】改前这里只透传 {ok,file,error,mode}，把渲染侧一起送来的
     `mathCss` 与 `sourceBytes` **静默丢掉**：
       · `mathCss` 丢了 ⇒ 打印窗口拿不到 KaTeX 类样式 ⇒ **PDF 里的公式只有结构没有排版**
         （第 1260 行读的就是 `html.mathCss`，永远读到 undefined ⇒ session.mathCssSource 恒为 'none'）；
       · `sourceBytes` 丢了 ⇒ KP 排版的"源 ≥300KB 跳过"闸门形同虚设（只剩块数闸门）。
     教训与 AGENTS 错-1/错-4 同族：**字段在管道里被静默截断**，读数看着正常、功能却少一半。
     这里改成把需要的字段显式列全（不整体透传：避免渲染侧多送的东西无声进入打印流程）。 */
  try {
    s.waiter.resolve({
      ok: !!o.ok, file: o.file || null, error: o.error || null, mode: o.mode || null,
      mathCss: typeof o.mathCss === 'string' && o.mathCss ? o.mathCss : null,
      mathCssError: o.mathCssError || null,
      sourceBytes: Number(o.sourceBytes) || 0,
    });
  } catch { /* 已 resolve */ }
  return { ok: true };
});

function updateTitle(S, W) {
  if (!W || W.isDestroyed()) return;
  const name = S.filePath ? path.basename(S.filePath) : '未命名';
  W.setTitle(`${S.dirty ? '● ' : ''}${name} — MarkPilot`);
}

nativeTheme.on('updated', () => {
  if (state.settings.theme !== 'system') return;
  send('theme', { mode: 'system', dark: nativeTheme.shouldUseDarkColors });
});

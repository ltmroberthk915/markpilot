// dsh-bridge.js — MarkPilot CM6 renderer 在 DSH 右侧栏 iframe 里的宿主桥（文档协议 v2，兼容 v1 外壳消息）。
//
// 契约：
//   上行 iframe → 父窗口：{ __dshmd:true, dir:'up',   type, content }
//   下行 父窗口 → iframe：{ __dshmd:true, dir:'down', type, content }
//   上行类型：bridge-ready | init | change | text | insert-to-chat | host-invoke | openLink | manual-save
//             | live-exchange | live-leave | live-flush-result | live-error | live-status
//   下行类型：open | setValue | requestText | theme | toast | host-result
//             | live-bind | live-unbind | live-flush | live-refresh | live-exchange-result
//
// 为什么桥必须早于 cm6/app.js 加载：引擎在脚本尾部同步调用 window.handler.on("open"…)/
// .on("setValue"…)/.on("requestText"…) 注册下行处理，并在同一尾巴里 emit("init")。桥晚到
// 会让 open 落在没有监听者的窗口里（实测坑），所以 index.html 把本文件放在 app.js 之前。
//
// 单一权威：CM6 持有正文、选区与历史。本桥以原子应用回执确认会话版本，
// 转发连续增量和带请求身份的快照；仅保留最近一次应用请求用于幂等，不另计编辑版本。
//
// 皮肤级事件（theme/toast）不走 window.handler 的事件表（那是引擎的单监听表，后注册会
// 覆盖先注册），改用 window 上的 CustomEvent：dshmd:theme / dshmd:toast。
(function () {
  'use strict';
  if (window.__dshBridgeInstalled) return;
  window.__dshBridgeInstalled = true;

  // 与旧 vscode/vditor 壳同形的宿主判定位；engine 不读这两个标志，留给同仓旧渲染器兼容。
  window.__dshHost = true;
  window.__vscodeHost = false;

  var liveHostMode = null;
  var WATCHDOG_MS = 2000;
  var WATCHDOG_MAX_TICKS = 30;   // 60s 后停：宿主若始终不回 open，继续发只是噪音

  var handlers = Object.create(null);   // type -> [fn]（引擎每型一个，这里多监听也不互相踩）
  var hostPending = new Map();          // hostApi.invoke 的 RPC 等待表
  var hostSequence = 0;
  var toastTimer = null;
  var watchdog = null;
  var watchdogTicks = 0;
  var handshakeSatisfied = false;
  var pendingThemeApply = false;
  var themeDark = null;

  function send(type, content) {
    try {
      window.parent.postMessage({ __dshmd: true, dir: 'up', type: type, content: content }, '*');
    } catch (error) { /* 父窗口不在（独立打开）时静默 */ }
  }

  function emitSkin(type, detail) {
    try { window.dispatchEvent(new CustomEvent('dshmd:' + type, { detail: detail })); } catch (error) { /* 老内核无 CustomEvent */ }
  }

  function normalizeDark(content) {
    if (content && typeof content === 'object') {
      if (typeof content.dark === 'boolean') return content.dark;
      content = content.theme || content.mode;
    }
    if (typeof content === 'boolean') return content;
    return content === 'dark' ? true : content === 'light' ? false : null;
  }

  // Skin state follows the engine's actual mode, without writing its palette.
  var lastSkinDark = null;
  function syncSkinTheme() {
    var root = document.documentElement;
    if (!root) return;
    var mode = root.dataset && root.dataset.mode;
    var dark = mode === 'dark' ? true : mode === 'light' ? false : themeDark;
    if (dark === null) return;
    var value = dark ? 'dark' : 'light';
    if (root.dataset.dshTheme !== value) root.dataset.dshTheme = value;
    if (root.style.colorScheme !== value) root.style.colorScheme = value;
    if (lastSkinDark !== dark) {
      lastSkinDark = dark;
      emitSkin('theme', { dark: dark });
    }
    syncSurface();
  }
  // 用户显式选择的编辑主题（engine 的 ce() 写入 editor-theme）；宿主主题切换只切同族明暗。
  var appearance = { transparent: true, known: false };
  function storedEngineTheme() {
    try { return localStorage.getItem('editor-theme') || ''; } catch (error) { return ''; }
  }
  function engineThemeForHostMode(dark) {
    var api = window.mpTheme;
    var current = storedEngineTheme();
    if (api && typeof api.has === 'function' && current && api.has(current)) {
      var meta = typeof api.byId === 'function' ? api.byId(current) : null;
      if (!meta || !!meta.dark === !!dark) return current;
      if (typeof api.sibling === 'function') {
        var sibling = api.sibling(current);
        if (sibling && (!api.has || api.has(sibling))) return sibling;
      }
      return current;   // 没有同族主题时保留用户选择，不改配色族
    }
    return dark ? 'telari-dark' : 'telari-light';
  }
  function applyEngineTheme(dark) {
    var id = engineThemeForHostMode(dark);
    var api = window.mpTheme;
    try {
      if (api && typeof api.apply === 'function' && (!api.has || api.has(id))) { api.apply(id); return true; }
      var engine = window.mpEngine;
      if (engine && typeof engine.setTheme === 'function') { engine.setTheme(id); return true; }
    } catch (error) { /* 主题未注册时忽略 */ }
    return false;
  }
  // 文章配方直接给正文着色。普通阅读则能在不改 data-mode 的情况下替换纸色和字色。
  // 只读取引擎已写入的值，不在键入/换肤时扫描编辑器或强制计算布局。
  function darkToken(value) {
    var hex = String(value || '').trim();
    if (!/^#(?:[a-f\d]{3}|[a-f\d]{6})$/i.test(hex)) return null;
    if (hex.length === 4) hex = hex.replace(/[a-f\d]/gi, '$&$&');
    var rgb = parseInt(hex.slice(1), 16);
    return (rgb >> 16) * 299 + ((rgb >> 8) & 255) * 587 + (rgb & 255) * 114 < 128000;
  }
  function paperMode(root) {
    var data = root.dataset;
    if (!data || data.mpUserTheme === '1') return null;
    if (data.mpArticleRecipe) return data.mpArticleVariant;
    if (!root.style || !root.style.getPropertyValue) return null;
    var bg = darkToken(root.style.getPropertyValue('--mp-bg'));
    var fg = darkToken(root.style.getPropertyValue('--mp-fg'));
    if (bg === null || fg === null || bg === fg) return null;
    return bg ? 'dark' : 'light';
  }

  // data-mp-transparent 只记偏好，data-mp-surface 才决定本帧能否透出宿主。
  // 宿主 iframe 是同源的。缺少父框、主题未确认、任一侧进入全屏时保留引擎纸面。
  function canRevealHost(root) {
    if (!appearance.transparent || !liveHostMode || document.fullscreenElement || window.parent === window) return false;
    var frame = window.frameElement;
    if (!frame || !frame.ownerDocument) return false;
    var full = frame.ownerDocument.fullscreenElement;
    if (full && (full === frame || full.contains(frame))) return false;
    return paperMode(root) === liveHostMode;
  }
  function syncSurface() {
    var root = document.documentElement;
    if (!root || !appearance.known) return;
    var pref = appearance.transparent ? 'on' : 'off';
    var surface = canRevealHost(root) ? 'host' : 'paper';
    if (root.getAttribute('data-mp-transparent') !== pref) root.setAttribute('data-mp-transparent', pref);
    if (root.getAttribute('data-mp-surface') !== surface) root.setAttribute('data-mp-surface', surface);
  }

  function applyAppearance(content) {
    if (!content || typeof content.transparent !== 'boolean') return;
    appearance.transparent = content.transparent !== false;
    appearance.known = true;
    var root = document.documentElement;
    if (!root) return;
    syncSurface();
    if (typeof content.workbenchCollapsed === 'boolean') {
      var controls = content.workbenchCollapsed ? '1' : '0';
      if (root.getAttribute('data-mp-workbench-collapsed') !== controls) root.setAttribute('data-mp-workbench-collapsed', controls);
    }
  }
  var skinThemeObserver = null;
  function installSkinThemeObserver() {
    if (skinThemeObserver || typeof MutationObserver !== 'function' || !document.documentElement) return;
    skinThemeObserver = new MutationObserver(syncSkinTheme);
    skinThemeObserver.observe(document.documentElement, {
      attributes: true, attributeFilter: ['data-mode', 'data-editor-theme', 'data-mp-article-recipe',
        'data-mp-article-variant', 'data-mp-user-theme', 'data-mp-reading', 'style']
    });
    var parentDoc = window.frameElement && window.frameElement.ownerDocument;
    document.addEventListener('fullscreenchange', syncSurface);
    if (parentDoc) parentDoc.addEventListener('fullscreenchange', syncSurface);
    window.addEventListener('pageshow', syncSurface);
    window.addEventListener('pagehide', function (event) {
      if (event.persisted) return;
      document.removeEventListener('fullscreenchange', syncSurface);
      if (parentDoc) parentDoc.removeEventListener('fullscreenchange', syncSurface);
      window.removeEventListener('pageshow', syncSurface);
      if (skinThemeObserver) skinThemeObserver.disconnect();
      skinThemeObserver = null;
    });
  }
  function applyHostTheme(dark) {
    themeDark = !!dark;
    // 主题登记表是 --mp-bg / --mp-fg 的唯一写者，保持阅读与自选主题的原色。
    try { localStorage.setItem('dshmd-theme', dark ? 'dark' : 'light'); } catch (error) { /* 无存储 */ }
    // 只切用户主题的同族明暗；不再用 telari 默认覆盖用户选择。
    if (applyEngineTheme(dark)) pendingThemeApply = false;
    else pendingThemeApply = true;   // 引擎 boot 之后补一次
    syncSkinTheme();
  }

  var embedPrefsReady = false;
  function applyEmbedDefaults() {
    var engine = window.mpEngine;
    if (embedPrefsReady || !engine || typeof engine.setPref !== 'function') return;
    try {
      // A new embedded editor uses its available pane; explicit user widths win.
      if (localStorage.getItem('mp-pref-pageWidth') === null) engine.setPref('pageWidth', 100);
      embedPrefsReady = true;
    } catch (error) { /* no persistent storage: leave the engine preference alone */ }
  }

  // boot 完成（= 引擎已处理过 down open）后补应用一次挂起的主题。
  function maybeApplyPendingTheme() {
    applyEmbedDefaults();
    if (!pendingThemeApply || themeDark === null) return;
    if (!applyEngineTheme(themeDark)) return;
    pendingThemeApply = false;
    syncSurface();
  }

  function showToast(content) {
    var text = typeof content === 'string' ? content
      : (content && typeof content.text === 'string' ? content.text : (content == null ? '' : String(content)));
    if (!text) return;
    // 引擎自带 toast 层（mpExtras.toast）：有就用它，观感/层级与产品一致。
    try {
      if (window.mpExtras && typeof window.mpExtras.toast === 'function') {
        window.mpExtras.toast(text);
        return;
      }
    } catch (error) { /* 引擎 toast 失败则回落 */ }
    var el = document.getElementById('dsh-md-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'dsh-md-toast';
      (document.body || document.documentElement).appendChild(el);
    }
    el.textContent = text;
    el.setAttribute('data-on', '1');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastTimer = null;
      var node = document.getElementById('dsh-md-toast');
      if (node) node.setAttribute('data-on', '0');
    }, 2600);
  }

  function armWatchdog() {
    if (watchdog || handshakeSatisfied) return;
    watchdogTicks = 0;
    watchdog = setInterval(function () {
      watchdogTicks += 1;
      if (handshakeSatisfied || watchdogTicks > WATCHDOG_MAX_TICKS) {
        stopWatchdog();
        return;
      }
      // 引擎重发 init：宿主对重复 init 幂等（maybeBoot 有 opened/booting 闸），
      // boot 失败也能借它自愈重试。这是握手自愈，不是轮询文档状态。
      send('init', { again: true });
    }, WATCHDOG_MS);
  }

  function stopWatchdog() {
    if (watchdog) { clearInterval(watchdog); watchdog = null; }
  }

  /* ── 文档相对路径图：把 <base> 指到宿主的本地图片路由 ─────────────────────────
   * 为什么必须由桥来做：引擎只在收到 `mp:docdir` 时才自己设 <base>，而那条通道在桌面壳里
   * 拼的是 file://；DSH 的编辑面是 **http 源**，CSP 的 img-src 不含 file:，Chromium 也不许
   * http 页面加载 file:// 子资源 ⇒ 相对路径图必然「图片加载失败」（实测就是这个现象）。
   * 桥改成等价语义：基准 = 宿主 /img/ 路由 + 文档目录，于是引擎发出的相对 src 落到同一路由。
   * 规则（与 lib/index.js 的 decodeImageRequestPath 对齐）：
   *   · 目录按 / 逐段 percent-encode 并保留分隔符 ⇒ 空格/中文/#?% 全部安全；
   *   · `../` 由浏览器按 RFC 3986 自己归一化，宿主拿到的已经是规整的绝对路径；
   *   · 没有目录（未命名文档 / 宿主没给 rootPath）⇒ 退回 ./，保持现状，不崩不抛。 */
  var IMG_ROUTE = (function () {
    try {
      var matched = /^(.*\/)renderer-cm6\/[^/]*$/.exec(location.pathname);
      if (matched) return matched[1] + 'img/';
    } catch (error) { /* 老内核没有 location.pathname */ }
    return '/dsh-markdown-editor-typora/img/';
  })();

  function encodeLocalDir(dir) {
    return String(dir).split('/').map(function (segment) {
      return encodeURIComponent(segment).replace(/[!'()*]/g, function (ch) {
        return '%' + ch.charCodeAt(0).toString(16).toUpperCase();
      });
    }).join('/');
  }

  function applyDocBase(rootPath) {
    var dir = typeof rootPath === 'string' ? rootPath.replace(/\\/g, '/').replace(/\/+$/, '') : '';
    // 只认"盘符绝对目录"：`.` / 相对形态 / 空串一律当作没有目录（directoryOf("a.md") 会给 "."，
    // 那种情况设 base 反而会静默落到 img/./ 上）。UNC 目录暂不支持（未实测，宁可不设）。
    if (!/^[A-Za-z]:(\/|$)/.test(dir)) dir = '';
    /* 引擎的导出/粘贴/图片内联都读 `window.__mpDocDir`（EXE 由壳层写）。
       这里同步一份原生目录（正斜杠）；没有目录就写空串，绝不让旧目录留在
       新文档上。相对图片仍由下面那个 /img/ base 负责显示。 */
    try { window.__mpDocDir = dir; } catch (ignored) { /* 无 window 时忽略 */ }
    var href = dir ? IMG_ROUTE + encodeLocalDir(dir) + '/' : './';
    try {
      // 只改写**自己**那个 base：引擎的 `base[data-mp-docbase]` 一旦出现（它插在 head.firstChild）
      // 才是树序第一个、真正生效的那个；抢着改它等于替引擎做决定，宁可让 verifyDocBase 报警。
      var base = document.querySelector('base[data-dsh-docbase]')
        || document.querySelector('base:not([data-mp-docbase])');
      if (!base) {
        base = document.createElement('base');
        base.setAttribute('data-dsh-docbase', '1');
        (document.head || document.documentElement).insertBefore(base, document.head ? document.head.firstChild : null);
      }
      if (base.getAttribute('href') !== href) base.setAttribute('href', href);
      verifyDocBase(href);
      return href;
    } catch (error) {
      return null;
    }
  }

  /* base 的**唯一写者**断言（只在异常时打一条 console.error，不抢写、不重试）：
   * HTML 规范下多个 <base> 只有树序第一个生效；引擎将来若补上 `mp:docdir` 通道，
   * 它会往 head.firstChild 插一个 file:// 的 base（main.js mpSetDocPath）抢先夺权 ⇒
   * 本桥的基准静默失效、图又裂。那属于"看起来修好了其实没有"，必须留一条可检索的证据。 */
  var baseWarned = false;
  function verifyDocBase(expected) {
    if (baseWarned) return;
    try {
      var bases = document.querySelectorAll('base');
      var actual = document.baseURI;
      var want = new URL(expected, location.href).href;
      if (actual !== want || bases.length !== 1) {
        baseWarned = true;
        try {
          console.error('[dsh-bridge] <base> 未按预期生效：base 数量=' + bases.length
            + ' 期望=' + want + ' 实际=' + actual);
        } catch (ignored) { /* 无 console */ }
      }
    } catch (error) { /* 老内核：忽略 */ }
  }

  /* 图片路由能力探测（每个 iframe 只探一次，结果缓存）。
   * 为什么要探：插件升级后宿主进程可能还是旧代码（没有 /img/ 路由）。
   * 判据用**两种宿主对同一个"合法但不存在"图片路径的不同答法**：
   *   新宿主：serveImageFile 里 stat ENOENT ⇒ 404 + text/plain（"not found"）；
   *   旧宿主：prefix 路由把未知路径落到 sendJson 兜底 ⇒ 404 + application/json。
   * ★ 必须有超时：这条探测挡在 open 派发之前，宿主若挂住（半死连接/排队），编辑面会永远空白，
   *   而看门狗在本分支已经停掉、父侧 doc.opened 也已置位 ⇒ 没有任何重试路径（错-53 的同族）。
   *   超时/网络错误一律按"本次不可用"处理（基准退回 ./，与修复前一致），且**不缓存**失败，
   *   下一次 open 还能再试；只有"明确 404+json"才缓存 false。 */
  var IMAGE_ROUTE_PROBE_MS = 2000;
  var imageRouteReady = null;
  function routeProbeFailed() {
    imageRouteReady = null;      // 断网/超时/异常都可能是瞬时的：别把 iframe 永久钉在"不可用"
    return false;
  }
  function resolveImageRoute() {
    if (typeof imageRouteReady === 'boolean') return Promise.resolve(imageRouteReady);
    if (imageRouteReady) return imageRouteReady;         // 探测进行中：复用同一个 Promise
    if (typeof fetch !== 'function' || typeof AbortController !== 'function') {
      imageRouteReady = false;
      return Promise.resolve(false);
    }
    var controller = new AbortController();
    var timer = setTimeout(function () {
      try { controller.abort(); } catch (error) { /* 老内核 */ }
    }, IMAGE_ROUTE_PROBE_MS);
    imageRouteReady = fetch(IMG_ROUTE + 'C%3A/__dshmd_probe__/probe.png', {
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(function (res) {
        var type = '';
        try { type = String((res.headers && res.headers.get('content-type')) || ''); } catch (error) { type = ''; }
        var ready;
        if (res && res.status === 404 && type.indexOf('text/plain') === 0) ready = true;      // 新宿主
        else if (res && res.status === 404 && type.indexOf('application/json') === 0) ready = false; // 旧宿主（确定性）
        else return routeProbeFailed();                                                       // 其它形态：本次不用，下次再试
        imageRouteReady = ready;
        return ready;
      })
      .catch(routeProbeFailed)
      .then(function (value) { clearTimeout(timer); return value; });
    return imageRouteReady;
  }

  function runHandlers(type, content) {
    var list = handlers[type];
    if (!list) return;
    for (var i = 0; i < list.length; i += 1) {
      try { list[i](content); } catch (error) {
        // 引擎 handler 抛错不许拖垮桥：留给宿主控制台一条可检索的日志。
        try { console.error('[dsh-bridge] handler failed:', type, error); } catch (ignored) { /* 无 console */ }
      }
    }
  }

  /** 最近一次 open 的链路自证（不缓存文档，只记"探测成没成、耗时、当时的 base"）。 */
  var openTrace = null;

  var boundDocToken = null, lastApply = null, applyFlight = null;
  var lastRequest = null, maxApplySerial = 0, readingClient = null, boundReadingSession = null;
  function sessionNow() { return window.mpEngine && window.mpEngine.documentSession(); }
  function sameSession(a,b) { return !!a && !!b && a.epoch===b.epoch && a.sourceRevision===b.sourceRevision; }
  /* Reading position uses the same host-neutral coordinator as the desktop
     (renderer-cm6/reading-position-client.js, synced by sync-host).  The bridge
     only maps its engine callbacks to the protocol-v2 parent messages. */
  function readingSend(payload, final) {
    if (!boundDocToken || !payload) return;
    send('reading-position', { protocol: 2, docToken: boundDocToken, sessionId: boundReadingSession,
      anchor: payload.anchor, reason: payload.reason || 'scroll', seq: payload.seq,
      at: payload.at ?? payload.sampleAt, ...(final ? { final: true } : {}) });
  }
  function ensureReadingClient() {
    if (readingClient) return readingClient;
    if (!window.MPReadingClient || typeof window.MPReadingClient.createReadingClient !== 'function' || !window.mpEngine) return null;
    readingClient = window.MPReadingClient.createReadingClient({
      getEngine: function () { return window.mpEngine; },
      load: function () { return Promise.resolve(null); },
      save: function (payload) { readingSend(payload, false); return Promise.resolve({ ok: true, value: { stored: true } }); },
      flush: function (payload) { readingSend(payload, true); return { ok: true }; },
      release: function () {
        if (boundDocToken && boundReadingSession)
          send('reading-release', { protocol: 2, docToken: boundDocToken, sessionId: boundReadingSession });
        return Promise.resolve();
      },
      onError: function () { /* persistence failures are silent by design */ },
    });
    readingClient.attach({ path: boundDocToken || 'document',
      documentId: boundReadingSession || boundDocToken, restore: false });
    return readingClient;
  }
  function handleReadingControl(type, content) {
    if (!boundDocToken || !content || content.docToken !== boundDocToken) return;
    if (Object.prototype.hasOwnProperty.call(content, 'sessionId'))
      boundReadingSession = typeof content.sessionId === 'string' && content.sessionId ? content.sessionId : null;
    var engine = window.mpEngine;
    if (!engine) return;
    if (type === 'reading-flush') {
      var client = ensureReadingClient();
      if (client) {
        var flushed = client.flush('flush', { sync: true });
        if (flushed && flushed.anchor) readingSend(flushed, true);
        return;
      }
      var captured = typeof engine.flushReadingPosition === 'function' ? engine.flushReadingPosition() : null;
      if (captured && captured.anchor) readingSend(captured, true);
      return;
    }
    if (type === 'reading-arm') { ensureReadingClient(); return; }
    if (type !== 'reading-anchor') return;
    var reader = ensureReadingClient();
    if (reader) { reader.restore(content.anchor); return; }
    Promise.resolve()
      .then(function () { return engine.applyReadingPosition ? engine.applyReadingPosition(content.anchor) : null; })
      .catch(function () { return null; })
      .then(function () { try { engine.armReadingPosition?.(); } catch (error) { /* engine gone */ } });
  }
  window.addEventListener('pagehide', function () {
    if (!window.mpEngine || !boundDocToken) return;
    if (readingClient) { try { readingClient.detach({ flush: true, release: true }); } catch (error) { /* closing must not throw */ } return; }
    try {
      var captured = window.mpEngine.flushReadingPosition?.();
      if (captured && captured.anchor) readingSend(captured, true);
    } catch (error) { /* closing must not throw */ }
  });
  function applicationResult(request,applied,reason) {
    return {protocol:2,docToken:request.docToken,applyId:request.applyId,applied:applied,reason:reason||null,session:sessionNow()||null,composing:!!window.mpEngine?.isComposing?.()};
  }
  function prepareDocumentInteraction() {
    var interaction = window.__dshInteraction;
    if (!interaction || typeof interaction.beforeDocumentChange !== 'function') return true;
    try {
      if (interaction.beforeDocumentChange() !== false) return true;
      // A released foreign reading mode may continue. Only an owned lease
      // that could not finish blocks document application.
      return typeof interaction.snapshot === 'function' && !interaction.snapshot().active;
    } catch (error) { return false; }
  }
  async function applyDocument(type,request) {
    if (!request.docToken || !request.applyId || typeof request.content!=='string' || !Number.isSafeInteger(request.serial)) return;
    var previous=lastRequest?.applyId===request.applyId?lastRequest:null;
    if(previous){
      if(previous.docToken===request.docToken && previous.content===request.content && previous.kind===request.kind && JSON.stringify(previous.expected)===JSON.stringify(request.expected)) send('apply-result',previous.result);
      else send('apply-result',applicationResult(request,false,'id-reused'));
      return;
    }
    if(applyFlight){
      if(applyFlight.applyId===request.applyId) return;
      send('apply-result',applicationResult(request,false,'busy'));return;
    }
    if(boundDocToken && boundDocToken!==request.docToken){send('apply-result',applicationResult(request,false,'owner'));return;}
    if(request.serial<=maxApplySerial){send('apply-result',applicationResult(request,false,'old-serial'));return;}
    maxApplySerial=request.serial;
    applyFlight=request;
    var result;
    try{
      if(type==='open'){
        if(boundDocToken || window.mpEngine || request.expected!==null) throw Error('already-open');
        var ready=await resolveImageRoute();
        if(applyFlight!==request)throw Error('superseded');
        applyDocBase(ready?(request.rootPath||''):'');
        var list=handlers.open||[];
        if(!list.length)throw Error('not-ready');
        if(!prepareDocumentInteraction())throw Error('interaction-busy');
        for(var i=0;i<list.length;i++)list[i]({content:request.content,rootPath:request.rootPath});
        if(!window.mpEngine || !sessionNow())throw Error('boot-failed');
        boundDocToken=request.docToken;
        ensureReadingClient();
        queueMicrotask(maybeApplyPendingTheme);
      }else{
        if(!boundDocToken || !sameSession(request.expected,sessionNow()))throw Error('stale');
        if(!prepareDocumentInteraction())throw Error('interaction-busy');
        var ticket=window.mpEngine.commands.capture({flush:false});
        if(!ticket)throw Error('composing');
        if(!window.mpEngine.setValue(request.content,ticket))throw Error('rejected');
      }
      result=applicationResult(request,true,null);
      lastApply={applyId:request.applyId,session:result.session,kind:request.kind};
      handshakeSatisfied=true;stopWatchdog();
    }catch(error){result=applicationResult(request,false,String(error?.message||error));}
    finally{applyFlight=null;}
    lastRequest={applyId:request.applyId,docToken:request.docToken,content:request.content,kind:request.kind,expected:request.expected,result:result};
    // Keep only the last successful/current request payload reference. Failed
    // requests cannot later be retried under the same id after user input.
    send('apply-result',result);
  }
  function sendSnapshot(request){
    if(request.docToken!==boundDocToken || !request.id || !window.mpEngine)return;
    send('text',{protocol:2,docToken:boundDocToken,id:request.id,session:sessionNow(),lastApply:lastApply,
      composing:!!window.mpEngine.isComposing?.(),text:window.mpEngine.getValue()});
  }
  function publishUpdate(update,beforeSession,composing,remoteGroupId){
    if(!boundDocToken || applyFlight || !update.docChanged)return false;
    var changes=[];
    update.changes.iterChanges(function(from,to,_a,_b,inserted){changes.push({from:from,to:to,insert:inserted.toString()});});
    send('document-delta',{protocol:2,docToken:boundDocToken,before:beforeSession,after:sessionNow(),
      beforeLength:update.startState.doc.length,afterLength:update.state.doc.length,changes:changes,composing:!!composing,lastApply:lastApply,
      ...(arguments.length >= 4 ? {remoteGroupId:remoteGroupId} : {})});
    return true;
  }
  function publishComposition(composing){
    if(boundDocToken)send('composition',{protocol:2,docToken:boundDocToken,session:sessionNow(),composing:!!composing});
  }

  /* ── live 会话中继（协议 v2；引擎 facade mpEngine.liveDocument 的传输桥）────
   * 桥不做 OT、不建第二套协同状态机：排序/变基/撤销隔离全部由引擎 facade
   * （desktop 房间实现，Transaction.remote + addToHistory:false 非历史项）承担。
   * 桥的职责只有三件：
   *   ① join 的会话票由父窗口 open(live:true) 回执供给（live-bind 下行），
   *      transport.join() 直接兑现，不再发第二次 open；
   *   ② exchange/leave 经 postMessage 上行、由父窗口 POST /api/live 应答，
   *      应答归一为 facade 期望的形状（{epoch,version,...} 或 {ok:false,error:String,code}）；
   *   ③ 引擎 facade 缺席（旧引擎构建）时上报 MP_LIVE_FACADE_MISSING，
   *      父窗口回落单窗口安全模式 —— 绝不静默假装已同步。 */
  var liveBound = null;   // { docToken, nextId, pending:Map<id,resolve> }
  function liveTicketOf(content) {
    // 房间票：epoch 是 LiveDocuments rooms.epoch 的 UUID 字符串；version 是整数。
    // 引擎 documentSession 的数字 epoch 是另一条契约（sameSession/expected），互不混用。
    var t = content && content.live;
    return t && typeof t === 'object' && typeof t.client === 'string' && t.client
      && typeof t.epoch === 'string' && t.epoch
      && Number.isSafeInteger(t.version) ? t : null;
  }
  function liveNormalize(response) {
    if (!response || typeof response !== 'object')
      return { ok: false, error: '共享编辑服务没有响应', code: 'MP_LIVE_TRANSPORT' };
    if (response.ok === false) {
      var error = response.error, code = response.code;
      if (error && typeof error === 'object') { code = code || error.code; error = error.message; }
      return { ok: false, error: String(error || '共享编辑服务错误'), code: String(code || 'MP_LIVE_TRANSPORT') };
    }
    if (response.ok === true) {
      // API.md §2 ExchangeResult：成功形状必须带 ok:true；宿主 {ok,value} 信封在此归一。
      var inner = response.value;
      if (!inner || typeof inner !== 'object') return { ok: false, error: '空的共享编辑回执', code: 'MP_LIVE_TRANSPORT' };
      return inner.ok === true || inner.ok === false ? inner : Object.assign({ ok: true }, inner);
    }
    return response;
  }
  function liveSettlePending(slot, code) {
    slot.pending.forEach(function (done) { done({ ok: false, error: 'live 会话已解绑', code: code }); });
    slot.pending.clear();
  }
  function liveExchangeRelay(client, request) {
    var slot = liveBound;
    if (!slot) return Promise.resolve({ ok: false, error: 'live 会话已解绑', code: 'MP_LIVE_GONE' });
    var id = 'dshlive-' + (++slot.nextId);
    return new Promise(function (resolve) {
      slot.pending.set(id, resolve);
      send('live-exchange', { protocol: 2, docToken: slot.docToken, id: id, client: client, request: request });
    });
  }
  function handleLiveControl(type, content) {
    var token = content && content.docToken;
    if (type === 'live-bind') {
      if (!boundDocToken || token !== boundDocToken) {
        send('live-error', { protocol: 2, docToken: token, code: 'MP_LIVE_OWNER', error: 'live 绑定不属于当前文档' });
        return;
      }
      var facade = window.mpEngine && window.mpEngine.liveDocument;
      if (!facade || typeof facade.bind !== 'function') {
        send('live-error', { protocol: 2, docToken: token, code: 'MP_LIVE_FACADE_MISSING', error: '引擎未提供 liveDocument facade' });
        return;
      }
      if (liveBound) {
        if (liveBound.docToken === token) return;   // 幂等：同一文档重复 bind 只认第一次
        var stale = liveBound; liveBound = null; liveSettlePending(stale, 'MP_LIVE_GONE');
      }
      var ticket = liveTicketOf(content);
      var text = content && typeof content.text === 'string' ? content.text : '';
      // 空文件（text === ''）是合法正文：只拒票不完整/正文不是字符串的情形。
      if (!ticket || !content || typeof content.text !== 'string') {
        send('live-error', { protocol: 2, docToken: token, code: 'MP_LIVE_JOIN', error: 'live 会话票不完整' });
        return;
      }
      liveBound = { docToken: token, nextId: 0, pending: new Map() };
      var transport = {
        ownsHistory: function (update, client) {
          return !!update.groupId && typeof client === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(client)
            && update.client === 'mp-ok-' + client.replace(/-/g,'').slice(0,26);
        },
        // API.md §2 JoinResult：成功形状必须带 ok:true（facade 对 join 结果按信封判定）。
        join: function () {
          return Promise.resolve({
            ok: true,
            client: ticket.client, epoch: ticket.epoch, version: ticket.version, text: text,
            diskHash: ticket.diskHash,
            savedVersion: Number.isSafeInteger(ticket.savedVersion) ? ticket.savedVersion : ticket.version,
          });
        },
        exchange: liveExchangeRelay,
        leave: function (client) {
          send('live-leave', { protocol: 2, docToken: liveBound ? liveBound.docToken : token, client: client });
          return Promise.resolve();
        },
        onError: function (message, code) {
          send('live-error', { protocol: 2, docToken: token, code: String(code || 'MP_LIVE_CONFLICT'), error: String(message != null ? message : '共享编辑冲突') });
        },
        onStatus: function (status) { send('live-status', { protocol: 2, docToken: token, status: status }); },
      };
      try { Promise.resolve(facade.bind(text, transport)).catch(function () { /* 错误已由 onError 上报 */ }); }
      catch (error) {
        liveBound = null;
        send('live-error', { protocol: 2, docToken: token, code: 'MP_LIVE_JOIN', error: String(error && error.message || error) });
      }
      return;
    }
    if (type === 'live-unbind') {
      if (liveBound && (!token || liveBound.docToken === token)) {
        var slot = liveBound, unbind = window.mpEngine && window.mpEngine.liveDocument;
        liveBound = null;
        liveSettlePending(slot, 'MP_LIVE_GONE');
        try { if (unbind && typeof unbind.unbind === 'function') unbind.unbind(); } catch (error) { /* 解绑失败不阻塞 */ }
      }
      return;
    }
    if (!liveBound || token !== liveBound.docToken) return;
    if (type === 'live-exchange-result') {
      var done = liveBound.pending.get(content.id);
      if (done) { liveBound.pending.delete(content.id); done(liveNormalize(content.response)); }
      return;
    }
    if (type === 'live-flush') {
      var flusher = window.mpEngine && window.mpEngine.liveDocument;
      if (!flusher || typeof flusher.flush !== 'function') {
        send('live-flush-result', { protocol: 2, docToken: token, id: content.id, ok: false, code: 'MP_LIVE_FACADE_MISSING', error: '引擎未提供 liveDocument facade' });
        return;
      }
      Promise.resolve().then(function () { return flusher.flush(); }).then(function (result) {
        send('live-flush-result', { protocol: 2, docToken: token, id: content.id, ok: true, result: result });
      }, function (error) {
        send('live-flush-result', { protocol: 2, docToken: token, id: content.id, ok: false, code: String(error && error.code || 'MP_LIVE_FLUSH'), error: String(error && error.message || error) });
      });
      return;
    }
    if (type === 'live-refresh') {
      var refresher = window.mpEngine && window.mpEngine.liveDocument;
      try { if (refresher && typeof refresher.refresh === 'function') void Promise.resolve(refresher.refresh()).catch(function () {}); } catch (error) { /* 刷新失败由下一轮 exchange 兜底 */ }
      return;
    }
  }

  window.addEventListener('message', function (event) {
    var data = event.data;
    if (event.source !== window.parent || !data || data.__dshmd !== true || data.dir !== 'down') return;
    var type = data.type;
    var content = data.content;
    if (type === 'proposal-review') {
      if (boundDocToken && content?.protocol === 2 && content.docToken === boundDocToken) window.mpProposalReview?.(content, send);
      return;
    }
    if (content && content.protocol === 2 && typeof type === 'string' && type.indexOf('live-') === 0) { handleLiveControl(type, content); return; }
    if (content && content.protocol === 2 && (type === 'reading-anchor' || type === 'reading-arm' || type === 'reading-flush')) { handleReadingControl(type, content); return; }
    if (content && content.protocol === 2 && (type === "open" || type === "setValue")) { void applyDocument(type,content); return; }
    if (content && content.protocol === 2 && type === "requestText") { sendSnapshot(content); return; }

    if (type === 'host-result') {
      if (content && hostPending.has(content.id)) {
        var pending = hostPending.get(content.id);
        hostPending.delete(content.id);
        if (content.error) pending.reject(new Error(String(content.error)));
        else pending.resolve(content.result);
      }
      return;
    }
    if (type === 'appearance') { applyAppearance(content); return; }
    if (type === 'theme') {
      var dark = normalizeDark(content);
      liveHostMode = dark === null ? null : dark ? 'dark' : 'light';
      if (dark === null) syncSurface();
      else applyHostTheme(dark);
      return;
    }
    if (type === 'toast') { showToast(content); emitSkin('toast', { text: typeof content === 'string' ? content : '' }); return; }

    // 【顺序纪律】open 期间先摆好文档目录基准，再把文档交给引擎：
    // 引擎首次渲染就要按正确基准解析相对图片路径（见 index.html 的目录形状契约）。
    // 探测是异步的：宿主若是"还没重启成新代码"的旧版（没有 /img/ 路由），基准退回 ./，
    // 行为与修复前一致 —— 绝不出现"桥换了基准、宿主不认路"的半截状态。
    if (type === 'open') {
      handshakeSatisfied = true;
      stopWatchdog();
      var docDir = content && typeof content === 'object' ? (content.rootPath || content.docDir || '') : '';
      // 自证（错-27/错-36）：出问题时必须能分清"探测挂了"与"引擎 boot 挂了"。
      var trace = { dir: docDir, ready: null, base: null, ms: 0, startedAt: Date.now() };
      openTrace = trace;
      resolveImageRoute().then(function (ready) {
        applyDocBase(ready ? docDir : '');
        trace.ready = !!ready;
        trace.base = (function () { try { return document.baseURI; } catch (error) { return null; } })();
        if (!prepareDocumentInteraction()) return;
        runHandlers('open', content);
        trace.ms = Date.now() - trace.startedAt;
        // 引擎 boot() 是同步的：handler 返回时 window.mpEngine 已创建。
        // 用微任务而不是 0ms 定时器：不新增宏任务，也不抢渲染帧。
        queueMicrotask(maybeApplyPendingTheme);
      });
      return;
    }

    if (type === 'setValue') {
      handshakeSatisfied = true;
      stopWatchdog();
    }
    if ((type === 'setValue' || type === 'replaceDocument') && !prepareDocumentInteraction()) return;
    runHandlers(type, content);
  });

  var bridge = {
    on: function (type, fn) {
      if (typeof fn !== 'function') return bridge;
      (handlers[type] || (handlers[type] = [])).push(fn);
      return bridge;
    },
    emit: function (type, content) {
      if (type === 'init') armWatchdog();
      send(type, content);
      return bridge;
    },
  };
  window.handler = bridge;
  window.vscodeEvent = bridge;

  /* ── 手动保存（Ctrl+S / 工具栏保存）────────────────────────────────────────
   * 引擎的快捷键表把 Ctrl+S 绑到 actions.save；该动作只认 window.mpHost.__save
   * （其次 __save 缺失时才退到 docInfo()+save()/saveAs()）。DSH 皮此前从未定义
   * window.mpHost ⇒ Ctrl+S 被 keymap 吃掉后什么都不发生（不是落盘、也不是报错）。
   * 这里只加最小宿主面：__save 发一条上行 manual-save，由 lib/client.js 走
   * 与自动保存同一条版本守卫写路径；不缓存文档、不改引擎、不伪造版本。
   * 注意：只补 __save，不定义 docInfo，避免改变引擎其它宿主能力的判定。 */
  (function installManualSaveHost() {
    var host = window.mpHost;
    if (!host || (typeof host !== 'object' && typeof host !== 'function')) host = window.mpHost = {};
    if (typeof host.__save === 'function') return;
    host.__save = function () {
      send('manual-save', { source: 'ctrl-s', at: Date.now() });
      return true;
    };
  })();

  // 宿主能力调用（协议 v1 的 host-invoke 上行；父窗口以 host-result 应答）。
  // 引擎当前不消费 hostApi，保留为宿主演进位；超时兜底避免永久挂起。
  window.hostApi = {
    invoke: function (cmd, args, timeoutMs) {
      if (cmd === 'toolbar-height') return Promise.resolve(null);
      if (cmd === 'app-info') return Promise.resolve({ name: 'dsh-markdown-editor-typora for DSH', version: '0.1.0', host: 'dsh' });
      var wait = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10000;
      return new Promise(function (resolve, reject) {
        var id = 'dshhost-' + (++hostSequence);
        var timer = setTimeout(function () {
          hostPending.delete(id);
          reject(new Error('宿主未响应：' + cmd));
        }, wait);
        hostPending.set(id, {
          resolve: function (value) { clearTimeout(timer); resolve(value); },
          reject: function (error) { clearTimeout(timer); reject(error); },
        });
        send('host-invoke', { id: id, cmd: cmd, args: args });
      });
    },
  };

  /* 本地图片读取：引擎的导出/公式/粘贴路径只认 window.mpHost.readFileBase64。
   * DSH 不在 iframe 里暴露 fs；这里转给父窗口，父窗口走插件既有的 /img/ 路由
   * （只接受图片扩展名、绝对路径、认证栅栏），不会把任意 file: 交给 HTML。 */
  (function installHostFileRead() {
    var host = window.mpHost;
    if (!host || (typeof host !== 'object' && typeof host !== 'function')) host = window.mpHost = {};
    if (typeof host.readFileBase64 === 'function') return;
    host.readFileBase64 = function (path, opts) {
      return window.hostApi.invoke('read-file-base64', {
        path: String(path == null ? '' : path),
        maxBytes: opts && opts.maxBytes,
      }, 30000);
    };
  })();

  /* PDF 导出：DSH 桌面宿主提供 dshDesktop.files.save（原生另存为/替换/取消），
   * 但 iframe 里拿不到它；这里只把渲染侧的 HTML 交给父窗口，父窗口走
   * host-invoke → 宿主路由 → headless Chromium → 原生保存对话框。
   * 引擎的 exportPdf() 会优先调用 window.mpHost.exportPdf（与 EXE 同名契约）；
   * 父窗口若没有真实保存通道会回 {ok:false,fallback:'print'}，引擎再退回原来的
   * 独立打印页——绝不把“没有文件”报告成成功。 */
  (function installExportPdfHost() {
    var host = window.mpHost;
    if (!host || (typeof host !== 'object' && typeof host !== 'function')) host = window.mpHost = {};
    if (typeof host.exportPdf === 'function') return;
    host.exportPdf = function () {
      var api = window.mpExtras;
      if (!api || typeof api.buildPrintHtml !== 'function') {
        return Promise.resolve({ ok: false, error: 'print-html-unavailable' });
      }
      return Promise.resolve().then(function () {
        return api.buildPrintHtml({ forPdf: true });
      }).then(function (built) {
        try {
          if (!built || typeof built.html !== 'string' || !built.html) {
            return { ok: false, error: 'print-html-empty' };
          }
          var jobId = 'dshpdf-' + Date.now() + '-' + Math.random().toString(36).slice(2);
          return window.hostApi.invoke('export-pdf', {
            html: built.html,
            title: built.title || 'MarkPilot',
            name: built.title || 'MarkPilot',
            jobId: jobId,
            /* 结果要给用户/QA 交代：外链图与读不到的本地图各有多少，
               但绝不因为 remote>0 取消整篇（与 EXE 同口径）。 */
            images: built.images || null,
          }, 180000);
        } finally {
          try {
            if (built && built.mermaidStat && built.mermaidStat.svgs && built.mermaidStat.svgs.clear) built.mermaidStat.svgs.clear();
          } catch (error) { /* cache cleanup only */ }
        }
      }, function (error) {
        return { ok: false, error: String((error && error.message) || error) };
      });
    };
    host.exportPdfCancel = function (jobId) {
      return window.hostApi.invoke('export-pdf-cancel', { jobId: jobId });
    };
  })();

  /* ── AI 润色与公众号草稿的宿主面 ──────────────────────────────────────────
   * 与 EXE 交付的 preload 同名同形，方法名就是上行 cmd（不另造一套命令）：
   *   aiRewrite(payload, { requestId?, signal? }) → args = { payload, requestId }
   *   aiRewriteCancel(requestId)                  → args = { requestId }
   *   aiStatus()                                  → args = {}
   *   wxStatus/wxClear/wxVerify/wxAcknowledge()   → args = {}
   *   wxConfigure(payload) / wxCreateDraft(payload) → args = payload（与 preload 实参同形）
   *   wxPickCover()  → 本 iframe 自己的 <input type=file accept="image/png,image/jpeg">，
   *                    用户选完才上行，args = { name, mime, bytesBase64 }（只有这一张的字节）
   *
   * 边界：本桥不做身份判定。真实 session、当前文档、代次由父窗口持有并校验；子窗口不接收、
   * 也不从用户输入或 URL 里拼 owner。这里只转发用户已经确认的内容（选区正文、草稿 payload、
   * 用户自己选的封面字节），不读配置、不落盘、不记日志。
   * AbortSignal 过不了 postMessage：本地监听 abort 后改发 aiRewriteCancel（同一个 requestId），
   * 信号对象本身绝不上行。
   * 宿主没实现的 cmd 会以 host-result(null) 回来（父窗口 handleHostInvoke 的兜底）⇒ 这里翻译成
   * 明确的"未接入"失败，绝不假装成功。
   */
  var HOST_TIMEOUTS = Object.freeze({
    /* 与 preload 的 wxInvoke 超时一致；AI 那条按主进程 rewrite 的 45s 上限留足余量。 */
    aiRewrite: 120000, aiRewriteCancel: 15000, aiStatus: 15000,
    wxStatus: 15000, wxConfigure: 20000, wxClear: 20000, wxVerify: 45000,
    wxPickCover: 120000, wxCreateDraft: 180000, wxAcknowledge: 15000,
  });
  var COVER_ACCEPT = 'image/png,image/jpeg';
  var MAX_COVER_BYTES = 10 * 1024 * 1024;   // 与 wechat-draft-service 的 MAX_COVER_BYTES 一致
  var AI_NOT_WIRED = '当前宿主还没有接入 AI 润色通道（父窗口未实现 aiRewrite）；请更新宿主后再试';
  var WX_NOT_WIRED = '当前宿主还没有接入公众号草稿服务（父窗口未实现 wx 系列方法）；请更新宿主后再试';
  var WX_TIMEOUT_TEXT = '等待宿主响应超时。若正在创建草稿，结果可能已经生效——请到公众号后台草稿箱核对后再决定是否重发。';
  var aiRequestSerial = 0;

  function hostText(error) {
    if (error && typeof error === 'object' && typeof error.message === 'string' && error.message) return error.message;
    try { return String(error); } catch (ignored) { return '宿主调用失败'; }
  }

  /** 一次 host-invoke 的结果信封：**永不 reject**；超时与其它拒绝分开，供上层给不同码。 */
  function invokeHost(cmd, args, timeoutMs) {
    var pending;
    try { pending = window.hostApi.invoke(cmd, args, timeoutMs); }
    catch (error) { return Promise.resolve({ ok: false, timeout: false, error: hostText(error) }); }
    return Promise.resolve(pending).then(function (value) {
      return { ok: true, value: value };
    }, function (error) {
      var text = hostText(error);
      return { ok: false, timeout: text.indexOf('宿主未响应') === 0, error: text };
    });
  }

  function aiFailure(envelope) {
    return { ok: false, code: envelope.timeout ? 'timeout' : 'host-error', message: envelope.error };
  }
  function aiNotWired() { return { ok: false, code: 'not-wired', message: AI_NOT_WIRED }; }
  function wxNotWired() {
    /* 状态形状带 configured/problem，让引擎的对话框显示"配置不可用"而不是"还没配置"。 */
    return { ok: false, code: 'MP_WX_HOST_UNAVAILABLE', configured: false,
      error: WX_NOT_WIRED, problem: { code: 'MP_WX_HOST_UNAVAILABLE', error: WX_NOT_WIRED } };
  }
  function wxFailure(envelope) {
    return envelope.timeout
      ? { ok: false, code: 'MP_WX_TIMEOUT_LOCAL', timeout: true, error: WX_TIMEOUT_TEXT }
      : { ok: false, code: 'MP_WX_IPC', error: envelope.error };
  }
  function hostTimeout(value, fallback) {
    var wait = Number(value);
    return Number.isFinite(wait) && wait > 0 ? wait : fallback;
  }
  function wxCall(cmd, args, timeoutMs) {
    return invokeHost(cmd, args, hostTimeout(timeoutMs, HOST_TIMEOUTS[cmd])).then(function (envelope) {
      if (!envelope.ok) return wxFailure(envelope);
      if (envelope.value === null || envelope.value === undefined) return wxNotWired();
      return envelope.value;
    });
  }

  function aiSignalOf(options) {
    var signal = options && typeof options === 'object' ? options.signal : null;
    return signal && typeof signal === 'object' && typeof signal.addEventListener === 'function' ? signal : null;
  }
  function aiAbortedAlready(options) {
    var signal = options && typeof options === 'object' ? options.signal : null;
    return !!signal && typeof signal === 'object' && signal.aborted === true;
  }
  function aiRequestIdOf(options) {
    var given = options && typeof options === 'object' ? options.requestId : '';
    var id = given == null ? '' : String(given);
    if (id && id.length <= 128) return id;
    aiRequestSerial += 1;
    return 'dshai-' + aiRequestSerial + '-' + Date.now().toString(36);
  }

  var MAX_AI_DETAIL_CHARS = 500;

  /** 服务端的人类可读说明：字符串 error，或结构化 { message | detail | reason }。 */
  function aiDetailOf(value) {
    if (typeof value === 'string') return value;
    if (!value || typeof value !== 'object') return '';
    var keys = ['message', 'detail', 'reason', 'error'];
    for (var i = 0; i < keys.length; i += 1) {
      var text = value[keys[i]];
      if (typeof text === 'string' && text.trim()) return text;
    }
    return '';
  }

  /** 说明文本只做长度上限，不改写内容（内核用 textContent 显示，换行/中文都按原样）。 */
  function aiDetailText(text) {
    var value = String(text == null ? '' : text);
    if (value.length <= MAX_AI_DETAIL_CHARS) return value;
    return value.slice(0, MAX_AI_DETAIL_CHARS - 1) + '…';
  }

  /**
   * 失败回包的交付形状。
   *
   * 服务端按 `{ ok:false, code, error }` 说明原因，而共用内核
   * （`selection-rewrite.js` 的回包分支）**只读 `message` 显示**、用 `code` 路由：
   * 直接把回包透传过去，面板就会把内部码写成人话（实测："润色失败：MP_ARTICLE_NO_MODEL"）。
   * 这里只补 `message`：
   *   · `code` 原样保留（上层仍能按码路由）；
   *   · 已有非空 `message` 一律**不覆盖**；
   *   · 否则用人类可读的 `error`（字符串，或结构化的 message/detail/reason）补上；
   *   · 没有任何可读说明时原样返回（内核的 `message || code` 仍会退到 code）。
   * 成功回包、以及 hint/errcode/status 等其它字段一律原样带过。
   */
  function aiReceiptOf(value) {
    if (!value || typeof value !== 'object' || value.ok !== false) return value;
    if (typeof value.message === 'string' && value.message.trim()) return value;
    var detail = aiDetailText(aiDetailOf(value.error) || aiDetailOf(value.detail) || aiDetailOf(value.reason));
    if (!detail.trim()) return value;
    var receipt = {};
    var keys = Object.keys(value);
    for (var i = 0; i < keys.length; i += 1) receipt[keys[i]] = value[keys[i]];
    receipt.message = detail;
    return receipt;
  }

  function aiRewrite(payload, options) {
    if (aiAbortedAlready(options)) return Promise.resolve({ ok: false, code: 'cancelled', message: '已取消' });
    var requestId = aiRequestIdOf(options);
    var body = payload && typeof payload === 'object' ? payload : {};
    var call = invokeHost('aiRewrite', { payload: body, requestId: requestId },
      hostTimeout(options && options.timeoutMs, HOST_TIMEOUTS.aiRewrite));
    function settle(envelope) {
      if (!envelope.ok) return aiFailure(envelope);
      if (envelope.value === null || envelope.value === undefined) return aiNotWired();
      return aiReceiptOf(envelope.value);
    }
    var signal = aiSignalOf(options);
    if (!signal) return call.then(settle);
    return new Promise(function (resolve) {
      var settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        try { signal.removeEventListener('abort', onAbort); } catch (ignored) { /* 已摘除 */ }
        resolve(value);
      }
      function onAbort() {
        /* 取消是另一条上行：信号对象不能过 postMessage，只带同一个 requestId。 */
        void invokeHost('aiRewriteCancel', { requestId: requestId }, HOST_TIMEOUTS.aiRewriteCancel);
        finish({ ok: false, code: 'cancelled', message: '已取消' });
      }
      try { signal.addEventListener('abort', onAbort, { once: true }); }
      catch (ignored) { /* 非标准信号：按无信号处理 */ }
      call.then(function (envelope) {
        if (settled) return;
        finish(settle(envelope));
      });
    });
  }

  function aiRewriteCancel(requestId) {
    var id = requestId == null ? '' : String(requestId);
    if (!id) return Promise.resolve({ ok: false, code: 'bad-request', error: '缺少 requestId' });
    return invokeHost('aiRewriteCancel', { requestId: id }, HOST_TIMEOUTS.aiRewriteCancel).then(function (envelope) {
      if (!envelope.ok) return { ok: false, code: envelope.timeout ? 'timeout' : 'host-error', error: envelope.error };
      if (envelope.value === null || envelope.value === undefined) return { ok: false, code: 'not-wired', error: AI_NOT_WIRED };
      return envelope.value;
    });
  }

  function aiStatus() {
    return invokeHost('aiStatus', {}, HOST_TIMEOUTS.aiStatus).then(function (envelope) {
      if (!envelope.ok) return { ok: false, code: envelope.timeout ? 'timeout' : 'host-error', error: envelope.error };
      if (envelope.value === null || envelope.value === undefined) return { ok: false, code: 'not-wired', error: AI_NOT_WIRED };
      return envelope.value;
    });
  }

  function wxStatus() { return wxCall('wxStatus', {}, HOST_TIMEOUTS.wxStatus); }
  function wxConfigure(payload) {
    return wxCall('wxConfigure', payload && typeof payload === 'object' ? payload : {}, HOST_TIMEOUTS.wxConfigure);
  }
  function wxClear() { return wxCall('wxClear', {}, HOST_TIMEOUTS.wxClear); }
  function wxVerify() { return wxCall('wxVerify', {}, HOST_TIMEOUTS.wxVerify); }
  function wxCreateDraft(payload) {
    return wxCall('wxCreateDraft', payload && typeof payload === 'object' ? payload : {}, HOST_TIMEOUTS.wxCreateDraft);
  }
  function wxAcknowledge() { return wxCall('wxAcknowledge', {}, HOST_TIMEOUTS.wxAcknowledge); }

  /** 封面字节 → base64；无法编码时返回 null（由调用方报明确失败，不静默传空串）。 */
  function coverBase64(bytes) {
    var binary = '';
    for (var i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    try {
      if (typeof btoa === 'function') return btoa(binary);
      if (typeof Buffer === 'function') return Buffer.from(binary, 'binary').toString('base64');
    } catch (ignored) { return null; }
    return null;
  }

  function coverFileBytes(file) {
    if (file && typeof file.arrayBuffer === 'function') {
      return Promise.resolve(file.arrayBuffer()).then(function (buffer) { return new Uint8Array(buffer); });
    }
    if (typeof FileReader === 'function') {
      return new Promise(function (resolve, reject) {
        var reader = new FileReader();
        reader.onload = function () { resolve(new Uint8Array(reader.result)); };
        reader.onerror = function () { reject(reader.error || new Error('读取失败')); };
        reader.readAsArrayBuffer(file);
      });
    }
    return Promise.reject(new Error('当前环境不能读取本地文件'));
  }

  /** 只接受 PNG/JPEG 且不超过微信上限的那一张；类型/体积在读字节之前就判掉。 */
  function readCoverFile(file) {
    var name = '', mime = '', size = 0;
    try { name = String(file.name == null ? '' : file.name); } catch (ignored) { name = ''; }
    try { mime = String(file.type == null ? '' : file.type).toLowerCase(); } catch (ignored) { mime = ''; }
    try { size = Number(file.size); } catch (ignored) { size = 0; }
    if (mime !== 'image/png' && mime !== 'image/jpeg') {
      return Promise.resolve({ ok: false, code: 'MP_WX_COVER_TYPE', error: '封面只支持 PNG / JPG，请换一张图片' });
    }
    if (Number.isFinite(size) && size > MAX_COVER_BYTES) {
      return Promise.resolve({ ok: false, code: 'MP_WX_COVER_LARGE',
        error: '封面 ' + (size / 1048576).toFixed(1) + ' MB，超过微信上限 ' + (MAX_COVER_BYTES / 1048576).toFixed(1) + ' MB' });
    }
    return coverFileBytes(file).then(function (bytes) {
      if (!bytes || bytes.length === 0) return { ok: false, code: 'MP_WX_COVER_EMPTY', error: '选中的封面是空文件' };
      if (bytes.length > MAX_COVER_BYTES) {
        return { ok: false, code: 'MP_WX_COVER_LARGE', error: '封面超过微信上限 ' + (MAX_COVER_BYTES / 1048576).toFixed(1) + ' MB' };
      }
      var base64 = coverBase64(bytes);
      if (!base64) return { ok: false, code: 'MP_WX_COVER_ENCODE', error: '当前环境不能编码封面字节' };
      return { ok: true, name: name, mime: mime, bytes: bytes.length, base64: base64 };
    }, function (error) {
      return { ok: false, code: 'MP_WX_COVER_READ', error: '读取封面失败：' + hostText(error) };
    });
  }

  /**
   * 本 iframe 的真实用户选择：`<input type=file accept="image/png,image/jpeg">`。
   * 取消（`cancel` 事件，或 change 却没有文件）一律回 `{ok:false,canceled:true}`，不上行任何东西。
   */
  function pickCoverBytes() {
    return new Promise(function (resolve) {
      var doc = typeof document !== 'undefined' ? document : null;
      if (!doc || typeof doc.createElement !== 'function') {
        resolve({ ok: false, code: 'MP_WX_COVER_PICK', error: '当前环境不能选择本地封面图' });
        return;
      }
      var input;
      try { input = doc.createElement('input'); }
      catch (error) { resolve({ ok: false, code: 'MP_WX_COVER_PICK', error: hostText(error) }); return; }
      try { input.type = 'file'; input.accept = COVER_ACCEPT; } catch (ignored) { /* 老内核无属性 */ }
      try { input.setAttribute('type', 'file'); input.setAttribute('accept', COVER_ACCEPT); } catch (ignored) { /* 同上 */ }
      try { if (input.style) input.style.display = 'none'; } catch (ignored) { /* 无样式对象 */ }
      var settled = false;
      function detach() {
        try { input.removeEventListener('change', onChange); } catch (ignored) { /* 已移除 */ }
        try { input.removeEventListener('cancel', onCancel); } catch (ignored) { /* 已移除 */ }
        try { if (input.parentNode) input.parentNode.removeChild(input); } catch (ignored) { /* 未挂载 */ }
      }
      function finish(result) {
        if (settled) return;
        settled = true;
        detach();
        resolve(result);
      }
      function onChange() {
        var file = null;
        try { file = input.files && input.files.length ? input.files[0] : null; } catch (ignored) { file = null; }
        if (!file) { finish({ ok: false, canceled: true }); return; }
        readCoverFile(file).then(finish);
      }
      function onCancel() { finish({ ok: false, canceled: true }); }
      try { input.addEventListener('change', onChange); } catch (ignored) { /* 无监听 */ }
      try { input.addEventListener('cancel', onCancel); } catch (ignored) { /* 老内核没有 cancel 事件 */ }
      try { if (doc.body && typeof doc.body.appendChild === 'function') doc.body.appendChild(input); } catch (ignored) { /* 不挂载也能点 */ }
      try { input.click(); }
      catch (error) { finish({ ok: false, code: 'MP_WX_COVER_PICK', error: hostText(error) }); }
    });
  }

  var coverPick = null;
  function wxPickCover() {
    if (coverPick) return coverPick;   // 只允许一个真实选择框在途
    coverPick = pickCoverBytes().then(function (picked) {
      if (!picked || picked.ok !== true) return picked;   // 取消/类型/体积/读取失败：本地上报，不上行
      return invokeHost('wxPickCover', { name: picked.name, mime: picked.mime, bytesBase64: picked.base64 },
        HOST_TIMEOUTS.wxPickCover).then(function (envelope) {
        if (!envelope.ok) return wxFailure(envelope);
        if (envelope.value === null || envelope.value === undefined) return wxNotWired();
        var answer = envelope.value;
        if (answer && typeof answer === 'object' && answer.ok === true) {
          /* 补全引擎对话框要读的字段：预览图用的是**用户刚选的这一张**。 */
          var complete = {};
          for (var key in answer) if (Object.prototype.hasOwnProperty.call(answer, key)) complete[key] = answer[key];
          if (typeof complete.name !== 'string' || !complete.name) complete.name = picked.name;
          if (typeof complete.mime !== 'string' || !complete.mime) complete.mime = picked.mime;
          if (!Number.isFinite(Number(complete.bytes))) complete.bytes = picked.bytes;
          if (typeof complete.dataUrl !== 'string' || !complete.dataUrl) {
            complete.dataUrl = 'data:' + picked.mime + ';base64,' + picked.base64;
          }
          return complete;
        }
        return answer;
      });
    }).then(function (result) {
      coverPick = null;
      return result;
    }, function (error) {
      coverPick = null;
      return { ok: false, code: 'MP_WX_COVER_PICK', error: hostText(error) };
    });
    return coverPick;
  }

  (function installSelectionAiAndWechatHost() {
    var host = window.mpHost;
    if (!host || (typeof host !== 'object' && typeof host !== 'function')) host = window.mpHost = {};
    function install(name, fn) {
      if (typeof host[name] === 'function') return;   // 宿主已有同名实现：绝不覆盖
      host[name] = fn;
    }
    install('aiRewrite', aiRewrite);
    install('aiRewriteCancel', aiRewriteCancel);
    install('aiStatus', aiStatus);
    install('wxStatus', wxStatus);
    install('wxConfigure', wxConfigure);
    install('wxClear', wxClear);
    install('wxVerify', wxVerify);
    install('wxPickCover', wxPickCover);
    install('wxCreateDraft', wxCreateDraft);
    install('wxAcknowledge', wxAcknowledge);
  })();

  // 诊断/取证位（只读快照；dsh-selection 与 Electron 验收都从这里读）。
  window.__dshBridge = {
    send: send,
    publishUpdate: publishUpdate,
    composition: publishComposition,
    protocolState: function(){return {docToken:boundDocToken,lastApply:lastApply,applying:!!applyFlight};},
    applyHostTheme: applyHostTheme,
    toast: showToast,
    theme: function () { return { dark: themeDark, pending: pendingThemeApply }; },
    watchdog: function () { return { armed: !!watchdog, ticks: watchdogTicks, satisfied: handshakeSatisfied }; },
    lastTheme: function () { try { return localStorage.getItem('dshmd-theme'); } catch (error) { return null; } },
    docBase: function () { try { return document.baseURI; } catch (error) { return null; } },
    imageRoute: function () { return IMG_ROUTE; },
    routeReady: function () { return imageRouteReady; },
    openTrace: function () { return openTrace; },
    liveState: function () { return { bound: !!liveBound, docToken: liveBound && liveBound.docToken || null, pending: liveBound ? liveBound.pending.size : 0 }; },
    hostApi: {
      aiPending: function () { return aiRequestSerial; },
      coverPickInFlight: function () { return !!coverPick; },
      timeouts: HOST_TIMEOUTS,
      coverAccept: COVER_ACCEPT,
    },
  };

  // 首帧：若上一次宿主主题已知，直接上屏（避免深色宿主闪白/浅色宿主闪黑）。
  try {
    var saved = localStorage.getItem('dshmd-theme');
    if (saved === 'dark' || saved === 'light') applyHostTheme(saved === 'dark');
  } catch (error) { /* 无存储：等父窗口下发的 theme */ }

  installSkinThemeObserver();
  syncSkinTheme();

  // 通知父窗口桥已就绪（父页面据此判断可以开始握手/下发 theme）。
  send('bridge-ready', { href: location.href });
})();

import { diagramTheme, renderDiagram } from './mermaid-render.js';
import { createBlockMathFit } from './block-math-fit.js';
import { mountDiagramViewer } from './mermaid-viewer.js';
import { mountCellOverlay, ownsCellOverlay, readCellOverlayPlacement, applyCellOverlayPlacement } from "./cell-overlay-host.js";
import { createAsyncMarkdown } from './async-markdown.js';
// MarkPilot v3 引擎竖切（C1：CM6 文本基座）
//
// 宪法对位：
// - F5/F6（序列化类别消失）：文档就是 md 文本本身，无 doc↔md 转换层。
// - F7（视觉态/DOM 态分离）：行内公式用 Decoration.replace+widget 做「纯视觉投影」，
//   不编辑时显示 KaTeX 渲染，光标进入区间即还原源码——decoration 不改文档，零序列化残留。
// - 竖切改判门：①点公式→源码落位 ②IME 三通道（中文组字/英文/混排）绿。
// - 桥契约与 vditor 版同形（open/init/change/setValue），tab 壳与桥一行不改。

import { EditorState, EditorSelection, StateField, StateEffect, Transaction, Annotation, Prec, Compartment, Text, Line } from "@codemirror/state";
import { EditorView, ViewPlugin, Decoration, WidgetType, keymap, runScopeHandlers } from "@codemirror/view";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { basicSetup } from "codemirror";
import { undo, redo, isolateHistory, undoDepth, invertedEffects, redoDepth } from "@codemirror/commands";
import { Language, StreamLanguage, LanguageDescription, LanguageSupport } from "@codemirror/language";
import { frontMatterOf, frontMatterSyntax } from './frontmatter.js';
import { frontMatterView, documentLinkGestures, linkAttributes } from './document-markup-view.js';
import { python } from "@codemirror/legacy-modes/mode/python";
import { javascript, json } from "@codemirror/legacy-modes/mode/javascript";
import { css } from "@codemirror/legacy-modes/mode/css";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { xml } from "@codemirror/legacy-modes/mode/xml";
// KaTeX 0.19.0 plus the maintained UTF-16 glyph/source mapping port. The
// generator pins upstream bytes and preserves expansion/own-property guards;
// CSS and fonts come from that same release. See tools/vendor/build-katex.cjs.
import "../renderer/vendor/katex/katex-sourcemap.js";
import "../renderer/vendor/katex/katex.min.css";
const katexApi = () => window.katex;
import { listSemantics } from "./lists.js";
import { markdownContext, codeBlockAt, blockAt, scanFencedBlocks, scanStructuralContext, structuralContextAt, codeBody, quoteLead } from './markdown-context.js';
import { breakParagraph as kpBreakParagraph, NO_BREAK_BEFORE, NO_BREAK_AFTER } from "./knuth-plass.js";
import { tableKeys, tableBlockOf, tableLead, isSeparatorBody, displayWidth, fitWidths, applyEnter, applyEnterBr, applyTab, setTableHint, isFenceAt } from "./tables.js";
import { quoteSoftBreak } from "./quote-keys.js";
import { cachedTableWidths, registerTableWidths, inspectTableWidths } from "./table-widths.js";
import { mathCompletion } from "./completion.js";
import { horizontalFrame, localPoint, horizontalScrollbarHit } from './floating-layout.js';
import { previewFrame, PREVIEW_MAX_DISPLACEMENT, controlObstacles, textObstacles } from './overlay-layout.js';
import { trackImageMove } from './image-move.mjs';
import { createRegionIndex, regionAt, regionsBetween, selectionTouchesRegion, hiddenFenceLines } from './region-index.js';
import { createRegionSession, activateRegion, retireRegion, expandRegionPayload } from './region-session.js';
import { containerContext, createContainerContextReader, bindContainer } from './container-presentation.js';
import { createRenderLifecycle } from './render-lifecycle.js';
import {compositionPointerSelection} from './composition-pointer.js';
import { createViewportIntent, scrollViewportBounds } from './viewport-intent.js';
import { createReadingPositionController } from './reading-position.js';
import { beforeImageReveal, imageReadingPoint } from './image-layout.js';
import { createLiveDocument, liveRemoteAccepted } from './live-document.js';
import { createCommandContext } from './command-context.js';
import { createHistoryGuard } from './history-guard.mjs';
import { editPlan, inlineCodeRanges, rangesTouching } from './edit-plan.js';
import { installToolbar, wrap as wrapInline, TOOLBAR_ACTIONS } from "./toolbar.js";
import { installExtras } from "./extras.js";
import { attachTableGrips, planTableMove } from "./table-reorder.mjs";
/* 【文章版式·书页/研报】投影层：只写根属性 + 标题行编号装饰；配方唯一来源是 article-recipes.js。
   未选择（plain）时这一组扩展**不产生任何 DOM/CSS 变化**（属性不写、编号不出）。 */
import { articleEditionField, setArticleEdition, articleEditionExtension, applyArticleEdition, installArticleEditionStyles, interfaceIsDark } from './edition-view.js';
import { readStoredEdition, normalizeEdition, EDITION_STORAGE_KEY, resolveEditionTone } from './article-edition.js';
/* 【AI 选区润色】内核由同组编码者交付；这里只做安装与菜单入口（getView/toast 契约）。 */
import { installSelectionRewrite } from './selection-rewrite.js';
import { createFootnotesExtension, footnoteGoTo, footnoteIndex, footnoteInsert, footnoteJumpAt, footnoteMove, footnoteNav, footnoteStats } from './footnotes-view.js';
import { scanSingleDollarMath, singleDollarLineKey } from './single-dollar-math.js';
import { inlineCodeSpans, renderInline, inlineLinkSpans, webLink, inlineEmphasisSpans, inlineMathSpans, hasUnescapedDollar, singleLineDisplayTex } from './inline-format.js';
/* 【3.6.21 渲染修复·sem】公开文法区间（与导出端同一份）：真注释只来自完整 parser 的一次全文分析。
 * 依赖 sem 作者交付的 ./public-markdown.js；签名以 analyzePublic(source, opts).comments 为准
 * （[{from,to,block,closed}]，UTF-16、end-exclusive；供编辑态与公开态共用）。 */
import { analyzePublic, publicMarkdown } from './public-markdown.js';
import { isMarkdownFence, scanMarkdownFenceBlocks, fragmentMermaidSources } from './markdown-fence.js';
import { fileUrlOfPath, resolveImageSource, hasImageCandidate } from './image-path.js';
import { beginNativeImageTransfer, sourceImageTicket } from './image-transfer.js';
import { imageInsertions, cancelImageInsertions } from './image-insertion.js';
import { mappedMathSource, mathSourcePosition } from './math-source-map.js';
import { displayCellText, mappedCellSource, mappedEditableCell, cellSourceOffset, cellTextOffset, editedCellSourceOffset, cellTextChange, cellCaretEdge } from './cell-source-map.js';
import { cellMathTarget, placeCellMathPreview, cellPreviewLocal, cellPreviewInteractive, cellPreviewRenderKey, cellPreviewIsCurrent, cellPreviewOnscreen } from './cell-math-preview.js';
import { CELL_ATOM_CLASS, CELL_OPEN_ALL, cellMathParts, atomizedParts, openMathIndex, texOffsetToCell, cellSurfacePlan, surfaceMatches, planSlice } from './cell-math-projection.js';
import { installSplit } from "./splitview.js";
import { isEmbeddedImage, embeddedImages, protectedPayloadDecoration, protectImagePayloads, safeImagePayloadPosition } from './image-payload.js';
import { createImageRemovalGate } from './image-removal.js';
import { MP_TYPO, editorFontVarsCss, editorHeadingsCss, editorContentMetricsCss, editorKaiRuleCss, editorKaiStyle, exportTypoCss } from "./typography.js";
import { scrollFontPreparation } from "./scroll-fonts.js";

/* ══ 数学渲染缓存层（W1×W2 交叉确认快赢包）══
 * 旧债三笔：① widgetCache 超 2000 条 clear() 雪崩（滚动回访全量重建）；
 * ② 每次重建都重新 KaTeX 解析（0.063ms/式 × 千式级滚动）；
 * ③ 块级 widget 无 estimatedHeight → 快滚高度抖动。
 * 新架构：widget LRU(256) 命中＝同实例复用 DOM；tex→HTML 串 LRU(1MB/512条)
 * 使淘汰后重建走 innerHTML 免解析；块高度记忆(128) 供 estimatedHeight 预留位。 */

const widgetCache = new Map(); // LRU（cap 256）：命中＝同实例 → CM6 eq 复用 DOM，零重建
const htmlCache = new Map(); // Bounded results, large enough for a formula-heavy viewport and its revisit.
const mathTemplates = new Map(); // Detached, content-only DOM; mounted nodes and leases are never cached here.
let mathTemplateBytes = 0;
const blockHeights = new Map(); // 块公式 tex → 实测高 px（cap 128，快滚高度记忆；只存稳态）
let mathGeometryVersion = 0;
const mathHeightKey = (tex,region) => `${mathGeometryVersion}:${region?.context.depth || 0}:${region?.context.indent || 0}:${tex}`;
let lastLiveHeight = -1, lastLiveHeightKey = ''; // Only the current live geometry may be reused.
const mathHtmlBudget = 4_000_000;
let htmlBytes = 0;

function renderMathHTML(tex, display) {
  const key = (display ? "B" : "I") + tex;
  const hit = htmlCache.get(key);
  if (hit != null) { htmlCache.delete(key); htmlCache.set(key, hit); return hit; } // LRU touch
  let html;
  try { html = katexApi().renderToString(tex, { throwOnError: false, output: "html", displayMode: display, sourceMap: true, trust: false, maxExpand: 1000, maxSize: 20 }); }
  catch { return null; } // 解析失败：退原文，不缓存
  /* 【换行不在这里做】缓存只存 KaTeX 的原生排版。窄列里的换行机会完全由 CSS 提供
     （见样式表里的 .mp-row .katex-html > .katex-base > .mpunct::after 规则）：
     它是浏览器原生的 content 插入，不需要 JS 解析 DOM，也不会污染这份缓存。 */
  const size = key.length + html.length;
  if (size > mathHtmlBudget) return html;
  htmlCache.set(key, html);
  htmlBytes += size;
  for (const k of htmlCache.keys()) { // Map 迭代序＝插入序＝最旧先出
    if (htmlBytes <= mathHtmlBudget && htmlCache.size <= 1024) break;
    htmlBytes -= k.length + htmlCache.get(k).length;
    htmlCache.delete(k);
  }
  return html;
}
function renderMathDOM(span, tex, display) {
  const key = (display ? 'B' : 'I') + tex, cached = mathTemplates.get(key);
  if (cached) {
    mathTemplates.delete(key); mathTemplates.set(key, cached);
    if (!cached.template) {
      // Preserve the existing HTML and parsing context. Repeated uses share
      // a detached, immutable template; mounted nodes are never retained.
      const template = document.createElement('template');
      template.innerHTML = cached.html;
      cached.template = template; cached.html = null;
    }
    span.appendChild(cached.template.content.cloneNode(true));
    return;
  }
  const html = renderMathHTML(tex, display);
  if (html === null) { span.textContent = tex; return; }
  const template = document.createElement('template'); template.innerHTML = html;
  // A first mount can adopt the parsed children directly. Keep an immutable
  // string until a second mount needs a reusable DOM template.
  span.appendChild(template.content);
  const bytes = key.length + html.length;
  if (bytes > 1_000_000) return;
  mathTemplates.set(key, { template: null, html, bytes }); mathTemplateBytes += bytes;
  while (mathTemplateBytes > 1_000_000 || mathTemplates.size > 128) {
    const oldest = mathTemplates.keys().next().value;
    mathTemplateBytes -= mathTemplates.get(oldest).bytes; mathTemplates.delete(oldest);
  }
}

function rememberBlockHeight(tex, span, live = false, region = null, lease = null) {
  const key = mathHeightKey(tex,region);
  requestAnimationFrame(() => {
    try {
      if (span.isConnected && (!lease || lease.valid()) && key === mathHeightKey(tex,region)) {
        const height = span.getBoundingClientRect().height;
        if (!Number.isFinite(height) || height <= 0) return;
        if (live) { lastLiveHeight = height; lastLiveHeightKey = mathHeightKey('',region) + ':' + region?.id; return; }
        // CM measures block DOMRects in viewport pixels, including CSS zoom.
        blockHeights.set(key, height);
        if (blockHeights.size > 128) blockHeights.delete(blockHeights.keys().next().value);
      }
    } catch { /* 未挂载则不记 */ }
  });
}

/* ══ mermaid：懒加载 ＋ 三层缓存 ＋ 块级投影（2026-10-11 接入）════════════════════════════
 * 【为什么是"懒加载 + 经典 script"，而不是 import】
 *  vendored 的 mermaid.min.js 是 esbuild 产物，收尾行是
 *  `globalThis["mermaid"] = globalThis.__esbuild_esm_mermaid_nm["mermaid"].default;`
 *  ——它依赖"经典脚本顶层 var 落全局对象"。**二次打包成 ESM 后那个 var 变成模块局部** ⇒
 *  收尾行读 undefined ⇒ **整个应用白屏**（已实测：`window.mpEngine` 始终 undefined ✗）。
 *  ⇒ 只能当经典脚本从 URL 加载。实测冷导入中位 94ms，**首屏增量 0**（首次遇到 mermaid 块才加载）✓。
 * 【URL 必须绝对·安全】引擎会把 `<base href>` 指向**当前文档所在目录**（见 mpSetDocPath）⇒
 *  任何相对路径都会解析到**用户文档目录**：既必然 404，又构成"用户目录放个同名 js 就会被执行"的注入面 ✗。
 *  所以从 `document.currentScript.src` 推 app 根，再拼绝对 URL ✓（与 base 无关 ✓）。
 * 【依赖不落地】本模块**内联实现了一个最小 Promise 队列**：编辑器启动时不需要任何自带依赖
 *  （离线构建装不了包），节点环境也跑得起来 ✓。
 * 【安全】securityLevel 固定 'strict'（loose 有两个真实 CVE；2.x 的 vditor 用的正是 loose ✗）；
 *  渲染前先 `parse` 再 `render`、且**传第三参容器**（不传的话失败会在 body 里留一个 d<id> 错误炸弹 ✗）。 */
const MP_APP_ROOT = (() => {
  try {
    const s = document.currentScript && document.currentScript.src;
    if (s) return s.replace(/[^/]*$/, '');            // 去掉文件名 ⇒ app 所在目录的绝对 URL
  } catch { /* 忽略 */ }
  try { return new URL('cm6/', document.baseURI).href; } catch { return ''; }   // 兜底（正常不会走到）
})();
const MERMAID_URL = MP_APP_ROOT ? MP_APP_ROOT + 'mermaid.min.js' : 'mermaid.min.js';
let mermaidLoading = null;
function loadMermaid(win) {
  if (win.mermaid) return Promise.resolve(win.mermaid);
  if (mermaidLoading) return mermaidLoading;
  mermaidLoading = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = MERMAID_URL;                              // 绝对 URL，与 <base> 无关
    s.async = true;
    s.onload = () => {
      const mk = win.mermaid;
      if (!mk) { mermaidLoading = null; reject(new Error('mermaid 脚本加载完成但没有导出')); return; }
      resolve(mk);
    };
    s.onerror = () => { mermaidLoading = null; reject(new Error('mermaid 脚本加载失败：' + s.src)); };
    document.head.appendChild(s);
  });
  return mermaidLoading;
}
function mermaidTheme() { return diagramTheme(document.documentElement); }
/** 打印、复制和 PDF用的图主题：**固定 `neutral`** ✓
 *  为什么不能跟随编辑器：导出件多半印在白纸上或贴进白底文章 ✓ ——
 *  暗色主题下渲出来的图是"暗色填充 + 白字" ✓，印在纸上就是一片黑块 ✗（2026-10-11 逐页验收实测 ✓）。
 *  为什么用 `neutral` 而不是 `default`：`default` 的甘特图 bar 是**很淡的米色** ✓，
 *  印在白纸上几乎看不见 ✗（实测逐页截图：甘特图淡到难以辨认 ✗）；
 *  `neutral` 是 mermaid 的**灰阶主题** ✓，节点/条形都是深灰 ⇒ 纸上对比度够 ✓，
 *  且与"白纸黑字"的导出基调一致 ✓（流程图/时序图也因此更清楚 ✓）。 */
function exportDiagramTheme() { return 'neutral'; }

function mermaidFontFamily() {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue('--mp-font-body').trim();
    if (v) return v;
  } catch { /* 忽略 */ }
  return 'system-ui, sans-serif';
}
/* 三层缓存：① svgCache（key = 主题|源码 ⇒ {svg,w,h}，回填 0.3ms vs 重渲染 13.6ms ＝ 45× ✓）
 *          ② widgetCache（MermaidWidget 实例，LRU 128 ⇒ 命中连回填都省了 ✓）
 *          ③ heightCache（key = 主题|宽度桶|源码 ⇒ estimatedHeight，防快滚高度抖动 ✓） */
const svgCache = new Map();
const SVG_CACHE_MAX = 64;
/** 【同一源码只渲染一次·2026-10-11 实测修正】两处**逐字节相同**的图表首次出现时是**并发**的
 *  （同一帧里两个 widget 都 miss ⇒ 都入队 ⇒ 渲染两遍 ✗，实测 `累计渲染完成 3` 而唯一源码只有 2 ✓）。
 *  ⇒ 用"进行中"表去重：后来的请求**复用同一个 Promise** ✓；顺带给出**确定性 id** ✓ ——
 *  mermaid 把 `<style>` 的作用域写成 `#<id>`，同一个源码两次渲染拿到不同 id ⇒ 缓存回填的那一份
 *  **样式对不上**（实测第一块高 291px、同样内容的第三块 386px ✗）。内容哈希 id 一并解决它 ✓。 */
const svgInflight = new Map();
/* 失败记录（源码 → 原始错误文本）：只给取证用 ✓ —— 失败态**不进 svg 缓存** ✗，
   而"哪些图型能渲/不能渲"要靠它精确回答（屏幕文案只能靠肉眼对位置 ✗）。上限 32 条，LRU。 */
const mermaidErrors = new Map();
function hash32(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(36);
}
const mermaidWidgetCache = new Map();
const mermaidHeights = new Map();
const MERMAID_HEIGHT_MAX = 128;
const mermaidQueue = [];
let mermaidRunning = false;
let mermaidPending = 0;
let mermaidDone = 0;
function svgKey(src, theme) { return theme + '|' + src; }
function widthBucket(px) { return Math.max(160, Math.round(px / 80) * 80); }
function heightKey(src, theme, w) { return theme + '|' + widthBucket(w) + '|' + src; }
function pumpMermaid() {
  if (mermaidRunning || !mermaidQueue.length) return;
  mermaidRunning = true;
  const job = mermaidQueue.shift();
  // Rendering belongs to the shared job, not the first consuming mount. A
  // detached widget must not poison a still-valid duplicate consumer's render.
  const holder = job.holder = document.createElement('div');
  holder.setAttribute('aria-hidden', 'true');
  holder.style.cssText = 'position:absolute;left:-10000px;top:0;width:900px;visibility:hidden;pointer-events:none';
  document.body.appendChild(holder);
  loadMermaid(window).then(mk => renderDiagram(mk, job, mermaidFontFamily(), MP_APP_ROOT + 'mermaid-elk.min.js')).then(
    (out) => { job.ok(out.svg, null, !out.fallback); },
    (err) => { job.ok('', (err && (err.message || err.str)) || String(err)); },
  ).catch((e) => { job.ok('', String((e && e.message) || e)); })
    .then(() => { holder.remove(); mermaidRunning = false; mermaidDone += 1; pumpMermaid(); });
}
function requestMermaid(src, theme, holder, cb) {
  const key = svgKey(src, theme);
  const hit = svgCache.get(key);
  if (hit && hit.svg) { cb(hit.svg); return; }                 // 命中缓存：0 解析 ✓
  const busy = svgInflight.get(key);
  if (busy) { busy.then((svg) => { try { cb(svg); } catch { /* 忽略 */ } }).catch(() => { try { cb('', '渲染失败'); } catch { /* 忽略 */ } }); return; }   // 同一源码并发 ⇒ 复用同一次渲染 ✓
  mermaidPending += 1;
  const job = {
    src, theme, holder,
    id: 'mpm' + hash32(key),                                   // 确定性 id：同源码同 id ⇒ style 作用域与缓存一致 ✓
    ok: null,
  };
  const p = new Promise((resolve) => {
    job.ok = (svg, err, cache = true) => {
      mermaidPending -= 1;
      svgInflight.delete(key);
      if (svg && cache) {
        const s = svgCache.get(key);
        if (!s) { svgCache.set(key, { svg }); if (svgCache.size > SVG_CACHE_MAX) svgCache.delete(svgCache.keys().next().value); }
      }
      resolve({ svg: svg || '', err: err || null });
    };
  });
  svgInflight.set(key, p.then((r) => r.svg));
  mermaidQueue.push(job);
  pumpMermaid();
  /* cb 用 try/catch 包住：回填回调里抛错不许把队列或 Promise 链带崩（promise 链是共享的 ✓）。 */
  p.then((r) => { try { cb(r.svg, r.err); } catch { /* 回填失败不影响别人 */ } })
    .catch(() => { try { cb('', '渲染失败'); } catch { /* 同上 */ } });
}
function mermaidWidget(src, from, to, region = null) {
  const theme = mermaidTheme();
  const key = theme + '|' + from + '|' + to + '|' + region?.id + '|' + region?.contextVersion + '|' + src;
  let w = mermaidWidgetCache.get(key);
  if (w) { mermaidWidgetCache.delete(key); mermaidWidgetCache.set(key, w); return w; }   // LRU touch
  w = new MermaidWidget(src, from, to, theme, region);
  mermaidWidgetCache.set(key, w);
  if (mermaidWidgetCache.size > 128) mermaidWidgetCache.delete(mermaidWidgetCache.keys().next().value);
  return w;
}
class MermaidWidget extends WidgetType {
  constructor(src, from, to, theme, region) { super(); this.src = src; this.from = from; this.to = to; this.theme = theme; this.region = region; }
  /* eq() 必须比**全部影响渲染的字段**（错-11：只比一项＝给"复用陈旧 DOM"开门）：
     源码 ✓ 主题 ✓ 位置 ✓（位置烘进了 dataset 与缓存 key）。 */
  eq(other) { return other.src === this.src && other.theme === this.theme && other.from === this.from && other.to === this.to
    && other.region?.id === this.region?.id && other.region?.contextVersion === this.region?.contextVersion; }
  toDOM(view) {
    const box = document.createElement('div');
    box.className = 'mp-mermaid';
    const region = this.region && view.state.field(regionIndexField).byId.get(this.region.id);
    if (region) { box.dataset.mpRegion = region.id; bindContainer(box, region.context); }
    const lease = region ? rendererLifecycle.mount(view, region, box) : null;
    box.textContent = 'mermaid 图表（渲染中…）';
    const viewer = mountDiagramViewer(box, view);
    let generation = 0;
    const live = { theme: null, refreshTheme: theme => {
      if (theme === live.theme) return;
      live.theme = theme;
      const version = ++generation;
      box.dataset.mpMermaid = svgKey(this.src, theme);
      const hit = svgCache.get(box.dataset.mpMermaid)?.svg;
      if (hit) { viewer.paint(hit); return; }
      requestMermaid(this.src, theme, null, (svg, err) => {
        if (version !== generation || (lease && !lease.valid())) return;
        if (svg) {
          viewer.paint(svg);
          try {
            const w = box.clientWidth || 0, h = box.offsetHeight || 0;
            if (w > 0 && h > 0) {
              const k = heightKey(this.src, theme, w);
              mermaidHeights.set(k, h);
              if (mermaidHeights.size > MERMAID_HEIGHT_MAX) mermaidHeights.delete(mermaidHeights.keys().next().value);
            }
          } catch { /* 量不到就算了 */ }
        } else {
          box.textContent = 'mermaid 渲染失败：' + String(err || '未知错误').slice(0, 300);
          /* 【取证·2026-10-11】失败时把源码→错误文本记一份（**只读通道**，不改渲染行为 ✓）：
             图型普查要回答"哪些图型能渲、不能渲的原始错误是什么"，而失败态**不进 svg 缓存** ✗
             ⇒ 探针只能靠屏幕上的文案；记进一张小表就能按源码精确查到错误 ✓（上限 32 条）。 */
          try {
            mermaidErrors.set(this.src, String(err || '未知错误').slice(0, 300));
            if (mermaidErrors.size > 32) mermaidErrors.delete(mermaidErrors.keys().next().value);
          } catch { /* 取证失败不影响渲染 */ }
        }
        // With min-height, replacing the placeholder can move the next line
        // without changing contentDOM height. Ask the pinned CM6 view to
        // measure block heights too, preserving any pending full refresh.
        if (view.viewState?.mustMeasureContent === false) view.viewState.mustMeasureContent = true;
        view.requestMeasure();
      });
    } };
    liveDiagramWidgets.add(live);
    watchDiagramTheme();
    // A recycled widget can have been offscreen during a palette change.
    live.refreshTheme(mermaidTheme());
    box.__mpDisposeDiagram = () => {
      generation++;
      liveDiagramWidgets.delete(live);
      viewer.dispose();
      box.__mpDisposeDiagram = null;
    };
    lease?.cleanup(box.__mpDisposeDiagram);
    /* 【图内链接不许把编辑窗口导航走·2026-10-11】mermaid 生成的 `<a>` 没有 target（strict 档也不加 ✓），
       点在编辑面上会**把整个编辑窗口导航到那个网址** ✗（实测静态扫描：本仓无 will-navigate /
       setWindowOpenHandler 守卫 ✗）⇒ 这里拦下点击、交给宿主的外部浏览器通道 ✓（壳侧有 openExternal ✓）。
       捕获阶段拦：mermaid 自己的 click 处理器在 loose 档才绑（我们固定 strict ⇒ 不会抢 ✓）。 */
    box.addEventListener('click', (e) => {
      const a = e.target && e.target.closest ? e.target.closest('a') : null;
      if (!a) return;
      e.preventDefault(); e.stopPropagation();
      const href = a.getAttribute('xlink:href') || a.getAttribute('href') || '';
      try {
        if (window.mpHost && typeof window.mpHost.openExternal === 'function') window.mpHost.openExternal(href);
        else if (/^https?:/i.test(href)) window.open(href, '_blank', 'noopener');
      } catch { /* 打开失败就什么都不做（绝不回退到"让窗口自己导航" ✗） */ }
    }, true);
    return box;
  }
  /* CM6 契约：estimatedHeight 必须是数值；-1＝无估计（基类哨兵）。**绝不下发 undefined** ✗
     （既有实测：undefined 让高度图算出 NaN，构造期 viewport 直接崩 ✗）。 */
  get estimatedHeight() {
    const s = mermaidHeights.get(heightKey(this.src, this.theme, (typeof mermaidWidthHint === 'number' ? mermaidWidthHint : 800)));
    return typeof s === 'number' && s > 0 ? s : -1;
  }
  ignoreEvent(event) { return !!event.target?.closest?.('.mp-diagram-expand'); }
  destroy(dom) { rendererLifecycle.release(dom); dom.__mpDisposeDiagram?.(); }
}
let mermaidWidthHint = 800;                                              // 由装饰层在量到容器宽时更新（桶内稳定）
function scanMermaidBlocks(doc, blocks = scanFencedBlocks(doc)) {
  return blocks.filter(b => /^mermaid$/i.test(b.info) && b.closeFrom != null).map(b => {
    const parts = [];
    for (let n = b.startLine + 1; n < b.endLine; n++) parts.push(codeBody(doc.line(n).text, b).text);
    return { from: b.from, to: b.to, src: parts.join('\n'), lang: 'mermaid' };
  });
}
const mermaidBlocksField = StateField.define({
  create(state) { mmScanCount++; return scanMermaidBlocks(state.doc, state.field(markdownContext).blocks); },
  update(value, tr) {
    mmUpdateCount++;
    if (!tr.docChanged) return value;
    const context = tr.state.field(markdownContext);
    if (!context.rebuilt && tr.state.field(editPlan)) {
      const touched = new Set();
      tr.changes.iterChangedRanges((from, to) => { for (const b of rangesTouching(value, from, to)) touched.add(b); });
      return value.map(b => {
        const mapped = { ...b, from: tr.changes.mapPos(b.from, 1), to: tr.changes.mapPos(b.to, -1) };
        if (!touched.has(b)) return mapped;
        mmScanCount++;
        return scanMermaidBlocks(tr.state.doc, [blockAt(context.blocks, mapped.from)])[0] || mapped;
      });
    }
    let touched = context.rebuilt;
    tr.changes.iterChangedRanges((from, to) => {
      if (value.some(b => from <= b.to && to >= b.from)) touched = true;
    });
    if (touched) { mmScanCount++; return scanMermaidBlocks(tr.state.doc, context.blocks); }
    return value.map(b => ({ ...b, from: tr.changes.mapPos(b.from, 1), to: tr.changes.mapPos(b.to, 1) }));
  },
});
/* 取证计数（排障"字段到底有没有重算"；也是"每键成本"的自证：正文打字时 updateCount 涨、scanCount 不涨 ✓） */
let mmUpdateCount = 0, mmScanCount = 0;
/** 块级投影：**任一选区实际触及块**（含反向/次级选区）⇒ 显源码；否则整块替换成图表。
 *  显示判定只用半开源码区间（selectionTouchesRegion），不读 editing —— 否则非空选区
 *  恰好止于块头时会被 editing 的闭端点判成展开，而反方向不展开。
 *  与 blockMathField 同构（StateField 直供 + estimatedHeight 是 CM6 官方唯一受支持的块级形态 ✓）。 */
function buildMermaidDecorations(state) {
  const out = [];
  const index = state.field(regionIndexField);
  for (const b of state.field(mermaidBlocksField, false) || []) {
    const region = regionAt(index, b.from, 'mermaid');
    if (region && state.selection.ranges.some((r) => selectionTouchesRegion(region, r))) continue;
    out.push(Decoration.replace({ widget: mermaidWidget(b.src, b.from, b.to, region), block: true }).range(b.from, b.to));
  }
  return Decoration.set(out, true);
}
const mermaidDecorations = StateField.define({
  create: buildMermaidDecorations,
  update(value, tr) {
    if (!tr.docChanged && !tr.selection && tr.startState.field(regionIndexField) === tr.state.field(regionIndexField)) return value;
    return buildMermaidDecorations(tr.state);
  },
  provide: f => EditorView.decorations.from(f),
});

// Each export owns its SVG results until its writer finishes. The viewport LRU
// remains bounded independently and cannot evict an earlier exported diagram.
window.mpMermaid = {
  /** Render through the shared queue; the caller releases svgs in finally. */
  async prerender(md, { screen = false } = {}) {
    const blocks = scanMermaidBlocks(Text.of(String(md || '').split('\n'))).map(b => b.src).filter(s => s.trim());
    // HTML inherits the page palette. PDF and copy use the print palette.
    const expTheme = screen ? mermaidTheme() : exportDiagramTheme();
    const svgs = new Map(), counts = new Map(), todo = [];
    for (const src of blocks) counts.set(src, (counts.get(src) || 0) + 1);
    let bytes = 0, 成功 = 0;
    const 失败 = [], maxBytes = 32 * 1024 * 1024;
    const retain = (src, svg) => {
      // Bound the operation set, without enlarging the permanent viewport cache.
      if (svg.length > maxBytes - bytes) throw new Error('导出图表超过 32 MB，请拆分文档');
      const size = new TextEncoder().encode(svg).byteLength;
      if (size > maxBytes - bytes) throw new Error('导出图表超过 32 MB，请拆分文档');
      bytes += size; svgs.set(src, svg); 成功 += counts.get(src);
    };
    try {
      // Retain all warm hits before a newly rendered block can evict them.
      for (const src of counts.keys()) {
        const hit = svgCache.get(svgKey(src, expTheme));
        if (hit?.svg) retain(src, hit.svg); else todo.push(src);
      }
      for (const src of todo) {
        const r = await new Promise(resolve => requestMermaid(src, expTheme, null, (svg, err) => resolve({ svg, err })));
        if (r.svg) retain(src, r.svg);
        else 失败.push({ src: src.slice(0, 40), err: String((r.err || '').slice(0, 120)) });
      }
      return { 总数: blocks.length, 成功, 失败, 主题: expTheme, bytes, svgs };
    } catch (error) { svgs.clear(); throw error; }
  },
  /** 同步取缓存（导出生成器用；未命中返回 null ⇒ 调用方退回 <pre><code> ✓）
   *  【导出取的是**浅色**那份 ✓】与 prerender 同一口径 ✓：先查导出主题，再退回当前主题 ✓
   *  （后者只在"导出主题那份没渲出来"时兜底，避免整块退化成源码 ✗）。 */
  getSvg(src) {
    const hit = svgCache.get(svgKey(src, exportDiagramTheme())) || svgCache.get(svgKey(src, mermaidTheme()));
    return hit && hit.svg ? hit.svg : null;
  },
  /** 取证：该源码上一次渲染失败的原始错误（成功或没试过 ⇒ null）。图型普查用 ✓ */
  getError(src) { const e = mermaidErrors.get(src); return e == null ? null : e; },
  /** 取证：失败清单快照（源码首行 + 错误前 160 字） */
  errors() { return [...mermaidErrors.entries()].map(([src, err]) => ({ 源码首行: String(src).split('\n')[0].slice(0, 40), 错误: String(err).slice(0, 160) })); },
  /** 诊断（探针用）：块数/缓存规模/字段计数 */
  stat() { return { svg缓存条数: svgCache.size, widget缓存条数: mermaidWidgetCache.size, 高度缓存条数: mermaidHeights.size, 队列中: mermaidQueue.length, 累计渲染完成: mermaidDone, 字段update次数: mmUpdateCount, 字段重扫次数: mmScanCount, 脚本已加载: !!window.mermaid, 脚本URL: MERMAID_URL }; },
};

/* ══ 显式 Markdown 围栏：整块原位预览 ══════════════════════════════════════════
 *
 * Source/preview policy is the Mermaid projection's, not a second one:
 *   · only a CLOSED fence whose info word is an explicit Markdown alias;
 *   · a collapsed caret or any non-empty selection that overlaps the block
 *     reveals the whole original fence text (selectionTouchesRegion);
 *   · no selection touching the block replaces the whole [from, to] range with
 *     one block widget at its original position;
 *   · clicking the preview or moving into it with the keyboard leaves the
 *     widget and restores the exact source bytes;
 *   · every byte still belongs to the CM document, so save/undo/history never
 *     know the preview exists.
 *
 * The renderer is the existing, escaping Markdown-to-HTML projector
 * (window.mpExtras.mdToHtml) with math enabled. Raw HTML is escaped there, and
 * the fragment is additionally made passive here: no event attributes and no
 * document links. Images keep the editor's normal Markdown image contract
 * (document-relative paths, image-host URLs, alt placeholder on failure);
 * external CSS resources and script-capable URLs are still rejected. Inner Mermaid diagrams are the
 * only asynchronous part; they render through the shared queue with the
 * EDITOR theme (never the export theme), and a late result is dropped unless
 * this exact mounted widget still owns the same source and region revision.
 */
const mdFenceHeights = new Map();
const MD_FENCE_HEIGHT_MAX = 128;
let mdFenceRendered = 0, mdFenceStaleDrops = 0, mdFenceErrors = 0, mdFenceThemeRefreshes = 0;
let mdFenceScanCount = 0, mdFenceUpdateCount = 0;
/* Width is part of the estimate: the same fragment is taller in a narrow
 * split than in a wide one. Bucketing keeps the key stable during smooth
 * resizes while still letting CM reserve the right height in a long document. */
let mdFenceWidthHint = 800;
const mdFenceHeightKey = (src, theme, contextVersion, width = mdFenceWidthHint) =>
  theme + '|' + contextVersion + '|' + widthBucket(width) + '|' + src;

/* Theme changes are dataset/CSS writes; mounted SVG does not restyle itself.
 * Watch the same two attributes the toolbar already observes, and refresh only
 * widgets whose Mermaid color key actually changed. No CM transaction is
 * dispatched here, so the selection/caret cannot move. */
const liveDiagramWidgets = new Set();
let diagramThemeObserver = null;
function watchDiagramTheme() {
  if (diagramThemeObserver || typeof MutationObserver !== 'function' || !document.documentElement) return;
  diagramThemeObserver = new MutationObserver(() => {
    const next = mermaidTheme();
    for (const live of [...liveDiagramWidgets]) {
      try { live.refreshTheme(next); } catch { /* 单个 widget 失败不影响其它 */ }
    }
  });
  diagramThemeObserver.observe(document.documentElement, {
    attributes: true, attributeFilter: ['data-mode', 'data-editor-theme', 'data-mp-dark', 'data-mp-reading', 'style'],
  });
}

const MD_PREVIEW_BLOCKED = new Set([
  'script', 'iframe', 'object', 'embed', 'applet', 'frame', 'frameset', 'link',
  'meta', 'base', 'form', 'button', 'select', 'textarea', 'video', 'audio',
  'source', 'track', 'canvas', 'portal', 'template',
]);

/** URL policy for non-image references (links, CSS resources). Document links
 *  are made inert on purpose, and external CSS resources never load. A fragment
 *  (`#id`) is allowed for SVG paint servers. Images use mdPreviewImageSrc. */
function mdPreviewUrl(raw, fragment = false) {
  const value = String(raw == null ? '' : raw).trim();
  if (!value) return '';
  if (value.startsWith('#')) return fragment ? value : '';
  if (/^\/\//.test(value)) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return /^(?:data|blob|file):/i.test(value) ? value : '';
  return value;
}

/** Images keep the editor's existing Markdown image contract: document-relative
 *  paths go through the same resolver as native image widgets (in DSH the base
 *  URL points at the host image route), and ordinary image-host URLs stay URLs.
 *  Only script-capable schemes are rejected; a failed load is replaced by the
 *  alt-text placeholder by the widget's error handler. */
function mdPreviewImageSrc(raw) {
  const src = String(raw == null ? '' : raw).trim();
  if (!src) return '';
  if (/^(?:javascript|vbscript):/i.test(src) || /^data:text\/html/i.test(src)) return '';
  try { return resolveImageSource(src, mpDocDir) || src; } catch { return src; }
}

function mdPreviewStyle(value) {
  return String(value == null ? '' : value).replace(/url\s*\(\s*(['"]?)([^'")]*)\1\s*\)/gi,
    (whole, _quote, url) => mdPreviewUrl(url, true) ? whole : 'none');
}

function mdPreviewStyleText(value) {
  return String(value == null ? '' : value)
    .replace(/@import[^;]*;?/gi, '')
    .replace(/url\s*\(\s*(['"]?)([^'")]*)\1\s*\)/gi, (whole, _quote, url) => mdPreviewUrl(url, true) ? whole : 'none');
}

/* Defense in depth, not the primary boundary: the fragment renderer escapes
 * raw HTML already. This pass makes sure a future renderer change, a Mermaid
 * SVG, or an image/link syntax cannot turn the widget into an active surface. */
function sanitizeMarkdownPreview(root) {
  for (const el of [...root.querySelectorAll('*')]) {
    if (!root.contains(el)) continue;
    const tag = el.localName.toLowerCase();
    if (MD_PREVIEW_BLOCKED.has(tag)) { el.remove(); continue; }
    if (tag === 'input') {
      if (String(el.getAttribute('type') || '').toLowerCase() !== 'checkbox') { el.remove(); continue; }
      el.setAttribute('disabled', '');
    }
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      const value = attr.value;
      if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction' || name === 'action' ||
          name === 'ping' || name === 'http-equiv' || name === 'contenteditable' || name === 'autofocus' ||
          name === 'tabindex' || name === 'target' || name === 'rel' || name === 'download' ||
          name === 'referrerpolicy' || name === 'crossorigin' || name === 'integrity') {
        el.removeAttribute(attr.name); continue;
      }
      if (name === 'href' || name === 'xlink:href') {
        // Document links are intentionally inert: the first click on a preview
        // belongs to "enter the block", not to the link.
        let kept = '';
        if (tag === 'use') kept = /^#/.test(String(value).trim()) ? String(value).trim() : '';
        else if (tag === 'image') kept = mdPreviewImageSrc(value);
        if (kept) el.setAttribute(attr.name, kept); else el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'src') {
        const kept = (tag === 'img' || tag === 'image') ? mdPreviewImageSrc(value) : '';
        if (kept) el.setAttribute(attr.name, kept); else el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'srcset' || name === 'poster' || name === 'background' || name === 'data') {
        el.removeAttribute(attr.name); continue;
      }
      if (name === 'style') {
        const kept = mdPreviewStyle(value);
        if (kept) el.setAttribute('style', kept); else el.removeAttribute('style');
      }
    }
    if (tag === 'style') {
      // Mermaid puts its generated stylesheet inside the SVG. Any other style
      // element is not produced by the fragment renderer, so it is not trusted.
      if (!el.closest('.mp-mermaid')) { el.remove(); continue; }
      el.textContent = mdPreviewStyleText(el.textContent);
    }
    if (tag === 'a') { /* href was removed above; text remains read-only */ }
    /* A preview image is content, not a draggable file: dragging from it must
       stay a text/selection gesture that can enter the source block. */
    if (tag === 'img') el.setAttribute('draggable', 'false');
    if (tag === 'img' && !el.getAttribute('src')) {
      const alt = el.getAttribute('alt') || '';
      const placeholder = document.createElement('span');
      placeholder.className = 'mp-md-fence-img-alt';
      placeholder.textContent = alt || '图片';
      el.replaceWith(placeholder);
    }
    if (tag === 'image' && !el.getAttribute('href') && !el.getAttribute('xlink:href')) el.remove();
  }
}

function renderMarkdownFenceFallback(box, source) {
  const pre = document.createElement('pre');
  pre.className = 'mp-md-fence-fallback';
  const code = document.createElement('code');
  code.textContent = String(source == null ? '' : source);
  pre.appendChild(code);
  box.replaceChildren(pre);
  box.dataset.mpMdFenceState = 'fallback';
}

function renderMarkdownFenceHtml(fragment, svgs, lineAnchors = true) {
  const api = typeof window !== 'undefined' ? window.mpExtras : null;
  if (!api || typeof api.mdToHtml !== 'function') return null;
  /* The caller prepares one public fragment and uses that same string for the
   * Mermaid scan and the HTML projection. Fragment semantics mean no YAML
   * front-matter stripping and no second public snapshot pass. Line anchors are
   * disabled when a public snapshot could have removed source lines, so a click
   * cannot be pointed at the wrong line; it falls back to the fragment's first. */
  return api.mdToHtml(String(fragment == null ? '' : fragment),
    { nested: true, math: true, mermaidSvgs: svgs, lineAnchors: lineAnchors === true });
}

class MarkdownFenceWidget extends WidgetType {
  constructor(src, from, to, theme, region) {
    super();
    this.src = src;
    this.from = from;
    this.to = to;
    this.theme = theme;
    this.regionId = region?.id ?? null;
    this.regionRevision = region?.revision ?? 0;
    this.contextVersion = region?.contextVersion ?? 0;
  }
  /* All fields that affect rendering or bounds participate, so a reused widget
     can never keep DOM from another source, theme, position or container. */
  eq(other) {
    return other.src === this.src && other.theme === this.theme &&
      other.from === this.from && other.to === this.to &&
      other.regionId === this.regionId && other.regionRevision === this.regionRevision &&
      other.contextVersion === this.contextVersion;
  }
  toDOM(inputView) {
    const box = document.createElement('div');
    box.className = 'mp-md-fence';
    box.dataset.mpFrom = String(this.from);
    box.dataset.mpTo = String(this.to);
    box.dataset.mpMdFence = this.theme + '|' + this.from + ':' + this.to + '|' + hash32(this.src);
    let region = null;
    try { region = inputView.state.field(regionIndexField, false)?.byId.get(this.regionId) || null; } catch { }
    if (region) {
      box.dataset.mpRegion = region.id;
      bindContainer(box, region.context, true);
    }
    /* Fragment line 0 is the document line after the Markdown opening fence.
       Click mapping uses this base plus the renderer's per-block line anchor. */
    let bodyLine = 0;
    try { bodyLine = inputView.state.doc.lineAt(this.from).number + 1; } catch { }
    box.dataset.mpBodyLine = String(bodyLine);
    const body = this.src;
    const live = {
      disposed: false, started: false, pending: 0, painted: false, retries: 0,
      fragment: '', svgs: new Map(), theme: this.theme, sources: [], generation: 0,
      anchors: !/<!--/.test(body), refreshTheme: () => {},
    };
    try { box.__mpMdFenceLive = live; } catch { }
    liveDiagramWidgets.add(live);
    watchDiagramTheme();
    const later = fn => typeof queueMicrotask === 'function' ? queueMicrotask(fn) : Promise.resolve().then(fn);
    const requestMeasure = () => { try { inputView.requestMeasure(); } catch { /* 视图已销毁 */ } };
    const rememberHeight = () => {
      if (live.disposed || !box.isConnected) return;
      try {
        const rect = box.getBoundingClientRect(), h = rect.height;
        if (!(h > 0)) return;
        const width = box.clientWidth || rect.width || mdFenceWidthHint;
        if (width > 0) mdFenceWidthHint = width;
        mdFenceHeights.set(mdFenceHeightKey(body, this.theme, this.contextVersion, width || mdFenceWidthHint), h);
        if (mdFenceHeights.size > MD_FENCE_HEIGHT_MAX) mdFenceHeights.delete(mdFenceHeights.keys().next().value);
      } catch { /* 量不到就退化成无估计 */ }
    };
    /* After every DOM fill (initial, Mermaid backfill, image load/failure) the
       block's real height changes. Update the estimate for future scroll-ins and
       ask CM to measure this mounted box before the next paint. */
    const measure = () => { if (live.disposed) return; rememberHeight(); requestMeasure(); };
    const paint = () => {
      if (live.disposed) return;
      let html;
      try { html = renderMarkdownFenceHtml(live.fragment, live.svgs, live.anchors); }
      catch (error) {
        mdFenceErrors += 1;
        renderMarkdownFenceFallback(box, body);
        requestMeasure();
        return;
      }
      if (html == null) { renderMarkdownFenceFallback(box, body); requestMeasure(); return; }
      const template = document.createElement('template');
      template.innerHTML = String(html);
      sanitizeMarkdownPreview(template.content);
      const firstPaint = !live.painted;
      box.replaceChildren(template.content);
      box.dataset.mpMdFenceState = 'ready';
      live.painted = true;
      mdFenceRendered += 1;
      /* First fill happens inside CM's render pass: do not force layout here.
         A later fill (Mermaid backfill) must tell CM before the next paint. */
      if (!firstPaint) requestMeasure();
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(measure);
      else setTimeout(measure, 0);
    };
    /* Only the Mermaid color key triggers a repaint. New SVGs are collected
       off-screen; the old preview stays until the new generation is complete,
       so switching themes does not flash the source block. A newer theme change
       invalidates older callbacks. No selection/transaction is touched. */
    live.refreshTheme = (next) => {
      if (live.disposed || next === live.theme) return;
      live.theme = next;
      if (!live.started || !live.sources.length) return;
      mdFenceThemeRefreshes += 1;
      const generation = ++live.generation;
      const nextSvgs = new Map();
      let remaining = live.sources.length;
      live.pending = remaining;
      for (const src of live.sources) {
        requestMermaid(src, next, null, (svg) => {
          if (live.disposed || generation !== live.generation) { mdFenceStaleDrops += 1; return; }
          if (svg) nextSvgs.set(src, svg);
          remaining -= 1;
          live.pending = remaining;
          if (remaining === 0) { live.svgs = nextSvgs; paint(); }
        });
      }
    };
    /* Images follow the same resource contract as native Markdown image
       widgets; a failed load degrades to the alt placeholder. Both outcomes
       change this block's height, so both re-measure it. */
    const onMedia = (event) => {
      if (live.disposed) return;
      const img = event.target;
      if (!img || img.tagName !== 'IMG') return;
      if (event.type === 'error' && !img.dataset.mpMdFailed) {
        img.dataset.mpMdFailed = '1';
        const alt = img.getAttribute('alt') || '';
        const placeholder = document.createElement('span');
        placeholder.className = 'mp-md-fence-img-alt';
        placeholder.textContent = alt || '图片加载失败';
        img.replaceWith(placeholder);
      }
      measure();
    };
    box.addEventListener('load', onMedia, true);
    box.addEventListener('error', onMedia, true);
    const start = (attempt = 0) => {
      if (live.disposed || live.started) return;
      if (!window.mpExtras || typeof window.mpExtras.mdToHtml !== 'function') {
        if (attempt >= 2) { renderMarkdownFenceFallback(box, body); requestMeasure(); return; }
        live.retries = attempt + 1;
        later(() => start(attempt + 1));
        return;
      }
      live.started = true;
      try { live.fragment = publicMarkdown(body); }
      catch (error) { mdFenceErrors += 1; live.fragment = body; }
      let sources = [];
      try { sources = fragmentMermaidSources(live.fragment).filter(src => src.trim()); }
      catch (error) { mdFenceErrors += 1; }
      live.sources = sources;
      const generation = ++live.generation;
      paint();
      if (!sources.length) return;
      let remaining = sources.length, dirty = false;
      live.pending = remaining;
      for (const src of sources) {
        requestMermaid(src, live.theme, null, (svg) => {
          if (live.disposed || generation !== live.generation) { mdFenceStaleDrops += 1; return; }
          if (svg) { live.svgs.set(src, svg); dirty = true; }
          remaining -= 1;
          live.pending = remaining;
          if (remaining === 0 && dirty) paint();
        });
      }
    };
    /* A generated link must not own the first click; the same click is the
       gesture that enters the source block through clickToSource. */
    box.addEventListener('click', (event) => {
      const anchor = event.target && event.target.closest ? event.target.closest('a') : null;
      if (anchor) { event.preventDefault(); event.stopPropagation(); }
    }, true);
    start();
    return box;
  }
  get estimatedHeight() {
    const h = mdFenceHeights.get(mdFenceHeightKey(this.src, this.theme, this.contextVersion));
    return typeof h === 'number' && h > 0 ? h : -1;
  }
  ignoreEvent() { return false; }
  destroy(dom) {
    const live = dom && dom.__mpMdFenceLive;
    if (live) { live.disposed = true; liveDiagramWidgets.delete(live); }
    try { if (dom) delete dom.__mpMdFenceLive; } catch { /* 忽略 */ }
  }
}

function markdownFenceWidget(src, from, to, region) {
  return new MarkdownFenceWidget(src, from, to, mermaidTheme(), region);
}

const markdownFenceBlocksField = StateField.define({
  create(state) { mdFenceScanCount++; return scanMarkdownFenceBlocks(state.doc, state.field(markdownContext).blocks); },
  update(value, tr) {
    mdFenceUpdateCount++;
    if (!tr.docChanged) return value;
    const context = tr.state.field(markdownContext);
    if (!context.rebuilt && tr.state.field(editPlan)) {
      const touched = new Set();
      tr.changes.iterChangedRanges((from, to) => { for (const b of rangesTouching(value, from, to)) touched.add(b); });
      return value.map((b) => {
        const mapped = { ...b, from: tr.changes.mapPos(b.from, 1), to: tr.changes.mapPos(b.to, -1) };
        if (!touched.has(b)) return mapped;
        mdFenceScanCount++;
        const block = blockAt(context.blocks, mapped.from);
        return (block && scanMarkdownFenceBlocks(tr.state.doc, [block])[0]) || mapped;
      });
    }
    let touched = context.rebuilt;
    tr.changes.iterChangedRanges((from, to) => {
      if (value.some(b => from <= b.to && to >= b.from)) touched = true;
    });
    if (touched) { mdFenceScanCount++; return scanMarkdownFenceBlocks(tr.state.doc, context.blocks); }
    return value.map(b => ({ ...b, from: tr.changes.mapPos(b.from, 1), to: tr.changes.mapPos(b.to, 1) }));
  },
});

function buildMarkdownFenceDecorations(state) {
  const out = [];
  const index = state.field(regionIndexField, false);
  if (!index) return Decoration.none;
  for (const block of state.field(markdownFenceBlocksField, false) || []) {
    const region = regionAt(index, block.from, 'markdown');
    if (!region) continue;
    if (state.selection.ranges.some(range => selectionTouchesRegion(region, range))) continue;
    out.push(Decoration.replace({
      widget: markdownFenceWidget(block.src, block.from, block.to, region),
      block: true,
    }).range(block.from, block.to));
  }
  return Decoration.set(out, true);
}

const markdownFenceDecorations = StateField.define({
  create: buildMarkdownFenceDecorations,
  update(value, tr) {
    if (!tr.docChanged && !tr.selection &&
        tr.startState.field(markdownFenceBlocksField) === tr.state.field(markdownFenceBlocksField) &&
        tr.startState.field(regionIndexField) === tr.state.field(regionIndexField)) return value;
    return buildMarkdownFenceDecorations(tr.state);
  },
  provide: f => EditorView.decorations.from(f),
});

function mathWidget(tex, display, live = false, selected = false, region = null) {
  const key = (live ? "L" : display ? "B" : "I") + (selected ? "S" : "") + region?.id + ':' + region?.contextVersion + ':' + tex;
  let w = widgetCache.get(key);
  if (w) { widgetCache.delete(key); widgetCache.set(key, w); return w; } // LRU touch
  w = new MathPreview(tex, display, live, selected, region);
  widgetCache.set(key, w);
  if (widgetCache.size > 256) widgetCache.delete(widgetCache.keys().next().value);
  return w;
}

class MathPreview extends WidgetType {
  constructor(tex, display = false, live = false, selected = false, region = null) { super(); this.tex = tex; this.display = display; this.live = live; this.selected = selected; this.region = region; }
  eq(other) { return other.tex === this.tex && other.display === this.display && other.live === this.live && other.selected === this.selected
    && other.region?.id === this.region?.id && other.region?.contextVersion === this.region?.contextVersion; }
  toDOM(inputView) {
    const span = document.createElement("span");
    span.className = this.live && !this.display ? "mp-cm6-math-live-chip"
      : this.live ? "mp-cm6-math-block mp-cm6-math-live"
      : this.display ? "mp-cm6-math-block" : "mp-cm6-math";
    // 【选区态·2026-10-07】公式落在选区里但**光标不在其中**时保持渲染，只加选中底色
    // （原生 ::selection 盖不到 widget 内部字形，必须自带类；色值走主题变量，不写死）。
    if (this.selected) span.className += " mp-math-selected";
    // Cached widgets can be reused after undo with a new region revision.
    const region = this.region && inputView.state.field(regionIndexField).byId.get(this.region.id);
    if (region) { span.dataset.mpRegion = region.id; bindContainer(span, region.context, this.display); }
    const lease = region ? rendererLifecycle.mount(inputView,region,span) : null;
    renderMathDOM(span, this.tex, this.display);
    if (!this.display && !this.live) rememberInlineMathMetrics(inputView, this.region, span);
    if (this.display) {
      const remember = () => rememberBlockHeight(this.tex, span, this.live, region, lease);
      if (!this.live && lease) {
        blockMathFit ??= createBlockMathFit(floatScrollbarHit, mpZoomOf, !!mpPref('fitMath'));
        if (!blockMathFit.mount(span, inputView, lease, remember)) remember();
      } else remember();
    }
    return span;
  }
  // CM6 契约：estimatedHeight 是数值，-1＝无估计（基类哨兵）；绝不下发 undefined
  //（复核实锤：undefined 使高度图 n<0 判false → NaN → 构造期 viewport 崩）。
  // live 中间态 tex 恒 miss 稳态表 → 回退上一 live 高度（防编辑期间下方内容每键跳）。
  get estimatedHeight() {
    if (!this.display && !this.live) return -1;
    const h = blockHeights.get(mathHeightKey(this.tex,this.region));
    if (h !== undefined) return h;
    return this.live && lastLiveHeight > 0 && lastLiveHeightKey === mathHeightKey('',this.region) + ':' + this.region?.id ? lastLiveHeight : -1;
  }
  ignoreEvent() { return false; } // 点击交给 view → 源码落位
  destroy(dom) { rendererLifecycle.release(dom); }
}

// KaTeX already supplies ascent/depth in em. Keep that region's last rendered
// metrics while its source is open, without reading layout or cloning glyphs.
const inlineMathMetrics = new Map();
function inlineMetricKey(inputView, region) {
  return region ? inputView.state.field(regionIndexField).epoch + ':' + region.id : null;
}
function rememberInlineMathMetrics(inputView, region, dom) {
  const key = inlineMetricKey(inputView, region);
  if (!key) return null;
  let ascent = 0, depth = 0, found = false;
  for (const strut of dom.querySelectorAll('.katex-html > .katex-base > .katex-strut, .katex-html > .base > .strut')) {
    if (!strut.style.height.endsWith('em')) continue;
    const height = parseFloat(strut.style.height), below = -(parseFloat(strut.style.verticalAlign) || 0);
    if (!Number.isFinite(height) || !Number.isFinite(below)) continue;
    ascent = Math.max(ascent, height - below); depth = Math.max(depth, below); found = true;
  }
  if (!found) { inlineMathMetrics.delete(key); return null; }
  const metrics = { ascent, depth };
  inlineMathMetrics.delete(key); inlineMathMetrics.set(key, metrics);
  if (inlineMathMetrics.size > 256) inlineMathMetrics.delete(inlineMathMetrics.keys().next().value);
  return metrics;
}
class InlineMathSpace extends WidgetType {
  constructor(tex, region, epoch) {
    super(); this.tex = tex; this.region = region; this.epoch = epoch;
    this.metrics = inlineMathMetrics.get(epoch + ':' + region?.id);
  }
  eq(other) {
    return other.epoch === this.epoch && other.region?.id === this.region?.id &&
      other.region?.contextVersion === this.region?.contextVersion &&
      (this.metrics && other.metrics ? this.metrics.ascent === other.metrics.ascent && this.metrics.depth === other.metrics.depth : other.tex === this.tex);
  }
  toDOM(inputView) {
    if (!this.metrics) {
      const rendered = document.createElement('span'), html = renderMathHTML(this.tex, false);
      if (html) rendered.innerHTML = html;
      this.metrics = rememberInlineMathMetrics(inputView, this.region, rendered);
    }
    const space = document.createElement('span');
    space.className = 'katex mp-inline-math-space'; space.setAttribute('aria-hidden', 'true');
    if (this.metrics) {
      space.style.height = (this.metrics.ascent + this.metrics.depth) + 'em';
      space.style.verticalAlign = -this.metrics.depth + 'em';
    }
    return space;
  }
  ignoreEvent() { return true; }
}

/* ══ 引擎级偏好（版心宽度 / 内容缩放 / 工具岛尺寸 / 状态栏）═════════════════════════
 *  为什么不用宿主 webFrame.setZoomLevel：那个缩放是**整页**的（工具栏、浮层、状态栏、固定定位
 *  全部一起变），用户要的正好相反——内容区缩放、工具岛大小独立。做法是把缩放放在
 *  **包着 .cm-editor 的普通 div** 上（CSS `zoom`），工具栏挂在 body 上、天然在缩放盒之外。
 *  `zoom` 的实测语义（`.mp-verify\v304\probe-zoom-measure.mjs`）：
 *    · 被缩放元素**自己**的 rect 宽高读出来仍是未缩放的 CSS 像素 ⇒ CM6 的高度图/命中测试坐标自洽；
 *    · `width:100%` 之类的百分比按**未缩放**的父盒解析（1400 的盒在 1.5 档出 2100 视觉像素）；
 *    · 因此"版心视觉宽度 = 视口 × 百分比"必须写成 `视口 × 百分比 ÷ 缩放`。
 *  性能：只有窗口 resize 才重算版心（rAF 合并）；打字路径上一个字节都没加。 */
const MP_PREFS = [
  { id: "pageWidth", def: 74, min: 40, max: 100 },   // 版心：占窗口宽的百分比（默认贴合 Typora 观感）
  { id: "fitMath", def: 0, min: 0, max: 1 },
  { id: "zoom", def: 100, min: 50, max: 300 },       // 内容缩放（%）
  { id: "island", def: 100, min: 80, max: 140 },     // 工具岛尺寸（%），与缩放互不影响
  { id: "statusbar", def: 1, min: 0, max: 1 },       // 底部状态栏开关
  { id: "floatAvoidance", def: 1, min: 0, max: 1 }, // 公式预渲染框就近避让
];
const mpPref = (id) => {
  const spec = MP_PREFS.find((p) => p.id === id) || { def: 100, min: 0, max: 1e9 };
  try {
    const raw = localStorage.getItem("mp-pref-" + id);
    const v = raw == null || raw === "" ? NaN : Number(raw);
    return Number.isFinite(v) ? Math.min(spec.max, Math.max(spec.min, v)) : spec.def;
  } catch { return spec.def; }
};
const mpSetPref = (id, v) => {
  const spec = MP_PREFS.find((p) => p.id === id);
  if (!spec) return;
  const n = Math.min(spec.max, Math.max(spec.min, Number(v)));
  if (!Number.isFinite(n)) return;
  try { localStorage.setItem("mp-pref-" + id, String(n)); } catch { /* 无存储 */ }
  if (id === 'floatAvoidance') applyFloatPreference();
  else applyEnginePrefs(id);
  mpPrefNotify([id]);
};
const mpPrefsAll = () => { const o = {}; for (const p of MP_PREFS) o[p.id] = mpPref(p.id); return o; };
/** 【订阅·2026-10-06】偏好变化的**唯一广播口**：设置面板滑杆、状态栏数字口、`Ctrl+=/-/0`、
 *  `Ctrl+滚轮`、菜单里的不透明度滑杆——**任何一处改值都从这里出去**；订阅者（设置面板）据此刷新自己的
 *  显示，于是"改一处、其余几处立即同步"成立（用户报障的另一半：面板数字不动）。
 *  「不重开应用即生效」也由这条保证：改值 → applyEnginePrefs()（写 CSS 变量 + rAF 算版心）→ 广播。 */
const mpPrefSubs = new Set();
const mpPrefSubscribe = (fn) => { try { mpPrefSubs.add(fn); } catch { /* 忽略 */ } return () => { try { mpPrefSubs.delete(fn); } catch { /* 忽略 */ } }; };
function mpPrefNotify(ids) {
  const snap = mpPrefsAll();
  for (const fn of [...mpPrefSubs]) { try { fn(snap, ids); } catch (err) { console.error("[mp] prefs 订阅者异常：", err); } }
}
window.mpPrefs = { get: mpPrefsAll, set: mpSetPref, subscribe: mpPrefSubscribe, notify: mpPrefNotify };
let blockMathFit = null;
let mpPageRaf = 0;
let mpAppliedPageWidthPct = null;
let mpMeasuredPageWidth = null;
const mpRoundPageWidth = typeof CSS !== 'undefined' && CSS.supports('width', 'round(nearest, 2px, 1px)');
function viewportPageWidth(ratio) {
  const width = `max(${320 * ratio}px, ${100 * ratio}vw)`;
  return mpRoundPageWidth ? `round(nearest, ${width}, 1px)` : width;
}
function applyEnginePrefs(changedPref) {
  const root = document.documentElement;
  const p = mpPrefsAll();
  // The built-in island is a fixed toolbar. User CSS may also use its scale for document content.
  const toolbarOnly = changedPref === "island" && mpAppliedPageWidthPct === p.pageWidth / 100 &&
    root.style.getPropertyValue("--mp-zoom") === (p.zoom / 100).toFixed(4) &&
    root.dataset.mpStatusbar === (p.statusbar ? "1" : "0") &&
    !document.getElementById("mp-user-theme") && root.dataset.userTheme !== "on";
  if (!toolbarOnly) { mathGeometryVersion++; window.mpEngine?.commands.geometryIntent(); }
  // The first glyph must already follow the viewport if the native window is resized.
  if (mpAppliedPageWidthPct === null && !root.style.getPropertyValue("--mp-page-width")) {
    root.style.setProperty("--mp-page-width", viewportPageWidth(p.pageWidth / p.zoom));
  }
  root.style.setProperty("--mp-island-scale", (p.island / 100).toFixed(3));
  root.style.setProperty("--mp-zoom", (p.zoom / 100).toFixed(4));
  root.dataset.mpStatusbar = p.statusbar ? "1" : "0";
  if (zoomWrap) zoomWrap.style.setProperty("--mp-zoom", (p.zoom / 100).toFixed(4));
  if (!toolbarOnly) { schedulePageWidth(); scheduleTableWidthRefresh(); blockMathFit?.update(!!p.fitMath); }
  applyFloatPreference();
}
function schedulePageWidth() {
  if (mpPageRaf) return;
  mpPageRaf = requestAnimationFrame(() => { mpPageRaf = 0; mpApplyPageWidth(); });
}
function mpApplyPageWidth() {
  const root = document.documentElement;
  const pct = mpPref("pageWidth") / 100;
  const z = mpPref("zoom") / 100;
  const clientWidth = root.clientWidth || window.innerWidth || 1200;
  /* 口径：滑杆说的是**视觉**宽度＝窗口宽 × 百分比。
     `zoom` 的百分比按**未缩放**父盒解析（实测 1400 的盒在 1.5 档出 2100 视觉像素），
     所以文档坐标里的宽度要除以缩放，最终视觉宽度才等于滑杆值。 */
  const docPx = Math.round((Math.max(320, clientWidth) * pct) / z);
  // The desktop scroll gutter belongs to the editor. A host with a root gutter
  // instead keeps the measured client width, as do engines without CSS rounding.
  const width = mpRoundPageWidth && clientWidth === window.innerWidth ? viewportPageWidth(pct / z) : docPx + "px";
  const changed = root.style.getPropertyValue("--mp-page-width") !== width;
  if (changed || mpMeasuredPageWidth !== docPx) {
    const anchor = mpAppliedPageWidthPct !== null && mpAppliedPageWidthPct !== pct
      ? captureParagraphAnchor(document.documentElement.dataset.mpReading === '1') : null;
    mathGeometryVersion++;
    if (changed) root.style.setProperty("--mp-page-width", width);
    if (anchor) restoreReadingAnchor(anchor);
  }
  mpAppliedPageWidthPct = pct;
  mpMeasuredPageWidth = docPx;
  scheduleTableWidthRefresh();
}
/** 缩放外壳：`#editor` 的父级。工具栏/状态栏挂在 body 上 ⇒ 永远在缩放盒外（这就是"解耦"）。 */
let zoomWrap = null;
function installZoomWrap() {
  const host = document.getElementById("editor");
  if (!host || !host.parentNode) return null;
  const wrap = document.createElement("div");
  wrap.className = "mp-zoom-wrap";
  host.parentNode.insertBefore(wrap, host);
  wrap.appendChild(host);
  wrap.style.setProperty("--mp-zoom", (mpPref("zoom") / 100).toFixed(4));
  zoomWrap = wrap;
  return wrap;
}
try {
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => schedulePageWidth()).observe(document.documentElement);
} catch { /* 无 RO：resize 兜底 */ }
window.addEventListener("resize", schedulePageWidth);

/** ── 内容缩放 API（Ctrl+= / Ctrl+- / Ctrl+0 / Ctrl+滚轮 / 状态栏输入口 共用）─────────
 *  语义以 Typora 为准：步长 10%、范围 50–300%、Ctrl+0 回 100%、结果持久化。 */
/* 【步进 5%·2026-10-09 用户要求】改前 10%：Ctrl+滚轮一档跳太多，细调够不着。键盘 Ctrl+=/- 与它同步。 */
const MP_ZOOM_STEP = 5;
function mpZoomTo(v, why) {
  const next = Math.min(300, Math.max(50, Math.round(Number(v))));
  if (!Number.isFinite(next)) return mpPref("zoom");
  try { localStorage.setItem("mp-pref-zoom", String(next)); } catch { /* 无存储 */ }
  applyEnginePrefs();
  syncZoomBadges(next);
  if (why) toastZoom(next);
  return next;
}
const mpZoomBy = (d) => mpZoomTo(mpPref("zoom") + d, true);
/** 状态栏数字口与设置面板滑杆是同一个值的两个视图：这里把两边都刷成同一个数。 */
function syncZoomBadges(v) {
  const pct = String(v) + "%";
  const inp = document.getElementById("mp-status-zoom");
  if (inp && document.activeElement !== inp) inp.value = String(v);
  const badge = document.querySelector(".mp-zoom-badge");
  if (badge) badge.textContent = pct;
  const pane = document.getElementById("mp-set-zoom");
  if (pane && document.activeElement !== pane) pane.value = String(v);
  const lab = document.getElementById("mp-set-zoom-label");
  if (lab) lab.textContent = pct;
}
let zoomToastTimer = 0;
function toastZoom(v) {
  const badge = document.querySelector(".mp-zoom-badge");
  if (!badge) return;
  badge.textContent = v + "%";
  badge.classList.add("is-live");
  clearTimeout(zoomToastTimer);
  zoomToastTimer = setTimeout(() => badge.classList.remove("is-live"), 900);
}
/** 快捷键缩放：CM6 键位（与工具栏/表格命令同一条事务纪律）。 */
const zoomKeys = Prec.high(keymap.of([
  {
    key: "Mod-=", preventDefault: true,
    run: () => { mpZoomBy(MP_ZOOM_STEP); return true; },
  },
  {
    key: "Mod--", preventDefault: true,
    run: () => { mpZoomBy(-MP_ZOOM_STEP); return true; },
  },
  {
    key: "Mod-0", preventDefault: true,
    run: () => { mpZoomTo(100, true); return true; },
  },
]));
window.mpZoom = { get: () => mpPref("zoom"), set: mpZoomTo, by: mpZoomBy, reset: () => mpZoomTo(100, true) };

/* ── 底部状态栏（v2.3.3 观感；性能口径：**零每键 DOM 操作**）──────────────────────
 *  架构与「行内标记」「表格投影」同一条纪律：数据源只有两样——文档**长度**与选区**主位置**；
 *  两者任一不变就一个字节都不碰。因此：
 *    · update() 里先做两个数字的相等判断（O(1)），不等才 touched() 重算文本；
 *    · 只写 textContent / value（不 innerHTML、不建节点、不读布局）——打字时每键一次比较而非一次重建；
 *    · 缩放输入口是**用户操作**才读 value（Enter/失焦），不在键入路径上；输入框自身按 Esc 还原。 */
function buildStatusBar() {
  const bar = document.createElement("div");
  bar.className = "mp-statusbar";
  bar.innerHTML = '<span class="mp-sb-item mp-sb-pos"></span>'
    + '<span class="mp-sb-item mp-sb-sel"></span>'
    + '<span class="mp-sb-item mp-sb-count"></span>'
    + '<span class="mp-sb-spacer"></span>'
    + '<span class="mp-sb-item mp-sb-brand" title="MarkPilot">MarkPilot</span>'
    + '<span class="mp-sb-zoomwrap" title="内容缩放（Ctrl+= 放大 / Ctrl+- 缩小 / Ctrl+0 重置）">'
    + '<span class="mp-zoom-badge">100%</span>'
    + '<input id="mp-status-zoom" class="mp-sb-zoom-input" type="text" inputmode="numeric" autocomplete="off" spellcheck="false" value="100" aria-label="缩放百分比（输入数字后回车）">'
    + '<span class="mp-sb-pct">%</span></span>';
  document.body.appendChild(bar);
  syncZoomBadges(mpPref("zoom"));
  const inp = bar.querySelector(".mp-sb-zoom-input");
  const commit = () => {
    const v = Number(String(inp.value).replace(/[^0-9.]/g, ""));
    if (!Number.isFinite(v) || v <= 0) { inp.value = String(mpPref("zoom")); return; }
    mpZoomTo(v, true);
  };
  inp.addEventListener("keydown", (e) => {
    /* 【#50·2026-10-18 实测缺陷 M4】IME 组字中的 Enter/Esc 是"上屏/取消候选"，不是提交：
       改前不查 isComposing ⇒ 用中文/数字输入法按回车上屏时提前提交（实测组字 "12" 叠进 100
       得到 12100、回车直接提交成 300% 并 blur）。与搜索框（extras.js:165）同口径。 */
    if (e.isComposing || e.keyCode === 229) return;
    // 只认 Enter / Esc；其余按键留给浏览器（不改文档、不冒泡到编辑器快捷键）
    if (e.key === "Enter") { e.preventDefault(); commit(); inp.blur(); }
    else if (e.key === "Escape") { e.preventDefault(); inp.value = String(mpPref("zoom")); inp.blur(); }
    e.stopPropagation();
  });
  inp.addEventListener("blur", () => { commit(); bar.classList.remove("is-editing"); });
  inp.addEventListener("mousedown", (e) => e.stopPropagation());
  const badge = bar.querySelector(".mp-zoom-badge");
  const pct = bar.querySelector(".mp-sb-pct");
  const openEditor = () => { bar.classList.add("is-editing"); inp.focus(); inp.select(); };
  badge.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); openEditor(); });
  pct.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); inp.focus(); });
  return bar;
}
const sbField = StateField.define({
  create: () => ({ len: -1, head: -1, anchor: -1, upd: null }),
  update(value, tr) {
    if (!tr.docChanged && !tr.selection) return value;
    return { len: tr.state.doc.length, head: tr.state.selection.main.head, anchor: tr.state.selection.main.anchor, upd: value.upd };
  },
});
const statusBarPlugin = ViewPlugin.fromClass(class {
  constructor(view) { this.view = view; this.raf = 0; this.build(view); }
  build(view) {
    const el = document.querySelector(".mp-statusbar");
    if (!el) { this.dom = null; return; }
    this.dom = {
      el,
      pos: el.querySelector(".mp-sb-pos"),
      sel: el.querySelector(".mp-sb-sel"),
      count: el.querySelector(".mp-sb-count"),
    };
    for (const k of ["pos", "sel", "count"]) { const n = this.dom[k]; if (n && !n.firstChild) n.appendChild(document.createTextNode("")); }
    this.last = "";
    this.updateInfo(view, true);
  }
  update(u) {
    const st = u.state.field(sbField, false);
    const before = u.startState.field(sbField, false);
    if (!u.docChanged && !u.selectionSet) return;
    if (st && before && st.len === before.len && st.head === before.head && st.anchor === before.anchor) return;
    // 合并到下一帧：连续按键只重算一次，且不在 transaction 里读布局
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      if (this.dom) this.updateInfo(this.view, false);
    });
  }
  /** 【就地写文本·3.0.4】`el.textContent = x` 的实现是**删旧文本节点 + 建新文本节点**
   *  （每次都是 childList 变动 + 一次分配）。状态栏读数是每帧都会被改的数字，
   *  直接改已存在文本节点的 `nodeValue` 是**原地写**：零节点创建、零回收。
   *  探针口径（`probe-statusbar-perf.mjs`）：跑完 20 次光标移动 / 20 次键入，
   *  状态栏的 childList 变动必须为 **0**。 */
  setText(el, s) {
    if (!el) return;
    const n = el.firstChild;
    if (n && n.nodeType === 3) { if (n.nodeValue !== s) n.nodeValue = s; return; }
    el.textContent = s;
  }
  updateInfo(view, force) {
    if (!this.dom) return;
    const state = view.state;
    const doc = state.doc;
    const head = state.selection.main.head;
    const line = doc.lineAt(head);
    const col = head - line.from + 1;                    // 人类口径：第 1 列起
    const selLen = state.selection.ranges.reduce((n, r) => n + Math.abs(r.to - r.from), 0);
    const total = doc.lines;
    const key = head + "|" + selLen + "|" + doc.length + "|" + total;
    if (!force && key === this.last) return;             // 真·零改动：数字没变就不碰 DOM
    this.last = key;
    this.setText(this.dom.pos, `行 ${line.number}/${total} · 列 ${col}`);
    this.setText(this.dom.sel, selLen ? `选中 ${selLen} 字` : "");
    this.setText(this.dom.count, `${doc.length} 字`);
  }
  destroy() { if (this.raf) cancelAnimationFrame(this.raf); }
});

/** 状态栏的"一句话提示"（不新增 DOM 通道，复用"选中"格的原地写文本）。
 *  用途＝那些**静默拒绝**的操作（首个用户：分隔行上按 `Shift+Enter`）——按了没反应像坏了。
 *  口径：显示 1.5 秒后把常规内容原样还原；**只在这条拒绝路径上调用一次**，不在每键路径上。 */
let statusHintTimer = 0;
function statusBarHint(text, ms = 1500) {
  const bar = document.querySelector(".mp-statusbar");
  const el = bar && bar.querySelector(".mp-sb-sel");
  if (!el) return false;
  if (!el.firstChild || el.firstChild.nodeType !== 3) el.textContent = "";
  const node = el.firstChild;
  const prev = node.nodeValue || "";
  node.nodeValue = text;                                  // 原地写：不建节点
  clearTimeout(statusHintTimer);
  statusHintTimer = setTimeout(() => {
    try {
      if (node.nodeValue === text) node.nodeValue = prev;  // 期间没被别人改过才还原
      /* 提示期间文档/选区可能变过：让状态栏**下一帧强制重算**一次，
         否则 `last` 与旧值相同会导致"提示消失后内容不刷新"。 */
      if (view) requestAnimationFrame(() => { try { view.requestMeasure(); } catch { /* 忽略 */ } });
    } catch { /* 忽略 */ }
  }, ms);
  return true;
}
/* 把提示通道交给表格键位层（tables.js 不认识状态栏，避免循环依赖）。 */
setTableHint(statusBarHint);

/* ══ 文档目录（相对路径图的解析基准）══════════════════════════════════════════════
 *  壳层在装载文档**之前**写 `window.__mpDocDir` 并发 `mp:docdir`（见 MarkPilot-CM6\renderer\host.js）。
 *  引擎这边：① 用 `mpSetDocPath` 设/清 `<base href>`；② 目录变化时**踢一脚图片装饰**
 *  （widget 的 srcKey 只含 src 文本，目录变了它不会自己失效）。
 *  独立/插件宿主没有这两个通道时静默退化：相对路径维持"按应用目录"的旧行为。 */
/** 【目录变化 ⇒ 图片装饰重建】代数 field：`inlineMarkDecorations` 读它，代数一变就重算
 *  ⇒ `ImageWidget` 重建 ⇒ `toDOM` 用新 base 重赋 `src`（文档内容没变时 CM6 不会自己重算装饰）。 */
const imgBaseBump = StateEffect.define();
const imgBaseField = StateField.define({
  create: () => 0,
  update(v, tr) { for (const e of tr.effects) if (e.is(imgBaseBump)) return v + 1; return v; },
});
/** Preview-only generation; never reuse imgBaseBump (it changes region/session/math context). */
const imgPreviewBump = StateEffect.define();
const imgPreviewField = StateField.define({
  create: () => 0,
  update(v, tr) { for (const e of tr.effects) if (e.is(imgPreviewBump)) return v + 1; return v; },
});
function mpApplyHostDocDir() {
  try {
    const dir = (typeof window.__mpDocDir === "string" && window.__mpDocDir) ? window.__mpDocDir : "";
    const before = mpDocDir;
    mpSetDocPath(dir, true);
    if (before !== mpDocDir && view) {
      mpImgLoadState.clear(); mpImgTries.clear();
      view.dispatch({ effects: [imgBaseBump.of(null), cancelImageInsertions.of(null)] });
      view.requestMeasure();
      prefetchSelectionImages(view); scheduleImgPrefetch(view);
    }
  } catch (e) { console.error("[mp] 文档目录同步失败：", e); }
}
try { window.addEventListener("mp:docdir", mpApplyHostDocDir); } catch { /* 忽略 */ }

/* ══ 排版美化 · Knuth–Plass 整段最优断行（阅读模式可选，**默认关**）══════════════════
 *  功能名统一叫「排版美化」（设置面板 / 阅读模式按钮 / 快捷键提示三处同名）。
 *
 *  【三条硬约束，别来"优化"掉】
 *  ① **不在键入路径上**：只有"阅读模式 + 用户显式开启 + 文档 ≤ KP_MAX_CHARS"三条同时成立才跑；
 *     而且只处理**视口内已渲染**的行 ⇒ 打字时的每键开销为零（编辑态根本不跑）。
 *  ② **只接管"纯文本段"**：该行 DOM 的孩子**全是文本节点**才接管。这一条同时排掉
 *     标题/列表/引用/代码/表格/含行内标记（隐藏标记与行内代码/公式/图片都会引入元素）——
 *     那些行的排版交给浏览器，不冒险切碎行内件。
 *  ③ **尊重用户 CSS**：测量用**该行自己的 computedStyle**（font-style/weight/size/family + letter-spacing），
 *     渲染出的断行行**继承同一套样式**（不写死字体/字号）⇒ 用户自定义 CSS 一改，断行结果跟着重算。
 *
 *  【为什么用 canvas 量而不是 DOM】DOM 测量要插入探针再读 rect（触发布局）；canvas 只量字宽，
 *  不碰文档、不触发布局。CJK 单字宽度按字体缓存，避免逐字重复测量。 */
const KP_MAX_CHARS = 300000;
const kpCharWCache = new Map();      // `${font}|${ch}` → 宽度
const kpLinesCache = new Map();      // `${font}|${ls}|${width}|${text}` → 断行结果
let kpCanvasCtx = null;
function kpCtx() {
  if (!kpCanvasCtx) { try { kpCanvasCtx = document.createElement('canvas').getContext('2d'); } catch { kpCanvasCtx = null; } }
  return kpCanvasCtx;
}
function kpMeasure(s, font) {
  const c = kpCtx(); if (!c) return s.length * 8;
  c.font = font;
  return c.measureText(s).width;
}
function kpCharW(ch, font) {
  const k = font + '|' + ch;
  let w = kpCharWCache.get(k);
  if (w === undefined) { w = kpMeasure(ch, font); if (kpCharWCache.size > 4000) kpCharWCache.clear(); kpCharWCache.set(k, w); }
  return w;
}
const KP_CJK = /[\u2E80-\u9FFF\u3000-\u303F\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/;
/** 把一段文字切成 Knuth–Plass 的 box/glue 序列。`ls` = letter-spacing（用户 CSS 可能设了）。 */
function kpItemsFor(text, font, ls) {
  const items = [];
  const pad = (n) => (ls ? ls * n : 0);
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {                                   // 空白 → glue（可伸可缩）
      let j = i; while (j < text.length && /\s/.test(text[j])) j++;
      const s = text.slice(i, j), w = kpMeasure(s, font) + pad(s.length);
      items.push({ type: 'glue', width: w, stretch: w * 0.6, shrink: w * 0.34, text: s });
      i = j; continue;
    }
    if (KP_CJK.test(ch)) {                                 // 汉字/全角标点 → 可断 box
      items.push({ type: 'box', width: kpCharW(ch, font) + pad(1), text: ch, breakable: true });
      i++; continue;
    }
    let j = i;                                             // 西文词 → 不可断 box
    while (j < text.length && !/\s/.test(text[j]) && !KP_CJK.test(text[j])) j++;
    const s = text.slice(i, j);
    items.push({ type: 'box', width: kpMeasure(s, font) + pad(s.length), text: s, breakable: false });
    i = j;
  }
  /* 中文禁则：行首禁（断点落在它前面 = 禁） / 行尾禁（断点落在它后面 = 禁）。
     实现方式与 knuth-plass 的 `breakable` 语义对齐：断点在第 i 项"之前"，由第 i-1 项的 breakable 控制。 */
  for (let k = 1; k < items.length; k++) {
    const cur = items[k], prev = items[k - 1];
    if (cur.type === 'box' && cur.text && NO_BREAK_BEFORE.includes(cur.text)) prev.breakable = false;
    if (prev.type === 'box' && prev.text && NO_BREAK_AFTER.includes(prev.text)) prev.breakable = false;
  }
  return items;
}
/** 求这一段的断行；返回行文本数组（不需要断行时返回 null）。 */
function kpBreak(text, font, ls, width) {
  const key = font + '|' + ls + '|' + Math.round(width) + '|' + text;
  const hit = kpLinesCache.get(key);
  if (hit !== undefined) return hit;
  let out = null;
  try {
    const items = kpItemsFor(text, font, ls);
    const r = kpBreakParagraph(items, width, { tolerance: 200 });
    if (r && r.feasible && r.breaks && r.breaks.length > 1) {
      const lines = []; let start = 0;
      for (const b of r.breaks) { lines.push(items.slice(start, b).map((it) => it.text).join('').replace(/\s+$/, '')); start = b; }
      out = lines.filter((l) => l.length);
    }
  } catch { out = null; }
  if (kpLinesCache.size > 600) kpLinesCache.clear();
  kpLinesCache.set(key, out);
  return out;
}
class KpWidget extends WidgetType {
  constructor(lines, key) { super(); this.lines = lines; this.key = key; }
  eq(o) { return !!o && o.key === this.key; }
  toDOM() {
    /* 【为什么用 inline + <br> 而不是块级子元素·2026-10-09 实测两条路都试过】
       · 块级子元素（display:block）：它们会**逃出行盒**，行元素自己还撑一层 leading ⇒ 同样 4 行
         实测 187px（应 125px）；再补 `line-height:0` 又把段落压成 32px（内容溢出）。
       · `block:true` 的块级替换：CM6 规定**块级替换装饰只能来自 StateField，不能来自 ViewPlugin**
         ⇒ 装饰被整批拒绝（kpParas 8 → 0）。
       ⇒ 正解就是**行内内容 + `<br>` 强制断行**：行盒模型与普通段落完全一致（4 行 = 4×line-height），
         宽度由 KP 决定、只在极少数测量误差时才允许再折（white-space: pre-wrap）。 */
    const wrap = document.createElement('span');
    wrap.className = 'mp-kp-para';
    this.lines.forEach((t, i) => {
      if (i) wrap.appendChild(document.createElement('br'));
      wrap.appendChild(document.createTextNode(t));
    });
    return wrap;
  }
}
const kpMode = () => { try { return localStorage.getItem('mp-typography') === 'kp' ? 'kp' : 'css'; } catch { return 'css'; } };
const kpTypesetPlugin = ViewPlugin.fromClass(class {
  constructor(view) {
    this.deco = Decoration.none; this.key = ''; this.last = '';
    /* 【踩坑·2026-10-09】只改 `this.deco` **不会**让视图重新读装饰：装饰是在 `view.update()`
       里被读的，所以这里必须**发一笔空事务**把视图推一次（再补一次 requestMeasure 让高度图跟上）。
       实测：不推事务时切到 KP 后 `kpParas` 恒为 0（按钮文本变了、排版没变）。 */
    this.onEvt = () => { this.build(view); try { view.dispatch({}); } catch { } view.requestMeasure(); };
    document.addEventListener('mp-typography-changed', this.onEvt);
    this.build(view);
  }
  destroy() { document.removeEventListener('mp-typography-changed', this.onEvt); }
  update(u) { if (u.docChanged || u.viewportChanged || u.geometryChanged) this.build(u.view); }
  build(view) {
    const dbg = globalThis.__mpKpDebug ? (globalThis.__mpKpLog = []) : null;
    const log = (o) => { if (dbg) globalThis.__mpKpLog.push(o); };
    const on = kpMode() === 'kp' && document.documentElement.dataset.mpReading === '1' && view.state.doc.length <= KP_MAX_CHARS;
    log({ on, mode: kpMode(), reading: document.documentElement.dataset.mpReading, docLen: view.state.doc.length });
    if (!on) { if (this.deco !== Decoration.none) { this.deco = Decoration.none; this.key = ''; } return; }
    const doc = view.state.doc;
    const els = [...view.contentDOM.children].filter((el) => el.nodeType === 1 && el.classList && el.classList.contains('cm-line'));
    const deco = [];
    let contentW = 0;
    try { const cs = getComputedStyle(view.contentDOM); contentW = view.contentDOM.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0); } catch { contentW = view.contentDOM.clientWidth; }
    if (!(contentW > 40)) return;
    for (const el of els) {
      /* 【幂等判据·2026-10-09 修振荡】改前是"孩子必须恰好是一个文本节点"。问题是**我们自己套上的 widget 也是元素**
         ⇒ 第二次 build 把已经排好的行判成"非纯文本" ⇒ 装饰被清空 ⇒ 下一轮又排上……实测症状：
         快照 `kpParas=0`、而引擎日志里那些行的孩子是 `1,1,1`（widgetBuffer + widget + widgetBuffer），
         即"widget 明明在、却被自己的判据否掉"。
         白名单：孩子只能是**文本节点** / `img.cm-widgetBuffer`（CM6 部件缓冲）/ `.mp-kp-para`（我们的产物）。
         出现别的元素（隐藏标记的 span、行内代码/公式/图片）就跳过 —— 那一类行交给浏览器排版。 */
      const okChildren = [...el.childNodes].every((n) => n.nodeType === 3
        || (n.nodeType === 1 && n.classList && (n.classList.contains('cm-widgetBuffer') || n.classList.contains('mp-kp-para'))));
      if (!okChildren) { log({ skip: 'not-plain-line', kinds: [...el.childNodes].map((n) => n.nodeType).join(',') }); continue; }
      let ln = -1;
      try { ln = doc.lineAt(view.posAtDOM(el, 0)).number; } catch { ln = -1; }
      if (ln < 0) { log({ skip: 'no-doc-line' }); continue; }
      const line = doc.line(ln);
      const src = line.text;                              // 用文档文本（上面已保证行内没有隐藏标记）
      if (!src.trim()) { log({ skip: 'empty', ln }); continue; }
      if (/^\s*(#{1,6}\s|>|\||```|~~~|[-*+]\s|\d+[.)]\s|---|\*\*\*|___)/.test(src)) { log({ skip: 'block-syntax', ln }); continue; }   // 块级语法行
      if (/[*_`~\[\]<>]|\$\$|!\s*\[/.test(src)) { log({ skip: 'has-inline-marks', ln, src: src.slice(0, 20) }); continue; }             // 含行内标记/链接/公式/图片 ⇒ 不碰
      if (src.length < 12) { log({ skip: 'too-short', ln }); continue; }
      const cs = getComputedStyle(el);
      const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      const ls = (cs.letterSpacing && cs.letterSpacing !== 'normal') ? (parseFloat(cs.letterSpacing) || 0) : 0;
      const lines = kpBreak(src, font, ls, contentW);
      log({ ln, srcLen: src.length, font, ls, contentW, lines: lines ? lines.length : null });
      if (!lines || lines.length < 2) { log({ skip: 'no-breaks', ln, lines: lines ? lines.length : null }); continue; }
      const key = lines.join('\u0000');
      /* 【只做 inline 替换·2026-10-09 实测】`block: true` 不行：CM6 规定**块级替换装饰只能来自
         StateField，不能来自 ViewPlugin** ⇒ 装饰被整批拒绝（实测 kpParas 从 8 掉到 0、高度退回两端对齐的 125）。
         所以用 inline 替换 + 下面那条 CSS：`.cm-line:has(> .mp-kp-para) { line-height: 0 }` 把行元素
         自己的那层 leading 去掉（否则 widget 里 4 行之外还要多撑一层，实测 187px vs 应有的 125px）。 */
      deco.push(Decoration.replace({ widget: new KpWidget(lines, key) }).range(line.from, line.to));
    }
    const next = deco.length ? Decoration.set(deco, true) : Decoration.none;
    this.deco = next;
  }
}, { decorations: (v) => v.deco });

/* ══ 数学 span 预计算（性能架构：宪法第二条）══
 * span 清单只在文档变化时重扫（StateField）；选区变化只走 O(spans) 派生层
 * （无正则、无字符串拼接）——点击/移动光标零重扫。 */

/** 数学 span（行内 + 块级统一）：{from,to,tex,display}。仅文档变化时重算。 */


// Plain edits outside math cannot change its parsing. Map every source coordinate;
// edits to math, line structure or code boundaries use the authoritative scanner.
const a1MapSpan = (span, map) => ({ ...span, from: map(span.from), to: map(span.to), texFrom: map(span.texFrom),
  ...(span.texMap ? { texMap: span.texMap.map(part => ({ ...part, docFrom: map(part.docFrom) })) } : {}) });

// All edits in this fast path lie inside the rescanned window. Spans are
// ordered by start. An outer display span can enclose several shorter spans.
function replaceLocalMathSpans(previous, from, to, local, delta) {
  const next = [];
  let i = 0;
  for (; i < previous.length && previous[i].from <= to; i++) {
    const span = previous[i];
    if (span.to < from) next.push(span);
    else if (span.from < from || span.to > to) return null;
  }
  for (const span of local) next.push(span);
  const shift = pos => pos + delta;
  for (; i < previous.length; i++) {
    next.push(delta === 0 ? previous[i] : a1MapSpan(previous[i], shift));
  }
  return next;
}

const mathSpansField = StateField.define({
  create(state) {
    return { spans: scanMathSpans(state.doc, state.field(markdownContext).blocks,state.field(markdownContext)), version: 0, _incr: { fullRescan: 1 } };
  },
  update(value, tr) {
    if (!tr.docChanged) return value;
    const context = tr.state.field(markdownContext);
    const plan = tr.state.field(editPlan);
    let singleBoundaryChanged = false;
    tr.changes.iterChanges((fromA, toA, fromB) => {
      const before = tr.startState.doc.lineAt(fromA), after = tr.state.doc.lineAt(fromB);
      const oldLead = structuralContextAt(tr.startState.field(markdownContext), before.from)?.lead ?? 0;
      const newLead = structuralContextAt(context, after.from)?.lead ?? 0;
      if (singleDollarLineKey(before.text.slice(oldLead)) !== singleDollarLineKey(after.text.slice(newLead)))
        singleBoundaryChanged = true;
    });
    const map = p => tr.changes.mapPos(p, 1);
    let crossesWindow = false;
    if (!context.rebuilt && !singleBoundaryChanged && plan && plan.after.from > (frontMatterOf(tr.state.doc)?.to ?? -1) && !blockAt(context.blocks, plan.after.from)) {
      const owners = rangesTouching(value.spans, plan.before.from, plan.before.to);
      const noSyntax = plan.changes.every(c => !/[$`\r\n]/.test(c.removed + c.added));
      let from = plan.before.from, to = plan.before.to;
      const spanning = owners.filter(s => s.from < from || s.to > to);
      const containerSpan = spanning.some(s => tr.startState.doc.lineAt(s.from).number !== tr.startState.doc.lineAt(s.to).number &&
        structuralContextAt(tr.startState.field(markdownContext), s.from)?.path.length);
      if (noSyntax && !containerSpan && (spanning.length === 0 && !/\$\$|\$\\begin\{|<!--|-->/.test(plan.before.text) ||
          spanning.length === 1 && plan.changes.every(c => c.fromA > spanning[0].from && c.toA < spanning[0].to))) {
        if (spanning.length) { from = tr.startState.doc.lineAt(spanning[0].from).from; to = tr.startState.doc.lineAt(spanning[0].to).to; }
        const newFrom = tr.changes.mapPos(from, -1), newTo = map(to);
        const local = scanMathSpans(Text.of(tr.state.doc.sliceString(newFrom, newTo).split('\n')), [])
          .map(s => a1MapSpan(s, p => p + newFrom));
        if (!spanning.length || local.some(s => s.from === map(spanning[0].from) && s.to === map(spanning[0].to))) {
          const spans = replaceLocalMathSpans(value.spans, from, to, local, tr.newDoc.length - tr.startState.doc.length);
          if (spans) return { spans, version: value.version + 1, _incr: { fullRescan: 0, localLines: tr.state.doc.lineAt(newTo).number - tr.state.doc.lineAt(newFrom).number + 1 } };
          crossesWindow = true;
        }
      }
      // The surrounding list or quote may begin outside a local slice. Scan in
      // the original document and preserve its structural owners and offsets.
      if (noSyntax && structuralContextAt(context, plan.after.from)?.path.length) {
        // Starts are ordered; nested inline spans can have non-monotonic ends.
        for (const owner of value.spans) {
          if (owner.from >= plan.before.from) break;
          if (!owner.display || owner.to <= plan.before.to) continue;
          const start = map(owner.from), end = map(owner.to);
          const first = tr.newDoc.lineAt(start), last = tr.newDoc.lineAt(end);
          const isFence = line => line.text.slice(structuralContextAt(context, line.from).lead).trim() === '$$';
          if (first.from !== start || last.to !== end || !isFence(first) || !isFence(last)) continue;
          const local = scanMathSpans(tr.newDoc, context.blocks, context, { first: first.number, last: last.number });
          if (!local.some(s => s.display && s.from === start && s.to === end)) break;
          const spans = replaceLocalMathSpans(value.spans, owner.from, owner.to, local, tr.newDoc.length - tr.startState.doc.length);
          if (spans) return { spans, version: value.version + 1, _incr: { fullRescan: 0, localLines: last.number - first.number + 1 } };
          break;
        }
      }
    }
    let rescan = crossesWindow || context.rebuilt || singleBoundaryChanged;
    tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
      if (rescan) return;
      if (/[$\n\r]/.test(tr.startState.doc.sliceString(fromA, toA)) || /[$\n\r]/.test(inserted.toString()) ||
          value.spans.some(span => fromA <= span.to && toA >= span.from) ||
          tr.startState.doc.lineAt(fromA).text.includes('$') || tr.state.doc.lineAt(fromB).text.includes('$')) rescan = true;
    });
    const spans = rescan ? scanMathSpans(tr.state.doc, context.blocks,context) : value.spans.map(span => a1MapSpan(span, p => tr.changes.mapPos(p, 1)));
    return { spans, version: value.version + 1, _incr: { fullRescan: rescan ? 1 : 0 } };
  },
});

function scanMathSpans(doc, blocks = scanFencedBlocks(doc), structure = scanStructuralContext(doc), window) {
  let hasDollar = false;
  for (const t of doc.iterLines(window?.first, window && window.last + 1)) {
    if (t.includes("$")) { hasDollar = true; break; }
  }
  if (!hasDollar) return [];
  const spans = [];
  const fenceGroups = [[]];
  let fences = fenceGroups[0];
  let openDollar = null; // 跨行形态：`$$内容…` 开 → `…内容$$` 合（见下）
  let tentativeFrom = 0; // spans 中自该下标起，属于"未闭合区"的临时行内 span
  let fenceOwner = null;
  /** 行内 `$…$` 扫描（与主路径同口径） */
  function pushInline(line) {
    for (const atom of inlineMathSpans(line.text)) {
      const lead = atom.width === 2 ? atom.tex.length - atom.tex.trimStart().length : 0;
      spans.push({ from: line.from + atom.from, to: line.from + atom.to,
        tex: atom.width === 2 ? atom.tex.trim() : atom.tex, display: false,
        texFrom: line.from + atom.from + atom.width + lead });
    }
  }
  const firstLine = window?.first ?? (frontMatterOf(doc)?.endLine ?? 0) + 1, lastLine = window?.last ?? doc.lines;
  for (let i = firstLine; i <= lastLine; i++) {
    const line = doc.line(i);
    const t = line.text;
    if (blockAt(blocks, line.from)) {
      openDollar = null;
      if (fences.length) { fences = []; fenceGroups.push(fences); }
      continue;
    }
    // ① 已开启跨行形态：本行只要「以 $$ 收尾」就闭合（含整行只有 $$ 的情况，允许尾随空白）
    /* 【单 $ 跨多行·引用区】各行的 `> ` 前缀要剥掉再拼 tex，否则 KaTeX 会吃到 '>'。 */
    /* 前缀判据唯一化（#15/TBL-3）。 */
    const context = structuralContextAt(structure, line.from);
    const owner = context?.path.at(-1) ?? null;
    if (owner !== fenceOwner) {
      fenceOwner = owner;
      openDollar = null;
      if (fences.length) { fences = []; fenceGroups.push(fences); }
    }
    const qOff = context?.lead ?? tableLead(t).off;
    const qText = t.slice(qOff);
    if (openDollar) {
      const cm = /\$\$\s*$/.exec(qText);
      if (cm) {
        const texEnd = line.from + qOff + cm.index;
        openDollar.parts.push({ text: qText.slice(0, cm.index), from: line.from + qOff });
        const source = mappedMathSource(openDollar.parts);
        spans.length = tentativeFrom; // 区内"临时行内 span"作废（会与块级 replace 装饰重叠→CM6 抛错）
        spans.push({ from: openDollar.from, to: texEnd + 2, ...source, display: true });
        openDollar = null;
        continue;
      }
      // 未闭合期间：本行照常按普通行渲染（行内公式不因一个手滑的 $$ 全文失效）
      openDollar.parts.push({ text: qText, from: line.from + qOff });
      pushInline(line);
      continue;
    }
    /* 【引用区围栏·2026-10-09 用户要求】围栏判据改用**剥掉引用前缀后**的文本：
       改前 `t.trim() === "$$"` ⇒ `> $$` 永不匹配 ⇒ 引用区里的块公式整段当普通文本
       （用户笔记就是 `> $$` / `> \boxed{…}` / `> $$` 这种写法，实测不渲染）。
       记录 qOff：配对时按行剥前缀，否则 KaTeX 会吃到 `>`。 */
    if (qText.trim() === "$$") { fences.push({ from: line.from, to: line.to, n: i, qOff }); continue; }
    // 单行块公式 $$…$$（用户实测形态：$$\sigma(X):=\{...\}$$ 整条一行）——
    // 旧扫描只认「整行只有 $$」的围栏对，单行形态整条漏渲染。
    const content = singleLineDisplayTex(qText);
    if (content && content.trim()) {
      const lead = content.length - content.trimStart().length;
      spans.push({ from: line.from, to: line.to, tex: content.trim(), display: true, texFrom: line.from + qOff + 2 + lead });
      continue;
    }
    // 【2026-10-07 补形态】`$$` 行首带内容、`$$` 行尾带内容的**跨行**写法（Typora/MathJax 标准）：
    //     $$\begin{aligned}…\\
    //     …\end{aligned}$$
    //   旧扫描只认「整行 $$」围栏对与「单行 $$…$$」——这种形态两条都不沾，整段当普通文本
    //   （实机取证：第 4675–4678 行 katex=0/mathSpan=0，而紧邻段落的行内公式 katex=6）。
    /* MTH-02/03：引用前缀与 $ 后空白两种合法跨行写法都要开口。 */
    const om = /^\s*\$\$(?=\s*\S)/.exec(qText);
    if (om) {
      const rest = qText.slice(om[0].length);
      /* 【#28 实测缺陷·2026-10-17】本行已有第二对 $ 时不是跨行开口（如 \`$x$ 正文\`）：
         否则扫描会一路吞到下一个以 $ 结尾的行，把正文和后续块公式一起变成 katex-error。 */
      if (!hasUnescapedDollar(rest)) {
        openDollar = { from: line.from, parts: [{ text: rest, from: line.from + qOff + om[0].length }] };
        tentativeFrom = spans.length;
        continue;
      }
    }
    if (!t.includes("$")) continue;
    // The shared inline parser owns both delimiter widths. Independent regex
    // passes can overlap the closing/opening dollars of adjacent formulas.
    pushInline(line);
  }
  for (const fences of fenceGroups) for (let i = 0; i + 1 < fences.length; i += 2) {
    const a = fences[i], b = fences[i + 1];
    if (b.n - a.n < 1) continue;
    /* 引用区里的块：逐行剥掉 `> ` 前缀再拼 tex（前缀长度按每行自己算，兼容 `> > ` 与 `>\t`）。 */
    const quoted = !!(a.qOff || b.qOff) || tableLead(doc.sliceString(doc.line(a.n).to + 1, doc.line(b.n).from)).off > 0;
    const parts = [];
    for (let n = a.n + 1; n < b.n; n++) {
      const line = doc.line(n);
      const prefix = structuralContextAt(structure,line.from)?.lead ?? (quoted ? tableLead(line.text).off : 0);
      parts.push({ text: line.text.slice(prefix), from: line.from + prefix });
    }
    spans.push({ from: a.from, to: b.to, ...mappedMathSource(parts, a.to + 1), display: true });
  }
  // A bounded result is usable only if its enclosing display still spans
  // both fences. That display excludes every line here from the single-dollar pass.
  spans.sort((x, y) => x.from - y.from);
  // On one physical line the second pass can only add a standalone
  // single-dollar environment. Ordinary inline atoms are already complete.
  if (window || (doc.lines === 1 && !doc.line(1).text.includes('$\\begin{'))) return spans;
  const singles = scanSingleDollarMath(doc, [...blocks, ...spans.filter(s => s.display)], structure);
  if (!singles.length) return spans;
  // Replace only overlapping provisional inline atoms, never later formulas.
  let cursor = 0;
  const kept = spans.filter(span => {
    while (cursor < singles.length && singles[cursor].to <= span.from) cursor++;
    return !singles[cursor] || singles[cursor].from >= span.to;
  });
  return kept.concat(singles).sort((x, y) => x.from - y.from);
}

/** 派生层（行内）：**光标所在**的 span 显源码（跳过），选区里其余 span 保持渲染＋选中底色。
 *  【选区语义·2026-10-07 裁决】旧口径是"选区相交就展开"，拖过一段公式密集的正文会把整片变成
 *  裸 LaTeX（实测截图：满屏 \in \mathbb）；新口径只展开**光标（head）所在**那一个，划过的保持
 *  渲染但带选中态 ⇒ 拖拽时可读、选区仍可见。配套：copy/cut 一律按**文档源码**写剪贴板
 *  （否则拿到的是 KaTeX 字形文本而非 markdown）。
 *  【行内实时预览】光标在行内 span 内（编辑中）→ 源码后挂渲染 chip—— */
function buildInlineMath(state, spans = state.field(mathSpansField).spans) {
  const out = [];
  const head = state.selection.main.head;
  for (const s of spans) {
    if (s.display) continue; // 块级走 blockMathField（StateField 直供）
    const index = state.field(regionIndexField);
    const region = regionAt(index, s.from, 'math');
    const flags = state.field(regionSessionField).presentation.get(region?.id);
    if (flags?.editing) {
      out.push(Decoration.widget({ mpRegion: region?.id,
        widget: new InlineMathSpace(s.tex, region, index.epoch), side: -1 }).range(s.from));
      if (head >= s.from && head <= s.to && s.tex) {
        // 【用户裁定·Typora 行为】编辑预览＝浮动层（absolute 浮于源码上方），
        // 不占排版流——点开公式时正文/后续段落零移动；只有源码展开本身改变
        // 行内容时才重排（Typora 同）。原 block widget 方案会把预览插进排版流，
        // 每次点开都推挤后续内容。
        out.push(Decoration.widget({ mpRegion: region?.id,
          widget: new InlineFloatWidget(s.tex, false, s.from, s.to, s.texFrom, region), side: 1 }).range(s.to));
      }
      continue;
    }
    out.push(Decoration.replace({ mpRegion: region?.id,
      widget: mathWidget(s.tex, false, false, !!flags?.selected, region) }).range(s.from, s.to));
  }
  return Decoration.set(out, true);
}
const mathProjectionStats = { full: 0, patched: 0, touched: 0 };
/* 组字收尾后强制重算某个公式投影：组字期间 CM6 会保留正在组字的文本节点，
   会话态可以在组字结束后才恢复为渲染态；仅靠 docChanged 不会把这一笔补上
   （收尾时 head 已越过公式右边界，不再落入候选集）。由 compositionend 收尾
   派发一次无文档变更、不进历史的刷新。 */
const refreshMathAt = StateEffect.define();
// Only an exact, immutable projection can certify where all the old widgets
// for one formula live. In particular an IME widget may outlive its source edge.
const inlineProjectionBounds = new WeakMap();
function updateMathProjection(value, tr, display) {
  const before = tr.startState.field(regionIndexField), after = tr.state.field(regionIndexField);
  const forcedIds = new Set();
  for (const e of tr.effects) if (e.is(refreshMathAt)) forcedIds.add(e.value);
  if (!tr.docChanged && !tr.selection && before === after && !forcedIds.size) return value;
  const candidates = new Map(), ids = new Set();
  for (const id of forcedIds) {
    const r = after.byId.get(id) || before.byId.get(id);
    if (r?.kind === 'math' && r.data.display === display) candidates.set(id, r);
  }
  const addSelection = (state, index) => {
    for (const s of state.selection.ranges) for (const r of regionsBetween(index,s.from,s.to,'math')) candidates.set(r.id,r);
  };
  addSelection(tr.startState,before); addSelection(tr.state,after);
  /* 【投影只认会话呈现态·2026-10-29 实测缺陷】旧判据拿**选区几何**（head 是否落在
     [from,to]）判断要不要重建。但同一位置在不同来源下语义不同：head===to（公式右边界）
     方向键停在这里＝渲染态，鼠标落在这里＝编辑态（region-session 的 lastPointer 规则）。
     结果是：①从右侧按 ←（to → to-1）或从紧后侧点公式时位置判据前后都是"在内"⇒ 不重建
     ⇒ 源码永不展开（左侧进入会翻转几何判据，故只有左侧正常）；②在公式右侧紧后处开始
     打字时，第一个字符让几何判据由"在内"变"在外"⇒ 重建一次**同形态的渲染 widget**，
     白做一次 DOM 替换。
     渲染真正读取的只有会话投影里的 editing/selected（buildInlineMath/buildBlockMath
     的 headIn/inSel 都来自它）⇒ 判据直接用这两个值，几何量不再参与。 */
  const intent = (state,r) => {
    if (!r) return '';
    const p = state.field(regionSessionField, false)?.presentation.get(r.id);
    if (!p) return '';
    /* Editing mode never reads `selected` (buildInlineMath/buildBlockMath only
       consult it for the rendered form). Including it made a held entry that
       lost its selection flag look like an intent change and rebuilt the
       projection at the composition boundary. */
    return p.editing ? 'e' : p.selected ? 'r1' : 'r0';
  };
  const composing = tr.isUserEvent('input.type.compose');
  if (tr.docChanged || before !== after) {
    for (const id of after.invalidated) {
      const r = after.byId.get(id) || before.byId.get(id);
      if (r?.kind === 'math') candidates.set(id,r);
    }
  }
  for (const [id,r] of candidates) {
    const old = before.byId.get(id), next = after.byId.get(id);
    if (r.data.display !== display) continue;
    /* 【IME·2026-10-31】组字期间 CM6 不会重建正在组字的文本节点。旧判据只要
       `tr.docChanged` 就重发这批装饰 ⇒ 公式右边界开始组字的那一笔把 replace
       widget 插进去、源码文本却仍被 CM 保留，屏幕上同时出现渲染公式与 `$P$`
      （双光标/重影），且组字收尾后也不自愈。
       装饰只有在**位置或内容真的变了**、或会话意图变了时才需要重建；几何稳定
      （from/to/revision/contextVersion 全同）就让它按 changes 映射即可。这样
      组字插入落在公式右边界外时不再触发源码↔渲染的 DOM 替换。 */
    const stable = old && next && old.from === next.from && old.to === next.to &&
      old.revision === next.revision && old.contextVersion === next.contextVersion;
    if (!stable || forcedIds.has(id) || (!composing && intent(tr.startState,old) !== intent(tr.state,next))) ids.add(id);
  }
  let mapped = tr.docChanged ? value.map(tr.changes) : value;
  if (!ids.size) return mapped;
  const spans = [...ids].map(id=>after.byId.get(id)?.data).filter(Boolean);
  const additions = display ? buildBlockMath(tr.state,spans) : buildInlineMath(tr.state,spans);
  const add = []; additions.between(0,tr.state.doc.length,(from,to,deco)=>add.push(deco.range(from,to)));
  mathProjectionStats.patched++; mathProjectionStats.touched += ids.size;
  const spec = { filter: (from,to,deco)=>!ids.has(deco.spec.mpRegion), add, sort: true };
  const onlyId = !display && ids.size === 1 ? ids.values().next().value : null;
  if (onlyId) {
    const last = inlineProjectionBounds.get(value);
    if (last?.id === onlyId) {
      spec.filterFrom = tr.changes.mapPos(last.from, -1);
      spec.filterTo = tr.changes.mapPos(last.to, 1);
    }
  }
  const result = mapped.update(spec);
  if (onlyId && add.length && add.every(range => range.value.spec.mpRegion === onlyId)) {
    let from = add[0].from, to = add[0].to;
    for (const range of add) {
      from = Math.min(from, range.from);
      to = Math.max(to, range.to);
    }
    inlineProjectionBounds.set(result, { id: onlyId, from, to });
  }
  return result;
}
const mathDecorations = StateField.define({
  create(state) { mathProjectionStats.full++; return buildInlineMath(state); },
  update: (value,tr) => updateMathProjection(value,tr,false),
  provide: f => EditorView.decorations.from(f),
});

/** 块级公式投影：StateField 直供（W1：compute 载 block:true 是官方点名反模式——
 *  派生源在选区变化时整组重比对块结构；StateField 直供 + estimatedHeight 是
 *  官方块级装饰的唯一受支持形态）。**光标（head）所在**的块显源码，选区里其余块保持渲染
 *  ＋选中底色，与行内同规则（D8）。
 *  注意：create 里不许读别的 field（CM6 规则）——直接重扫；update 读
 *  mathSpansField 依赖扩展序（mathSpansField 排在前）。 */
const blockFenceLayouts = new WeakMap();
function blockFenceLayout(state, span) {
  const cached = blockFenceLayouts.get(span);
  if (cached?.doc === state.doc) return cached.ranges;
  const opening = state.doc.lineAt(span.from), closing = state.doc.lineAt(span.to);
  const prefix = line => quoteLead(line.text).off;
  const bodyLines = closing.number - opening.number - 1, map = span.texMap;
  let ranges = null;
  if (bodyLines > 0 && span.tex && map?.length === bodyLines &&
      opening.from === span.from && closing.to === span.to &&
      opening.text.slice(prefix(opening)).trim() === '$$' && closing.text.slice(prefix(closing)).trim() === '$$') {
    const first = state.doc.line(opening.number + 1), last = state.doc.line(closing.number - 1);
    if (map[0].docFrom === first.from + prefix(first) && map[map.length - 1].docFrom === last.from + prefix(last)) {
      ranges = [[opening.to, map[0].docFrom], [last.to, closing.from + prefix(closing)]];
    }
  }
  blockFenceLayouts.set(span, { doc: state.doc, ranges });
  return ranges;
}
function mathFencePointerPosition(state, pos) {
  const index = state.field(regionIndexField, false), region = regionAt(index, pos, 'math');
  if (!region?.data.display || !state.field(regionSessionField, false)?.presentation.get(region.id)?.editing) return pos;
  const ranges = blockFenceLayout(state, region.data);
  if (!ranges) return pos;
  if (pos >= ranges[0][0] && pos <= ranges[0][1]) return ranges[0][1];
  if (pos >= ranges[1][0] && pos <= ranges[1][1]) return ranges[1][0];
  return pos;
}
// Keep the origin of a held pointer's selection when fence normalization
// returns a new selection object. Other input keeps its normal ownership.
const mathFencePointerWrites = new WeakMap();
const mathFencePointerSelection = EditorState.transactionFilter.of(tr => {
  if (tr.docChanged || !tr.selection) return tr;
  // Native vertical hit-testing can choose a hidden fence-break alias. Resolve
  // it at the same source boundary as pointer input, preserving the visual goal.
  // The native annotation extender runs later, so use this view's live key intent.
  const nativeVertical = view?.__mpVerticalInput && view.state === tr.startState &&
    tr.annotation(Transaction.userEvent) === 'select';
  const pointer = tr.isUserEvent('select.pointer');
  if (!pointer && !nativeVertical) return tr;
  const state = tr.startState, selection = tr.newSelection;
  let changed = false;
  const ranges = selection.ranges.map(range => {
    const head = mathFencePointerPosition(state, range.head);
    const keepAnchor = !range.empty && state.selection.ranges.some(old => old.anchor === range.anchor);
    const anchor = keepAnchor ? range.anchor : mathFencePointerPosition(state, range.anchor);
    if (head === range.head && anchor === range.anchor) return range;
    changed = true;
    return EditorSelection.range(anchor, head, range.goalColumn, range.bidiLevel, range.assoc);
  });
  if (!changed) return tr;
  const normalized = EditorSelection.create(ranges, selection.mainIndex);
  if (pointer) mathFencePointerWrites.set(selection, normalized);
  return [tr, { selection: normalized, annotations: Transaction.addToHistory.of(false) }];
});
function buildBlockMath(state, spans) {
  const out = [];
  const head = state.selection.main.head;
  for (const s of spans) {
    if (!s.display) continue;
    const region = regionAt(state.field(regionIndexField), s.from, 'math');
    const flags = state.field(regionSessionField).presentation.get(region?.id);
    if (flags?.editing) {
      // Only the visual fence breaks fold. Source bytes, source positions and
      // history stay in the same document; unsupported containers stay literal.
      for (const [from, to] of blockFenceLayout(state, s) || []) {
        if (to > from) out.push(Decoration.replace({ mpRegion: region?.id, inclusiveStart: false, inclusiveEnd: false }).range(from, to));
      }
      // 【Typora 块公式编辑语义】光标在块内＝编辑中：源码可见（不加 replace）＋
      // 浮动预览（Typora：浮于真文本之上不占排版流——旧块级 widget 在流内，
      // 每次点开推挤后续段落）。光标不在块内的选区穿越：只显源码不挂预览。
      // 【居中对齐·2026-10-07】渲染态是 displayMode（KaTeX .katex-display 居中）；
      // 展开源码若走默认左对齐，点击瞬间公式会"居中→左"横跳（用户实测烦人）。
      // 故展开期间给 span 覆盖的每一行挂 mp-math-src＝text-align:center，令源码与渲染体同轴。
      // 行装饰纯视觉：不改文档、不进高度图、不改键位。
      const firstLine = state.doc.lineAt(s.from).number;
      const lastLine = state.doc.lineAt(s.to).number;
      for (let n = firstLine; n <= lastLine; n++) out.push(Decoration.line({ class: "mp-math-src", mpRegion: region?.id }).range(state.doc.line(n).from));
      if (head >= s.from && head <= s.to && s.tex) {
        out.push(Decoration.widget({ mpRegion: region?.id,
          widget: new InlineFloatWidget(s.tex, true, s.from, s.to, s.texFrom, region), side: 1 }).range(s.to));
      }
      continue;
    }
    out.push(Decoration.replace({ mpRegion: region?.id,
      widget: mathWidget(s.tex, true, false, !!flags?.selected, region), block: true }).range(s.from, s.to));
  }
  return Decoration.set(out, true);
}
const blockMathField = StateField.define({
  create(state) { return buildBlockMath(state, state.field(mathSpansField).spans); },
  update: (value,tr) => updateMathProjection(value,tr,true),
  provide: (field) => EditorView.decorations.from(field),
});

/** 纵向移动进/出块公式（用户 2026-10-07 实测缺陷：光标在块**下一行**按 ↑ 会整块跳过，
 *  直接落到块上一行正文——因为块级 widget 是 replace 装饰，CM6 的纵向落点在 widget
 *  区域只会映射到它的边界，不会进 span）。
 *  【模型 W′·2026-10-07 裁决】把块看成"**内容行 + 两侧装饰围栏**"：
 *   · 进块（视觉相邻块，↑ 从下方来 / ↓ 从上方来）→ 落**内容**近端（内容末 / 内容首），
 *     并把光标送进 span ⇒ 触发既有的"源码展开"投影；
 *   · 出块 → 从内容首行再按 ↑（或末行再按 ↓）**越过围栏**，直接到块外相邻行；
 *   · **围栏行（`$$`）不作为纵向停靠点**——它们是块的装饰边界而非内容。这条来自 Typora 实机：
 *     第一跳落 `E=mc^2|`（内容行末）、第二跳直接出块；若把围栏当停靠点，穿一个 3 行块要按 4 次。
 *   · **列用"经过前"的值**：穿过块不许吃掉横向位置（模块级 mathPass 记一个 {spanFrom,col}）。
 *  闸门：仅折叠光标；仅当中间只有空白且不超过一个换行（真·视觉相邻）；否则返回 false 交回默认。
 *  性能：只读已有的 mathSpansField（O(spans)）+ O(1) 文本判定，无全文扫描、无新 field。 */
function verticalIntoMath(view, dir) {
  const st = view.state;
  const sel = st.selection.main;
  if (!sel.empty) return false;
  const spans = st.field(mathSpansField, false)?.spans;
  if (!spans || !spans.length) { mathPass = null; return false; }
  const cur = st.doc.lineAt(sel.head);
  const col = sel.head - cur.from;
  const rec = spans.find((x) => x.display && x.tex && sel.head >= x.from && sel.head <= x.to) || null;
  // 【目标列纪律·2026-10-07 实测缺陷修复】目标列只在**新一轮纵向移动**时采集一次；
  // 之后即使某一步被钳到短行行尾（或走过内容内部的原生移动），目标列也不改写——
  // 否则"到底了再往回走"回不到原列。
  // 实测（修前）：起点 col30 → ↑↑（穿块）→ 落"短行。"行尾(col3) → ↓↓ → 停在 **col3**，原列 30 永久丢失；
  // 多行内容块：起点 col2 → 逐行走过内容 → 出块落 col5（内容末列被当成了新目标列）。
  // 判定"同一轮"：光标仍在我们上一次落点上，**或**仍停在记着的那个块内（原生在块内走也算同一轮）。
  const sameRun = mathPass && (mathPass.lastPos === sel.head || (rec && rec.from === mathPass.spanFrom));
  const goalCol = sameRun ? mathPass.goalCol : col;

  // ③ 出块：已在块**内容**的首行（↑）/ 末行（↓）→ 越过围栏，直接到块外相邻行，列用**目标列**。
  //    【为何要越过围栏】围栏行（`$$`）是块的装饰边界，不是内容：Typora 实机里它们根本不参与停靠
  //    （第一跳落内容行末、第二跳直接出块）。把它们当停靠点会让"穿过一个 3 行块"要按 4 次。
  if (rec) {
    const s = rec;
    {
      const openLine = st.doc.lineAt(s.from);
      const closeLine = st.doc.lineAt(s.to);
      // Entry and exit use the same normalized TeX body, including quote leads,
      // trimmed whitespace and formulas with text on a delimiter line.
      const first = st.doc.lineAt(mathSourcePosition(s, 0)).number;
      const last = st.doc.lineAt(mathSourcePosition(s, s.tex.length)).number;
      const exitUp = dir < 0 && cur.number === first;
      const exitDown = dir > 0 && cur.number === last;
      if (exitUp || exitDown) {
        const targetNo = exitUp ? openLine.number - 1 : closeLine.number + 1;
        if (targetNo >= 1 && targetNo <= st.doc.lines) {
          const t = st.doc.line(targetNo);
          const pos = t.from + Math.min(goalCol, t.length);
          mathPass = { spanFrom: s.from, goalCol, lastPos: pos };
          view.dispatch({ selection: { anchor: pos }, userEvent: "select.vertical", scrollIntoView: true });
          return true;
        }
      }
    }
  }

  let best = null;
  for (const s of spans) {
    if (!s.display || !s.tex) continue;
    const above = dir < 0 && s.to <= cur.from;
    const below = dir > 0 && s.from >= cur.to;
    if (!above && !below) continue;
    if (!best || (dir < 0 ? s.to > best.to : s.from < best.from)) best = s;
  }
  if (!best) return false;
  const gapFrom = dir < 0 ? best.to : cur.to;
  const gapTo = dir < 0 ? cur.from : best.from;
  const gap = gapTo > gapFrom ? st.doc.sliceString(gapFrom, gapTo) : "";
  if (gap.trim() !== "" || (gap.match(/\n/g) || []).length > 1) return false;
  // ② 进块（近端规则，落**内容**而非围栏）：从下方来 → 内容末；从上方来 → 内容首。
  // The existing source map locates the TeX body, rather than its delimiters.
  const pos = mathSourcePosition(best, dir < 0 ? best.tex.length : 0);
  mathPass = { spanFrom: best.from, goalCol, lastPos: pos };
  view.dispatch({ selection: { anchor: pos }, userEvent: "select.vertical", scrollIntoView: true });
  return true;
}
let mathPass = null; // { spanFrom, goalCol, lastPos }：本轮纵向移动穿过的块 + 目标列 + 上次落点
let blockPassDir = 0; // 上一个纵向方向（±1）：方向一变就重采目标列（见 verticalIntoMermaid 的实测缺陷）
const verticalSelection = Annotation.define();
const verticalIntentDiag = { keys: 0, cleared: 0, native: 0, custom: 0, resets: 0 };
const verticalInputIntent = Prec.highest(EditorView.domEventHandlers({
  keydown(event, inputView) {
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
      !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      inputView.__mpVerticalInput = true;
      verticalIntentDiag.keys++;
      queueMicrotask(() => { inputView.__mpVerticalInput = false; verticalIntentDiag.cleared++; });
    }
    return false;
  },
}));
const nativeVerticalIntent = EditorState.transactionExtender.of(tr => {
  if (view?.__mpVerticalInput && tr.selection && !tr.docChanged &&
    tr.annotation(Transaction.userEvent) === 'select') {
    verticalIntentDiag.native++;
    return { annotations: verticalSelection.of(true) };
  }
  return null;
});

/** 纵向移动进/出**整块渲染预览**（图表块与显式 Markdown 围栏；与 `verticalIntoMath`
 *  同一套纪律，2026-10-11 补，Markdown 围栏沿用）
 *  为什么需要：块级 widget 是 replace 装饰 ⇒ CM6 的纵向落点在 widget 区域只映射到它的边界、
 *  不会进 span ✗。**实测基线**（`probe-mermaid-nav.cjs`，产物 6904e8e5b49e765f）：
 *   · 图表块下一行按 ↑ ⇒ 直接落到块**上一行**（整块跳过 ✗）；
 *   · 图表块上一行按 ↓ ⇒ 直接落到块**下一行**（整块跳过 ✗）；
 *   · 块内首行 ↑ ⇒ 停在**围栏行**（` ```mermaid ` ✓ 在块内 ✓）；块内末行 ↓ ⇒ 停在收尾围栏 ✗
 *     —— 与块公式的既有契约不一致（围栏是**装饰边界，不作纵向停靠点** ✓，见 verticalIntoMath 的模型 W′）。
 *  纪律（照抄块公式那三条 ✓）：
 *   · 进块落**内容**近端（↑ 从下方来 → 内容末行末；↓ 从上方来 → 内容首行首）；
 *   · 出块越过围栏，直接到块外相邻行；
 *   · **目标列**用"经过前"的值（复用同一个 mathPass 记录 ⇒ 穿过图表块也不丢列 ✓）。
 *  闸门：仅折叠光标；仅当中间只有空白且不超过一个换行（真·视觉相邻）；否则返回 false 交回默认。
 *  性能：只读已有的 `mermaidBlocksField`（O(块数)）+ O(1) 文本判定，**不进每键路径** ✓。 */
function verticalIntoRenderedBlock(view, dir) {  const st = view.state;
  const sel = st.selection.main;
  if (!sel.empty) return false;
  /* 【★ 值的形态·2026-10-11 实测打脸】我原先写成 `st.field(mermaidBlocksField, false)?.blocks` ✗ ——
     而这个字段的值**就是数组本身** ✓（`create` 返回 `scanMermaidBlocks(doc)` ✓，
     见 L366 `for (const b of state.field(mermaidBlocksField, false) || [])` ✓）。
     ⇒ `?.blocks` 恒 undefined ⇒ **整个函数在第一道闸门就 return false** ✗，
     表现是"改了等于没改、读数一字未变" ✗（错-27 的指纹，错-35 的根因：照抄同族时没核对值的形态 ✓）。
     Markdown 围栏与图表块共用这一条落点纪律，只是块来源不同。 */
  const mermaidBlocks = st.field(mermaidBlocksField, false) || [];
  const markdownFences = st.field(markdownFenceBlocksField, false) || [];
  const blocks = [
    ...mermaidBlocks.map(b => ({ ...b, __previewKind: 'mermaid' })),
    ...markdownFences.map(b => ({ ...b, __previewKind: 'markdown' })),
  ].sort((a, b) => a.from - b.from);
  if (!blocks.length) return false;
  const cur = st.doc.lineAt(sel.head);
  const col = sel.head - cur.from;
  /* 【"在块内"必须按**当下**判·2026-10-11 实测缺陷，最隐蔽的一处】
     我原先用 `mathPass ? blocks.find(x => x.from === mathPass.spanFrom) : null` 当 rec ✗ ——
     那是"**上一轮**记的块" ✗，不是"光标此刻在哪个块里" ✗。
     表现（实测 A2 臂 `1:0` 起连按两次 ↓）：第一跳进块落到内容首行(3) ✓，
     **第二跳**在块内按下时 `rec` 为 null ⇒ 直接走"进块"分支 ⇒ 又被送回**近端**内容首行(3) ✗
     ⇒ 光标在块内**卡住**（3 与 4 之间来回 ✗）。10-07 那版块公式靠"记录一定还在"侥幸没暴露 ✗。
     修法：按**光标位置**找当下所在的块 ✓；`mathPass` 只用来判"是不是同一轮"（目标列纪律）✓。 */
  const cur0 = blocks.find((x) => sel.head > x.from && sel.head < x.to) || null;
  const rec = cur0 || (mathPass ? blocks.find((x) => x.from === mathPass.spanFrom) : null);
  /* 【方向反转必须重采目标列·2026-10-11 实测缺陷】原判据只看"是不是同一轮"✗ ——
     而**同方向连按**与**中途反转方向**在它眼里一样 ✓ ⇒ 反转时沿用了另一个方向留下的目标列 ✗。
     实测（A6 臂）：2:0 起 ↓ 进块到 4:0 ✓，再 ↑ 原路返回却从 **4:17** 开始走（列 17 = 出块时的内容末列 ✗）。
     修法：记一个"上一个方向"，**方向一变就重采目标列** ✓（与 Typora"新一轮纵向移动才采集"同一语义 ✓）。 */
  const sameRun = dir === blockPassDir && mathPass && rec && (mathPass.lastPos === sel.head || (sel.head >= rec.from && sel.head <= rec.to));
  blockPassDir = dir;
  const goalCol = sameRun ? mathPass.goalCol : col;
  /* 【只读观测·2026-10-11】A6 臂发现"下行进入时列 0、原路返回时却按列 17 走" ✗ ⇒
     要判"是记错了还是读错了"，必须把每一步的 {方向, 当前列, 是否同一轮, 目标列} 记下来 ✓
     （不猜 ✗）。只 push 进数组，不改任何行为 ✓。 */
  try {
    window.__navTrace = window.__navTrace || [];
    window.__navTrace.push({
      向: dir < 0 ? '上' : '下', 行: cur.number, 列: col, 同轮: !!sameRun, 目标列: goalCol,
      /* 【出块分支的三个输入都要记·2026-10-11】A6 臂的"6:0 ↑ 却落 4:17"要靠它们分辨是
         "方向反转没重采"还是"落点表达式用了行末" ✗ —— 只记落点看不出输入 ✗。 */
      在块内: cur0 ? (st.doc.lineAt(cur0.from).number + '-' + st.doc.lineAt(cur0.to).number) : null,
      本轮块: rec ? (st.doc.lineAt(rec.from).number + '-' + st.doc.lineAt(rec.to).number) : null,
      出块: rec ? (dir < 0 ? (cur.number === (st.doc.lineAt(rec.from).number === st.doc.lineAt(rec.to).number ? st.doc.lineAt(rec.from).number : st.doc.lineAt(rec.from).number + 1)) : (cur.number === (st.doc.lineAt(rec.from).number === st.doc.lineAt(rec.to).number ? st.doc.lineAt(rec.to).number : st.doc.lineAt(rec.to).number - 1))) : null,
    });
    if (window.__navTrace.length > 60) window.__navTrace.shift();
  } catch { }

  /* ① 出块：已在块**内容**首行（↑）/ 末行（↓）⇒ 越过围栏，落块外相邻行 ✓ */
  if (rec) {
    const openLine = st.doc.lineAt(rec.from);
    const closeLine = st.doc.lineAt(rec.to);
    const oneLine = openLine.number === closeLine.number;
    const first = oneLine ? openLine.number : openLine.number + 1;
    const last = oneLine ? closeLine.number : closeLine.number - 1;
    const exitUp = dir < 0 && cur.number === first;
    const exitDown = dir > 0 && cur.number === last;
    if (exitUp || exitDown) {
      const targetNo = exitUp ? openLine.number - 1 : closeLine.number + 1;
      if (targetNo >= 1 && targetNo <= st.doc.lines) {
        const t = st.doc.line(targetNo);
        const pos = t.from + Math.min(goalCol, t.length);
        mathPass = { spanFrom: rec.from, goalCol, lastPos: pos };
        view.dispatch({ selection: { anchor: pos }, userEvent: "select.vertical", scrollIntoView: true });
        return true;
      }
    }
  }

  /* ② 进块：找竖直相邻的那个块（↑ 取下方最近的、↓ 取上方最近的），中间只允许空白 + ≤1 个换行 ✓
     【已在块内 ⇒ 绝不走"进块"·2026-10-11 实测缺陷，两处都踩过】
     出块规则只覆盖"在内容首行 ↑ / 内容末行 ↓" ✗；其余情况落到这条分支就会被送回**近端** ✗：
      · 光标在**内容中间**（实测 A2：在内容首行(3)按 ↓）⇒ 3↔4 反复 ✗；
      · 刚从块外进块后**立刻反向**（实测 A6：`7:0` ↑ 进块到 `4:17`，再 ↑）⇒ 又被送回内容末行末(4:17) ✗
        ⇒ 列从 0 被带到 17，再往上一路带偏（3:12 → 1:4 ✗）。
     【闸门只能按"光标**当下**在不在块里" ·2026-10-11 第三次修正】
     我先用 `cur0`（实测 A2：块内按 ↓ 被送回近端 ✗）✓，再加 `rec` ✗ ——
     结果"刚从块里出来、又往回走"也被挡住，交给 CM6 原生 ⇒ 落**行尾**（实测 `6:0` ↑ 落 `4:14` ✗）。
     正解：**只看 `cur0`** ✓ —— 光标在块内 ⇒ 交原生（行内/穿块都对 ✓）；
     光标在块外 ⇒ 才允许进块，且落点**按目标列钳制** ✓（见下面 pos 的算法 ✓）。 */
  if (cur0) return false;
  let best = null;
  for (const b of blocks) {
    const above = dir < 0 && b.to <= cur.from;
    const below = dir > 0 && b.from >= cur.to;
    if (!above && !below) continue;
    if (!best || (dir < 0 ? b.to > best.to : b.from < best.from)) best = b;
  }
  if (!best) return false;
  const gapFrom = dir < 0 ? best.to : cur.to;
  const gapTo = dir < 0 ? cur.from : best.from;
  const gap = gapTo > gapFrom ? st.doc.sliceString(gapFrom, gapTo) : "";
  if (gap.trim() !== "" || (gap.match(/\n/g) || []).length > 1) return false;
  const openLine = st.doc.lineAt(best.from);
  const closeLine = st.doc.lineAt(best.to);
  const oneLine = openLine.number === closeLine.number;
  /* 落**内容**近端（不是围栏）：单行形态没有独立内容行 ⇒ 退化为落块首/末 ✓。
     【必须**按目标列钳制**·2026-10-11 实测缺陷】我原先写 `closeLine.from - 1`（＝**内容末行的行尾**）✗
     —— 而 CM6 原生纵向移动是**保列**的 ✓ ⇒ 实测（A6 同向臂）：
     从 `7:0` ↑ 进块落 `4:17`（行尾）✗ ⇒ 再 ↑ 时目标列被重采成 **17** ⇒ 一路带偏到 `1:4`（原列 0 丢了 ✗）。
     这与出块分支的口径也不一致（出块是 `t.from + Math.min(goalCol, t.length)` ✓）。
     统一成"目标列 + 钳到该行长度" ✓ ⇒ 列在穿块前后**逐位不丢** ✓。 */
  /* 【落点要按"**内容末行**"的长度钳制,不是围栏行·2026-10-11 实测缺陷(第四次修正)】
     我原先写 `st.doc.lineAt(best.to)` ✗ —— 那是**收尾围栏所在行** ✓（长度 3 ✗），
     而落点在**内容末行**（长度 14 ✓）⇒ 钳制算到围栏行尾 ⇒ 落点落在内容末行的行尾 ✗
     （实测：`6:0` ↑ 进块落 `4:14` 而不是 `4:0` ✗，随后目标列被重采成 14 ⇒ 一路带偏 ✗）。
     修法：取 `closeLine.number - 1`（内容末行 ✓）；单行形态没有独立内容行 ⇒ 用该行 ✓。 */
  const lastContentLine = oneLine ? closeLine : st.doc.line(Math.max(1, closeLine.number - 1));
  const landUp = lastContentLine;
  const landDown = st.doc.lineAt(openLine.to + 1);
  const pos = dir < 0
    ? (oneLine ? best.to : closeLine.from - 1 - (landUp.length - Math.min(goalCol, landUp.length)))
    : (oneLine ? best.from : openLine.to + 1 + Math.min(goalCol, landDown.length));
  /* 【进块后记着的目标列必须是"进块前那一列"·2026-10-11 实测缺陷】
     原写法记 `goalCol`＝进块时采到的列 ✓；但向上进块**落点是内容末行的行尾** ✓ ⇒
     紧接着反向（或出块）时按"内容末列"走 ✗（实测同向臂：`7:0` ↑ 进块落 `4:17` ✗
     ⇒ 再 ↑ 目标列被重采成 17 ⇒ 一路带偏到 `1:4`，原列 0 永久丢失 ✗，与块公式"列不许被吃掉"的契约相反 ✗）。
     修法：进块时**把进块前的列记为 goalCol** ✓ ⇒ 出块时按原列落点 ✓（穿块前后逐位不丢 ✓）。 */
  mathPass = { spanFrom: best.from, goalCol: col, lastPos: pos };
  try { window.__vBlockKind = best.__previewKind; } catch { }
  try {
    window.__navTrace = window.__navTrace || [];
    window.__navTrace.push({
      进块: true, 方向: dir < 0 ? '上' : '下',
      块: st.doc.lineAt(best.from).number + '-' + st.doc.lineAt(best.to).number,
      oneLine, openLineTo: openLine.to, openLen: openLine.length,
      closeLineFrom: closeLine.from, closeLen: closeLine.length,
      目标列: goalCol, landUpLen: landUp.length, landDownLen: landDown.length,
      算出落点: st.doc.lineAt(pos).number + ':' + (pos - st.doc.lineAt(pos).from),
    });
    if (window.__navTrace.length > 60) window.__navTrace.shift();
  } catch { }
  view.dispatch({ selection: { anchor: pos }, userEvent: "select.vertical", scrollIntoView: true });
  return true;
}
/** 纵向键的统一入口：**先块公式、再图表块**（两类块可混排在一篇文档里 ✓；
 *  先判块公式是因为它的 matcher 更窄（`$$…$$`）⇒ 命中即确定，不会与图表块抢 ✓）。 */
function verticalIntoBlock(view, dir) {
  /* 【自证·2026-10-11】错-27 升格：新增/改动的分支必须能证明"**进得去**" ✓。
     修后第一轮读数与修前**一字未变** ⇒ 第一嫌疑是这段没被调用 ✗（而不是参数不对 ✗）。 */
  try { window.__vBlock = (window.__vBlock || []); window.__vBlock.push({ dir, n: (window.__vBlock.length + 1) }); if (window.__vBlock.length > 50) window.__vBlock.shift(); } catch { }
  const a = verticalIntoMath(view, dir);
  try { if (a) { window.__vBlockHit = (window.__vBlockHit || 0) + 1; window.__vBlockLast = 'math'; } } catch { }
  if (a) return true;
  const b = verticalIntoRenderedBlock(view, dir);
  try { if (b) { window.__vBlockHit = (window.__vBlockHit || 0) + 1; window.__vBlockLast = window.__vBlockKind || 'rendered'; } } catch { }
  return b;
}
const blockVerticalKeys = Prec.high(keymap.of([
  { key: "ArrowUp", run: (v) => verticalIntoBlock(v, -1) },
  { key: "ArrowDown", run: (v) => verticalIntoBlock(v, 1) },
]));
/* Shift+Enter 在引用里是"软换行"，不是默认的裸换行：显式补上当前层级的 `>` 前缀，
   空行才仍属于引用，行类 `.mp-quote` 与竖条/底色才会在第一帧就出现。
   普通回车、表格、围栏、列表仍由各自既有键位处理（本命令只在引用行返回 true）。 */
const quoteSoftBreakKeys = Prec.highest(keymap.of([
  { key: "Shift-Enter", run: quoteSoftBreak },
]));
/* 【2026-10-11 合并】原先这里还有一份 `mathVerticalKeys`（只处理块公式）✗ ——
   `blockVerticalKeys` 已经**包含**它（先块公式、再图表块）✓，两份键位都注册会互相遮蔽 ✗
   ⇒ 只保留 `blockVerticalKeys` 一份 ✓（错-4：同功能不许留两份实现 ✓）。 */
/* ══ 行级样式（标题 WYSIWYG 投影＋代码围栏/引用块行类）══
 *  标题：井号阅读态隐藏、光标入行显源码（F7 同构）；行类 mp-h1..mp-h6 承担
 *  telari 字号/字重/下边线。代码围栏行 mp-code、引用行 mp-quote 同场扫描。 */

function scanLineStyles(doc, blocks = scanFencedBlocks(doc), structure = null) {
  const yamlEnd = frontMatterOf(doc)?.to ?? -1;
  const headings = [];
  const styled = []; // { line, cls }
  const hrs = []; // 水平分割线（---/***/___ 整行）
  const fenceLines = []; // ``` 围栏行（阅读态压扁隐藏）
  const codeLines = [];  // 【代码块行号】{ line, n }——**内容行**（不含围栏符本身），n 从 1 起、每块重数
  let codeN = 0;         // 当前代码块的计数（进块清 0，出块也清 0 ⇒ 每个块各自从 1 开始）
  let from = 0;
  for (const t of doc.iterLines()) {
    if (from <= yamlEnd) { from += t.length + 1; continue; }
    const code = blockAt(blocks, from);
    if (code) {
      const line = doc.lineAt(from);
      const qClass = code.depth ? ' mp-quote mp-quote-d' + Math.min(3, code.depth) : '';
      styled.push({ line, cls: 'mp-code' + qClass });
      if (line.from === code.from || line.from === code.closeFrom) { fenceLines.push(line); codeN = 0; }
      else { codeLines.push({ line, n: ++codeN }); }
      from += t.length + 1;
      continue;
    }
    // Math alignment belongs to buildBlockMath's semantic display spans.
    // A bare $$ is also an empty inline insertion, never evidence of a block.
    const hm = /^( {0,3})(#{1,6})([ \t]+|$)/.exec(t);
    if (hm) {
      headings.push({ from: from + hm[1].length, to: from + hm[1].length + hm[2].length + (hm[3] ? 1 : 0), level: hm[2].length });
      styled.push({ line: doc.lineAt(from), cls: 'mp-h' + hm[2].length });
      from += t.length + 1;
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(t)) { hrs.push(doc.lineAt(from)); from += t.length + 1; continue; }
    const semanticDepth = structure ? structuralContextAt(structure, from).path.filter(p => p.kind === 'quote').length : quoteLead(t).depth;
    if (semanticDepth) {
      // 【A7-D4】嵌套引用分级：> 计数→d1/d2/d3+（缩进递进；竖线由主类画一条）
      const depth = Math.min(3, semanticDepth);
      styled.push({ line: doc.lineAt(from), cls: "mp-quote mp-quote-d" + Math.max(1, depth) });
    }
    from += t.length + 1;
  }
  return { headings, styled, hrs, fenceLines, codeLines };
}
const mappedLineStyleEdits = new WeakSet();
function mapLineStyles(value, tr) {
  const plan = tr.state.field(editPlan), delta = tr.newDoc.length - tr.startState.doc.length;
  // All changes are on one physical line. Its neighbours keep their exact text
  // and line number. Going back to the document tree to read each is redundant.
  function line(old) {
    if (old.number === plan.before.number) return plan.after;
    if (old.number < plan.before.number || !delta) return old;
    return new Line(old.from + delta, old.to + delta, old.number, old.text);
  }
  mappedLineStyleEdits.add(tr);
  return {
    // editPlan guarantees an unchanged heading prefix on the edited line.
    // Inserting at its end adds title text, never more hidden syntax.
    headings: value.headings.map(h => h.from <= plan.before.to || !delta
      ? h : { ...h, from: h.from + delta, to: h.to + delta }),
    styled: value.styled.map(s => ({ ...s, line: line(s.line) })),
    hrs: value.hrs.map(line), fenceLines: value.fenceLines.map(line),
    codeLines: value.codeLines.map(c => ({ ...c, line: line(c.line) })),
  };
}
const lineStylesField = StateField.define({
  create(state) {
    const blocks = state.field(markdownContext).blocks;
    return scanLineStyles(state.doc, blocks, state.field(markdownContext));
  },
  update(value, tr) {
    if (!tr.docChanged) return value;
    const context = tr.state.field(markdownContext);
    let touched = context.rebuilt || !tr.state.field(editPlan);
    tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
      if (touched) return;
      if (/[`|#>$~*_\-\n\r]/.test(tr.startState.doc.sliceString(fromA, toA)) || /[`|#>$~*_\-\n\r]/.test(inserted.toString())) touched = true;
    });
    return touched ? scanLineStyles(tr.state.doc, context.blocks, context) : mapLineStyles(value, tr);
  },
});

/* ── 表数据层（从 lineStylesField 拆出的窄字段）──
 *  tableDecorations 依赖 tableDataField、activeCell/tableSelection 与窄 separator 展示状态。
 *  create 只在初始化时 scanTables 一次；update 只在 docChanged 时执行。
 *  touched 集合：markdownContext.rebuilt / 无 editPlan / 结构字符 / 与任一表范围相交 /
 *  **变更触达的 old/new 行可能是表行或表分隔行**（有限行局部 guard，见下）。
 *  非结构且不触表：无表位移返回原 tables 数组（身份稳定）；表位移则映射 table.from/to、
 *  headerBlock.from/to 与每个 rows[].from/to，并做位置校验；校验失败返回 null → 调用方
 *  安全全量重扫。本字段绝不读 regionIndexField。
 *  局部 guard 只决定“是否重扫”，不是 parser：actual scanTables 仍是唯一渲染判据。 */
function isPotentialTableLine(text) {
  const raw = String(text == null ? '' : text);
  if (raw.includes('|')) return true;
  return isSeparatorBody(raw.slice(tableLead(raw).off));
}
function locallyTouchesTableSurface(doc, from, to) {
  const len = doc.length;
  const first = doc.lineAt(Math.max(0, Math.min(from, len))).number;
  const last = doc.lineAt(Math.max(0, Math.min(to, len))).number;
  for (let n = first; n <= last; n++) if (isPotentialTableLine(doc.line(n).text)) return true;
  return false;
}
function mapTables(tables, tr) {
  const map = p => tr.changes.mapPos(p, 1);
  let shifted = false;
  const next = [];
  for (const t of tables) {
    const from = map(t.from), to = map(t.to);
    if (from === t.from && to === t.to && typeof tr.changes.touchesRange === 'function' && tr.changes.touchesRange(t.from, t.to) === false) { next.push(t); continue; }
    const hFrom = map(t.headerBlock.from), hTo = map(t.headerBlock.to);
    const rows = t.rows.map(r => ({ ...r, from: map(r.from), to: map(r.to) }));
    const rowsSame = rows.length === t.rows.length && rows.every((r, i) => r.from === t.rows[i].from && r.to === t.rows[i].to);
    if (from === t.from && to === t.to && hFrom === t.headerBlock.from && hTo === t.headerBlock.to && rowsSame) { next.push(t); continue; }
    shifted = true;
    next.push({ ...t, from, to, headerBlock: { ...t.headerBlock, from: hFrom, to: hTo }, rows });
  }
  if (!shifted) return tables;
  /* map-validation-start: safe rescan fallback; never trust a shifted map blindly. */
  const len = tr.state.doc.length; let prevTo = -1;
  for (const t of next) {
    if (!(Number.isInteger(t.from) && Number.isInteger(t.to) && t.from >= 0 && t.to <= len && t.from <= t.to)) return null;
    if (!t.headerBlock || t.headerBlock.from !== t.from || !Number.isInteger(t.headerBlock.to) || t.headerBlock.from > t.headerBlock.to || t.headerBlock.to > t.to) return null;
    if (t.from < prevTo) return null;
    let prev = t.headerBlock.to;
    for (const r of t.rows) {
      if (!(Number.isInteger(r.from) && Number.isInteger(r.to) && r.from >= prev && r.to >= r.from && r.to <= t.to)) return null;
      prev = r.to;
    }
    if (t.to !== (t.rows.length ? t.rows[t.rows.length - 1].to : t.headerBlock.to)) return null;
    prevTo = t.to;
  }
  /* map-validation-end */
  return next;
}
const tableDataField = StateField.define({
  create(state) { return scanTables(state.doc, state.field(markdownContext).blocks); },
  update(tables, tr) {
    if (!tr.docChanged) return tables;
    const context = tr.state.field(markdownContext);
    let touched = context.rebuilt || !tr.state.field(editPlan);
    tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
      if (touched) return;
      if (/[`|#>$~*_\-\n\r]/.test(tr.startState.doc.sliceString(fromA, toA)) || /[`|#>$~*_\-\n\r]/.test(inserted.toString()) ||
          tables.some(t => fromA <= t.to && toA >= t.from) ||
          locallyTouchesTableSurface(tr.startState.doc, fromA, toA) ||
          locallyTouchesTableSurface(tr.state.doc, fromB, toB)) touched = true;
    });
    if (touched) return scanTables(tr.state.doc, context.blocks);
    const mapped = mapTables(tables, tr);
    return mapped === null ? scanTables(tr.state.doc, context.blocks) : mapped;
  },
});

/* ── 表格投影（行级粒度，Typora 交互方向）：每行独立块 widget──
 *  点击单元格 → 该行显源码＋光标落该格源码位；表头与其余行保持渲染。
 *  列宽按全表内容长度比例分配（各行列宽一致，视觉对齐）。 */
function parseTableRow(t, off = 0) {
  /* 【2026-10-08 修】**别再用 `^(\s*)(\|)?(.*?)(\|)?\s*$` 那版贪婪/懒惰混搭**：
     由于 `(.*?)` 懒惰、末尾 `(\|)?` 可选，引擎会一路吃到**最后一个**管道才收尾
     ⇒ 前缀剥掉后的 `| a | b |` 被切成 `['>','a','b']`（第 0 格凭空多出引用记号；
     实测截图：引用区表格首列印着 `>`）。现在与 `cellRangesOf` 同构：
     显式剥前导管道，再从后往前剥尾随管道，中间按**未转义**的 `|` 切分。
     `off`＝引用前缀宽度（前缀不是格内容）。 */
  const body = t.slice(off);
  /* 【必须有裸管道】GFM 里"只有一格的表"不存在；这一条也是**收块的上界**：
     没有它，表后面那行普通文字（`尾段。`）会被吃进表里变成一个空表行
     （复核实测：cellmap 探针 6 格异常、末行的 dataset 变成表格外的行号）。 */
  if (!/(?<!\\)\|/.test(body)) return null;
  const leadM = /^\s*\|/.exec(body);
  const s = leadM ? leadM[0].length : 0;
  let e = body.length;
  while (e > s && /\s/.test(body[e - 1])) e--;
  if (e > s && body[e - 1] === "|" && body[e - 2] !== "\\") e--;
  const mid = body.slice(s, e);
  return { lead: off + s, cells: mid.split(/(?<!\\)\|/).map((c) => c.trim()) };
}
/** 【引用区表格·2026-10-08】**表块前缀**：判定点统一在 `tables.js` 的 `tableLead`
 *  （渲染层 / 源码键位 / 扩展包的行列命令三处必须同源，否则引用区表格在某一层仍被当普通段落）。 */
function tablePrefix(t) {
  return tableLead(t);
}
function scanTables(doc, blocks = scanFencedBlocks(doc)) {
  let hasPipe = false;
  for (const t of doc.iterLines()) {
    if (t.includes("|")) { hasPipe = true; break; }
  }
  if (!hasPipe) return [];
  const tables = [];
  /* 分隔行判据与 tables.js / 扩展包**同源**（含 en/em dash，见 tables.js 的说明）。 */
  const isSep = (t) => isSeparatorBody(t);
  let i = (frontMatterOf(doc)?.endLine ?? 0) + 1;
  while (i <= doc.lines) {
    const line1 = doc.line(i);
    const code = blockAt(blocks, line1.from);
    if (code) { i = code.endLine + 1; continue; }
    const p1 = tablePrefix(line1.text);
    const header = parseTableRow(line1.text, p1.off);
    const line2 = header && header.cells.length > 0 && i + 1 <= doc.lines ? doc.line(i + 1) : null;
    const p2 = line2 ? tablePrefix(line2.text) : null;
    if (header && header.cells.length > 0 && line2 && !blockAt(blocks, line2.from) && p2.q === p1.q && isSep(line2.text.slice(p2.off))) {   // 单列表合法（TBL-7）
      const cols = header.cells.length;
      /* 【β2·对齐数据层】分隔行**本来就在手上**（line2）⇒ 顺手派生每列对齐，不新增扫描。
         SEP_ALIGN：`:…:`⇒center、`…:`⇒right、`:…`⇒left、`---`⇒null（未标注）。
         null 的语义＝"用户没写冒号"：渲染按左，但源码一个字节都不动（点"左"＝无操作）。 */
      const sepCells = line2.text.slice(p2.off).trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim());
      const aligns = [];
      for (let c = 0; c < cols; c++) {
        const cell = sepCells[c] || "";
        const hasL = cell.startsWith(":"), hasR = cell.length > 1 && cell.endsWith(":");
        aligns[c] = hasL && hasR ? "center" : hasR ? "right" : hasL ? "left" : null;
      }
      /* 【回归修复·2026-10-08】普通表**没有**引用前缀（p1.q === ''）⇒ 层级必须是 0（＝不加 mp-table-quote）。
         改前写的是 Math.max(1, …) ⇒ **普通表也被算成 qDepth=1**，于是所有表格 widget 都套上了引用竖条+引用底色
         （验收清单 3.13 截图实锤：普通表与引用表肉眼分不出）。有前缀时才按 > 个数分级（1–3）。 */
      const depth = p1.q ? Math.min(3, Math.max(1, (p1.q.match(/>/g) || []).length)) : 0;
      const headerBlock = { from: line1.from, to: line2.to, cells: header.cells, isHeader: true,
        lead: header.lead, qDepth: depth, qOff: p1.off, qText: p1.q };
      const rows = [];
      let j = i + 2;
      while (j <= doc.lines) {
        const rl = doc.line(j);
        if (blockAt(blocks, rl.from)) break;
        const pr = tablePrefix(rl.text);
        if (pr.q !== p1.q) break;                       // 引用层级变了 ⇒ 不是同一张表
        const parsed = parseTableRow(rl.text, pr.off);
        if (!parsed) break;
        rows.push({ from: rl.from, to: rl.to, cells: parsed.cells, isHeader: false, lead: parsed.lead, qDepth: depth, qOff: pr.off, qText: pr.q });
        j++;
      }
      /* 列宽：按**显示宽度**（`displayWidth`，见 tables.js）取"表头与所有行的最大值"，
         再用 `fitWidths` 把下限摊回去。旧口径数源码字符 ⇒ TeX 长格把中文列挤成 89px（3.0.5 用户截图）。 */
      const weights = [];
      for (let c = 0; c < cols; c++) {
        let weight = Math.max(2, displayWidth(header.cells[c] || ""));
        for (const row of rows) weight = Math.max(weight, displayWidth(row.cells[c] || ""));
        weights[c] = weight;
      }
      // A single prose outlier should not take width linearly from every short formula.
      const allocation = weights.map(Math.sqrt);
      const widths = fitWidths(allocation);
      const total = weights.reduce((a, b) => a + b, 0) || 1;
      tables.push({ headerBlock, rows, widths, weights, allocation, total, cols, aligns, alignKey: aligns.join("|"),
        from: headerBlock.from, to: rows.length ? rows[rows.length - 1].to : headerBlock.to });
      i = j;
      continue;
    }
    i++;
  }
  return tables;
}
/** 行内各格的**源码区间**（未 trim 原文段，编辑镜像的落点）
 *  【引用区表格·2026-10-08】`skip`＝引用前缀宽度：`> | a | b |` 的前两个字符不是格内容，
 *  不跳过去的话第一格会带上 `> `（点格落位、覆盖层文本、导出口径全会歪）。 */
function cellRangesOf(line) {
  const text = line.text;
  /* 【引用区表格】首格区间必须从**引用前缀之后**起算：`> | a | b |` 若从 0 起算，
     第 0 格的源码区间就是 `> `（渲染出来首列印着引用记号、点格落位也偏）。
     ⚠ 前缀宽度只在这里算一次（调用方不要再传 skip，否则会与这里叠加——实测首格跑出 `>`）。 */
  const start = tableLead(text).off;
  const p = /^\s*\|/.exec(text.slice(start));
  let i = start + (p ? p[0].length : 0);
  const ranges = [];
  let segStart = i;
  while (i < text.length) {
    if (text[i] === "\\" && text[i + 1] === "|") { i += 2; continue; }
    if (text[i] === "|") {
      ranges.push([line.from + segStart, line.from + i]);
      segStart = i + 1;
    }
    i++;
  }
  /* 【β1·P0-①】与 `tables.js cellRanges` **同步**：末尾段纯空白则丢弃（尾管道后的空白不算格）。
     不修的话覆盖层/点击映射会拿到一个不存在的 col —— `positionCellOverlay` 查不到 td ⇒ display:none。 */
  const tail = text.slice(segStart);
  if (tail.trim()) ranges.push([line.from + segStart, line.from + text.length]);
  return ranges;
}
/** 格内容渲染：HTML 转义＋`$…$` 行内数学（KaTeX 缓存层）。
 *  【2026-10-08 换扫描器】旧写法是一条 `/\\$([^$\\n]+)\\$/g` 正则，三个已知漏点：
 *    · 转义 `\\$` 会被当成定界符（正文里"价格 \\$5"这种写法会把后面整段吞掉）；
 *    · 格内**多行**（粘贴进来的内容）永远不匹配（`[^$\\n]` 排掉了换行）；
 *    · 未闭合的 `$`（用户手写常见）后面的公式全被吃掉。
 *  换成一次线性扫描：支持 `\\$` 转义、定界符内允许换行、未闭合时**原样输出为字面文本**
 *  （宁可显示源码，也不吞掉后面的内容——用户报障里"同格/相邻格公式变字面"就是这条的观感形态）。 */
/**
 * 格内容渲染：HTML 转义 + `$…$` 行内数学（KaTeX 缓存层）+ **`<br>` 白名单（按段处理）**。
 *
 * 【2026-10-08 换扫描器】旧写法是一条 `/\$([^$\n]+)\$/g` 正则，三个已知漏点：
 *   · 转义 `\$` 会被当成定界符（正文里"价格 \$5"这种写法会把后面整段吞掉）；
 *   · 格内**多行**（粘贴进来的内容）永远不匹配（`[^$\n]` 排掉了换行）；
 *   · 未闭合的 `$`（用户手写常见）后面的公式全被吃掉。
 * 换成一次线性扫描：支持 `\$` 转义、定界符内允许换行、未闭合时**原样输出为字面文本**
 * （宁可显示源码，也不吞掉后面的内容 —— 用户报障里"同格/相邻格公式变字面"就是这条的观感形态）。
 *
 * 【β1·格内换行】`<br>` 白名单**按段处理**（`String.split` 带捕获组时命中段落在奇数下标）：
 *   · 放在数学扫描**之前**不行：`$a<br>b$` 会先变成 `$a<br>b$`、被当 TeX 喂给 KaTeX ⇒ 渲染失败返回 null
 *     ⇒ 原样吐回 `<br>` 被当 HTML 解析（视觉上在失败的公式里断行）；
 *   · 放在数学扫描**之后**也不行：KaTeX 成功时会把用户 TeX 里的字面 `<br>` 转义成 `&lt;br&gt;` 写进输出，
 *     再被白名单还原 ⇒ 公式内部被插进换行（可见损坏）。
 *   按段切分后：`<br>` 段直接出真标签、其余段照原样走 esc + 数学扫描 ⇒ 两头都不进 KaTeX。
 *   注意给覆盖层/源码写入的是**字面四个字符** `<br>`（`syncCellEdit` 比对 `textContent`，插 DOM 节点会丢）。
 */
/** 渲染一个格子的行内内容。
 *  `base`＝这条文本在**格源码坐标系**里的起点（renderInline 会 trim 首尾空白，调用方把
 *  被 trim 掉的前导空白长度传进来）。公式区间因此直接落在格源码坐标上，点击时无需任何
 *  事后换算 —— 这是唯一坐标来源，不做 DOM 长度累加，也不搜索字符串。 */
/** 【数学安全换行点】在 KaTeX 产出的 HTML 字符串里，于**顶层**可断位置插入 wbr（零宽可断点）。
 *
 *  为什么需要：KaTeX 的 .katex-base 是 inline-block + nowrap，整条公式是一个不可分片；
 *  表格列由 table-layout:fixed 分配，窄列（实测 900px 窗口里"概念"列只有 63px 内容宽）里
 *  一条 $f_t(u,x,z)$ 需要 69.72px ⇒ 溢出 13.95px ⇒ 该格常驻一条横向滚动条，
 *  而用户看到的是"公式明明完整显示，却有一条多余的白色滚条"。
 *
 *  为什么不能简单地 white-space:normal：那会让 .katex-base 的 min-content 生效，
 *  整条公式塌成"每行一两个原子"（实测宽度 47.88 → 13.19px、高度涨到 186px），
 *  根式/分数/上下标的内部布局被拆散。
 *
 *  所以只在**数学上允许换行的位置**插入 wbr：
 *    · 顶层逗号/分号之后（$f_t(u,x,z)$ 里的两个逗号）；
 *    · 顶层关系符/二元运算符前后（=、+、-、\le 等）；
 *    · 顶层空白（mspace）处。
 *  这些位置本来就是教科书允许断行的位置；插入后浏览器仍按 nowrap 处理其余部分，
 *  所以"原子内部"绝不会被拆开。实测：只插 2 个 wbr 即让该格 scrollWidth 从 78 降回 63
 *  （== clientWidth，滚条消失），公式变成两行、宽度 37.27px、高度 42.63px，排版正常。
 *
 *  只做字符串层面的插入，不测量、不重排、不改字号、不改列宽；KaTeX 的视觉结构完全保留。 */
function cellHTML(text) {
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const attr = s => esc(s).replace(/"/g, '&quot;');
  return renderInline(text, {
    tableAtom: true,
    cellOffsets: true,
    link: href => {
      const url = webLink(href);
      return url ? '<a ' + Object.entries(linkAttributes(url)).map(([k,v]) => k + '="' + attr(v) + '"').join(' ') + '>' : null;
    },
    code: (source, from) => '<code class="mp-cell-code" data-mp-text-from="' + from + '">' + esc(source) + '</code>',
    math: (tex, display, span) => {
      const html = renderMathHTML(tex, false);
      if (html == null) return null;
      /* 【源码真源】把这条公式**在格源码里的区间**写进 DOM（来自 renderInline 的解析结果，
         再加调用方给的前导空白基准）。绝不用"累加渲染后 DOM 文本长度"反推源码 —— 静态格的
         显示文本经过 trim、加粗、反斜线转义等变换，累加出来必然偏差（实测差 1 就点错公式）。
         KaTeX 字形仍不参与任何坐标。 */
      /* span 已经是**格源码坐标**：解析器对 mapped.text 直接给出区间（含 Markdown 填充空白，
         实测 [1,6) / [11,16)）。不要再加任何基准偏移 —— 加一次就把 $x_1$ 推成 [0,5)，
         点第二条又会落到文字边界。 */
      const from = span && Number.isFinite(span.from) ? span.from : null;
      const to = span && Number.isFinite(span.to) ? span.to : null;
      const spanAttr = (from != null && to != null) ? ' data-mp-cell-from="' + from + '" data-mp-cell-to="' + to + '"' : '';
      /* 断点不在这里插：由 renderMathDOM 在**模板首次生成**时给顶层原子插一次 wbr，
         静态层与活动层复用同一模板 ⇒ 不重复扫描、两种视图共享同一组断点。 */
      return '<span class="mp-cm6-math" data-mp-cell-src="' + attr(text.slice(from, to)) + '"' + spanAttr + '>' + html + '</span>';
    },
    image: image => {
      if (image.src == null) return null;
      const src = mpImgSrc(image.src), ref = /^https?:/i.test(src) ? ' referrerpolicy="no-referrer"' : '';
      return '<img class="mp-cell-img" src="' + attr(src) + '" alt="' + attr(image.alt || '') + '"' + ref + '>';
    },
  });
}

/* ══ Excel 式单元格内编辑（Typora 表格交互）══
 *  点格 → 该格变 contenteditable 编辑面（显原文文本＝Excel 编辑格语义），
 *  其余格/行保持渲染（格内数学实时渲染）；input diff 镜像为源码 change；
 *  活动行 widget 的 eq 忽略内容（DOM/焦点/IME 跨键保持）；Tab 换格、
 *  Esc/点外收场、Ctrl+Z 走文档撤销栈。 */
const setActiveCell = StateEffect.define(); // { rowFrom, col } | null
const activeCellField = StateField.define({
  create: () => null,
  update(value, tr) {
    /* Read-only is the single authority for the active cell: no active cell
     * (and no hidden sizer) while read-only. */
    if (tr.state.readOnly) return null;
    let v = value;
    for (const e of tr.effects) if (e.is(setActiveCell)) v = e.value;
    if (v && tr.docChanged) {
      const rowFrom = tr.changes.mapPos(v.rowFrom);
      if (rowFrom !== v.rowFrom) v = { rowFrom, col: v.col };
      const line = tr.state.doc.lineAt(v.rowFrom);
      if (line.from !== v.rowFrom || !parseTableRow(line.text)) v = null; // 行没了/变形 → 收场
    }
    if (v && value && v.rowFrom === value.rowFrom && v.col === value.col) return value;
    return v;
  },
});
let cellEdit = null; // { text, from, to }：活动格当前镜像（模块级，跨 widget 生命周期）
let cellComposing = false;
/* 【组字交接】A 格还在组词未上屏时点了真实的 B 格：共享覆盖层会立刻显示 B，而 Chromium
 *  不会把 compositionend 送到 A（A 的编辑面被复用/失焦）⇒ cellComposing 永远停在 true，
 *  A、B 两格都收不到那段中文，随后连 ASCII 也进不去（实测 ime-new2/ime-old2）。
 *  这里记录"组字属于哪一格、提交函数是谁、是否已收尾"，交接前必须先按**原格**安全收尾。
 *  纪律：只对**仍是当前**的这一笔组字收尾一次（防重复提交）；stale / 已取消的组字不提交。 */
let cellCompositionSession = null; // { rowFrom, col, from, to, edit, commit, done, cancelled }
let activeCellLayout = null, cellPositionFrame = 0, cellRevealIntent = null, cellMeasureIntent = null;
const cellPositionMeasureKey = {};
/** 【格内左右内边距随列宽收窄】列宽由 table-layout:fixed 分配，量出来才知道。
 *  常规列保持 16px 气口（观感不变）；窄列退到 8px / 4px，把省下的 16~24px 让给内容。
 *
 *  为什么仍然保留这一小段 JS：CSS 读不到"这一列实际多宽"（@container 不能查询被声明的
 *  容器自身、vw 是视口宽度与列宽无关，两者实测都失效）。这里只写一个 CSS 变量，
 *  不解析公式、不逐字测量、不做换行决策 —— 换行完全交给纯 CSS 方案。
 *
 *  布局读写纪律：第一轮只读几何并记下结论，第二轮只写变量；纯文字格一次布局都不读。
 *  缩放：getBoundingClientRect 是视口像素（含 CSS zoom），style 里的 px 是布局像素，
 *  用 mpZoomOf 换算后再比较，绝不把两种坐标直接相减。 */
// Remember the measured narrow columns of this immutable table. New static rows can
// use their normal padding on the first layout. The live cell measurement below
// remains authoritative for every row, including after resize or a stylesheet change.
const measuredTablePads = new WeakMap();
function tablePadEvidence(inputView, data, vector, avail, learn) {
  if (!data || !vector || (learn && !(avail > 0))) return null;
  const owner = inputView.contentDOM.ownerDocument, layout = inputView.viewState;
  if (!layout || layout.printing || !(layout.contentDOMWidth > 0) || !(layout.editorWidth > 0) ||
      owner.getElementById("mp-user-theme") || owner.documentElement.dataset.userTheme === "on") return null;
  let byTable = measuredTablePads.get(inputView);
  if (!byTable && !learn) return null;
  if (!byTable) { byTable = new WeakMap(); measuredTablePads.set(inputView, byTable); }
  let observation = byTable.get(data);
  const doc = inputView.state.doc, ratio = owner.defaultView?.devicePixelRatio;
  if (!observation || observation.doc !== doc || observation.generation !== mathGeometryVersion ||
      observation.editorWidth !== layout.editorWidth || observation.contentWidth !== layout.contentDOMWidth ||
      observation.scale !== layout.scaleX || observation.ratio !== ratio ||
      (avail != null && observation.avail !== avail) || observation.vector.length !== vector.length ||
      !observation.vector.every((value, k) => value === vector[k])) {
    if (!learn) return null;
    observation = { doc, generation: mathGeometryVersion, editorWidth: layout.editorWidth,
      contentWidth: layout.contentDOMWidth, scale: layout.scaleX, ratio, avail, vector: vector.slice(),
      columns: new Int8Array(vector.length) };
    byTable.set(data, observation);
  }
  return observation.columns;
}
function rememberTablePadWidth(columns, column, width) {
  // Never share a boundary sample or contradict actual evidence for the column.
  // 0 means unseen, 1 consistently well below 140 CSS px, -1 requires live layout.
  if (column < 0 || column >= columns.length || !(width > 0)) return;
  if (columns[column] !== -1) columns[column] = width < 138 ? 1 : -1;
}
// A CM measurement pass takes the exact old request array and creates a new queue.
// Share ancestor styles only between adjacent original reads in that one pass.
// Keep CM in charge of keyed replacement, interleaved requests, writes and errors.
const tableZoomReadBatches = new WeakMap();
function adjacentTableZooms(inputView, queue, request) {
  if (!Array.isArray(queue) || queue === inputView.measureRequests) return null;
  let batch = tableZoomReadBatches.get(queue);
  let index = batch?.next ?? 0;
  if (queue[index] !== request) {
    index = queue.indexOf(request);
    if (index < 0) return null;
    batch = null;
  }
  if (!batch) { batch = { next: 0, ancestors: new WeakMap() }; tableZoomReadBatches.set(queue, batch); }
  batch.next = index + 1;
  return batch.ancestors;
}
function applyCellPadX(inputView, table, hintData, vector, availableWidth) {
  const queue = inputView.measureRequests;
  const request = {
    key: table,
    read() {
      const changes = [];
      if (!inputView.contentDOM.contains(table)) return changes;
      const hints = tablePadEvidence(inputView, hintData, vector, availableWidth(), true);
      let zoom;
      for (const cell of table.rows[0]?.cells || []) {
        if (!cell.classList.contains('mp-cell-has-math') &&
            !(cell.classList.contains('mp-cell-editing') && cell.querySelector('.mp-cm6-math'))) continue;
        zoom ??= safeZoom(table, adjacentTableZooms(inputView, queue, request));
        const width = cell.getBoundingClientRect().width / zoom;
        if (!(width > 0)) continue;
        if (hints) rememberTablePadWidth(hints, cell.cellIndex, width);
        const value = width < 140 ? '3px' : '16px';
        const current = cell.style.getPropertyValue('--mp-cell-pad-x') ||
          getComputedStyle(cell).getPropertyValue('--mp-cell-pad-x').trim();
        if (current !== value) changes.push({ cell, value });
      }
      return changes;
    },
    write(changes) {
      if (!inputView.contentDOM.contains(table)) return;
      for (const { cell, value } of changes) cell.style.setProperty('--mp-cell-pad-x', value);
    },
  };
  inputView.requestMeasure(request);
}
/** 表格所在处的 CSS 缩放；取不到就当 1。复用全仓唯一的 zoom 判定路径。 */
function safeZoom(el, cache = null) {
  try {
    const z = mpZoomOf(el, cache);
    return Number.isFinite(z) && z > 0 ? z : 1;
  } catch { return 1; }
}
/** 这一格里"最宽的顶层不可断段"有多宽（视口像素；调用方负责按缩放换算）。
 *  量的是**每一个**顶层分段，而不是只看第一个：一段长公式可能由多个块组成，
 *  只看首块会把"其实放不下"误判成放得下。 */
/** 这一格里"最宽的不可分片"有多宽（视口像素；调用方按缩放换算）。
 *
 *  【为什么不用 .katex-base 的最大值】一条公式可能由**多个** .katex-base 上下叠放组成
 *  （实测 $x\in\mathbb R^k$ 被 \mathbb R 的字体回退拆成两段，宽 21.6 + 29.4），
 *  它们的 max 远小于整条公式的真实占宽 ⇒ 会把"其实放不下"误判成放得下。
 *  正确口径是**整条公式外层盒**的宽度（.mp-cm6-math / .katex 的 scrollWidth），
 *  它才等于用户看到的那条公式横跨了多少像素。 */
/** 【静态层 → 格源码落点】在**渲染态**（尚未进入编辑态）的格子里解析指针点中了哪一条公式，
 *  换算成该格的纯文本（源码）坐标。返回 null 表示"没点中公式"，交给调用方按文字边界处理。
 *
 *  为什么必须在这里算：进入编辑态会把这格重铺成"文字 + 已排版原子"，两份 DOM 的垂直位置
 *  并不全等（实测同一条公式静态层 y=165.6~195.6、覆盖层 atom y=151.8~189.6），
 *  重铺后再用同一坐标命中会落到公式外 ⇒ 点了第二条却打开第一条。
 *
 *  口径与正文点渲染公式、活动格点原子完全一致：mathGlyphOffset 的五级字形判定
 *  → tex 偏移 → 该公式在格源码里的起点 + 局部偏移。只认 .mp-cm6-math（渲染态公式），
 *  不碰 KaTeX 的 textContent；点不在任何公式上就返回 null。 */
function renderedCellPointerTarget(cell, x, y) {
  if (!cell || !cell.querySelectorAll) return null;
  const holders = cell.querySelectorAll('.mp-cm6-math');
  if (!holders.length) return null;
  /* 只认"指针真的落在这条公式的盒子里"的那一条：用 elementsFromPoint 顺着祖先找，
     比矩形包含更贴近浏览器真实命中的元素（字形越界 1px 也算点中）。 */
  const stack = document.elementFromPoint ? document.elementsFromPoint(x, y) : [];
  let holder = null;
  for (const el of stack) {
    if (!el || !el.closest) continue;
    const found = el.closest('.mp-cm6-math');
    if (found && cell.contains(found)) { holder = found; break; }
  }
  if (!holder) {
    /* 元素栈里没有（例如点在公式盒的透明外缘）：退回矩形判定，取包含该点的公式。 */
    for (const candidate of holders) {
      const box = candidate.getBoundingClientRect();
      if (x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) { holder = candidate; break; }
    }
  }
  if (!holder) return null;
  /* 【位置直接来自解析结果，不做长度累加】这条公式在格源码里的区间由 renderInline 的
     解析器写在 data-mp-cell-from/to 上（与格源码同一坐标系）。早先"累加渲染后 DOM 文本
     长度"的做法不可靠：静态格的显示文本经过 trim、加粗、反斜线转义等变换，累加结果必然
     偏差（实测差 1 就会点到前一条公式）。取不到区间时返回 null，交给调用方按普通文字分支
     处理，绝不猜一个偏移。 */
  const from = Number(holder.getAttribute('data-mp-cell-from'));
  const to = Number(holder.getAttribute('data-mp-cell-to'));
  if (!Number.isFinite(from) || !Number.isFinite(to) || !(to > from)) return null;
  /* 公式内部的字形→tex 偏移：渲染态公式的每个字形都带 data-typora-source-start/end
     （与正文同一套 sourceMap 产物），用它换算是精确的；没有该属性时退回 tex 扫描。 */
  const raw = cellRenderedMathSource(holder), width = raw.startsWith('$$') ? 2 : 1;
  const tex = raw.slice(width, -width);
  const glyph = mathGlyphOffset(holder, {clientX: x, clientY: y, target: stack[0]}, tex);
  return texOffsetToCell({from, to, width, tex}, glyph ?? 0);
}
/** 渲染态公式自己的 tex：优先 data-typora-tex / aria-label；都没有则返回 null（不读字形）。 */
function renderedHolderTex(holder) {
  const texed = holder.querySelector('[data-typora-tex]');
  const fromAttr = texed && texed.getAttribute ? texed.getAttribute('data-typora-tex') : null;
  if (fromAttr) return fromAttr;
  const aria = holder.getAttribute ? holder.getAttribute('aria-label') : null;
  return aria || null;
}

/** 【唯一口径】本函数只接受**已映射**（cellEdit.mapped 同一口径）的格文本。
 *  调用方负责把原始源码经 mappedCellSource 解一次，source/rendered 共用同一份结果。
 *  缓存键含来源文本：同格被外部替换时 epoch/row/col 可能都没变，
 *  只按这三项缓存会让 .mp-cell-rendered-size 一直显示旧公式/旧字形。 */
function renderedCellLayout(inputView, rowFrom, col, text) {
  const epoch = inputView.state.field(regionIndexField).epoch;
  if (!activeCellLayout || activeCellLayout.epoch !== epoch || activeCellLayout.rowFrom !== rowFrom ||
      activeCellLayout.col !== col || activeCellLayout.text !== text) {
    activeCellLayout = { epoch, rowFrom, col, text, html: cellHTML(text.trim()) };
  }
  return activeCellLayout;
}

/* 已写入过哪份 html 的记账：避免为比对而序列化整棵 KaTeX 树（innerHTML 读回代价高且不稳定）。 */
const renderedWritten = new WeakMap();

/** 外部同格文本变了：同步当前活动 td 的隐藏 rendered-size，仅该格重绘。
 *  text 必须是**已映射**文本（与 source 同口径），这里不再解码。 */
function refreshActiveCellRendered(rowFrom, col, text) {
  if (!view) return false;
  const cell = activeCellDOM();
  if (!cell) return false;
  const rendered = cell.querySelector('.mp-cell-rendered-size');
  if (!rendered) return false;
  const layout = renderedCellLayout(view, rowFrom, col, text);
  /* 只按记账判断要不要写，不读 innerHTML。 */
  const last = renderedWritten.get(rendered);
  if (last === layout.html) return false;
  rendered.innerHTML = layout.html;
  renderedWritten.set(rendered, layout.html);
  return true;
}
function activeCellDOM() {
  const active = view?.state.field(activeCellField, false);
  return active && view.contentDOM.querySelector(`.mp-row [data-mp-row="${active.rowFrom}"][data-mp-col="${active.col}"]`);
}
function updateCellSizer(edit) {
  if (!cellEdit || edit !== cellOverlay?.querySelector('.mp-cell-overlay-text') ||
      cellEdit.epoch !== view?.state.field(regionIndexField).epoch) return;
  const size = activeCellDOM()?.querySelector('.mp-cell-source-size');
  if (!size) return;
  if (!cellEdit.hasAtoms) {
    const plain = cellVisibleText(edit);
    if (!size.firstElementChild && size.textContent === plain) return;
    size.textContent = plain;
  } else {
    // The natural height follows the visible projection. Copy each closed atom
    // once; subsequent keystrokes only update the surrounding text nodes.
    let at = size.firstChild, changed = false;
    for (const node of edit.childNodes) {
      const atom = isCellAtomNode(node);
      if (atom && at && isCellAtomNode(at) && cellAtomSource(at) === cellAtomSource(node)) {
        at = at.nextSibling; continue;
      }
      if (!atom && at?.nodeType === 3) {
        if (at.nodeValue !== node.textContent) { at.nodeValue = node.textContent; changed = true; }
        at = at.nextSibling; continue;
      }
      if (at && !atom && isCellAtomNode(at)) {
        size.insertBefore(document.createTextNode(node.textContent), at);
      } else {
        const next = at?.nextSibling || null;
        const copy = atom ? node.cloneNode(true) : document.createTextNode(node.textContent);
        if (at) size.replaceChild(copy, at); else size.appendChild(copy);
        at = next;
      }
      changed = true;
    }
    while (at) { const next = at.nextSibling; at.remove(); at = next; changed = true; }
    if (!changed) return;
  }
  view.requestMeasure();
}
function scheduleCellOverlay(revealCaret = false) {
  if (!view || !cellEdit) return;
  if (revealCaret) {
    cellRevealIntent = commands.serial();
    if (cellPositionFrame) { cancelAnimationFrame(cellPositionFrame); cellPositionFrame = 0; }
  }
  const owner = view, edit = cellEdit, epoch = owner.state.field(regionIndexField).epoch;
  const owned = () => view === owner && cellEdit === edit && owner.state.field(regionIndexField).epoch === epoch;
  let settleTicket = null;
  const queue = () => {
  if (cellPositionFrame) return;
  cellPositionFrame = requestAnimationFrame(() => {
    cellPositionFrame = 0;
    const reveal = cellRevealIntent; cellRevealIntent = null;
    if (owned()) {
      positionCellOverlay();
      if (reveal !== null && commands.serial() === reveal) {
        const selection = getSelection(), text = cellOverlay?.querySelector('.mp-cell-overlay-text');
        if (document.hasFocus() && document.activeElement === text && text.contains(selection?.focusNode)) {
          const range = document.createRange(); range.setStart(selection.focusNode, selection.focusOffset); range.collapse(true);
          const caret = range.getBoundingClientRect(), sc = owner.scrollDOM, zoom = mpZoomOf(sc), bounds = scrollViewportBounds(sc, zoom);
          let top = bounds.top + 4;
          for (const island of [document.querySelector('.mp-toolbar'), document.querySelector('.mp-table-bar')]) {
            const rect = island?.getBoundingClientRect();
            if (rect?.height > 0 && rect.width > 0 && rect.top < bounds.bottom && rect.bottom > bounds.top &&
                rect.top < Math.max(top + 4, caret.bottom) && caret.right >= rect.left && caret.left <= rect.right &&
                getComputedStyle(island).visibility !== 'hidden') top = Math.max(top, rect.bottom + 4);
          }
          const bottom = bounds.bottom - 4;
          const delta = caret.top < top ? caret.top - top : caret.bottom > bottom ? caret.bottom - bottom : 0;
          if (bottom > top && caret.height > 0 && delta) sc.scrollTop += delta / zoom;
          // A pending CM anchor compensation may follow the first reveal.
          // Only a reveal that moved scroll gets two bounded confirmations;
          // a later trusted pointer/key/wheel invalidates the input serial.
          if (settleTicket && settleTicket.remaining > 0 && (delta || settleTicket.remaining < 2)) {
            settleTicket.remaining--;
            cellRevealIntent = reveal;
            requestReveal(settleTicket);
          }
        }
      }
    }
  });
  };
  const requestReveal = ticket => {
    cellMeasureIntent = ticket;
    // CM may compensate its old scroll anchor after measure-request writes.
    // Position and reveal once in the following frame, after that compensation.
    // Sizer measurement is already pending; the fixed key merges fast inputs.
    owner.requestMeasure({ key: cellPositionMeasureKey, read: () => null,
      write: () => {
        if (cellMeasureIntent !== ticket) return;
        cellMeasureIntent = null;
        const text = cellOverlay?.querySelector('.mp-cell-overlay-text');
        if (owned() && cellRevealIntent === ticket.serial && commands.serial() === ticket.serial &&
            document.hasFocus() && document.activeElement === text) queue();
      },
    });
  };
  if (revealCaret) {
    settleTicket = { serial: cellRevealIntent, remaining: 2 };
    requestReveal(settleTicket);
  } else if (!cellMeasureIntent || cellMeasureIntent.serial !== commands.serial()) queue();
}

const tableRowIndexes = new WeakMap();
const tableRowOrdinals = new WeakMap();
const tableGeometryObservers = new WeakMap();
const tableLayoutSignatures = new WeakMap();
function tableRowGeometry(state, tb, block, isHeader, region) {
  if (!region) return null;
  tableRowIndex(tb);
  const ordinal = isHeader ? 'header' : tableRowOrdinals.get(block);
  if (ordinal === undefined) return null;
  const depth = tb.headerBlock.qDepth || 0, lead = block.lead || 0;
  // Mapped rows get new source positions, but keep the immutable payload
  // arrays produced by scanTables. A table rescan supplies fresh arrays.
  let layout = tableLayoutSignatures.get(block.cells);
  if (!layout || layout.widths !== tb.widths || layout.weights !== tb.weights ||
      layout.aligns !== tb.aligns || layout.depth !== depth || layout.lead !== lead) {
    const signature = JSON.stringify([block.cells, tb.widths, tb.weights, tb.aligns, depth, lead]);
    layout = { widths: tb.widths, weights: tb.weights, aligns: tb.aligns, depth, lead, signature };
    tableLayoutSignatures.set(block.cells, layout);
  }
  return { key: [state.field(regionIndexField).epoch, region.id, region.contextVersion, ordinal, tb.rows.length, tb.widths.length].join(':'), signature: layout.signature };
}
function cachedTableGeometry(inputView, geometry) {
  if (!geometry) return null;
  const cached = geometry && tableGeometryObservers.get(inputView)?.recent.get(geometry.key);
  return cached?.signature === geometry.signature && cached.generation === mathGeometryVersion ? cached : null;
}
function primeTableGeometry(inputView, cell) {
  if (!cell || !inputView.contentDOM.contains(cell)) return;
  const owner = tableGeometryObservers.get(inputView);
  if (!owner) return;
  const rowFrom = Number(cell.dataset.mpRow), region = regionAt(inputView.state.field(regionIndexField), rowFrom, 'table');
  const tb = region?.data, isHeader = cell.tagName === 'TH';
  const block = tb && (isHeader ? tb.headerBlock : tableRowIndex(tb).get(rowFrom));
  const identity = block && tableRowGeometry(inputView.state, tb, block, isHeader, region);
  if (!identity || cachedTableGeometry(inputView, identity)) return;
  // A cold click or a paint-only preference change may precede RO delivery.
  // Measure only the visible row being handed off, never in a widget getter.
  const wrap = cell.closest('.mp-table-wrap'), table = cell.closest('.mp-row');
  const rect = wrap?.getBoundingClientRect(), scale = mpZoomOf(cell);
  if (!rect || rect.height <= 0 || rect.width <= 0 || !(scale > 0)) return;
  owner.recent.delete(identity.key);
  owner.recent.set(identity.key, { width: rect.width / scale, height: rect.height / scale,
    viewportHeight: rect.height, fittedWidth: table.clientWidth, signature: identity.signature, generation: mathGeometryVersion });
  owner.trim();
}
function observeTableGeometry(inputView, wrap, rowFrom, lease, isHeader, columns, resizeWidth, geometry, fittedWidth) {
  if (!lease || typeof ResizeObserver === 'undefined') return;
  const table = inputView.state.field(regionIndexField).byId.get(lease.id)?.data;
  if (!table) return;
  const ordinal = isHeader ? 'header' : tableRowOrdinals.get(tableRowIndex(table).get(rowFrom));
  if (ordinal === undefined) return;
  // Source offsets change after edits. Geometry belongs to the logical row,
  // while every DOM node still owns its exact current source ranges and lease.
  const key = geometry?.key || [lease.epoch, lease.id, lease.contextVersion, ordinal, table.rows.length, columns].join(':');
  let owner = tableGeometryObservers.get(inputView);
  if (!owner) {
    owner = { active: true, epoch: lease.epoch, nodes: new Set(), sizes: new WeakMap(), recent: new Map(), deliveries: 0, placements: 0, trimPending: false };
    owner.trim = () => {
      const limit = Math.max(256, owner.nodes.size * 2);
      while (owner.recent.size > limit) owner.recent.delete(owner.recent.keys().next().value);
    };
    owner.observer = new ResizeObserver(entries => {
      if (!owner.active || view !== inputView) return;
      owner.deliveries++;
      const changed = [];
      for (const entry of entries) {
        const item = owner.sizes.get(entry.target);
        if (!item || !item.lease.valid()) continue;
        const box = entry.borderBoxSize?.[0] || entry.borderBoxSize;
        const width = box?.inlineSize ?? entry.contentRect.width;
        const height = box?.blockSize ?? entry.contentRect.height;
        const current = inputView.state.field(regionIndexField).byId.get(item.lease.id);
        const tb = current?.data, block = tb && (item.isHeader ? tb.headerBlock : tableRowIndex(tb).get(item.rowFrom));
        const identity = block && tableRowGeometry(inputView.state, tb, block, item.isHeader, current);
        if (!identity || identity.key !== item.key) continue;
        const previous = owner.recent.get(item.key);
        if (width === item.width && height === item.height &&
            previous?.signature === identity.signature && previous.generation === mathGeometryVersion) continue;
        if (width !== item.width || previous?.generation !== mathGeometryVersion) item.resizeWidth?.();
        item.width = width; item.height = height;
        owner.recent.delete(item.key);
        owner.recent.set(item.key, { width, height, viewportHeight: height * inputView.scaleY, fittedWidth: item.fittedWidth?.() ?? null,
          signature: identity.signature, generation: mathGeometryVersion });
        changed.push(item);
      }
      owner.trim();
      if (!changed.length) return;
      scheduleCellOverlay();
      const target = tableBarTarget();
      if (!target || !changed.some(item => item.rowFrom >= target.table.from && item.rowFrom <= target.table.to)) return;
      // Floating chrome is outside table layout. Reposition before paint only
      // when a current mounted segment changed; no per-key scan or new scroll.
      owner.placements++;
      positionTableBar();
    });
    tableGeometryObservers.set(inputView, owner);
  }
  owner.active = true;
  if (owner.epoch !== lease.epoch) { owner.epoch = lease.epoch; owner.recent.clear(); }
  const previous = cachedTableGeometry(inputView, geometry);
  if (previous) { owner.recent.delete(key); owner.recent.set(key, previous); }
  owner.nodes.add(wrap);
  owner.sizes.set(wrap, { lease, rowFrom, key, isHeader, resizeWidth, fittedWidth, width: previous?.width ?? null, height: previous?.height ?? null });
  owner.observer.observe(wrap);
  lease.cleanup(() => {
    owner.observer.unobserve(wrap);
    owner.nodes.delete(wrap); owner.sizes.delete(wrap);
    const epoch = inputView.state.field(regionIndexField, false)?.epoch;
    if (epoch !== undefined && owner.epoch !== epoch) { owner.epoch = epoch; owner.recent.clear(); }
    if (!owner.nodes.size) {
      owner.active = false; owner.observer.disconnect();
    }
    // Keep dimensions across synchronous DOM replacements. Empty owners retain
    // at most the small base cache; WeakMap ownership does not retain a view.
    if (!owner.trimPending) {
      owner.trimPending = true;
      queueMicrotask(() => { owner.trimPending = false; owner.trim(); });
    }
  });
}
function tableRowIndex(tb) {
  let index = tableRowIndexes.get(tb);
  if (!index) { index = new Map(tb.rows.map((row,ordinal) => { tableRowOrdinals.set(row,ordinal); return [row.from,row]; })); tableRowIndexes.set(tb,index); }
  return index;
}
let tableWidthRefreshFrame = 0;
function scheduleTableWidthRefresh() {
  if (tableWidthRefreshFrame) return;
  tableWidthRefreshFrame = requestAnimationFrame(() => {
    tableWidthRefreshFrame = 0;
    const owner = view && tableGeometryObservers.get(view);
    for (const wrap of owner?.nodes || []) owner.sizes.get(wrap)?.resizeWidth?.();
  });
}
const smallTableWidthMetadata = new WeakMap();
function tableWidthMetadata(tb) {
  if (!tb || tb.cols < 2 || tb.cols > 12 || (tb.rows.length + 1) * tb.cols > 128) return null;
  let metadata = smallTableWidthMetadata.get(tb);
  if (metadata) return metadata;
  const cells = [tb.headerBlock.cells, ...tb.rows.map(row => row.cells)];
  let length = 0;
  for (const row of cells) for (const cell of row) { length += cell.length; if (length > 8192) return null; }
  metadata = { signature: JSON.stringify([cells, tb.aligns, tb.headerBlock.qDepth || 0]), rowCount: cells.length };
  smallTableWidthMetadata.set(tb, metadata);
  return metadata;
}
function refreshTableTypography() {
  mathGeometryVersion++;
  overlayStyledFor = "";
  scheduleCellOverlay();
  scheduleTableWidthRefresh();
}
document.fonts?.addEventListener("loadingdone", refreshTableTypography);
document.addEventListener("mp-typography-changed", refreshTableTypography);
const tableFitQueues = new WeakMap();
function scheduleTableFit(inputView, work) {
  let queue = tableFitQueues.get(inputView);
  if (!queue) { queue = new Set(); tableFitQueues.set(inputView, queue); }
  queue.add(work);
  inputView.requestMeasure({ key: queue,
    read: () => {
      const pending = [...queue]; queue.clear();
      return pending.map(item => ({ item, width: item.valid() ? parseFloat(getComputedStyle(item.table).width) : null }));
    },
    write: measurements => {
      for (const { item, width } of measurements) item.finish(width !== null && item.valid() ? width : null);
    },
  });
  return () => queue.delete(work);
}
// DOM ownership can outlive a widget instance after CM eq-based tile reuse.
// Equality is only a synchronous equivalence check here, not an async lease.
const tableRowDOMOwners = new WeakMap();
const tableRowDOMViews = new WeakMap();
function reusableTableRowParts(dom, inputView, next, previous, owner) {
  if (!(previous instanceof TableRowWidget) || !(owner instanceof TableRowWidget) ||
      !(next instanceof TableRowWidget) || owner !== previous && !owner.eq(previous)) return null;
  const widgets = [owner, previous, next];
  if (widgets.some(w => w.isHeader || w.activeCol >= 0 || !w.geometry ||
      !w.region || !Array.isArray(w.ranges) || !Array.isArray(w.widths))) return null;
  // Source offsets are rebound below. Width-only table changes can reuse an
  // unchanged inactive row, but content, alignment and selection cannot.
  const sameGeometry = (a, b) => a.geometry.key === b.geometry.key &&
    a.cells.length === b.cells.length && a.cells.every((cell, k) => cell === b.cells[k]) &&
    a.alignKey === b.alignKey && a.qDepth === b.qDepth && a.qLead === b.qLead && a.selKey === b.selKey &&
    a.ranges.length === b.ranges.length && a.widths.length === b.widths.length && !!a.srcSel === !!b.srcSel;
  if (!sameGeometry(owner, previous) || !sameGeometry(previous, next) ||
      !sameGeometry(owner, next)) return null;
  const rowSelected = w => w.selKind === "row" && w.rowFrom === w.selRow;
  if (rowSelected(previous) !== rowSelected(next)) return null;
  const index = inputView.state.field(regionIndexField, false);
  const current = index?.byId.get(next.region.id);
  if (!current || current !== next.region ||
      current.contextVersion !== next.region.contextVersion ||
      !dom?.isConnected || !inputView.contentDOM.contains(dom) ||
      dom.tagName !== "DIV" || !dom.classList.contains("mp-table-wrap") ||
      dom.childElementCount !== 1) return null;
  const table = dom.firstElementChild;
  if (!table || table.tagName !== "TABLE" || !table.classList.contains("mp-row") ||
      table !== owner.tableEl || table.childElementCount !== 2 ||
      table.rows.length !== 1 || table.tBodies.length !== 1) return null;
  const colgroup = table.firstElementChild, body = table.tBodies[0], tr = table.rows[0];
  if (colgroup.tagName !== "COLGROUP" || table.lastElementChild !== body ||
      body.childElementCount !== 1 || body.firstElementChild !== tr ||
      tr.tagName !== "TR" || tr.cells.length !== next.widths.length ||
      colgroup.children.length !== next.widths.length ||
      [...colgroup.children].some(col => col.tagName !== "COL") ||
      tr.classList.contains("mp-sel-row") !== rowSelected(previous) ||
      tr.classList.contains("mp-src-sel") !== !!previous.srcSel ||
      dom.classList.contains("mp-sel-table") !== (previous.selKind === "table")) return null;
  for (let k = 0; k < next.widths.length; k++) {
    const cell = tr.cells[k], range = previous.ranges[k], hasSrc = !!range;
    if (widgets.some(w => !!w.ranges[k] !== hasSrc) ||
        cell.tagName !== "TD" || cell.classList.contains("mp-cell-editing") ||
        cell.dataset.mpRow !== String(previous.rowFrom) || cell.dataset.mpCol !== String(k) ||
        cell.classList.contains("mp-sel-col") !==
          (previous.selKind === "col" && k === previous.selCol)) return null;
    if (hasSrc ? cell.hasAttribute("data-mp-phantom") ||
        cell.dataset.mpFrom !== String(range[0]) || cell.dataset.mpTo !== String(range[1])
      : cell.dataset.mpPhantom !== "1" || cell.hasAttribute("data-mp-from") ||
        cell.hasAttribute("data-mp-to")) return null;
  }
  return { wrap: dom, table, colgroup, tr };
}
const requestedTableFonts = new WeakMap();
const tableMathFontNeeds = new WeakMap();
function mathFontsForTable(table) {
  const known = tableMathFontNeeds.get(table);
  if (known) return known;
  const need = new Set();
  let remaining = 8192;
  // Inspect small tables on actual wheel intent. For long tables, the header
  // and first two rows bound the work before the browser takes over scrolling.
  const rowLimit = table.cols * (table.rows.length + 1) <= 128 ? Math.min(20, table.rows.length) : Math.min(2, table.rows.length);
  for (let i = -1; i < rowLimit && remaining > 0; i++) {
    const cells = i < 0 ? table.headerBlock.cells : table.rows[i].cells;
    for (let j = 0; j < Math.min(12, cells.length); j++) {
      const cell = cells[j];
      remaining -= cell.length;
      if (remaining < 0) break;
      if (!cell.includes('$')) continue;
      renderInline(displayCellText(cell), {tableAtom: true, math(tex) {
        need.add('16px KaTeX_Main');
        if (/[a-zA-Z]/.test(tex)) need.add('italic 16px KaTeX_Math');
        if (/\\(?:mathbb|leqslant|geqslant)\b/.test(tex)) need.add('16px KaTeX_AMS');
        if (/\\mathcal\b/.test(tex)) need.add('16px KaTeX_Caligraphic');
        return '';
      }});
    }
  }
  tableMathFontNeeds.set(table, need);
  return need;
}
function prepareTableMathFonts(inputView, table) {
  const fonts = inputView.dom.ownerDocument.fonts;
  if (!fonts || !table) return;
  let requested = requestedTableFonts.get(fonts);
  if (!requested) requestedTableFonts.set(fonts, requested = new Set());
  for (const font of mathFontsForTable(table)) {
    if (requested.has(font)) continue;
    requested.add(font);
    fonts.load(font, 'A').catch(() => requested.delete(font));
  }
}
function prepareSavedTableFonts() {
  if (!view || view.destroyed || view.composing || view.compositionStarted || cellComposing ||
      view.state.doc.length <= 50000 || view.state.readOnly) return;
  const index = view.state.field(regionIndexField);
  const owner = view.dom.ownerDocument;
  if (!owner.fonts?.load || owner.documentElement.dataset.userTheme === 'on' || owner.getElementById('mp-user-theme')) return;
  const {from, to} = view.viewport;
  const [table] = regionsBetween(index, from, Math.min(view.state.doc.length, to + 4096), 'table');
  if (table) prepareTableMathFonts(view, table.data);
}
// Each table row is a separate native table. Share only the empty column
// structure for a small table's identical consecutive initial width vectors.
// All mounted columns, their later CSS changes and all cell contents are private.
const initialColumnsByDocument = new WeakMap();
function freshTableColumns(owner, widths) {
  const bounded = widths.length >= 2 && widths.length <= 12;
  const prior = bounded && initialColumnsByDocument.get(owner);
  if (prior && widths.length === prior.widths.length &&
      widths.every((width, index) => width === prior.widths[index]))
    return prior.model.cloneNode(true);
  const group = owner.createElement("colgroup");
  for (const width of widths) {
    const col = owner.createElement("col");
    col.style.width = width + "%";
    group.appendChild(col);
  }
  if (bounded) {
    // Never keep a reference to mounted DOM. A narrower viewport or a different
    // fitted vector replaces the one bounded snapshot for this document.
    initialColumnsByDocument.set(owner, {widths: widths.slice(), model: group.cloneNode(true)});
  }
  return group;
}

class TableRowWidget extends WidgetType {
  estimateUnseenRow(lineHeight) {
    // Unknown block widgets normally reserve a single text line. A rendered row
    // also has two 8px padding edges and collapsed borders. Reserve these before
    // the first mount; CodeMirror replaces this estimate with the native height.
    if (this.qDepth || this.activeCol >= 0 || !this.geometry || !this.region?.data ||
        document.getElementById("mp-user-theme") || document.documentElement.dataset.userTheme === "on")
      return lineHeight;
    const scale = view?.viewState?.scaleY || Number(document.documentElement.style.getPropertyValue('--mp-zoom')) || 1;
    return lineHeight + 17 * scale;
  }
  prepareScrollFonts(inputView) {
    prepareTableMathFonts(inputView, this.region?.data);
  }
  constructor(cells, widths, isHeader, ranges, rowFrom, activeCol, qDepth = 0, qLead = 0, weights = null, selKey = "", aligns = null, region = null, geometry = null, srcSel = false) {
    super(); this.cells = cells; this.widths = widths; this.isHeader = isHeader;
    this.ranges = ranges; this.rowFrom = rowFrom; this.activeCol = activeCol ?? -1;
    /* 【β1 选择层级】把 "kind:rowFrom:col" 解成三个字段：行/列/整表的高亮由它决定。
       ⚠️ 必须进 eq（"选择变了 ⇒ eq 为 false ⇒ 重建 DOM"）—— A6 的教训是 eq 变真会留陈旧 DOM，
       这里方向相反但要显式写死，别让后来人把它摘掉。 */
    const parts = String(selKey || "").split(":");
    this.selKind = parts[0] || ""; this.selRow = parts.length > 1 ? Number(parts[1]) : NaN; this.selCol = parts.length > 2 ? Number(parts[2]) : NaN;
    this.selKey = String(selKey || "");
    /* 【β2·对齐】alignKey 在构造时算好（不在 eq 里现 join：那会把每键成本搬进 widget 比较）。
       ⚠️ 必须进 eq 的**两个分支**（活动行分支也要）：活动行 eq 变真 ⇒ toDOM 不跑 ⇒ 只有活动行停在旧对齐。 */
    this.aligns = aligns || null;
    this.alignKey = this.aligns ? this.aligns.join("|") : "";
    /* 【引用区表格】qDepth＝引用层级（1–3），qLead＝该行引用前缀的字符数。
       widget 是**整行块级替换**，`.mp-quote` 行类对它不生效 ⇒ 引用竖条与缩进必须在 widget 内部画，
       否则表一渲染，引用块就在这几行上"断了"。 */
    this.qDepth = qDepth || 0; this.qLead = qLead || 0;
    this.region = region; this.geometry = geometry; this.srcSel = !!srcSel;
    /* 【列宽下限·2026-10-08】weights＝各列的**显示宽度**权重（scanTables 算好）。
       `toDOM` 里按表格真实可用宽度现算一次"每列至少 minPercent"，防止窄窗口/窄版心下
       中文列被压成一字一行（用户 3.0.5 装机截图）。 */
    this.weights = weights;
  }
  /** 现算本次渲染用的列宽（%）：先按显示宽度比例，再把低于下限的列抬到下限、从宽列里扣回。 */
  fitWidthsNow(avail = this.tableEl?.clientWidth || 0) {
    if (!this.weights || !this.weights.length) return this.widths;
    const minPx = 64;                        // fallback floor includes both 16px paddings; measured fitting may borrow more
    const minPercent = avail > 0 ? Math.min(30, (minPx / avail) * 100) : 14;
    return fitWidths(this.weights, minPercent);
  }
  get estimatedHeight() {
    // CM's height map uses viewport pixels; ResizeObserver stores CSS pixels.
    // A replacement must keep the known height until its new DOM is measured.
    const cached = view && cachedTableGeometry(view, this.geometry);
    return cached?.viewportHeight > 0 ? cached.viewportHeight : -1;
  }
  eq(other) {
    if (other.region?.id !== this.region?.id || other.region?.contextVersion !== this.region?.contextVersion) return false;
    if (other.rowFrom !== this.rowFrom || other.isHeader !== this.isHeader ||
      (other.widths !== this.widths && other.widths.join(",") !== this.widths.join(","))
      || other.ranges.length !== this.ranges.length || other.activeCol !== this.activeCol
      || other.qDepth !== this.qDepth || other.qLead !== this.qLead) return false;
    if ((other.selKey || "") !== (this.selKey || "")) return false;
    if (!!other.srcSel !== !!this.srcSel) return false;   // 【β1】选择状态变了必须重建（否则高亮陈旧）
    if ((other.alignKey || "") !== (this.alignKey || "")) return false; // 【β2】列对齐变了必须重建（活动行分支同样适用）
    /* weights 参与 eq：列宽下限是按 weights 现算的，权重变了必须重建（否则改一格文字后列宽不跟着走）。 */
    if (other.weights !== this.weights && (other.weights ? other.weights.join(",") : "") !== (this.weights ? this.weights.join(",") : "")) return false;
    if (this.activeCol >= 0) {
      // The active cell is painted by the independent input overlay. All other
      // payloads and every source hit range must still match for DOM reuse.
      return other.cells.length === this.cells.length &&
        other.cells.every((cell,k) => k === this.activeCol || cell === this.cells[k]) &&
        other.ranges.every((range,k) => range[0] === this.ranges[k][0] && range[1] === this.ranges[k][1]);
    }
    return (other.cells === this.cells || (other.cells.length === this.cells.length && other.cells.every((cell, k) => cell === this.cells[k]))) &&
      (other.ranges === this.ranges || other.ranges.every(([from, to], k) => from === this.ranges[k][0] && to === this.ranges[k][1]));
  }
  updateDOM(dom, inputView, previousWidget) {
    const owner = tableRowDOMOwners.get(dom);
    let rebound = false;
    try {
      if (!reusableTableRowParts(dom, inputView, this, previousWidget, owner) ||
          this.eq(previousWidget)) return false;
      // Retire every old lease/RO/fit/width member before capturing fresh state.
      rebound = true;
      rendererLifecycle.release(dom);
      const reused = this.toDOM(inputView, dom);
      if (reused !== dom) throw new Error("Stable table row changed its DOM owner");
      return true;
    } catch {
      // A failed partial rebind must not leave new asynchronous publishers alive.
      if (rebound) {
        rendererLifecycle.release(dom);
        tableRowDOMOwners.delete(dom);
        tableRowDOMViews.delete(dom);
        this.tableEl = null;
      }
      return false;
    }
  }
  toDOM(inputView, reusableWrap = null) {
    const wrap = reusableWrap || document.createElement("div");
    if (!reusableWrap) wrap.className = "mp-table-wrap" + (this.qDepth ? " mp-table-quote" : "");
    const region = this.region && inputView.state.field(regionIndexField).byId.get(this.region.id);
    if (region) { wrap.dataset.mpRegion = region.id; bindContainer(wrap,region.context); }
    const lease = region ? rendererLifecycle.mount(inputView,region,wrap, {
      sameContent: current => {
        const tb = current.data, block = this.isHeader ? tb.headerBlock : tableRowIndex(tb).get(this.rowFrom);
        const next = block && tableRowWidgetFor(inputView.state,tb,block,this.isHeader,current);
        return !!next && this.eq(next);
      },
    }) : null;
    const table = reusableWrap ? wrap.firstElementChild : document.createElement("table");
    if (this.qDepth && !reusableWrap) {
      wrap.dataset.mpQd = String(this.qDepth);
      this.qLead = this.qLead || 0;
      /* 表框左缘＝竖条右缘，表内文字的**第 1 列左缘与引用文字的 text-indent 起点对齐**：
         widget 是整行替换，引用块那几行不再有 `.mp-line.mp-quote` 的边距，必须在这里补回来。
         数值验算（两处 ch 属同一字号 ⇒ 可约掉）：
           引用文字左缘 = wrap左缘 + 3(条) + .8em + qLead_ch
           表首列文字左缘 = wrap左缘 + 3(条) + wrapPad + 1(表格外框) + 16(单元格左内边距) + qLead_ch
          ⇒ wrapPad = .8em - 17px + 1px = .8em - 16px（单元格 padding 16px + 外框 1px）。 */
      wrap.style.paddingLeft = "calc(var(--mp-q-inset, 0px) + var(--mp-q-pad, .8em) + " + (this.qDepth - 1) + "em - 16px)";
    }
    if (!reusableWrap) table.className = "mp-row";
    this.tableEl = table;                    // fitWidthsNow 需要真实可用宽度（挂载后才有）
    const geometry = cachedTableGeometry(inputView, this.geometry);
    const hasFit = geometry?.fittedWidth > 0;
    const fitMetadata = tableWidthMetadata(region?.data);
    const fitGroupKey = fitMetadata ? inputView.state.field(regionIndexField).epoch + ":" + region.id : null;
    const fitActive = () => {
      const active = inputView.state.field(activeCellField, false);
      const tb = inputView.state.field(regionIndexField).byId.get(region?.id)?.data;
      return cellComposing || inputView.composing || !!(active && tb && active.rowFrom >= tb.from && active.rowFrom <= tb.to);
    };
    const initialWidths = (fitMetadata && cachedTableWidths(inputView, fitGroupKey, fitMetadata.signature,
      hasFit ? geometry.fittedWidth : null, mathGeometryVersion, fitActive())) || (hasFit ? this.fitWidthsNow(geometry.fittedWidth) : this.widths);
    const padHintData = fitMetadata && !this.isHeader && this.activeCol < 0 ? region.data : null;
    const padHints = !reusableWrap && padHintData && !fitActive()
      ? tablePadEvidence(inputView, padHintData, initialWidths, hasFit ? geometry.fittedWidth : null, false) : null;
    const colgroup = reusableWrap ? table.firstElementChild : freshTableColumns(table.ownerDocument, initialWidths);
    const cols = [...colgroup.children];
    if (!reusableWrap) {
      table.appendChild(colgroup);
    } else {
      // Use the same cached/frozen shared policy as a freshly mounted row.
      // Later measured fitting remains the sole publisher of fitted widths.
      initialWidths.forEach((w, k) => { const width = w + "%"; if (cols[k].style.width !== width) cols[k].style.width = width; });
    }
    let widthPlanMember = null;
    let fitPending = false, cancelFit = null, fittedWidth = hasFit ? geometry.fittedWidth : null, fittedGeneration = mathGeometryVersion;
    const fitWork = { table, valid: () => wrap.isConnected && (!lease || lease.valid()),
      finish: avail => {
        fitPending = false; cancelFit = null;
        if (avail === null) return;
        if (avail === fittedWidth && fittedGeneration === mathGeometryVersion && !widthPlanMember) return;
        fittedWidth = avail; fittedGeneration = mathGeometryVersion;
        const cached = cachedTableGeometry(inputView, this.geometry);
        if (cached) cached.fittedWidth = avail;
        const fitted = this.fitWidthsNow(avail);
        if (!widthPlanMember?.fit(avail, mathGeometryVersion, fitted))
          for (let k = 0; k < cols.length; k++) if (fitted[k]) cols[k].style.width = fitted[k] + "%";
      },
    };
    const scheduleFit = () => {
      if (!this.weights || this.weights.length !== this.widths.length || fitPending) return;
      // Read all mounted row widths before writing any columns. Per-row RAF
      // read/write pairs forced a full layout for each row entering the viewport.
      fitPending = true; cancelFit = scheduleTableFit(inputView, fitWork);
    };
    if (!hasFit || fitMetadata) scheduleFit();
    lease?.cleanup(() => { cancelFit?.(); cancelFit = null; fitPending = false; });
    // A zoom/narrower editor changes the available CSS width without replacing
    // the widget. Refresh its existing column-fit policy on that real change;
    // height-only inputs never schedule fitting. CM's read/write phases merge work.
    observeTableGeometry(inputView, wrap, this.rowFrom, lease, this.isHeader, this.widths.length, scheduleFit, this.geometry, () => fittedWidth);
    const tr = reusableWrap ? table.rows[0] : table.insertRow();
    /* 【β1 选择层级】整表 ⇒ wrap 描边；行 ⇒ 本行 <tr>；列 ⇒ **每一行**的第 col 格（缺格的行不画）。 */
    if (!reusableWrap && this.selKind === "table") wrap.classList.add("mp-sel-table");
    if (!reusableWrap && this.selKind === "row" && this.rowFrom === this.selRow) tr.className = "mp-sel-row";
    tr.classList.toggle("mp-src-sel", !!this.srcSel);
    for (let k = 0; k < this.widths.length; k++) {
      const cell = reusableWrap ? tr.cells[k] : this.isHeader ? document.createElement("th") : document.createElement("td");
      const hasSrc = !!this.ranges[k];
      const [a, b] = this.ranges[k] || [0, 0];
      if (!reusableWrap || cell.dataset.mpRow !== String(this.rowFrom)) cell.dataset.mpRow = String(this.rowFrom);
      if (!reusableWrap || cell.dataset.mpCol !== String(k)) cell.dataset.mpCol = String(k);
      /* 【点击映射】源码里**没有**这一格（参差行：渲染按表头列数出格）时，不许打 from/to——
         改前打的是 0/0，下游会当成真区间用，于是点到幻影格会"字段变了、覆盖层没动"。 */
      if (!reusableWrap) {
        if (hasSrc) { cell.dataset.mpFrom = String(a); cell.dataset.mpTo = String(b); }
        else cell.dataset.mpPhantom = "1";
      } else if (hasSrc) {
        if (cell.dataset.mpFrom !== String(a)) cell.dataset.mpFrom = String(a);
        if (cell.dataset.mpTo !== String(b)) cell.dataset.mpTo = String(b);
        if (cell.hasAttribute("data-mp-phantom")) cell.removeAttribute("data-mp-phantom");
      } else {
        if (cell.hasAttribute("data-mp-from")) cell.removeAttribute("data-mp-from");
        if (cell.hasAttribute("data-mp-to")) cell.removeAttribute("data-mp-to");
        if (cell.dataset.mpPhantom !== "1") cell.dataset.mpPhantom = "1";
      }
      /* 【β2·对齐渲染】行内 style 覆盖 CSS 里的 `text-align: left`（左/未标注都写 left，与 CSS 默认一致）。 */
      if (!reusableWrap) cell.style.textAlign = (this.aligns && this.aligns[k]) || "left";
      if (!reusableWrap && k === this.activeCol) {
        cell.className = "mp-cell-editing";
        /* 【权威切片】活动格隐藏 sizer 必须与覆盖层/源区间同口径：用该格自己的绝对 [a,b]
           从文档切片（含填充空白），而不是表格解析后已 trim 的 this.cells[k]。 */
        let cellSource = this.cells[k] || '';
        if (hasSrc && inputView.state.doc.length >= b) cellSource = inputView.state.doc.sliceString(a, b);
        const layout = document.createElement('div'); layout.className = 'mp-cell-layout'; layout.setAttribute('aria-hidden', 'true');
        layout.inert = true;
        /* 【只解码一次】mapped 文本是 source 与 rendered 的唯一口径。
           带转义的管道 / <br> 若在这里和 renderedCellLayout 里各解一次，会被重复解码。 */
        const decoded = mappedCellSource(cellSource);
        const mappedCell = mappedEditableCell(cellSource, decoded).text;
        const rendered = document.createElement('div'); rendered.className = 'mp-cell-rendered-size';
        const layout0 = renderedCellLayout(inputView, this.rowFrom, k, decoded.text);
        rendered.innerHTML = layout0.html;
        renderedWritten.set(rendered, layout0.html);
        const source = document.createElement('div'); source.className = 'mp-cell-source-size';
        const pad = alignedCellPadding(mappedCell);
        if (!mappedCell.includes('$')) source.textContent = mappedCell.slice(pad.left.length, mappedCell.length - pad.right.length);
        layout.append(rendered, source); cell.appendChild(layout);
      } else if (!reusableWrap) {
        /* 静态层渲染的是格文本（表格解析后已去 Markdown 填充空白）；data-mp-cell-from/to
           因此是**格文本坐标**。激活覆盖层用的是 doc.sliceString(from,to)（含填充空白），
           两者的换算在激活侧一次完成（见 tablePointerPosition），
           这里不掺任何偏移，避免两处各算一次。 */
        const text = displayCellText(this.cells[k] || "");
        const html = cellHTML(text);
        // Plain output can be mounted directly. Preserve the HTML parser's
        // handling of entities, tags, null characters and CR line endings.
        if (/[<&\u0000\r]/.test(html)) cell.innerHTML = html;
        else cell.textContent = html;
        if (text.includes('$') && cell.querySelector(".mp-cm6-math")) cell.classList.add("mp-cell-has-math");
        if (padHints?.[k] === 1 && cell.classList.contains("mp-cell-has-math"))
          cell.style.setProperty("--mp-cell-pad-x", "3px");
      }
      if (!reusableWrap && this.selKind === "col" && k === this.selCol) cell.classList.add("mp-sel-col");
      if (!reusableWrap) tr.appendChild(cell);
    }
    if (!reusableWrap) wrap.appendChild(table);
    if (fitMetadata && lease) {
      tableRowIndex(region.data);
      widthPlanMember = registerTableWidths(inputView, {
        key: fitGroupKey, signature: fitMetadata.signature, rowCount: fitMetadata.rowCount,
        ordinal: this.isHeader ? 0 : tableRowOrdinals.get(tableRowIndex(region.data).get(this.rowFrom)) + 1,
        table, valid: () => wrap.isConnected && lease.valid(), active: fitActive,
        generation: () => mathGeometryVersion,
        source: () => tableWidthMetadata(inputView.state.field(regionIndexField).byId.get(region.id)?.data)?.signature,
        apply: vector => {
          for (let k = 0; k < cols.length; k++) {
            const width = vector[k] + "%";
            if (cols[k].style.width !== width) cols[k].style.width = width;
          }
          /* 【内边距随列宽收窄】宽度刚定下来，此刻才知道这一列真实有多宽：常规列保持 16px
             的气口，窄列退到 8px / 4px，把省下的横向空间让给格内公式（否则窄列里公式的
             右括号/等号会被 overflow:hidden 裁掉）。只改 padding，不改列宽百分比分配 ⇒
             全表列线不动；同一张表的静态层与活动覆盖层读同一个变量 ⇒ 两层一致。 */
          applyCellPadX(inputView, table, padHintData && !fitActive() ? padHintData : null, vector, () => fittedWidth);
        },
      });
      lease.cleanup(() => widthPlanMember.dispose());
    }
    if (this.activeCol >= 0) {
      const positionRaf = requestAnimationFrame(() => { if (wrap.isConnected && (!lease || lease.valid())) positionCellOverlay(); });
      lease?.cleanup(() => cancelAnimationFrame(positionRaf));
    }
    tableRowDOMOwners.set(wrap, this);
    tableRowDOMViews.set(wrap, inputView);
    return wrap;
  }
  ignoreEvent() { return false; }
  destroy(dom) {
    const owner = tableRowDOMOwners.get(dom);
    // CM may install an eq widget without calling toDOM. Reused.DOM tiles do
    // not destroy the previous widget, so this is a synchronous equivalence gate.
    if (owner && (owner === this || owner.eq(this))) {
      rendererLifecycle.release(dom);
      tableRowDOMOwners.delete(dom);
      tableRowDOMViews.delete(dom);
    }
    this.tableEl = null;
  }
}
// Place after TableRowWidget: the map belongs to this view and can survive
// virtual DOM reuse. Re-read actual source coordinates at pointerdown and up.
const tableReorderPlugin = ViewPlugin.define(v => {
  const region = () => v.state.field(regionIndexField, false);
  const writable = () => !v.state.readOnly && !cellComposing && !v.composing &&
    !(cellEdit && cellHasLocalDraft()) && document.documentElement.dataset.mpReading !== "1";
  function resolve(cell) {
    const wrap = cell.closest(".mp-table-wrap");
    if (!wrap || tableRowDOMViews.get(wrap) !== v || !v.contentDOM.contains(cell)) return null;
    const widget = tableRowDOMOwners.get(wrap);
    const live = region()?.byId.get(widget?.region?.id);
    if (!live || tableContaining(v.state,widget.rowFrom) !== live.data) return null;
    const line = v.state.doc.lineAt(widget.rowFrom), table = live.data;
    const col = Number(cell.dataset.mpCol), range = widget.ranges[col];
    if (line.from !== widget.rowFrom || !Number.isInteger(col) || col < 0 || col >= table.cols ||
        !range || Number(cell.dataset.mpRow) !== line.from ||
        range[0] !== Number(cell.dataset.mpFrom) || range[1] !== Number(cell.dataset.mpTo)) return null;
    return { table, row:line.number-v.state.doc.lineAt(table.from).number, col };
  }
  function valid(t) {
    return v.dom.isConnected && writable() && v.state.doc===t.doc && region()?.epoch===t.epoch &&
      v.state.selection.eq(t.selection) && tableContaining(v.state,t.table.from)===t.table;
  }
  function commit(t,start,axis,to) {
    if (!valid(t)) return false;
    const doc = t.doc, tb = t.table, head = doc.lineAt(tb.from).number;
    const lines = Array.from({length:tb.rows.length+2}, (_,i)=>doc.line(head+i));
    const before = lines.map(l=>l.text);
    const from = axis==="row" ? start.row : start.col;
    const output = planTableMove(before,axis,from,to,{ranges:cellRangesOf, prefix:s=>tableLead(s).q});
    if (!output) return false;
    const changes = [];
    for (let i=0;i<lines.length;i++) {
      if (output[i]!==before[i]) changes.push({from:lines[i].from,to:lines[i].to,insert:output[i]});
    }
    if (!changes.length) return false;
    const changeSet = v.state.changes(changes), next = changeSet.apply(doc);
    const newRow = axis==="row" ? to : start.row, newCol = axis==="col" ? to : start.col;
    const oldCell = cellRangesOf(lines[start.row])[start.col];
    const destination = cellRangesOf(next.line(head+newRow))[newCol];
    if (!oldCell || !destination ||
        doc.sliceString(...oldCell)!==next.sliceString(...destination)) return false;
    // The hovered/dragged cell need not own the existing selection. Preserve
    // outside/multi-range selections through CM's ordinary change mapping.
    const sel=t.selection.main, level=v.state.field(tableSelectionField,false);
    const active=v.state.field(activeCellField,false);
    let owner=level || active;
    if (!owner && t.selection.ranges.length===1 && sel.from>=tb.from && sel.to<=tb.to) {
      const line=doc.lineAt(sel.head), cells=cellRangesOf(line);
      const col=cells.findIndex(([a,b])=>sel.from>=a && sel.to<=b);
      if (col>=0) owner={rowFrom:line.from,col};
    }
    const selectionSpec={};
    let expectedOwner=null;
    if (owner && owner.rowFrom>=tb.from && owner.rowFrom<=tb.to && t.selection.ranges.length===1) {
      const at=(i)=>i===from?to:from<to&&i>from&&i<=to?i-1:to<from&&i>=to&&i<from?i+1:i;
      const i=doc.lineAt(owner.rowFrom).number-head, j=owner.col;
      const newLine=next.line(head+(axis==="row"?at(i):i)), k=axis==="col"?at(j):j;
      const a=cellRangesOf(lines[i])[j], b=cellRangesOf(newLine)[k];
      if (!a || !b || doc.sliceString(...a)!==next.sliceString(...b)) return false;
      const kind=level?.kind || "cell";
      let anchor=b[0], end=b[1];
      if (kind==="row") {anchor=newLine.from;end=newLine.to;}
      else if (kind==="table") {anchor=tb.from;end=next.line(head+lines.length-1).to;}
      else if (sel.from>=a[0] && sel.to<=a[1]) {anchor=b[0]+sel.anchor-a[0];end=b[0]+sel.head-a[0];}
      else if (active && !level) end=anchor;
      if ((kind==="row" || kind==="table" || kind==="col") && sel.anchor>sel.head && anchor<end) [anchor,end]=[end,anchor];
      selectionSpec.selection=EditorSelection.range(anchor,end);
      expectedOwner={kind,rowFrom:newLine.from,col:k};
      selectionSpec.effects=[setActiveCell.of(null),setMovedTableSel.of(expectedOwner)];
    }
    const tr = v.state.update({changes:changeSet,...selectionSpec,userEvent:"move.table",
      annotations:isolateHistory.of("full")});
    // Regular CM transaction filters remain authoritative, including image
    // protection and read-only mode. Never dispatch the unfiltered ChangeSet.
    if (!tr.docChanged || !tr.newDoc.eq(next)) return false;
    const after = tableContaining(tr.state,tb.from);
    if (!after || after.from!==tb.from || after.to!==next.line(head+lines.length-1).to ||
        after.cols!==tb.cols || after.rows.length!==tb.rows.length) return false;
    const permute=(items,i,j)=>{const result=items.slice();result.splice(j,0,result.splice(i,1)[0]);return result;};
    if (axis==="col" && !permute(tb.aligns,from,to).every((a,i)=>after.aligns[i]===a)) return false;
    const oldRendered=[tb.headerBlock,...tb.rows], newRendered=[after.headerBlock,...after.rows];
    const rowOrder=axis==="row" ? permute(oldRendered,from-1,to-1) : oldRendered;
    for (let i=0;i<rowOrder.length;i++) {
      const cells=Array.from({length:tb.cols},(_,k)=>rowOrder[i].cells[k]??"");
      const expected=axis==="col" ? permute(cells,from,to) : cells;
      if (expected.some((value,k)=>value!==(newRendered[i].cells[k]??""))) return false;
    }
    if (expectedOwner) {
      const actual=tr.state.field(tableSelectionField,false);
      if (!actual || actual.rowFrom!==expectedOwner.rowFrom || actual.col!==expectedOwner.col ||
          actual.kind!==expectedOwner.kind || sourceTableBlockRange(tr.state)!==null) return false;
    }
    v.dispatch(tr);
    if (expectedOwner) v.focus();
    return true;
  }
  const controller=attachTableGrips(v,{
    resolve,
    overlayCell(target, hovered) {
      if (!cellEdit || !cellOverlay || !cellOverlay.firstElementChild?.contains(target) ||
          !ownsCellOverlay(v, cellOverlay)) return null;
      const {rowFrom, col} = cellEdit;
      if (hovered?.isConnected && Number(hovered.dataset.mpRow) === rowFrom &&
          Number(hovered.dataset.mpCol) === col) return hovered;
      return activeCellDOM();
    },
    begin(start) {
      if (!writable() || !v.dom.isConnected || region()?.epoch == null) return null;
      return {doc:v.state.doc,epoch:region().epoch,table:start.table,selection:v.state.selection};
    },
    valid,commit,
  });
  return controller;
});

const tablePointerMappings = new WeakMap();
// During one drag, a short, plain LTR label can resolve repeated pointer
// positions from its actual shaped glyph boxes. Wrapped or formatted cells,
// unloaded fonts and points outside the measured line use native hit testing.
function plainCellDragOffset(cell, x, y, cache) {
  const node = cell.firstChild;
  if (!node || node.nodeType !== 3 || node.nextSibling || !node.length || node.length > 32 ||
      !/^[A-Za-z0-9\u3400-\u9fff]+$/.test(node.data)) return null;
  const box = cell.getBoundingClientRect(), doc = cell.ownerDocument;
  let run = cache.get(cell);
  if (!run || run.node !== node || run.width !== box.width || run.height !== box.height ||
      run.generation !== mathGeometryVersion) {
    if (doc.fonts.status !== 'loaded') return null;
    run = {node,width:box.width,height:box.height,generation:mathGeometryVersion,mid:[]};
    cache.set(cell,run);
    const range = doc.createRange();
    for (let i=0; i<node.length; i++) {
      range.setStart(node,i); range.setEnd(node,i+1);
      const r = range.getBoundingClientRect(), mid = (r.left+r.right)/2-box.left;
      if (!r.width || (i && (Math.abs(r.top-box.top-run.top)>.1 || mid <= run.mid[i-1]))) {
        run.mid.length=0; break;
      }
      run.top = r.top-box.top; run.bottom = r.bottom-box.top;
      run.mid.push(mid);
    }
  }
  if (!run.mid.length || y < box.top+run.top || y > box.top+run.bottom) return null;
  const i = run.mid.findIndex(mid => x-box.left < mid);
  return i < 0 ? node.length : i;
}
function tablePointerPosition(owner, event, target = owner.dom.ownerDocument.elementFromPoint(event.clientX, event.clientY), detail = null) {
  const {clientX: x, clientY: y} = event;
  const cell = target?.closest('.mp-row [data-mp-from]');
  if (!cell || !owner.contentDOM.contains(cell)) return null;
  const from = Number(cell.dataset.mpFrom), to = Number(cell.dataset.mpTo);
  let cells = tablePointerMappings.get(owner.state.doc);
  if (!cells) tablePointerMappings.set(owner.state.doc, cells = new WeakMap());
  let entry = cells.get(cell);
  if (!entry || entry.from !== from || entry.to !== to) {
    const mapped = mappedCellSource(owner.state.sliceDoc(from, to));
    entry = {from, to, mapped, lead: mapped.text.length - mapped.text.trimStart().length};
    cells.set(cell, entry);
  }
  const {mapped, lead} = entry;
  const formula = target.closest('.mp-cm6-math');
  if (detail) detail.interior = !!formula;
  let offset = formula ? renderedCellPointerTarget(cell, x, y) : null;
  if (!formula && detail?.plainCells) {
    offset = plainCellDragOffset(cell,x,y,detail.plainCells);
    if (offset != null) detail.interior = offset > 0 && offset < cell.firstChild.length;
  }
  if (offset == null) {
    const hit = cell.ownerDocument.caretRangeFromPoint(x, y);
    const node = hit?.startContainer;
    const br = node?.nodeType === 1 && (node.closest('br[data-mp-break-from]') ||
      node.childNodes[hit.startOffset]?.closest?.('br[data-mp-break-from]'));
    if (br && cell.contains(br)) {
      offset = Number(br.dataset.mpBreakFrom);
    } else if (node?.nodeType === 3 && cell.contains(node)) {
      const run = node.parentElement.closest('[data-mp-text-from]');
      offset = (run ? Number(run.dataset.mpTextFrom) : 0) + hit.startOffset;
      if (detail) detail.interior = !!formula || (hit.startOffset > 0 && hit.startOffset < node.length);
    } else {
      const rect = cell.getBoundingClientRect();
      offset = x < rect.left + rect.width / 2 ? 0 : mapped.text.trim().length;
    }
  }
  return from + cellSourceOffset(mapped, lead + offset);
}

// Once the pointer leaves its starting cell, selection belongs to CM. Keep
// the rendered table stable until release so later mouse events hit the same rows.
function continueTableSelection(owner, event, anchor, head) {
  const doc = owner.state.doc;
  /* Cell→table handoff starts mid-gesture: the selection anchor is the overlay
     we are about to hide. Focusing contentDOM now lets the browser fold that
     dead anchor to the content start, which CM (focused) then syncs into the
     state as offset 0. Never focus while the pointer is down. */
  const priorFocus = owner.dom.ownerDocument.activeElement;
  const deferFocus = event.type !== 'mousedown' ||
    !!priorFocus?.closest?.('.mp-cell-overlay, .mp-cell-overlay-text');
  deactivateCellOverlay();
  const token = ++tableFreezeToken;
  const select = pos => EditorSelection.single(anchor, pos);
  owner.dispatch({effects:[setActiveCell.of(null), setTableSel.of(null), setTablePointerFreeze.of({token, range:null, cellDrag:true})],
    selection: select(head), userEvent:'select.pointer'});
  if (!deferFocus) owner.focus();
  const controller = new AbortController();
  const target = owner.dom.ownerDocument, opts = {capture:true, signal:controller.signal};
  const scroller = owner.scrollDOM;
  let x = event.clientX, y = event.clientY, frame = 0, lastSelection = owner.state.selection;
  let pendingHead = null, settleFrame = 0, publishedAt = performance.now();
  const tint = owner.plugin(cellDragTint);
  const pointerDetail = {interior:false,plainCells:new WeakMap()};
  function publish(pos = pendingHead) {
    cancelAnimationFrame(settleFrame);
    settleFrame = 0;
    pendingHead = null;
    tint?.preview(null);
    if (pos == null || pos === owner.state.selection.main.head) return;
    owner.dispatch({selection:select(pos), userEvent:'select.pointer'});
    lastSelection = owner.state.selection;
    publishedAt = performance.now();
  }
  // A rendered cell has no native source-selection ink. Paint its exact range
  // every frame, without repeatedly collapsing the browser selection inside a
  // block widget. Publish on rest, periodically in motion, and before commands.
  function previewEndpoint(pos) {
    if (performance.now() - publishedAt >= 120 || owner.state.selection.main.empty) {
      publish(pos);
      return;
    }
    if (pendingHead == null && pos === owner.state.selection.main.head) return;
    if (pendingHead !== pos) {
      pendingHead = pos;
      tint?.preview({from:Math.min(anchor,pos), to:Math.max(anchor,pos)});
    }
    // Moving across whitespace can keep the same logical endpoint for several
    // frames. Wait for the pointer itself to rest before synchronizing it.
    cancelAnimationFrame(settleFrame);
    settleFrame = requestAnimationFrame(() => {
      settleFrame = requestAnimationFrame(() => { if (isCurrent()) publish(); else finish(); });
    });
  }
  // Hiding the overlay may return focus to this editor during the handoff.
  function focusIsOurs() {
    const focused = target.activeElement;
    return target.hasFocus() && (focused === owner.contentDOM ||
      (!owner.hasFocus && (!focused || focused === target.body || focused === priorFocus)));
  }
  function finish() {
    if (controller.signal.aborted) return;
    controller.abort();
    cancelAnimationFrame(frame);
    cancelAnimationFrame(settleFrame);
    tint?.preview(null);
    if (owner.state.field(tablePointerFreezeField, false)?.token === token)
      owner.dispatch({effects:setTablePointerFreeze.of(null)});
  }
  function isCurrent() {
    return !controller.signal.aborted && owner.state.doc === doc && !owner.composing &&
      (deferFocus ? focusIsOurs() : owner.hasFocus) &&
      owner.state.selection.eq(lastSelection) && owner.state.field(tablePointerFreezeField, false)?.token === token;
  }
  function updateEndpoint(initialHead = null, immediate = false, eventTarget = null) {
    if (!isCurrent()) { finish(); return; }
    const rect = scroller.getBoundingClientRect();
    if (!rect.height) { finish(); return; }
    const top = Math.max(rect.top, 0), bottom = Math.min(rect.bottom, target.documentElement.clientHeight);
    const point = {clientX: x, clientY: Math.min(bottom - 1, Math.max(top + 1, y))};
    if (initialHead == null) {
      const hit = point.clientY === y && eventTarget?.closest?.('.mp-row [data-mp-from]')
        ? eventTarget : target.elementFromPoint(x, point.clientY);
      const cellHead = tablePointerPosition(owner, point, hit, pointerDetail);
      // A text-run boundary and adjacent padding share one source endpoint.
      // Their transient updates can share a paint without measuring glyph boxes.
      if (cellHead != null && !immediate && !pointerDetail.interior) previewEndpoint(cellHead);
      else publish(cellHead ?? renderedMathPointerPosition(owner, point, hit) ??
        owner.posAtCoords({x, y:point.clientY}, false));
    }
    const band = Math.min(24, (bottom - top) / 5);
    const edge = y < top + band ? y - top - band : Math.max(0, y - bottom + band);
    if (edge && !frame && (edge < 0 ? scroller.scrollTop > 0 : scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 1))
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (!isCurrent()) { finish(); return; }
        scroller.scrollTop += Math.sign(edge) * Math.min(48, Math.ceil(Math.abs(edge) * .7));
        updateEndpoint();
      });
  }
  function move(e) {
    if (!(e.buttons & 1)) { finish(); return; }
    if (x === e.clientX && y === e.clientY) return;
    x = e.clientX; y = e.clientY;
    updateEndpoint(null, false, e.target);
    e.preventDefault();
  }
  scroller.addEventListener('scroll', () => { if (!frame && !controller.signal.aborted) updateEndpoint(); }, opts);
  updateEndpoint(head);

  /* Only a trusted, unmodified left release may hand the caret over, and only
     after the freeze is gone and the final endpoint is rendered. Every other
     ending releases the freeze and leaves focus where the user put it. */
  function release(e) {
    if (!e.isTrusted || e.button !== 0 || e.ctrlKey || e.altKey || e.metaKey || !isCurrent()) { finish(); return; }
    x = e.clientX; y = e.clientY;
    updateEndpoint(null, true);
    if (controller.signal.aborted) return;
    if (!deferFocus) { finish(); return; }
    e.preventDefault();
    const reveal = owner.dom.isConnected && focusIsOurs() &&
      owner.state.selection.eq(lastSelection) && owner.state.field(tablePointerFreezeField, false)?.token === token;
    finish();
    if (reveal) owner.focus();
  }
  target.addEventListener('mousemove', move, opts);
  target.defaultView.addEventListener('mouseup', release, opts);
  const beforeCommand = () => { if (isCurrent()) publish(); };
  for (const name of ['copy','cut','contextmenu']) target.addEventListener(name, beforeCommand, opts);
  target.addEventListener('keydown', () => { beforeCommand(); finish(); }, opts);
  for (const name of ['pointercancel','mousedown','compositionstart'])
    target.addEventListener(name, finish, opts);
  target.defaultView.addEventListener('blur', finish, {signal:controller.signal});
  event.preventDefault();
}
// The first rendered-cell down replaces its target with a body editor. Keep that
// one real mouse gesture on its new owner until release or cancellation.
let cellPointerSelection = null;
function stopCellPointerSelection() { cellPointerSelection?.(); }
function beginCellPointerSelection(event, inputView) {
  stopCellPointerSelection();
  if (!event.isTrusted || event.button !== 0 || event.buttons !== 1 || event.detail !== 1 ||
      event.ctrlKey || event.altKey || event.metaKey ||
      view !== inputView || inputView.state.readOnly || cellComposing || inputView.composing) return;
  const owner = cellEdit, edit = cellOverlay?.querySelector('.mp-cell-overlay-text');
  const initial = edit && cellDOMSelection(edit), doc = inputView.state.doc;
  const epoch = inputView.state.field(regionIndexField, false)?.epoch;
  if (!owner || !edit || !initial || (!event.shiftKey && initial.anchor !== initial.head) || epoch == null) return;
  const from = owner.from, to = owner.to, rowFrom = owner.rowFrom, col = owner.col;
  const mapped = mappedEditableCell(doc.sliceString(from, to));
  const text = mapped.text, anchor = initial.anchor;
  const anchorPart = cellProjectionOpen(text, anchor, false);
  if (cellEditPlainText(edit) !== text) return;
  let lastX = event.clientX, lastY = event.clientY, lastHead = initial.head, lastSelection = inputView.state.selection;
  const current = () => {
    const state = inputView.state, active = state.field(activeCellField, false);
    return view === inputView && cellEdit === owner && state.doc === doc && state.selection.eq(lastSelection) && !state.readOnly &&
      !cellComposing && !inputView.composing && state.field(regionIndexField, false)?.epoch === epoch &&
      owner.epoch === epoch && owner.from === from && owner.to === to && owner.rowFrom === rowFrom && owner.col === col &&
      active?.rowFrom === rowFrom && active.col === col && inputView.dom.isConnected && edit.isConnected &&
      cellOverlay?.style.display !== 'none' && document.hasFocus() && document.activeElement === edit &&
      state.selection.ranges.length === 1 && state.selection.main.from >= from && state.selection.main.to <= to;
  };
  if (!current()) return;
  // Gesture-begin serial: only a fully verified trusted left mouseup may reveal.
  const pointerSerial = commands.serial();
  const remove = [];
  const stop = () => {
    if (cellPointerSelection === stop) cellPointerSelection = null;
    while (remove.length) remove.pop()();
  };
  const listen = (target, type, fn) => {
    target.addEventListener(type, fn, true);
    remove.push(() => target.removeEventListener(type, fn, true));
  };
  const move = e => {
    if (!e.isTrusted || !(e.buttons & 1) || e.ctrlKey || e.altKey || e.metaKey || !current()) { stop(); return; }
    if (e.clientX === lastX && e.clientY === lastY) return;
    lastX = e.clientX; lastY = e.clientY;
    const rect = edit.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) { stop(); return; }
    const under = document.elementFromPoint(e.clientX, e.clientY);
    if (!edit.contains(under) && (under?.closest('.mp-row [data-mp-from]') !== activeCellDOM()) &&
        (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom)) {
      const target = tablePointerPosition(inputView, e, under) ?? renderedMathPointerPosition(inputView, e, under) ??
        inputView.posAtCoords({x:e.clientX,y:e.clientY}, false);
      if (target != null) {
        stop();
        continueTableSelection(inputView, e, from + cellSourceOffset(mapped, anchor), target);
      }
      return;
    }
    const x = Math.max(rect.left + .5, Math.min(e.clientX, rect.right - .5));
    const y = Math.max(rect.top + .5, Math.min(e.clientY, rect.bottom - .5));
    const head = cellPointerTextPosition(edit, x, y);
    if (head == null || head === lastHead) return;
    const active = cellProjectionOpen(text, head, false);
    const previous = owner.surface?.open;
    let open = Math.max(active, anchorPart);
    if (anchorPart >= 0 && active >= 0 && anchorPart !== active)
      open = Array.isArray(previous) && previous[0] === anchorPart && previous[1] === active ? previous : [anchorPart, active];
    if (previous !== open) seedCellEditSurface(edit, text, open);
    setCellDOMSelection(edit, anchor, head);
    syncCellSelection(edit, mapped);
    lastSelection = inputView.state.selection;
    e.preventDefault();
    lastHead = head;
  };
  /* Only the trusted left mouseup may finish and reveal: re-verify the captured
   * serial, collapsed DOM and CM selections, no composition, not read-only; every
   * other end (drag, cancel, blur, key, wheel, new pointer) only stops. */
  const finish = e => {
    const trustedLeftUp = e.isTrusted && e.type === 'mouseup' && e.button === 0;
    const dom = trustedLeftUp ? cellDOMSelection(edit) : null;
    const cm = trustedLeftUp ? inputView.state.selection : null;
    const verified = trustedLeftUp && current() && commands.serial() === pointerSerial &&
      !!dom && dom.anchor === dom.head &&
      !!cm && cm.ranges.length === 1 && cm.main.anchor === cm.main.head &&
      !cellComposing && !inputView.composing && !inputView.state.readOnly;
    stop();
    if (verified) scheduleCellOverlay(true);
  };
  cellPointerSelection = stop;
  listen(document, 'mousemove', move);
  for (const type of ['mousedown', 'keydown', 'wheel', 'pointercancel', 'touchcancel', 'dragstart', 'dragend', 'contextmenu']) listen(document, type, stop);
  listen(document, 'mouseup', finish);
  listen(edit, 'input', stop);
  listen(edit, 'blur', stop);
  listen(edit, 'compositionstart', stop);
  listen(window, 'blur', stop);
}
/* ══ 活动格混排投影：文字＝源码、未打开公式＝KaTeX 原子、打开的那一条＝源码 ═══════════
 * 【根因】旧实现把整格文本一把写进 contenteditable（div.textContent = 格文本），于是混排格
 * （`前文 $a_1$ 中间 $b^2$ 尾文`）里每条公式都只能以 `$…$` 字面出现 —— 用户可见现象就是
 * "点这一格的文字，整格公式全露出"。
 * 【为什么不能直接塞 KaTeX DOM】`textContent`（镜像 diff / sizer / 陈旧判定都读它）会把渲染
 * 出来的字形一起算进源码坐标 ⇒ 打字时源码被 KaTeX 字形污染（把一个格写成 `x+1` 之类）。
 * 【本方案】未打开的公式在编辑面里是**一个** `span.mp-cell-atom`（contenteditable=false），
 * 它自己的 Markdown 存在 `data-mp-cell-src`，KaTeX DOM 只住在这个 span 里面：
 *   · 读文本走 cellEditPlainText：文字按字符、atom 按它自己的 Markdown 长度 ⇒
 *     **纯文本坐标与旧实现的 textContent 逐字节相同**，选区/镜像/撤销/IME 全部沿用原管道；
 *   · 打开的那一条换成纯文本源码（可编辑），其余保持排版 ⇒ 只在真正编辑公式时才露源码；
 *   · 纯文本格（无 `$`、无 atom）零开销：仍是一句 `textContent`，不建任何节点。 */
const CELL_ATOM_SELECTOR = '.' + CELL_ATOM_CLASS;

function isCellAtomNode(node) {
  return !!node && node.nodeType === 1 && !!node.classList && node.classList.contains(CELL_ATOM_CLASS);
}
/** 这条已排版公式**自己**的 Markdown（`$…$` / `$$…$$`）；KaTeX 子树里的字形永不读。 */
function cellAtomSource(node) {
  const raw = node && node.getAttribute ? node.getAttribute('data-mp-cell-src') : null;
  return raw == null ? (node && node.textContent) || '' : raw;
}
/** 一个节点在编辑面"纯文本坐标"里占的长度：文字＝字符数、atom＝它的 Markdown 长度。 */
function cellPlainLength(node) {
  if (!node) return 0;
  if (node.nodeType === 3) return node.nodeValue.length;
  if (node.nodeType === 1) {
    if (isCellAtomNode(node)) return cellAtomSource(node).length;
    /* 【渲染态公式也算它自己的 Markdown】静态格里公式是 span.mp-cm6-math（不是活动格的
       atom），若继续递归就会数到 KaTeX 渲染出来的字形（$x_1$ 数成 "x1" = 2 字符，
       而不是源码 5 字符）⇒ 后面每条公式的起点都偏。这里按它自己的源码长度计。 */
    if (node.classList && node.classList.contains('mp-cm6-math')) return cellRenderedMathSource(node).length;
    let n = 0;
    for (let child = node.firstChild; child; child = child.nextSibling) n += cellPlainLength(child);
    return n;
  }
  return 0;
}
/** 渲染态公式（span.mp-cm6-math）自己的 Markdown。源码挂在 data-mp-cell-src 上
 *  （与 activity atom 同一属性名，由 cellHTML 写入）；取不到时按 tex 还原成 `$…$`。 */
function cellRenderedMathSource(node) {
  const raw = node && node.getAttribute ? node.getAttribute('data-mp-cell-src') : null;
  if (raw != null) return raw;
  const tex = renderedHolderTex(node) || '';
  return '$' + tex + '$';
}
/** 从编辑面起点到 node 起点之间的纯文本长度（同级前兄弟 + 各层祖先的前兄弟）。 */
function cellPlainStart(edit, node) {
  let n = cellEdit?.padding?.left.length || 0;
  for (let at = node; at && at !== edit; at = at.parentNode) {
    for (let prev = at.previousSibling; prev; prev = prev.previousSibling) n += cellPlainLength(prev);
  }
  return n;
}
/** 编辑面 → 纯文本。**纯文本格快路径**：没有 atom 时就是一句 textContent（零建节点）。
 *  【每键成本】三档，越靠前越便宜（纯文本格永远命中第一档）：
 *   ① 账本明确 hasAtoms === false（播种时写定）⇒ 一句 textContent，零遍历、零查询、零 Range；
 *   ② 账本明确 hasAtoms === true ⇒ 直接走 atom 遍历，不再多查一次 DOM；
 *   ③ 账本未知（外部夹具 / 旧对象）⇒ 先做**一次** atom 探测，没有 atom 就按纯文本读并记账。
 *  ③ 只发生在"没有播种账本"的场合，普通格第二次起就落到 ①。 */
function cellEditPlainText(edit, owner = cellEdit) {
  const body = cellVisibleText(edit, owner);
  return owner?.padding ? owner.padding.left + body + owner.padding.right : body;
}

// Pipe alignment is source formatting. Its bytes stay outside the edited text
// and the layout sizer, even when a whole cell is blank.
function alignedCellPadding(text, previous = null) {
  if (previous && previous.left.length + previous.right.length <= text.length &&
      text.startsWith(previous.left) && text.endsWith(previous.right)) return previous;
  const left = /^[ \t]*/.exec(text)[0];
  if (left.length === text.length) return {left: text.slice(0, 1), right: text.slice(1)};
  let end = text.length;
  while (end > left.length && (text[end - 1] === ' ' || text[end - 1] === '\t')) end--;
  return {left, right: text.slice(end)};
}

function cellVisibleText(edit, owner = cellEdit) {
  if (!edit) return '';
  /* 没有 querySelector 的宿主（非 Element 的编辑面替身、极简夹具）不可能挂着 atom：
     直接按纯文本读，绝不因为"探测手段缺失"就返回空串（那会静默清空镜像 diff）。 */
  if (!edit.querySelector) return edit.textContent || '';
  if (owner && owner.hasAtoms === false) return edit.textContent || '';
  if (!(owner && owner.hasAtoms === true)) {
    if (!edit.querySelector(CELL_ATOM_SELECTOR)) {
      if (owner) owner.hasAtoms = false;   // 记账：后续每键直接命中 ①
      return edit.textContent || '';
    }
  }
  let out = '';
  const walk = node => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 3) out += child.nodeValue;
      else if (isCellAtomNode(child)) out += cellAtomSource(child);
      else if (child.nodeType === 1) walk(child);
    }
  };
  walk(edit);
  return out;
}
/** DOM 位置（node, offset）→ 纯文本坐标。落进公式内部时按"是否已过起点"归到公式两端
 *  （atom 不可编辑，光标只能停在它两侧；点公式内部由 cellAtomPointer 单独换算精确 tex 位）。 */
function cellPlainOffsetAt(edit, node, at) {
  if (!edit || !node || (node !== edit && !edit.contains(node))) return null;
  const atomOf = n => {
    const el = n && n.nodeType === 1 ? n : n && n.parentElement;
    return el && el.closest ? el.closest(CELL_ATOM_SELECTOR) : null;
  };
  const atom = atomOf(node);
  if (atom && edit.contains(atom)) {
    const base = cellPlainStart(edit, atom), len = cellAtomSource(atom).length;
    return at > 0 ? base + len : base;
  }
  if (node.nodeType === 3) {
    return cellPlainStart(edit, node) + Math.max(0, Math.min(node.nodeValue.length, at));
  }
  let n = cellPlainStart(edit, node), index = 0;
  for (let child = node.firstChild; child && index < at; child = child.nextSibling, index++) n += cellPlainLength(child);
  return n;
}
/** 纯文本坐标 → DOM 位置。落在公式源码中间时贴左/贴右（preferAfter），绝不停在 KaTeX 子树里。 */
function cellPlainBoundary(edit, plain, preferAfter = true) {
  let rest = Math.max(0, Math.round(Number(plain) || 0) - (cellEdit?.padding?.left.length || 0));
  let fallback = [edit, 0];
  const walk = parent => {
    const kids = parent.childNodes;
    for (let i = 0; i < kids.length; i++) {
      const child = kids[i];
      if (child.nodeType === 1 && isCellAtomNode(child)) {
        const len = cellAtomSource(child).length;
        if (rest <= 0) return [parent, i];
        if (rest < len) return preferAfter ? [parent, i + 1] : [parent, i];
        rest -= len; fallback = [parent, i + 1]; continue;
      }
      if (child.nodeType === 3) {
        if (rest <= child.nodeValue.length) return [child, rest];
        rest -= child.nodeValue.length; fallback = [child, child.nodeValue.length]; continue;
      }
      if (child.nodeType === 1) {
        const len = cellPlainLength(child);
        if (rest < len) { const hit = walk(child); if (hit) return hit; }
        rest -= len; fallback = [parent, i + 1]; continue;
      }
    }
    return null;
  };
  return walk(edit) || fallback;
}
/** DOM selection boundaries in **plain-text** coordinates (atoms contribute their own source). */
function cellDOMSelection(edit) {
  const sel = getSelection();
  if (!sel || !edit.contains(sel.anchorNode) || !edit.contains(sel.focusNode)) return null;
  const anchor = cellPlainOffsetAt(edit, sel.anchorNode, sel.anchorOffset);
  const head = cellPlainOffsetAt(edit, sel.focusNode, sel.focusOffset);
  if (anchor == null || head == null) return null;
  return { anchor, head };
}
function setCellDOMSelection(edit, anchor, head) {
  if (anchor === head || !Number.isFinite(head - anchor)) {
    const a = cellPlainBoundary(edit, anchor, true);
    getSelection()?.setBaseAndExtent(a[0], a[1], a[0], a[1]);
    return;
  }
  const a = cellPlainBoundary(edit, anchor, false), h = cellPlainBoundary(edit, head, true);
  getSelection()?.setBaseAndExtent(a[0], a[1], h[0], h[1]);
}

/* ── 投影播种与刷新 ─────────────────────────────────────────── */
function cellRenderableMath(tex, display) { return renderMathHTML(tex, display) != null; }
/** 一条已排版公式的 DOM 原子：外面是可识别的 leaf，里面是与正文同一个 KaTeX 渲染。
 *  原子的 `data-mp-cell-src` 是它自己的 Markdown；KaTeX 子树里的字形**永不**参与源码坐标。 */
/* 【节点缓存只存**与位置无关**的东西】`tex` 与"距本公式开头的局部字形偏移"在节点的整个
 *  生命周期里都不变；**绝不能**缓存 `part.from` 这类绝对格内偏移 —— 在前文插字后公式源码
 *  不变 ⇒ sameCellSurface 保留原节点（这是设计要求：普通输入不重建节点），此时旧的
 *  absolute from 已经过期。真实点击时用"该实节点在当前格源序列中的起点"（cellPlainStart，
 *  按 DOM 兄弟的源码长度累加，含 rendered atom，不读 KaTeX textContent）+ 局部偏移即可。
 *  这样两个完全相同的公式天然各自正确，也不需要搜索公式字符串。 */
const cellAtomParts = new WeakMap();
function cellAtomNode(source, part) {
  const span = document.createElement('span');
  span.className = CELL_ATOM_CLASS + (part.display ? ' mp-cell-atom-display' : '');
  /* 【是否成为滚动容器：按**真实渲染宽度**决定，不在创建时猜】
     默认 overflow:visible ⇒ 普通公式进编辑态不会生成滚动容器，因此不会出现
     "内容明明在盒内，却有一条 7.8px 高的白滚条"（实测 $P_t$：盒 24px、clientWidth 16、
     scrollWidth 18，仅 2px 整像素假溢出就吃掉 7.8px 行高）。
     真正的"超宽不可断"判定交给 syncCellAtomOverflow()：它只量**当前活动格**的 atom，
     用内容自然宽 vs 可用宽比较（一次批量读写），挂载时与宽度变化时各跑一次。
     早先按源码特征猜（\left、\begin、长度 >40）会漏掉"12 个 W"这种短源码但很宽的式子，
     也会给 "$a$ 的短伸缩括号"留下假滚条 —— 所以这里不再猜。 */
  span.setAttribute('contenteditable', 'false');
  span.setAttribute('data-mp-cell-src', source);
  span.setAttribute('aria-label', source);
  renderMathDOM(span, part.tex, part.display);
  /* 只记 tex/display —— 位置信息一律在点击时现算。 */
  cellAtomParts.set(span, { tex: part.tex, display: !!part.display, width: part.width, lead: part.lead });
  return span;
}
/* 活动格 atom 超宽判定：只有"内容真比格宽还宽、且不可断"的公式才加 .mp-cell-atom-wide。
 * 度量全部由调用方（positionCellOverlay）一次算好传入；本函数不做样式读、不查缩放。
 * 调用方已用权威投影 cellEdit.hasAtoms 挡掉"没有 atom 的格" ⇒ 这里只在真有 atom 时跑。 */
function syncCellAtomOverflow(edit, m) {
  if (!edit || !m) return;
  const zoom = m.sx > 0 ? m.sx : 1;
  if (!(m.avail > 0)) return;

  /* 依赖签名全命中 ⇒ 不建 Range（纯位置移动走这里）。 */
  const prev = cellAtomMetrics.get(edit);
  if (prev && prev.zoom === zoom && prev.avail === m.avail &&
      prev.contentSig === m.contentSig && prev.fontSig === m.fontSig) return;

  const atoms = edit.querySelectorAll('.' + CELL_ATOM_CLASS);
  if (!atoms.length) { cellAtomMetrics.delete(edit); return; }

  /* 一次批量读：Range 的自然宽是视口 px，按 zoom 换成 CSS px 再与 avail 比。 */
  for (const atom of atoms) {
    const range = document.createRange();
    range.selectNodeContents(atom);
    let natural = 0;
    for (const r of range.getClientRects()) if (r.width > natural) natural = r.width;
    if (!(natural > 0)) continue;
    const need = (natural / zoom) > m.avail + 0.5;
    if (atom.classList.contains('mp-cell-atom-wide') !== need) {
      atom.classList.toggle('mp-cell-atom-wide', need);
    }
  }
  cellAtomMetrics.set(edit, { zoom, avail: m.avail, contentSig: m.contentSig, fontSig: m.fontSig });
}

/* 测量依赖只有四项：编辑面内容、字体/字号（mathGeometryVersion + computed font）、缩放比、有效内容宽。
 * 位置（滚动/光标/换行落点）不在依赖内 ⇒ 纯移动命中缓存。 */
const cellAtomMetrics = new WeakMap();
let cellAtomContentSig = 0;

/** 内容重投影 / 编辑写入 / 换活动格 / 换文档：推进内容签名。 */
function invalidateCellAtomMetrics() { cellAtomContentSig++; }
function seedCellEditSurface(edit, text, openIndex) {
  /* 重铺期间关掉"DOM 选区 → 源码选区"的回灌：换节点后 DOM 选区会短暂落在临时位置，
     放任它回灌就会写错 CM 选区、还会与 selectionchange 互相触发。 */
  const wasProjecting = cellProjecting;
  cellProjecting = true;
  try {
    return seedCellEditSurfaceInner(edit, text, openIndex);
  } finally {
    cellProjecting = wasProjecting;
  }
}
function seedCellEditSurfaceInner(edit, text, openIndex) {
  /* 计划与 parts 用**同一个** renderable 判定：否则"能不能排版"两处会各说一套，
     原子与 tex 错位（把不可渲染的公式喂给 KaTeX、或该排版的没排）。 */
  const parts = cellPartsOf(text);
  const atoms = atomizedParts(parts, openIndex);
  const frag = document.createDocumentFragment();
  const start = cellEdit?.padding?.left.length || 0;
  const end = text.length - (cellEdit?.padding?.right.length || 0);
  let hasAtoms = false;
  for (const part of atoms) {
    if (part.atom) {
      hasAtoms = true;
      frag.appendChild(cellAtomNode(text.slice(part.from, part.to), part));
    } else {
      const from = Math.max(part.from, start), to = Math.min(part.to, end);
      if (to > from) frag.appendChild(document.createTextNode(text.slice(from, to)));
    }
  }
  edit.textContent = '';
  edit.appendChild(frag);
  if (cellEdit) {
    cellEdit.hasAtoms = hasAtoms;
    cellEdit.surface = { open: openIndex, parts: atoms };
    updateCellSizer(edit);
  }
  /* 编辑面内容换了 ⇒ atom 自然宽必须重量（依赖范围：内容版本）。 */
  invalidateCellAtomMetrics();
  return parts;
}
/* 【最近一次解析复用】同一个活动格、同一份文本，在一次输入事件里会被问两次
 *  （cellProjectionOpen 一次、随后的 atom 列表一次；rAF 里又可能再来一次）。
 *  扫描器本身是纯函数，结果只取决于 text ⇒ 只要"文本字符串相同"就直接复用，
 *  存 **1 条**就够（无全表缓存、无跨格共享）。文本一变立刻失效，天然正确。 */
let cellPartsCache = { text: null, parts: null };
function cellPartsOf(text) {
  const source = String(text ?? '');
  if (cellPartsCache.text === source && cellPartsCache.parts) return cellPartsCache.parts;
  const parts = cellMathParts(source, cellRenderableMath);
  cellPartsCache = { text: source, parts };
  return parts;
}
/** 光标该打开哪一条：指针点进公式内部/键盘走进公式边界才打开，点公式右侧的文字不打开
 *  （"点文字一律露出所有公式"的修复点，见 cell-math-projection.openMathIndex）。 */
function cellProjectionOpen(text, head, pointer) {
  if (head == null || !text.includes('$')) return -1;
  return openMathIndex(cellPartsOf(text), head, { includeStart: !pointer });
}
/** 当前 DOM 里每个已排版公式携带的 Markdown（按文档序）。这就是"该不该重铺"的对账依据：
 *  与偏移无关 ⇒ 在公式前面插普通字不会误判成"原子变了"（否则每键重建全部 KaTeX）。 */
function cellLiveAtoms(edit) {
  if (!edit || !edit.querySelectorAll) return [];
  const out = [];
  for (const node of edit.querySelectorAll(CELL_ATOM_SELECTOR)) out.push(cellAtomSource(node));
  return out;
}
/** 投影是否已经是最新：打开的是同一条，且**原子源码值逐条一致**。 */
function sameCellSurface(owner, edit, open, atoms) {
  const surface = owner?.surface;
  if (!surface || surface.open !== open) return false;
  return surfaceMatches(open, cellLiveAtoms(edit), open, atoms);
}
/** 选区落定后的投影校正（rAF 合并 + 状态守卫）。
 *  selectionchange 在一次点击/一次方向键里可能连发多次，且我们重铺时也会触发它 ⇒
 *  这里合并成一帧、并在"折叠位置没变"时直接返回，不做任何 DOM 写。 */
let cellProjectionFrame = 0, cellProjectionLastHead = -1;
function scheduleCellProjectionRefresh(edit) {
  if (cellProjectionFrame) return;
  cellProjectionFrame = requestAnimationFrame(() => {
    cellProjectionFrame = 0;
    if (!view || !cellEdit || cellProjecting) return;
    const target = cellOverlay?.querySelector('.mp-cell-overlay-text');
    if (!target || target !== edit || !target.isConnected) return;
    if (cellComposing || view.composing || document.activeElement !== target || !document.hasFocus()) return;
    const dom = cellDOMSelection(target);
    if (!dom) return;
    /* 折叠光标：位置没变就不动（这是自激的主要入口）。有选区时按 head 走同一条。 */
    if (dom.head === cellProjectionLastHead && dom.anchor === dom.head) return;
    cellProjectionLastHead = dom.head;
    refreshCellProjection(target);
  });
}
function resetCellProjectionState() {
  if (cellProjectionFrame) { cancelAnimationFrame(cellProjectionFrame); cellProjectionFrame = 0; }
  cellProjectionLastHead = -1;
  cellProjecting = false;
}
/** 光标/文本变化后校正投影：只有"该打开的是另一条"或"原子集合变了"才重铺 DOM。
 *  · 组字中、有选区（拖选）时一律不动 DOM（保住原生 IME 与拖选）；
 *  · 普通键入不重铺（原子集合不变）⇒ 每键零 KaTeX、零节点重建；
 *  · 重铺期间用 `cellProjecting` 挡住 syncCellSelection / selectionchange 的回灌，避免自激循环。 */
let cellProjecting = false;
function refreshCellProjection(edit, { pointer = false, force = false } = {}) {
  const owner = cellEdit;
  if (!owner || !view || !edit || edit !== cellOverlay?.querySelector('.mp-cell-overlay-text')) return false;
  if (cellProjecting || cellComposing || view.composing || view.state.readOnly) return false;
  /* 【纯文本格快路径】没有 `$` 也没挂过 atom ⇒ 这条格永远不需要投影：一次 textContent 即返回，
     连选区（cellDOMSelection 的 Range 往返）都不做。 */
  const text = cellEditPlainText(edit);
  if (!text.includes('$') && !owner.hasAtoms) return false;
  const dom = cellDOMSelection(edit);
  if (!dom || dom.anchor !== dom.head) return false;
  const open = cellProjectionOpen(text, dom.head, pointer);
  const atoms = text.includes('$')
    ? atomizedParts(cellPartsOf(text), open).filter(a => a.atom).map(a => text.slice(a.from, a.to))
    : [];
  if (!force && sameCellSurface(owner, edit, open, atoms)) { owner.hasAtoms = atoms.length > 0; return false; }
  seedCellEditSurface(edit, text, open);
  setCellDOMSelection(edit, dom.anchor, dom.head);
  // The row's source sizer just changed height. Align the overlay before paint.
  positionCellOverlay();
  return true;
}
/* ── 点击已排版公式：字形 → 精确源码位 ───────────────────────── */
/** 点中的那个公式原子（含越出原子盒 1px 的 KaTeX 溢出字形，与正文 elementsFromPoint 兜底同法）。 */
function cellAtomHit(div, x, y) {
  const stack = document.elementsFromPoint ? document.elementsFromPoint(x, y) : [];
  for (const el of stack) {
    if (!el || !el.closest) continue;
    const atom = el.closest(CELL_ATOM_SELECTOR);
    if (atom && div.contains(atom)) return atom;
  }
  return null;
}
/** 视口坐标 → 格纯文本坐标（点公式内部 = 精确 tex 位；点两侧文字 = 该字符边界）。
 *  口径与正文点渲染公式完全一致：mathGlyphOffset 的五级判定 + tex→源码映射。
 *  【位置一律现算】atom 节点上只缓存 tex（与位置无关）；它在当前格源序列里的起点由
 *  `cellPlainStart` 按 DOM 兄弟的源码长度累加得出（含 rendered atom，不读 KaTeX
 *  textContent）。于是"前文插/删字后公式源码不变 ⇒ 节点被复用"也不会算错，
 *  两个完全相同的公式也各自落到自己那一段。 */
function cellPointerTextPosition(div, x, y) {
  const atom = cellAtomHit(div, x, y);
  if (atom) {
    const cached = cellAtomParts.get(atom);
    if (cached) {
      const glyphs = mathGlyphOffset(atom, { clientX: x, clientY: y,
        target: document.elementFromPoint ? document.elementFromPoint(x, y) : null }, cached.tex);
      /* 节点起点（现算）+ 该节点内局部字形偏移 = 格内纯文本坐标。
         局部偏移由 texOffsetToCell 在同一进程里给出（它按 atom 自身边界钳制）。 */
      const local = texOffsetToCell({ from: 0, to: cellAtomSource(atom).length, tex: cached.tex,
        width: cached.width, lead: cached.lead }, glyphs == null ? 0 : glyphs);
      return cellPlainStart(div, atom) + local;
    }
  }
  const hit = document.caretRangeFromPoint(x, y);
  if (!hit || !div.contains(hit.startContainer)) return null;
  return cellPlainOffsetAt(div, hit.startContainer, hit.startOffset);
}
// The overlay owns the mouse gesture from its first source position.
function cellAtomPointer(event) {
  if (!event.isTrusted || event.button !== 0 || event.detail !== 1 || event.ctrlKey ||
      event.metaKey || event.altKey || !cellEdit || cellComposing || view.composing || view.state.readOnly) return;
  const edit = event.currentTarget;
  const pos = cellPointerTextPosition(edit, event.clientX, event.clientY);
  if (pos == null) return;
  const anchor = event.shiftKey ? cellDOMSelection(edit)?.anchor ?? pos : pos;
  event.preventDefault();
  edit.focus({preventScroll:true});
  const text = cellEditPlainText(edit), headPart = cellProjectionOpen(text, pos, true);
  const anchorPart = cellProjectionOpen(text, anchor, false);
  const open = anchorPart >= 0 && headPart >= 0 && anchorPart !== headPart ? [anchorPart, headPart] : Math.max(anchorPart, headPart);
  if (cellEdit.surface?.open !== open) seedCellEditSurface(edit, text, open);
  setCellDOMSelection(edit, anchor, pos);
  syncCellSelection(edit);
  beginCellPointerSelection(event, view);
  noteCellMathInput();
}
/** 选区里碰到 atom 时，复制/剪切一律给**原始 Markdown**（与正文复制口径一致）：
 *  浏览器默认会把 KaTeX 子树复制成字形文本（`$a_1$` → `a1`），那是转写不是源码。 */
/* 【共享序列化】选区 → 原始 Markdown。copy 与 cut 走**同一条**规则，绝不各写一份。
 *  必须自己按纯文本坐标走，不能用 `range.cloneContents()`：DOM 会把"只覆盖 atom 一半"的选区
 *  克隆成**整个 atom 元素**，`textContent` 于是给出 KaTeX 字形（`$a_1$` → `a1`）；
 *  而只取 `toString()` 又会把被部分覆盖的公式整条丢掉。所以按 [from,to) 与每段的交集拼接：
 *    · 文字段：取交集子串（与原字符逐字节一致）；
 *    · atom：**交集非空就整条**给出它的源码（公式是原子，半条公式没有意义）。
 *  返回值同时告诉调用方"选区覆盖到的纯文本区间"，cut 用它决定删什么。 */
function cellPlainSelection(div, range) {
  const anchor = cellPlainOffsetAt(div, range.startContainer, range.startOffset);
  const head = cellPlainOffsetAt(div, range.endContainer, range.endOffset);
  if (anchor == null || head == null) return null;
  const from = Math.min(anchor, head), to = Math.max(anchor, head);
  if (!(to > from)) return null;
  /* 规则只有一份：纯模块的 planSlice。这里只负责"把 DOM 读成当前计划"，不重写拼接规则
     （copy / cut / 单测共用同一条口径）。当前计划 = 当前界面：打开的是 surface.open，
     其余公式都是 atom。 */
  const text = cellEditPlainText(div);
  const plan = cellSurfacePlan(text, cellEdit?.surface?.open ?? -1, cellRenderableMath);
  if (text.slice(from, to).includes('\n') && cellEdit && view) {
    let first = from, last = to;
    for (const part of plan) {
      const end = part.from + part.src.length;
      if (part.kind === 'atom' && part.from < to && end > from) {
        first = Math.min(first, part.from);
        last = Math.max(last, end);
      }
    }
    const raw = view.state.sliceDoc(cellEdit.from, cellEdit.to), mapped = mappedEditableCell(raw);
    return {text: mappedCellSource(raw.slice(cellSourceOffset(mapped, first), cellSourceOffset(mapped, last))).text, from, to};
  }
  return { text: planSlice(plan, from, to), from, to };
}
function cellSelectionTouchesAtom(div, range) {
  for (const atom of div.querySelectorAll(CELL_ATOM_SELECTOR)) {
    if (range.intersectsNode(atom)) return true;
  }
  return false;
}
/** 把源码写进剪贴板（text/plain + 带来源标记的 text/html）。**返回是否真的写成功**：
 *  宿主两种格式都拒绝时返回 false ⇒ 调用方据此**不删**任何东西（剪贴失败不能毁文档）。 */
function cellPlainWriteClipboard(clipboardData, text) {
  if (!clipboardData) return false;
  let wrote = false;
  try { clipboardData.setData('text/plain', text); wrote = true; } catch { /* 宿主禁止 */ }
  try {
    const html = '<div data-markpilot-source="markdown">' +
      text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</div>';
    clipboardData.setData('text/html', html); wrote = true;
  } catch { /* 宿主禁止 */ }
  return wrote;
}
/** 【混排格·复制/剪切原始 Markdown】atom 里是 KaTeX DOM，浏览器默认只会给出渲染字形
 *  （`$a_1$` → `a1`）。copy 与 **cut** 共用这里：同一套序列化、同一套门禁、同一条删除路径。
 *
 *  门禁与优先级（每条都对应一个真实后果）：
 *    · 选区必须在活动格内且**跨到 atom**；纯文字选区照旧交给浏览器（原有行为不变）。
 *    · 事件**不可取消**（cancelable=false）⇒ 完全不接管：那时 preventDefault 无效，
 *      浏览器默认行为照样发生，我们再动手只会造成二次删除。交给浏览器原生路径，
 *      它触发的 input 事件仍会被既有镜像管道接住。
 *    · **只读 / IME 组字中只限制剪切，不限制复制**：复制是读操作，只要有活跃投影就必须
 *      能给出源码；而"删掉内容"属编辑，只读态与组字中途绝不能发生。
 *    · 剪切必须**先写剪贴板、写成功才删**：写失败（宿主拒绝/无 clipboardData）时
 *      仍然 preventDefault —— 命中 atom 的剪切语义已由我们接管，不拦的话浏览器会
 *      自己删掉选区，结果就是"内容没了、剪贴板也没有"。
 *    · 删除用与复制**同一个 slice 区间**（不重新按 DOM 推断，避免两套口径）。
 *    · 删除后把光标放到被剪起点，并标成 delete 类历史 ⇒ 剪切是**独立的一次可撤销**操作
 *      （不会被并进前一段键入里）。 */
function cellOverlayCopyAtoms(event) {
  const div = event.currentTarget;
  if (!div || !cellEdit || !div.contains(event.target)) return;
  /* 不可取消：不接管（见上）。放在最前面，避免任何"以为拦住了其实没拦住"的路径。 */
  if (event.cancelable === false) return;
  const sel = typeof getSelection === 'function' ? getSelection() : null;
  if (!sel || sel.isCollapsed || !sel.rangeCount || !div.contains(sel.anchorNode)) return;
  const range = sel.getRangeAt(0);
  if (!cellSelectionTouchesAtom(div, range) && !range.toString().includes('\n')) return;
  const slice = cellPlainSelection(div, range);
  if (!slice) return;
  const cutting = event.type === 'cut';
  const cuttingAllowed = !!view && !view.state.readOnly && !cellComposing && !view.composing;
  /* 先写剪贴板：复制与剪切都要给源码。返回值决定剪切能不能删。 */
  const wrote = cellPlainWriteClipboard(event.clipboardData, slice.text);
  if (!cutting) { if (wrote) event.preventDefault(); return; }
  if (!cuttingAllowed || !wrote) {
    /* 只读 / 组字中 / 写剪贴板失败：**一律不删**。已经接管了这段选区的剪切语义，
       就必须把默认删除也拦下来，否则文档被改而剪贴板为空。 */
    event.preventDefault();
    return;
  }
  event.preventDefault();
  deleteCellPlainRange(div, slice.from, slice.to);
  /* 光标落在被剪起点（与浏览器剪切同一直觉）。注意 setCellDOMSelection 没有返回值，
     所以这里不做分支判断；后续镜像 diff 只看纯文本，光标位置由 syncCellSelection 带上。 */
  setCellDOMSelection(div, slice.from, slice.from);
  div.__mpCellInputType = 'deleteByCut';    // 归到 delete 类：独立撤销组，不并进前一段键入
  syncCellEdit(div);
  refreshCellProjection(div, { force: true });
}
/* ── 组字交接：把"未上屏的组字"按**原格**安全收尾，再允许切换格/切文档 ─────────────
 *  背景（实测 qa/ime-new2.json、ime-old2.json）：A 格组词未上屏时点真实 B 格 TD
 *  ⇒ 共享覆盖层立刻显示 B，而 Chromium **不会**把 compositionend 送给 A（编辑面被复用/失焦）
 *  ⇒ cellComposing 永远 true、桥的 isComposing 一直 true；A、B 都收不到那段中文，
 *  随后连 ASCII 两格也都不进。
 *
 *  为什么自己收尾而不是等 compositionend：实测那个事件不会来。规范给的出口是**提交当前候选**
 *  —— 让原编辑面失焦，Chromium 会把在途组字提交成 input 再派发 compositionend。
 *  这里按这个次序做，每一步都受会话身份与"只收尾一次"保护。 */
/** 仍在进行中的组字会话（未收尾、未取消、且仍在组字中）。 */
function liveCellComposition() {
  const session = cellCompositionSession;
  if (!session || session.done || session.cancelled) return null;
  if (!cellComposing) return null;
  return session;
}
/** 收尾这一次组字：提交 → 镜像进源码 → 清账。
 *  · `done` 先置位 ⇒ 重复调用（stale compositionend / 交接与事件双双抵达）只提交一次；
 *  · 只写回**会话自己那一格**（用会话记下的 from/to 校验源码没被别人改过）；
 *  · `cancelled` 时清账但**不提交**，绝不把取消的空候选写进文档。 */
function settleCellComposition() {
  const session = cellCompositionSession;
  if (!session || session.done) { cellComposing = false; return false; }
  session.done = true;
  const cancelled = session.cancelled === true;
  cellCompositionSession = null;
  cellComposing = false;
  window.__dshBridge?.composition?.(false);
  if (cancelled) return false;                    // 取消：不提交、不镜像
  const edit = session.edit, owner = cellEdit;
  /* 【stale 守卫】只有"还是同一格、源码区间没变"才把编辑面镜像回源码。
     否则说明文档已被别的路径改过（换格/换文档/外部 sync）⇒ 宁可丢弃这一笔，
     也不能写到错误位置。 */
  if (!edit || !edit.isConnected || !owner || !view || view.state.readOnly) return false;
  if (owner.rowFrom !== session.rowFrom || owner.col !== session.col ||
      owner.from !== session.from || owner.to !== session.to) return false;
  session.commit?.(edit);
  return true;
}
/** 组字被取消（Chromium 在无候选时派发 data === '' 的 compositionend）时调用：清账不提交。 */
function cancelCellComposition() {
  if (!cellCompositionSession || cellCompositionSession.done) return false;
  cellCompositionSession.cancelled = true;
  return settleCellComposition();
}
/** 【交接门禁】在改活动格/改焦点/换文档之前调用。
 *  有在途组字时：先在**原格**上触发真实提交（blur 让 Chromium 上屏），再收尾一次。
 *  返回 true 表示"确实收尾了一笔"（调用方据此知道状态已被改动）。 */
function handoffCellComposition() {
  const session = liveCellComposition();
  if (!session) return false;
  const edit = session.edit;
  /* 顺序要紧：blur 会把在途候选提交成 input（可能同时派发 compositionend）；
     无论事件到没到，随后都由 settleCellComposition 收尾一次（重复调用无副作用）。 */
  try { if (edit && edit.isConnected && typeof edit.blur === 'function') edit.blur(); } catch { /* 宿主禁止 */ }
  settleCellComposition();
  return true;
}
/** 从投影里删掉 [from, to) 这段纯文本：文字按字符删，atom **整条**删（与 Typora 的
 *  内联公式当整体删除同语义；半条公式留在源码里没有意义）。 */
function deleteCellPlainRange(edit, from, to) {
  if (!(to > from)) return;
  let pos = cellEdit?.padding?.left.length || 0;
  const remove = [];
  const walk = parent => {
    for (let child = parent.firstChild; child;) {
      const next = child.nextSibling;
      if (child.nodeType === 3) {
        const len = child.nodeValue.length;
        const a = Math.max(from, pos) - pos, b = Math.min(to, pos + len) - pos;
        if (b > a) remove.push({ text: child, from: a, to: b });
        pos += len;
      } else if (isCellAtomNode(child)) {
        const len = cellAtomSource(child).length;
        /* 【与复制同一条规则】交集非空就整条删：planSlice 对部分覆盖的 atom 也是整条给出，
           两边若不一致，就会出现"复制到 2 条、只删掉 1 条"这类剪贴板与原文对不上的情况。 */
        if (pos < to && pos + len > from) remove.push({ node: child });
        pos += len;
      } else if (child.nodeType === 1) walk(child);
      child = next;
    }
  };
  walk(edit);
  for (const item of remove) {
    if (item.node) { if (item.node.parentNode) item.node.parentNode.removeChild(item.node); continue; }
    const value = item.text.nodeValue;
    item.text.nodeValue = value.slice(0, item.from) + value.slice(item.to);
  }
}
function syncCellSelection(edit, mapping = null) {
  if (!view || !cellEdit) return;
  /* 【防自激】重铺投影时我们自己会改 DOM 选区 ⇒ 那一次 selectionchange 不许回灌源码选区，
     否则"重铺 → 选区变化 → syncCellSelection → dispatch → selectionchange"会打转。 */
  if (cellProjecting) return;
  const dom = cellDOMSelection(edit);
  if (!dom) return;
  const mapped = mapping ?? mappedEditableCell(view.state.doc.sliceString(cellEdit.from, cellEdit.to));
  const anchor = cellEdit.from + cellSourceOffset(mapped, dom.anchor);
  const head = cellEdit.from + cellSourceOffset(mapped, dom.head);
  const sel = view.state.selection.main;
  if (sel.anchor !== anchor || sel.head !== head) {
    view.dispatch({ selection: { anchor, head }, userEvent: 'select.cell', annotations: Transaction.addToHistory.of(false) });
  }
}
/** 编辑面 → 源码镜像：源表示之间的最小 diff，DOM 下标不当作源下标。 */
function syncCellEdit(edit) {
  if (!view || !cellEdit) return;
  /* 【#26 第二道门】只读态下覆盖层任何 DOM 变化都不许镜像进源码（含程序化 execCommand）。 */
  if (view.state.readOnly) return;
  const newText = cellEditPlainText(edit);
  const source = view.state.doc.sliceString(cellEdit.from, cellEdit.to);
  /* 【#62-U2R-3】覆盖层打开期间文档可能被**其它路径**改写（典型：位图粘贴异步 commit 插到表格上方
     ⇒ 表格整体右移）。旧代码直接把镜像文本写回 `cellEdit.from/to` ⇒ 覆写到错误区间（实测把表头
     写成 `a1 Z1 | H2 |`，数据破坏）。区间映射在 update 监听器里做；这里再兜一道：区间内容已不是
     上次镜像的文本 ⇒ 不写，改为"源码 → 编辑面"重同步，等映射修复后再键入。 */
  /* 比较必须用"格源码 → DOM 文本"映射后的形态：cellEdit.text 是 DOM 文本（`a|b`），
     而源码里字面管道是转义形态（`a\\|b`）——直接比 raw source 会把所有含管道的格误判成"陈旧"。 */
  const previous = mappedEditableCell(source);
  if (cellEdit.text != null && previous.text !== cellEdit.text) { resyncCellEdit(edit); return; }
  const dom = cellDOMSelection(edit);
  const guarded = newText.endsWith('\\') && view.state.doc.sliceString(cellEdit.to, cellEdit.to + 1) === '|';
  const nextText = guarded ? newText + ' ' : newText;
  if (guarded) {
    /* 末尾的 `\` 会把格尾管道转义掉 ⇒ 补一个空格（原有口径）。这里**只追加一个文本节点**，
       绝不重写整面 textContent：重写会把已排版公式的 atom 全丢掉（混排格会闪回源码）。 */
    edit.appendChild(document.createTextNode(' '));
    if (dom) setCellDOMSelection(edit, dom.anchor, dom.head);
  }
  const change = cellTextChange(source, nextText, previous, dom?.head);
  if (!change) { syncCellSelection(edit); updateCellSizer(edit); scheduleCellOverlay(true); noteCellMathInput(); return; }
  const mapped = mappedEditableCell(change.source);
  const sourceOffset = mapped.text === nextText
    ? at => cellSourceOffset(mapped, at)
    : at => editedCellSourceOffset(previous, nextText, change, at);
  const from = cellEdit.from;
  const selection = dom ? {
    anchor: from + sourceOffset(dom.anchor),
    head: from + sourceOffset(dom.head),
  } : undefined;
  /* 【#60】execCommand('insertText') 在 Chromium 里可能**不触发 beforeinput**（实测只出 input）⇒
     强制来源标记不能只在 beforeinput 里消费，这里同步读一次并立刻清掉。 */
  const inputType = edit.__mpCellForceInputType || edit.__mpCellInputType || '';
  edit.__mpCellForceInputType = '';
  /* 【#60】覆盖层里「会被转换的粘贴 / 公式 / <br>」都走 execCommand('insertText')，beforeinput 只会
     报 insertText ⇒ 旧映射把这些操作记成 input.type，与紧邻键入并成同一撤销组（一次 Ctrl+Z 把打的字
     也撤掉；表外正文同类操作是独立组）。这里支持三个来源标记，由发起 execCommand 的代码预先设置。 */
  const userEvent = inputType.startsWith('delete') ? 'delete'
    : inputType === 'insertFromPaste' ? 'input.paste'
      : inputType === '__format' ? 'input.format'
        : inputType === '__linebreak' ? 'input.linebreak'
          : 'input.type';
  view.dispatch({ changes: { from: from + change.from, to: from + change.to, insert: change.insert },
    selection, userEvent });
  if (!cellEdit || view.state.doc.sliceString(from, from + change.source.length) !== change.source) {
    if (cellEdit) resyncCellEdit(edit);
    return;
  }
  cellEdit.text = mapped.text;
  cellEdit.to = from + change.source.length;
  if (nextText !== mapped.text) { resyncCellEdit(edit); return; }
  if (embeddedImages(view.state, regionIndexField).some(region => region.from >= from && region.to <= cellEdit.to)) {
    const owner = cellEdit, sel = view.state.selection.main;
    activateCellOverlay(owner.rowFrom, owner.col, owner.cols, from, owner.to, undefined, false,
      { anchor: sel.anchor, head: sel.head });
    return;
  }
  /* 【A7-(b)】这里原先每次输入都刷一次格内预览（含一次 cellHTML 渲染比较）。已按决定删除：
     预览卡片与"不遮住下一行"在相邻行上结构性互斥（可用带宽 2px vs 卡片 30px+），
     而去掉它同时最贴 Typora、并在每键路径上**净省**一次 innerHTML 写入 + 一次渲染比较。
     【活动格公式预览】现在只维护**光标所在那一条公式**的一张浮卡：另一条独立路径，纯文本格
     直接命中 null 提前返回，不重扫表格、不重渲其它格。 */
  updateCellSizer(edit); scheduleCellOverlay(true); noteCellMathInput();
}
/** 撤销后外向同步：源码 → 编辑面 */
/* ── 外部正文提交边界：活动格与新源码对齐 ──────────────────────────────
 *  setValue 与 liveClient.apply 共用 dispatchExternalCellChange。
 *  判定用提交前快照 + 计划事务，冲突必须在提交之前判（提交后无法拒绝）。
 */
function captureCellCommitSnapshot() {
  if (!view || !cellEdit) return null;
  const active = view.state.field(activeCellField, false);
  if (!active) return null;
  const line = view.state.doc.lineAt(active.rowFrom);
  const ranges = line.from === active.rowFrom ? cellRangesOf(line) : [];
  const range = ranges[active.col];
  if (!range) return null;
  const text = line.text;
  /* 两个字符锚点：左 pipe（格左域前）与右 pipe（格右域后）；不存在真实 pipe 时记 -1。 */
  const leftPipe = text[range[0] - line.from - 1] === '|' ? range[0] - 1 : -1;
  const rightPipe = text[range[1] - line.from] === '|' ? range[1] : -1;
  return {
    cell: { from: range[0], to: range[1], text: cellEdit.text, col: active.col, cols: ranges.length },
    lineFrom: line.from, lineTo: line.to,
    leftPipe, rightPipe,
  };
}

/** 在计划事务上判是否仍为同一格。只用快照 + tr.changes + tr.state。 */
function resolveCellAfterPlan(snap, planned) {
  const cell = snap.cell, ch = planned.changes, now = planned.state;

  /* ① 结构否决：整行被删（含换行）、两侧行边沿都被打掉。 */
  let broken = false;
  ch.iterChangedRanges((fromA, toA) => {
    if (broken) return;
    if (toA <= snap.lineFrom || fromA >= snap.lineTo) return;
    if (fromA <= snap.lineFrom && toA > snap.lineTo) { broken = true; return; }
    const keepsHead = !(fromA <= snap.lineFrom && toA > snap.lineFrom);
    const keepsTail = !(fromA < snap.lineTo && toA >= snap.lineTo);
    if (!(keepsHead || keepsTail)) broken = true;
  });
  if (broken) return { ok: false };

  /* ② 形状：同列同格数、在本表内、非分隔行、单选区落在本格。 */
  const line = now.doc.lineAt(ch.mapPos(snap.lineFrom, 1));
  const ranges = cellRangesOf(line);
  if (!ranges || ranges.length !== cell.cols) return { ok: false };
  const range = ranges[cell.col];
  if (!range || !tableContaining(now, line.from)) return { ok: false };
  if (isSeparatorBody(line.text.slice(tableLead(line.text).off))) return { ok: false };
  const [from, to] = range;
  const sel = now.selection;
  if (sel.ranges.length !== 1 || sel.main.from < from || sel.main.to > to) return { ok: false };

  /* ③ 锚点核验（精确）：只对**实际幸存**的锚点核对映射后是否落在新格对应 pipe 上。
     已被删除/替换覆盖的锚点不参与核对 —— 否则 M6（同格 + 文末哨兵的连续 diff
     会覆盖右侧分隔）会被误关。任何幸存锚错位 ⇒ 换了格。
     两个锚点全被吞（或都被替换覆盖）且无幸存锚 ⇒ 无法证明同一格。 */
  const newText = line.text;
  const newLeftPipe = newText[from - line.from - 1] === '|' ? from - 1 : -1;
  const newRightPipe = newText[to - line.from] === '|' ? to : -1;
  let survivors = 0;
  let mismatch = false;
  for (const [oldIdx, newIdx] of [[snap.leftPipe, newLeftPipe], [snap.rightPipe, newRightPipe]]) {
    if (oldIdx < 0) continue;                       /* 该侧本就不是真实 pipe（行边沿） */
    let covered = false;
    ch.iterChangedRanges((fromA, toA) => { if (fromA <= oldIdx && oldIdx < toA) covered = true; });
    if (covered) continue;                          /* 被删除/替换覆盖 ⇒ 不核对 */
    survivors++;
    if (newIdx < 0 || ch.mapPos(oldIdx, 1) !== newIdx) mismatch = true;
  }
  if (mismatch) return { ok: false };
  /* 至少要有一个独立幸存锚；一个都没有就无法证明是同一前驱格。 */
  if (survivors === 0) return { ok: false };

  /* ④ 保护语义：新内容引入受保护内嵌图片 ⇒ 交回既有图片路径（只在确有变更时查）。 */
  const mapped = mappedEditableCell(now.doc.sliceString(from, to));
  if (mapped.text !== cell.text &&
      embeddedImages(now, regionIndexField).some(r => r.from >= from && r.to <= to)) return { ok: false };

  return { ok: true, from, to, rowFrom: line.from, cols: ranges.length, mapped, text: mapped.text };
}

/** 编辑面是否有 DOM 独有草稿（与 owner 文本不同）。 */
function cellHasLocalDraft() {
  const target = cellOverlay && cellOverlay.querySelector('.mp-cell-overlay-text');
  return !!target && cellEditPlainText(target) !== cellEdit.text;
}

/** 提交后同步（仅在**确认已提交**后调用）。 */
function syncCellAfterCommit(plan) {
  const target = cellOverlay && cellOverlay.querySelector('.mp-cell-overlay-text');
  if (!target) return;
  if (!plan.ok) {
    view.dispatch({ effects: setActiveCell.of(null), annotations: Transaction.addToHistory.of(false) });
    deactivateCellOverlay();
    return;
  }
  /* activeField 可能因前插行而与 plan.rowFrom 不同：以映射后的真实行为准并同步 field。 */
  const active = view.state.field(activeCellField, false);
  if (!active || active.rowFrom !== plan.rowFrom) {
    view.dispatch({ effects: setActiveCell.of({ rowFrom: plan.rowFrom, col: active ? active.col : cellEdit.col }),
      annotations: Transaction.addToHistory.of(false) });
  }
  if (plan.text === cellEdit.text) {
    /* 源码未变：只更新区间记账，DOM 原样保留。 */
    Object.assign(cellEdit, { from: plan.from, to: plan.to, rowFrom: plan.rowFrom, cols: plan.cols });
    return;
  }
  const sel = view.state.selection.main;
  const caret = cellTextOffset(plan.mapped, sel.head - plan.from);
  const anchor = cellTextOffset(plan.mapped, sel.anchor - plan.from);
  const hadFocus = document.activeElement === target;
  Object.assign(cellEdit, { from: plan.from, to: plan.to, text: plan.text, padding: alignedCellPadding(plan.text, cellEdit.padding), rowFrom: plan.rowFrom, cols: plan.cols });
  /* 外部同格文本确实变了：把该格隐藏 rendered-size 与缓存同步到新来源（仅本格）。
     plan.text 已是 mappedCellSource 的解码结果 ⇒ 直接传，不再二次解码。 */
  refreshActiveCellRendered(plan.rowFrom, plan.col, mappedCellSource(view.state.sliceDoc(plan.from, plan.to)).text);
  clearCellMathPreview();
  if (cellMathFrame) { cancelAnimationFrame(cellMathFrame); cellMathFrame = 0; }
  resetCellProjectionState();
  seedCellEditSurface(target, plan.text, cellProjectionOpen(plan.mapped.text, caret, false));
  updateCellSizer(target);
  if (hadFocus) setCellDOMSelection(target, anchor, caret);
  positionCellOverlay();
}

/** 外部正文变更的唯一提交入口：setValue 与 liveClient.apply 共用。
 *  返回 true＝已提交并同步；false＝被拒或未被接受（文档未变）。 */
function dispatchExternalCellChange(spec) {
  const snap = captureCellCommitSnapshot();
  if (!snap) { view.dispatch(spec); return true; }
  const planned = view.state.update(spec);
  const plan = resolveCellAfterPlan(snap, planned);
  if ((!plan.ok || plan.text !== snap.cell.text) && cellHasLocalDraft()) return false;
  view.dispatch(planned);
  /* 只认真实提交：transaction filter（如图片删除守卫）可能拦下整笔。 */
  if (view.state.doc !== planned.state.doc) return false;
  syncCellAfterCommit(plan);
  return true;
}

function resyncCellEdit(edit) {
  if (!view || !cellEdit) return;
  const sel = view.state.selection.main;
  let active = view.state.field(activeCellField, false);
  let line = active && view.state.doc.lineAt(active.rowFrom);
  let ranges = line && line.from === active.rowFrom ? cellRangesOf(line) : [];
  let range = ranges[active?.col];
  const containsSelection = r => view.state.selection.ranges.length === 1 && r && sel.from >= r[0] && sel.to <= r[1];
  if (!containsSelection(range) || (line && isSeparatorBody(line.text.slice(tableLead(line.text).off)))) {
    line = view.state.doc.lineAt(sel.head);
    ranges = cellRangesOf(line);
    const col = tableContaining(view.state, sel.head) && !isSeparatorBody(line.text.slice(tableLead(line.text).off))
      ? ranges.findIndex(containsSelection) : -1;
    range = col < 0 ? null : ranges[col];
    if (range) {
      active = { rowFrom: line.from, col };
      view.dispatch({ effects: setActiveCell.of(active), annotations: Transaction.addToHistory.of(false) });
    }
  }
  if (!range) {
    view.dispatch({ effects: setActiveCell.of(null) });
    deactivateCellOverlay(); view.focus(); return;
  }
  const [from, to] = range;
  if (embeddedImages(view.state, regionIndexField).some(region => region.from >= from && region.to <= to)) {
    activateCellOverlay(line.from, active.col, ranges.length, from, to, undefined, false,
      { anchor: sel.anchor, head: sel.head });
    return;
  }
  const mapped = mappedEditableCell(view.state.doc.sliceString(from, to));
  Object.assign(cellEdit, { from, to, text: mapped.text, padding: alignedCellPadding(mapped.text,
    cellEdit.rowFrom === active.rowFrom && cellEdit.col === active.col && cellEdit.epoch === view.state.field(regionIndexField).epoch ? cellEdit.padding : null), rowFrom: active.rowFrom, col: active.col, cols: ranges.length });
  /* 撤销/重做后按新光标重新投影：光标所在那条公式摊成源码，其余保持排版。 */
  const caret = cellTextOffset(mapped, sel.head - from);
  seedCellEditSurface(edit, mapped.text, cellProjectionOpen(mapped.text, caret, false));
  updateCellSizer(edit);
  edit.focus({ preventScroll: true });
  setCellDOMSelection(edit, cellTextOffset(mapped, sel.anchor - from), caret);
  positionCellOverlay();
}
function cellHistory(edit, command) {
  if (!view || !cellEdit) return;
  return historyCommand(command);
}
function historyCommand(command) {
  const target = view, serial = commands.serial();
  let appliedState = null;
  const handled = commands.run(() => {
    cancelPendingImageInsertions(target);
    // CM history otherwise derives Redo's selection by mapping the pre-input
    // range. A reversed replacement maps to a nonempty range over the new text.
    // Remember the actual current selection in the existing history at Undo's
    // command boundary, without splitting continuous typing into new groups.
    if (liveHistoryGuard.guardedSourceHistory(target, command === redo ? 'redo' : 'undo', { notify: historyGuardNotify }) === true) appliedState = target.state;
    return true;
  });
  if (appliedState && view === target && target.state === appliedState &&
      commands.serial() === serial && document.hasFocus() && target.hasFocus &&
      target.dom.isConnected && !cellComposing && !target.composing) {
    activateSourceCellSelection(target);
  }
  return handled;
}
function cancelPendingImageInsertions(editor) {
  if (editor.state.field(imageInsertions).tickets.length) {
    editor.dispatch({ effects: cancelImageInsertions.of(null), annotations: Transaction.addToHistory.of(false) });
  }
}

/* ══ 格编辑覆盖层（iframe body 挂载——CM6 DOM 观察器免疫）══
 *  contenteditable 放 cm-content 内会被观察器当篡改（实测：打字触发
 *  「update in progress」异常、镜像 dispatch 被吞）。覆盖层在 body 上
 *  固定定位盖住活动格，IME 原生，input 事件独立于 CM6 更新周期。 */
let cellOverlay = null, cellSelectionDocument = null;
/** 【A7】已经抄过样式的活动格（"row:col"）：只有它变了才重读 computed style —— 见 positionCellOverlay。 */
let overlayStyledFor = "";
/** 【A7 v2】当前覆盖层的**上内边距**（含 1px 边框补偿与垂直居中补偿），由 positionCellOverlay 算出。 */
let overlayPadTop = 0;
/** 【N1】取证计数：覆盖层 copy 处理器被调用的次数与分支（排障"格内复制没写剪贴板"用；零成本）。 */
const cellCopyDiag = { calls: 0, mode: null, bytes: 0 };
/** 【N1·数据完整性】覆盖层上的 Ctrl+C。
 *  覆盖层 `.mp-cell-overlay-text` 挂在 **body** 上（在 CM6 contentDOM 之外）⇒ `docSourceClipboard`
 *  根本收不到它；而"格内没有 DOM 选区"时浏览器默认行为**一个字节都不写** ⇒ 上一份剪贴板原封不动
 *  留给用户。端到端形态（实测复现）：剪贴板里本来有一张截图 → 点格 + Ctrl+C → Excel 粘出来还是那张旧图。
 *  口径（PLAN-3.1.0 §4）：
 *   · 格内**有**文本选区 ⇒ 不拦截，交回浏览器默认（复制格内文字，与原先一致）；
 *   · 格内**无**选区   ⇒ 写**整表** TSV+HTML（与右键「复制表格（可粘 Excel）」同一个 tableClipPayload）；
 *   · 找不到表（理论上不会）⇒ 至少写本格源码 —— **绝不允许静默把旧剪贴板留给用户**。 */
function cellOverlayCopy(event) {
  if (!view || !cellEdit || !cellOverlay || !cellOverlay.contains(event.target)) return;
  cellCopyDiag.calls++;
  const sel = typeof getSelection === "function" ? getSelection() : null;
  if (sel && !sel.isCollapsed && sel.rangeCount && cellOverlay.contains(sel.anchorNode)) {
    cellCopyDiag.mode = "dom-selection";                  // 有选区：让浏览器照常复制格内文字
    return;
  }
  const cb = event.clipboardData;
  const payload = tableClipPayloadOf(tableContaining(view.state, cellEdit.rowFrom));
  if (payload && cb) {
    try { cb.setData("text/plain", payload.tsv); } catch { /* 宿主禁止 */ }
    try { cb.setData("text/html", payload.html); } catch { /* 宿主禁止 */ }
    cellCopyDiag.mode = "table";
    cellCopyDiag.bytes = payload.tsv.length + payload.html.length;
  } else {
    /* 兜底也不能空手：至少把本格源码写进去（旧内容因此一定被覆盖掉）。 */
    const text = view.state.sliceDoc(cellEdit.from, cellEdit.to);
    try { cb?.setData("text/plain", text); } catch { /* 宿主禁止 */ }
    cellCopyDiag.mode = "cell-fallback";
    cellCopyDiag.bytes = text.length;
  }
  event.preventDefault();
}
function ensureCellOverlay() {
  if (cellOverlay && ownsCellOverlay(view, cellOverlay)) return cellOverlay;
  if (cellOverlay) { cellOverlay.remove(); cellOverlay = null; }
  if (cellSelectionDocument !== document) {
    cellSelectionDocument = document;
    document.addEventListener('selectionchange', () => {
      const edit = cellOverlay?.querySelector('.mp-cell-overlay-text');
      if (!view?.dom.isConnected || !edit?.isConnected || !cellEdit || cellComposing || view.composing ||
          !document.hasFocus() || document.activeElement !== edit || !cellDOMSelection(edit)) return;
      const active = view.state.field(activeCellField,false), selection = view.state.selection;
      if (!active || active.rowFrom !== cellEdit.rowFrom || active.col !== cellEdit.col || selection.ranges.length !== 1 ||
          selection.main.from < cellEdit.from || selection.main.to > cellEdit.to) return;
      const line = view.state.doc.lineAt(cellEdit.from), range = cellRangesOf(line)[cellEdit.col];
      if (line.from !== cellEdit.rowFrom || !range || range[0] !== cellEdit.from || range[1] !== cellEdit.to ||
          mappedEditableCell(view.state.doc.sliceString(cellEdit.from,cellEdit.to)).text !== cellEditPlainText(edit)) return;
      syncCellSelection(edit);
    });
    /* 【活动格混排投影·真实点击/方向键】原生在同一个 contenteditable 内点一下，只会改 DOM 选区，
       不派发 input ⇒ 只靠 input 校正投影的话，"从公式拖到/点到纯文字"后公式会一直敞着
       （真机实测：点「前文」后选区已到文字，`$b^2$` 仍露源码）。
       这里在**选区落定后**校正一次：折叠且不在该公式里 ⇒ 收掉投影回到排版。
       三重守卫避免自激：cellProjecting（我们自己改选区时）、选区没变（同一状态不重复）、
       rAF 合并（一次手势只算一次）。 */
    document.addEventListener('selectionchange', () => {
      if (!cellEdit) return;
      const edit = cellOverlay?.querySelector('.mp-cell-overlay-text');
      if (!edit || !edit.isConnected || document.activeElement !== edit) return;
      scheduleCellProjectionRefresh(edit);
    });
    /* 【活动格公式预览·光标跟随】箭头/Home/End/鼠标落点/拖拽都会改 DOM 选区；这里只做
       "读光标→比公式"，命中同一公式就只跟随重定位，纯文本格直接提前返回
       ⇒ 不扫表格、不重渲任何格（长表格滚动路径零新增工作）。
       先判 cellEdit 再碰 DOM：没有活动格时连 querySelector 都不做。 */
    document.addEventListener('selectionchange', () => {
      if (!cellEdit) return;
      const edit = cellOverlay?.querySelector('.mp-cell-overlay-text');
      if (!edit || !edit.isConnected || document.activeElement !== edit) return;
      noteCellMathInput();
    });
  }
  const box = document.createElement("div");
  box.className = "mp-cell-overlay";
  const div = document.createElement("div");
  div.className = "mp-cell-overlay-text";
  div.contentEditable = "true";
  div.spellcheck = false;
  box.appendChild(div);
  /* 【组字会话】compositionstart 记下"这一笔属于哪一格/哪一份编辑面"，compositionend 只认它。
     会话身份保证三件事：①只收尾一次（重复的 compositionend / stale 事件不再提交）；
     ②收尾指向**原格**而不是"当前覆盖层那格"；③取消时清账、不诈提交。 */
  div.addEventListener("compositionstart", () => {
    syncCellSelection(div);
    cellComposing = true;
    cellCompositionSession = cellEdit ? {
      rowFrom: cellEdit.rowFrom, col: cellEdit.col, from: cellEdit.from, to: cellEdit.to,
      edit: div, done: false, cancelled: false,
      /* 提交动作固定指向"这一次组字所在的编辑面"，与之后覆盖层显示哪一格无关。 */
      commit: node => { syncCellEdit(node); noteCellMathInput(); },
    } : null;
    window.__dshBridge?.composition?.(true);
  });
  div.addEventListener("compositionend", event => {
    /* 只认**自己那一笔**。Chromium 在无候选时派发 data === '' 的 compositionend ⇒ 取消。
       编辑面被复用过（已切到别的格）时，这个事件属于旧会话，不能拿去提交新格的内容。 */
    if (cellCompositionSession && cellCompositionSession.edit === div &&
        cellCompositionSession.done === false && event && event.data === '') {
      cancelCellComposition();
      return;
    }
    settleCellComposition();
  });
  div.addEventListener('beforeinput', e => {
    if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') {
      e.preventDefault(); cellHistory(div, e.inputType === 'historyUndo' ? undo : redo); return;
    }
    div.__mpCellInputType = div.__mpCellForceInputType || e.inputType;
    div.__mpCellForceInputType = '';
    if (!cellComposing) syncCellSelection(div);
  });
  div.addEventListener("input", () => {
    if (!cellComposing) { syncCellEdit(div); refreshCellProjection(div); }
    else { updateCellSizer(div); scheduleCellOverlay(true); noteCellMathInput(); }
  });
  // Native scrolling belongs to the scroll host; modifier-wheel belongs to view.dom capture.
  /* 【N1】copy 必须挂在覆盖层自己身上：它挂 body、事件在 contentDOM 之外，CM6 的处理器收不到。 */
  div.addEventListener("copy", cellOverlayCopy);
  /* 【混排格·复制原始 Markdown】atom 里是 KaTeX DOM，浏览器默认复制会给出渲染字形
     （`$a_1$` → `a1`）。只要选区碰到 atom，就按**源码**写剪贴板（与正文复制口径一致）。 */
  div.addEventListener("copy", cellOverlayCopyAtoms);
  div.addEventListener("cut", cellOverlayCopyAtoms);
  /* 【混排格·点公式】atom 是 contenteditable=false 的叶子：浏览器原生落位只会停在它两侧，
     而且会把它当整体选中。这里自己换算"点了 KaTeX 的哪个字形" → 格源码坐标，
     与正文点渲染体同一套 mathGlyphOffset/mathSourcePosition 口径（详见 cellAtomPointer）。 */
  div.addEventListener("mousedown", cellAtomPointer, true);
  div.addEventListener("blur", () => {
    const owner = view, edit = cellEdit;
    if (!owner || !edit || edit.navigating) return;
    // Native mouse selection must finish against unchanged table geometry.
    // Each activation creates a new edit object, including same-cell re-entry.
    const current = () => view === owner && cellEdit === edit && owner.dom.isConnected &&
      !edit.navigating && document.activeElement !== div;
    queueMicrotask(() => {
      if (!current()) return;
      primeTableGeometry(owner, activeCellDOM());
      commands.suspend();
      if (!current()) return;
      owner.dispatch({ effects: setActiveCell.of(null) });
      deactivateCellOverlay();
    });
  });
  div.addEventListener("keydown", (e) => {
    if (e.key === 'ArrowRight' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey &&
        !e.isComposing && !cellComposing && e.keyCode !== 229 && isCellAtomNode(div.lastChild)) {
      const sel = getSelection();
      if (sel?.isCollapsed && sel.focusNode === div && sel.focusOffset === div.childNodes.length &&
          getComputedStyle(div).direction === 'ltr') {
        e.preventDefault();
        return;
      }
    }
    if (/^(?:Arrow|Home$|End$|Page)/.test(e.key)) scheduleCellOverlay(true);
    /* 【IME 组字期间一律不拦截】—— 实测（真机 + 无头）：组字中途按 Tab 会**丢拼音**并把
       上屏文字串到下一格；Enter 那一下也会被下面的 preventDefault 吞掉。
       ⚠️ 必须**同时** preventDefault：只 `return` 的话 Tab 会走浏览器焦点遍历 ⇒ 覆盖层 blur
       ⇒ `setActiveCell(null)` + 收浮层，等于"打着字把编辑面关了"（对抗复核指出，已修）。
       keyCode 229 是"正在组字"的老口径兜底（部分输入法合成事件不带 isComposing）。 */
    if (e.isComposing || e.keyCode === 229) { e.preventDefault(); return; }
    syncCellSelection(div);
    if (view && !cellComposing && runScopeHandlers(view, e, 'mp-cell-document')) {
      e.preventDefault(); return;
    }
    /* 【editing-3616·可见 Home/End】格源码段两端的 Markdown 填充空白在覆盖层里不可见，但它们
       就在 textContent 里：原生 End 把光标放到填充空白之后，紧接的 Backspace 吃掉的是空白
       而非可见尾字符（真人实测 dblclick→End→Backspace→输入 3 落盘 `| … | 7423|`，本意 743）。
       Home/End（含 Shift 伸缩、Ctrl/Meta 同义）一律对齐**可见内容边界**（cellCaretEdge：
       trimStart/trimEnd 口径，与 cellAnchor/gotoCell、格内 Ctrl+B 收窄选区同源）。
       只动 DOM 选区（setCellDOMSelection→syncCellSelection 走既有管道转成转义管道源码坐标），
       不改任何 raw offset、不碰文档。Alt+Home/End 是浏览器快捷键，不拦截；
       全空白格退化为原始两端（无可见内容可越界，保持原生可达）。 */
    if (cellEdit && !e.altKey && (e.key === "Home" || e.key === "End")) {
      const dom = cellDOMSelection(div);
      if (dom) {
        /* 纯文本坐标口径：atom 按它自己的 Markdown 长度计入（cellEditPlainText），
           不能用 div.textContent —— 那里面是 KaTeX 字形，会把可见边界算错。 */
        const text = cellEditPlainText(div), padding = cellEdit.padding;
        const caret = cellCaretEdge(text, e.key, e.shiftKey, dom.anchor,
          {start: padding.left.length, end: text.length - padding.right.length});
        setCellDOMSelection(div, caret.anchor, caret.head);
        syncCellSelection(div);
        e.preventDefault();
        return;
      }
    }
    // The overlay lives outside contentDOM; share the toolbar search action.
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && /^f$/i.test(e.key) && view && cellEdit) {
      e.preventDefault();
      TOOLBAR_ACTIONS['find-replace'](view);
      return;
    }
    /* 【A8】表格键转发：焦点在覆盖层上时，CM6 的键位（挂 contentDOM）**收不到**这些键 ——
       真机与装机验收都实测过：格内按 Ctrl+Enter 什么都不发生，而"点进格子"正是最自然的操作路径。
       转发前必须先把 CM 选区落到**本格**（点格只 dispatch setActiveCell、不落选区；直接在陈旧选区上
       执行命令会写错位置 —— 对抗复核的告诫）。命令走 window.mpExtras.tableOp，与右键菜单同一实现。 */
    if ((e.ctrlKey || e.metaKey) && cellEdit) {
      const k = e.key;
      const op = (k === "Enter" && e.shiftKey) ? "row-above"
        : (k === "Enter") ? "row-below"
          : (k === "ArrowLeft" && e.altKey) ? "col-left"
            : (k === "ArrowRight" && e.altKey) ? "col-right"
              : (k === "Backspace" && e.shiftKey) ? "row-delete"
                : (k === "Delete" && e.altKey) ? "col-delete"
                  : null;
      if (op) {
        e.preventDefault();
        try {
          view.dispatch({ selection: EditorSelection.cursor(cellEdit.from) });
          window.mpExtras?.tableOp?.(op);
        } catch (err) { console.error("[mp] 表格键转发失败：", err); }
        return;
      }
    }
    /* 格内沿用行内公式命令；块级快捷键与工具栏共用拒绝边界。 */
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.shiftKey && /^[mqk]$/i.test(e.key) && cellEdit) {
      e.preventDefault();
      window.mpExtras?.toast?.('表格内不支持块级格式——请先把光标移到表格外');
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.shiftKey && (e.key === "e" || e.key === "E") && cellEdit) {
      e.preventDefault();
      let picked = "";
      try { const s = window.getSelection(); if (s?.rangeCount && !s.isCollapsed) picked = cellPlainSelection(div, s.getRangeAt(0))?.text || ""; } catch { picked = ""; }
      div.__mpCellForceInputType = "__format";   /* #60：公式插入单独成撤销组 */
      document.execCommand("insertText", false, "$" + picked + "$");
      if (!picked) { try { window.getSelection().modify("move", "backward", "character"); } catch (err) { } }
      syncCellEdit(div);
      return;
    }
    /* 【A8】表尾出路（覆盖层这一侧）：最后一行按 ↓、第一行按 ↑ ⇒ 退出表格。
       A1 只把这条做在源码键位上；用户点着格子时按不出来，等于没有。 */
    /* 【β1】Ctrl+A 选择递进 / Ctrl+E 选格：焦点在覆盖层上时 CM 的 keymap（挂 contentDOM）**收不到**
       ⇒ 必须在这条 keydown 里显式分派。不加分支的话：表内 Ctrl+E 是**死键**（落到 Chromium 默认的
       contenteditable 无此快捷键），Ctrl+A 走**原生** Select All（不可控；第二次是否升级为选文档未实测）。 */
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === "a" || e.key === "A")) {
      e.preventDefault();
      cycleTableSelection();
      return;
    }
    /* 【格内格式键·2026-10-17 实测缺陷 TBL-4】改前这里没有 B/I/U 分支 ⇒ 落到 contenteditable 原生
       格式化：覆盖层 DOM 变成 <b> a2 </b>，而**源码一字不改**，Esc 后再点回该格 textContent 由源码
       重播种 ⇒ 加粗凭空消失（Ctrl+Z 也只撤掉 DOM 的粗体）。现在与表外**同一条命令**
       （TOOLBAR_ACTIONS → wrapSource），并先把 CM 选区按"去掉格内填充空白"收窄：
       格源码是「空格 a2 空格」，整格选中直接包会得到 ** a2 **（markdown 不认，屏幕上反而是字面星号）。 */
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && cellEdit && view) {
      const fmt = /^b$/i.test(e.key) ? "bold" : /^i$/i.test(e.key) ? "italic" : /^u$/i.test(e.key) ? "underline" : null;
      if (fmt) {
        e.preventDefault();
        /* DOM 与 CM 两份选区必须**同时**收窄：只改 CM 的话，commands.run 的 flushOwner →
           syncCellEdit → syncCellSelection 会按 DOM 把整格选区写回来（实测得到 ** a2 **a2 ——
           包裹文本插在前面、原文本没被替换，正是 #22 第二版失败的那个形态）。 */
        const mapped = mappedEditableCell(view.state.doc.sliceString(cellEdit.from, cellEdit.to));
        const sel = view.state.selection.main;
        const text = view.state.sliceDoc(sel.from, sel.to);
        const from = sel.from + (text.length - text.trimStart().length);
        const to = Math.max(from, sel.to - (text.length - text.trimEnd().length));
        if (from !== sel.from || to !== sel.to) {
          setCellDOMSelection(div, cellTextOffset(mapped, from - cellEdit.from), cellTextOffset(mapped, to - cellEdit.from));
          syncCellSelection(div);
        }
        try { TOOLBAR_ACTIONS[fmt](view); } catch (err) { console.error("[mp] 格内格式键失败：", err); }
        return;
      }
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === "e" || e.key === "E")) {
      e.preventDefault();
      selectCellText();
      return;
    }
    if (!e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && (e.key === "ArrowDown" || e.key === "ArrowUp") && view && cellEdit) {
      const ln = view.state.doc.lineAt(cellEdit.rowFrom).number;
      const blk = tableBlockOf(view.state, ln);
      if (blk && ((e.key === "ArrowDown" && ln === blk.to) || (e.key === "ArrowUp" && ln === blk.from))) {
        e.preventDefault();
        if (e.key === "ArrowDown") {
          if (blk.to < view.state.doc.lines) {
            view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(blk.to + 1).from), scrollIntoView: true });
          } else {
            const end = view.state.doc.length;
            view.dispatch({ changes: { from: end, insert: "\n" }, selection: EditorSelection.cursor(end + 1), scrollIntoView: true });
          }
        } else {
          view.dispatch({ selection: EditorSelection.cursor(blk.from > 1 ? view.state.doc.line(blk.from - 1).from : 0), scrollIntoView: true });
        }
        view.dispatch({ effects: setActiveCell.of(null) });
        deactivateCellOverlay();
        view.focus();
        return;
      }
    }
    if (e.key === "Escape") {
      e.preventDefault();
      if (view) primeTableGeometry(view, activeCellDOM());
      if (view) view.dispatch({ effects: [setActiveCell.of(null), setTableSel.of(null)] });
      deactivateCellOverlay();
      view?.focus();
    } else if (e.key === "Tab") {
      /* 【β1】与源码行路径**同一个** applyTab：跨行、跳分隔行、末条格行补行、反向到表头停住。
         改前这里是"只在本行内换格"（越界什么都不做），跨行与补行都做不到。 */
      e.preventDefault();
      if (!view || !cellEdit) return;
      moveActiveCellByKey(() => applyTab(view, e.shiftKey ? -1 : 1));
    } else if ((e.ctrlKey || e.metaKey) && !e.altKey && /^(z|y)$/i.test(e.key)) {
      e.preventDefault();
      cellHistory(div, e.key.toLowerCase() === 'y' || e.shiftKey ? redo : undo);
    } else if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      /* 【β1】Enter 三态（覆盖层这一侧）。Ctrl+Enter 家族已被上面的 A8 转发放走，不会走到这里。
         Shift ⇒ 格内换行：往 contenteditable 里写**字面四个字符** <br>（插真 DOM 节点的话
         syncCellEdit 比对的 textContent 里看不到换行，diff 会判"文本没变"、源码侧不落地）。 */
      e.preventDefault();
      if (!view || !cellEdit) return;
      if (e.shiftKey) {
        let ok = false;
        div.__mpCellForceInputType = "__linebreak";   /* #60：<br> 插入单独成撤销组 */
        try { ok = document.execCommand("insertText", false, "<br>"); } catch { ok = false; }
        if (!ok) {
          const sel = getSelection();
          if (sel && sel.rangeCount) {
            const rng = sel.getRangeAt(0);
            rng.deleteContents();
            const node = document.createTextNode("<br>");
            rng.insertNode(node);
            rng.setStartAfter(node); rng.collapse(true);
            sel.removeAllRanges(); sel.addRange(rng);
          }
        }
        syncCellEdit(div);
        positionCellOverlay();
        return;
      }
      moveActiveCellByKey(() => applyEnter(view));
    }
  });
  mountCellOverlay(view, box);
  cellOverlay = box;
  return box;
}
/* ══ 活动格公式预览 ══════════════════════════════════════════════════════════════
 *  正在编辑的格子里，光标所在的 `$…$` / 整格 `$$…$$` 渲染成一张贴本格的卡片；光标走到纯文本
 *  或离开格子，卡片立刻收掉。与格源文本、光标、IME、撤销、Tab/换行、表格几何**完全解耦**：
 *    · 格内仍是原生 contenteditable 源码（不改 DOM 文本、不插节点、不动选区）；
 *    · 卡片挂在覆盖层盒子里（body 上的绝对定位层），不占排版流 ⇒ 表格不会因为它出现/消失跳动；
 *    · 渲染走正文同一个 renderMathHTML（同一份 tex→HTML 缓存），这里不写第二套渲染器。
 *  性能纪律（长表格滚动的既有契约不动）：
 *    · 只在**活动格 + 文本/光标真的变了**时重算；命中同一 tex 直接复用已挂的 KaTeX DOM；
 *    · 普通文本格、滚动、几何变化只做"跟随重定位"（改两个 style 值）或什么都不做；
 *      `cellMathState.tex` 为空时连 frame 都不排，全表零成本。
 *  与正文一致的两点：光标紧跟在收尾 `$` 之后（截图里"刚写完公式"的那一笔）认这条公式；
 *  移动到纯文本处不留下过期预览（cellMathTarget 对纯文本光标返回 null）。 */
const CELL_PREVIEW_MARGIN = 6;
/* 卡片状态（模块级，跨覆盖层生命周期）：
 *   key/tex/display —— 当前挂的是哪条公式；dom —— 已挂渲染的卡片元素本身（身份判定用它，
 *   不看父节点：父节点永远命中不了，那会让每帧都重建 KaTeX）；
 *   natural —— 该公式的**自然尺寸**（CSS 像素，量一次缓存到公式变化为止，绝不每帧写 max-content）；
 *   visible —— 卡片当前是否可 Visibility:visible。 */
let cellMathState = { key: '', tex: '', display: false, dom: null, rendered: false,
  natural: null, visible: false };
let cellMathFrame = 0;
/** 活动格当前该预览哪条公式（纯逻辑在 cell-math-preview.js，与正文共用 inline-format 扫描器）。
 *  【普通格快路径】先读一次纯文本：不含 `$` 的格直接返回，**不碰 DOM 选区**
 *  （cellDOMSelection 是每键路径上最贵的一步）。取出的一次文本就交给 cellMathTarget 复用。
 *  【混排格】格内公式已经是**排版原子**，源码只在打开的那一条上出现 ⇒ 卡片不再重复预览
 *  正在编辑的那条公式；光标落在已排版公式上时卡片由投影的 atom 自己承担（同一套 KaTeX 渲染）。 */
function cellMathCaret() {
  const edit = cellOverlay?.querySelector('.mp-cell-overlay-text');
  if (!cellEdit || !edit || !edit.isConnected) return null;
  const text = cellEditPlainText(edit);
  if (!text.includes('$')) return null; // 普通格：无公式 ⇒ 零 Range/零 offset/零目标判定
  const open = cellEdit.surface?.open ?? -1;
  if (open < 0) return null;
  const dom = cellDOMSelection(edit);
  // 有选区时不判定：与正文"只展开 head 所在那一个"同源，这里不叠卡片（也避免选区内反复重排）。
  if (!dom || dom.head !== dom.anchor) return null;
  return cellMathTarget(text, dom.head, cellPartsOf(text)[open] ?? null);
}
function ensureCellMathPreview() {
  if (!cellOverlay) return null;
  let card = cellOverlay.querySelector('.mp-cell-math-preview');
  if (!card) {
    card = document.createElement('div');
    card.className = 'mp-cell-math-preview';
    card.setAttribute('aria-hidden', 'true');
    card.setAttribute('contenteditable', 'false');
    card.addEventListener('mousedown', cellOverlayMathPointer, true);
    cellOverlay.appendChild(card);
  }
  return card;
}
/** A preview glyph addresses the currently open source span. Its scrollbars keep native input. */
function cellOverlayMathPointer(event) {
  const card = event.currentTarget;
  if (event.button !== 0 || !cellMathState.visible) return;
  if (event.target === card && card.classList.contains('is-interactive')) {
    const rect = card.getBoundingClientRect(), zoom = mpZoomOf(card) || 1;
    const onVertical = card.scrollHeight > card.clientHeight &&
      event.clientX >= rect.left + (card.clientLeft + card.clientWidth) * zoom;
    const onHorizontal = card.scrollWidth > card.clientWidth &&
      event.clientY >= rect.top + (card.clientTop + card.clientHeight) * zoom;
    if (onVertical || onHorizontal) return;
  }
  event.preventDefault();
  const edit = cellOverlay?.firstElementChild;
  if (!cellEdit || cellEdit !== cellMathState.owner || cellComposing || view?.composing ||
      !edit || card !== cellMathState.dom || !event.target.closest?.('.katex')) return;
  const part = cellMathCaret();
  if (part?.kind !== 'math' || part.from !== cellMathState.from || part.to !== cellMathState.to ||
      cellPreviewRenderKey(part) !== cellMathState.key) return;
  const offset = mathGlyphOffset(card, event, part.tex);
  if (offset == null) return;
  const pos = texOffsetToCell(part, offset);
  if (document.activeElement !== edit) edit.focus({ preventScroll: true });
  setCellDOMSelection(edit, pos, pos);
  syncCellSelection(edit);
}
function hideCellMathPreview() {
  const card = cellMathState.dom || cellOverlay?.querySelector('.mp-cell-math-preview');
  if (card) {
    // 隐形时收回交互权：卡片一旦不可见就绝不能再吃掉格子上的点击。
    if (card.classList.contains('is-interactive')) card.classList.remove('is-interactive');
    if (card.style.visibility !== 'hidden') card.style.visibility = 'hidden';
  }
  if (cellMathState.visible) view?.plugin(tableReorderPlugin)?.updatePreview(null);
  cellMathState.visible = false;
}
/** 目标消失（光标落到纯文本/选区/离开格）：隐藏并**丢弃**渲染节点。
 *  与"滚出可见带"分开：那种情况只隐藏、节点留着，滚回来仅重定位；
 *  这里是"这条公式不再被编辑"，留着节点只会让入口每次都白排一帧。 */
function clearCellMathPreview() {
  hideCellMathPreview();
  const card = cellMathState.dom || cellOverlay?.querySelector('.mp-cell-math-preview');
  if (card && card.firstChild) card.textContent = '';
  cellMathState = { key: '', tex: '', display: false, dom: null, rendered: false, natural: null, visible: false };
}
/** 卡片内容：key 变了才碰 KaTeX；同一公式重复进入只是"重新可见"，已挂的渲染节点原样保留。 */
function paintCellMathPreview(card, target) {
  const key = cellPreviewRenderKey(target);
  if (cellPreviewIsCurrent(cellMathState, key, card)) return false;
  card.textContent = '';
  card.classList.toggle('mp-cell-math-preview-display', target.display);
  const html = renderMathHTML(target.tex, target.display);
  if (html == null) {
    // 解析失败：退回源码（与正文同口径），不缓存、也不当作已渲染。
    card.textContent = target.tex;
    cellMathState = { key: '', tex: target.tex, display: target.display, dom: null,
      rendered: false, natural: null, visible: cellMathState.visible };
    return true;
  }
  const template = document.createElement('template');
  template.innerHTML = html;
  card.appendChild(template.content.cloneNode(true));
  cellMathState = { key, tex: target.tex, display: target.display, dom: card,
    rendered: !!card.firstChild, natural: null, visible: cellMathState.visible };
  return true;
}
/** 自然尺寸量一次即可：公式不变 + 缩放不变时内容尺寸不变。
 *  测量用 max-content，量完立刻还原（单帧内一次读写，不进每帧路径）；缩放变了才重量。
 *  返回值是**视觉像素**（getBoundingClientRect 口径，已含卡片自身的 zoom），与落位同单位。 */
function cellMathNaturalSize(card, zoom) {
  const cached = cellMathState.natural;
  if (cached && cached.zoom === zoom && cached.font === mathGeometryVersion) return cached;
  const width = card.style.width, maxHeight = card.style.maxHeight;
  card.style.width = 'max-content';
  card.style.maxHeight = 'none';
  const rect = card.getBoundingClientRect();
  card.style.width = width;
  card.style.maxHeight = maxHeight;
  const natural = { zoom, font: mathGeometryVersion, width: Math.max(1, rect.width), height: Math.max(1, rect.height) };
  cellMathState.natural = natural;
  return natural;
}
// Keep source-line geometry relative to the cell, so scrolling and moving
// the caret inside the same formula translate it without walking DOM ranges.
function cellMathAnchor(edit, part, rect, zoom) {
  let local = cellMathState.anchor;
  if (!local || local.part !== part || local.edit !== edit || local.width !== rect.width ||
      local.height !== rect.height || local.zoom !== zoom || local.padding !== edit.style.padding ||
      local.font !== mathGeometryVersion || local.content !== cellAtomContentSig) {
    const range = document.createRange();
    range.setStart(...cellPlainBoundary(edit, part.from, false));
    range.setEnd(...cellPlainBoundary(edit, part.to, true));
    let first, last;
    for (const line of range.getClientRects()) if (line.width && line.height) { first ??= line; last = line; }
    if (!first) return rect;
    local = cellMathState.anchor = {part, edit, width:rect.width, height:rect.height, zoom,
      padding:edit.style.padding, font:mathGeometryVersion, content:cellAtomContentSig,
      left:first.left-rect.left, right:first.right-rect.left, top:first.top-rect.top, bottom:last.bottom-rect.top};
  }
  return {left:rect.left+local.left, right:rect.left+local.right,
    top:rect.top+local.top, bottom:rect.top+local.bottom};
}
/** 量一次并落位。所有矩形先读齐，再写样式。
 *  公式没变时：零 KaTeX 工作、零重排（自然尺寸取自 cellMathState.natural 缓存，不再写 max-content）。
 *  只有两种情况只隐藏不清节点：整格滚出可见带（滚回来/改尺寸仅重定位）、临时失焦。 */
function previewCellMath() {
  cellMathFrame = 0;
  if (!view || !cellOverlay || cellOverlay.style.display === 'none') { clearCellMathPreview(); return; }
  const edit = cellOverlay?.querySelector('.mp-cell-overlay-text');
  // 失焦/组字：连节点一起收掉。半截 TeX 不该预览，也不该每键解析一次
  // （组字收尾由 compositionend 重算；失焦本身随后就会收场覆盖层）。
  if (!cellEdit || !edit || !document.hasFocus() || document.activeElement !== edit ||
      cellComposing || view.composing) { clearCellMathPreview(); return; }
  const target = cellMathCaret();
  if (!target) { clearCellMathPreview(); return; } // 纯文本光标/选区中：不留过期预览
  const cell = activeCellDOM();
  if (!cell) { clearCellMathPreview(); return; }
  const sc = view.scrollDOM, zoom = mpZoomOf(sc);
  const bounds = scrollViewportBounds(sc, zoom);
  const rect = cell.getBoundingClientRect();
  const frame = { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
  // 整格滚出可见带：只隐藏，渲染节点留着（滚回来/改尺寸时仅重定位，不重解析）。
  if (!cellPreviewOnscreen(frame, bounds)) { hideCellMathPreview(); return; }
  const column = previewColumnFrame(sc, view.contentDOM, zoom);
  if (!(column.right > column.left)) { hideCellMathPreview(); return; }
  const card = ensureCellMathPreview();
  if (!card) { clearCellMathPreview(); return; }
  paintCellMathPreview(card, target);
  cellMathState.owner = cellEdit;
  cellMathState.from = target.from;
  cellMathState.to = target.to;
  const anchor = cellMathAnchor(edit, target, rect, zoom);
  if (!cellPreviewOnscreen(anchor, bounds)) { hideCellMathPreview(); return; }
  const natural = cellMathNaturalSize(card, zoom);
  // 卡片挂在覆盖层盒子里（.cm-scroller 内 ⇒ 同样在 CSS zoom 上下文里），
  // 所以它和格子矩形的单位一致，都是**视觉像素**：直接喂给落位，不再换算。
  const placement = placeCellMathPreview({
    cell: anchor,
    bounds: { top: bounds.top + CELL_PREVIEW_MARGIN, bottom: bounds.bottom - CELL_PREVIEW_MARGIN },
    column,
    width: natural.width,
    height: natural.height,
  });
  if (!placement) { hideCellMathPreview(); return; }
  positionCellMathPreview(card, placement, zoom);
}
/** 可写区域：编辑带内、版心正文列（与正文浮动预览同一侧边留白口径）。 */
function previewColumnFrame(sc, content, zoom) {
  const sr = sc.getBoundingClientRect(), cr = content.getBoundingClientRect();
  const cs = getComputedStyle(content);
  const px = name => parseFloat(cs[name]) || 0;
  const left = Math.max(sr.left + sc.clientLeft * zoom,
    cr.left + (px('paddingLeft') + px('borderLeftWidth')) * zoom) + CELL_PREVIEW_MARGIN;
  const right = Math.min(sr.left + (sc.clientLeft + sc.clientWidth) * zoom,
    cr.right - (px('paddingRight') + px('borderRightWidth')) * zoom) - CELL_PREVIEW_MARGIN;
  return { left, right };
}
function positionCellMathPreview(card, placement, zoom) {
  const box = cellOverlay.getBoundingClientRect();
  const local = cellPreviewLocal(placement, { left: box.left, top: box.top }, zoom);
  if (!local) { clearCellMathPreview(); return; }
  const styles = {
    left: local.left + 'px', top: local.top + 'px',
    width: local.width + 'px', maxHeight: local.maxHeight + 'px',
    overflowX: placement.scrollX ? 'auto' : 'hidden',
    overflowY: placement.scrollY ? 'auto' : 'hidden',
  };
  for (const [key, value] of Object.entries(styles)) if (card.style[key] !== value) card.style[key] = value;
  // The card background only needs pointer input when its scrollbars are usable.
  const interactive = cellPreviewInteractive(placement, card);
  if (card.classList.contains('is-interactive') !== interactive) card.classList.toggle('is-interactive', interactive);
  if (card.style.visibility !== 'visible') card.style.visibility = 'visible';
  cellMathState.visible = true;
  view.plugin(tableReorderPlugin)?.updatePreview(card);
}
function scheduleCellMathPreview() {
  if (cellMathFrame) return;
  cellMathFrame = requestAnimationFrame(previewCellMath);
}
/** 输入/选区变化入口：合并成一次 rAF。普通格（无 `$`）连 frame 都不排。
 *  有卡片在屏幕上时无条件重算（公式可能被删/光标移走 ⇒ 该收掉），由 previewCellMath 清理。 */
function noteCellMathInput() {
  if (!view || !cellEdit) return;
  if (cellMathState.rendered || cellMathState.visible) { scheduleCellMathPreview(); return; }
  // 无卡片：一次 includes 判定即返回；有公式才进一步读光标并排帧。
  if (cellMathCaret()) scheduleCellMathPreview();
}
/** 滚动/几何变化入口：只在**有卡片时**跟随重定位（无卡片时零成本，长表格滚动路径不变）。 */
function followCellMathPreview() {
  if (cellMathState.rendered || cellMathState.visible) scheduleCellMathPreview();
}
/* 活动格覆盖层：落位 + （仅在真有 atom 时）超宽测量。
 *   · 样式副本的缓存键纳入 mathGeometryVersion：已加载字体之间切换/改字号时，
 *     即使格子尺寸不变也会重刷，避免"字体换了但覆盖层还用旧字"。
 *   · 纯文字格 / 已展开唯一公式的格：cellEdit.hasAtoms === false 是播种时写定的权威结果，
 *     直接跳过——不读 edit 的 computed style、不读 clientWidth、不碰 Range。 */
let cellOverlayTextEl = null;   /* 随 cellOverlay 生命周期；切格/重建时置 null */

function positionCellOverlay() {
  if (!view || !cellOverlay) return;
  const active = view.state.field(activeCellField, false);
  const cell = active && activeCellDOM();
  const source = cell && cell.querySelector('.mp-cell-source-size');
  const p = cell && source && readCellOverlayPlacement(view, cellOverlay, cell, source, mpZoomOf(view.scrollDOM));
  if (!p) {
    cellOverlay.style.display = 'none';
    cellOverlayTextEl = null;
    hideCellMathPreview();
    return;
  }
  if (cellOverlay.style.display !== 'block') cellOverlay.style.display = 'block';

  /* 样式副本：格子几何或排版代数变化时重刷。 */
  const key = [active.rowFrom, active.col, p.width, p.height, p.sx, p.sy, mathGeometryVersion].join(':');
  if (overlayStyledFor !== key) {
    overlayStyledFor = key;
    const cs = getComputedStyle(cell);
    for (const name of ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'textAlign', 'color']) {
      if (cellOverlay.style[name] !== cs[name]) cellOverlay.style[name] = cs[name];
    }
  }
  applyCellOverlayPlacement(cellOverlay, p);

  /* 无 atom ⇒ 没有任何东西需要测宽，连编辑面引用与样式都不取。 */
  if (cellEdit && cellEdit.hasAtoms === false) { followCellMathPreview(); return; }

  if (!cellOverlayTextEl || !cellOverlayTextEl.isConnected || cellOverlayTextEl.parentElement !== cellOverlay) {
    cellOverlayTextEl = cellOverlay.querySelector('.mp-cell-overlay-text');
  }
  const edit = cellOverlayTextEl;
  if (edit) {
    const es = getComputedStyle(edit);
    const avail = edit.clientWidth - parseFloat(es.paddingLeft || 0) - parseFloat(es.paddingRight || 0);
    syncCellAtomOverflow(edit, {
      sx: p.sx, avail: avail,
      contentSig: cellAtomContentSig,
      fontSig: mathGeometryVersion + '|' + es.fontSize + '|' + es.fontFamily,
    });
  }
  followCellMathPreview();
}
/** 激活/切换活动格：建覆盖层、播种源码文本、落焦点 */
function activateCellOverlay(rowFrom, col, cols, from, to, caretOffset, selectAll, sourceSelection, pointer) {
  stopCellPointerSelection();
  const payloads = embeddedImages(view.state, regionIndexField).filter(region => region.from >= from && region.to <= to);
  if (payloads.length) {
    const requested = sourceSelection || (selectAll ? { anchor: from, head: to } :
      { anchor: typeof caretOffset === 'number' ? from + caretOffset : payloads[0].editFrom });
    const selection = { anchor: safeImagePayloadPosition(payloads, requested.anchor),
      head: safeImagePayloadPosition(payloads, requested.head ?? requested.anchor) };
    deactivateCellOverlay();
    const oldEdit = cellOverlay?.querySelector('.mp-cell-overlay-text');
    if (oldEdit) oldEdit.textContent = '';
    view.dispatch({ effects: [setActiveCell.of(null), setTableSel.of(null)], selection,
      userEvent: 'select', annotations: Transaction.addToHistory.of(false) });
    view.focus();
    return;
  }
  const box = ensureCellOverlay();
  /* 【同步落点】激活会在本帧内重建编辑面并立即 positionCellOverlay；
     先清掉文本元素引用缓存，避免量到上一次的（可能已脱离文档的）节点。 */
  cellOverlayTextEl = null;
  const div = box.querySelector(".mp-cell-overlay-text");
  const mapped = mappedEditableCell(view ? view.state.doc.sliceString(from, to) : "");
  /* 【混排格】播种＝"文字照源码 + 未打开的公式照排版"，**不是**整格 textContent：
     旧实现把 `前文 $a_1$ 中间 $b^2$ 尾文` 全写成字面 ⇒ 用户看到"整格公式全露出"。
     打开哪一条由落点决定：指针落点（下面按坐标解析）先进公式就打开那一条，
     命令/搜索带来的源码落点同理；两端兜底与 cellMathTarget 同源。 */
  const previousPadding = cellEdit?.rowFrom === rowFrom && cellEdit.col === col &&
    cellEdit.epoch === view.state.field(regionIndexField).epoch ? cellEdit.padding : null;
  cellEdit = { text: mapped.text, padding: alignedCellPadding(mapped.text, previousPadding), from, to, col, cols, rowFrom, navigating: false,
    epoch: view.state.field(regionIndexField).epoch, hasAtoms: false, surface: null };
  const initialCaret = typeof caretOffset === 'number' ? cellTextOffset(mapped, Math.round(caretOffset))
    : (sourceSelection ? cellTextOffset(mapped, sourceSelection.head - from) : null);
  seedCellEditSurface(div, mapped.text, selectAll ? CELL_OPEN_ALL : cellProjectionOpen(mapped.text, initialCaret, false));
  const edit = cellEdit, ownedDoc = view?.state.doc;
  box.style.display = "block";
  resetCellProjectionState();
  updateCellSizer(div);
  positionCellOverlay();
  const focusIt = () => {
    if (cellEdit !== edit || view?.state.doc !== ownedDoc) return;
    div.focus({ preventScroll: true });
    if (sourceSelection) {
      setCellDOMSelection(div, cellTextOffset(mapped, sourceSelection.anchor - from),
        cellTextOffset(mapped, sourceSelection.head - from));
      syncCellSelection(div);
      return;
    }
    const rng = document.createRange();
    if (pointer) {
      const r = div.getBoundingClientRect();
      const x = Math.max(r.left + .5, Math.min(pointer.x, r.right - .5));
      const y = Math.max(r.top + .5, Math.min(pointer.y, r.bottom - .5));
      /* 点中的可能是**已排版公式**里的某个字形：先按正文同一套 tex→源码口径换算成格源码
         坐标（公式内部 → 精确 tex 位；公式两侧文字 → 该字符边界），再决定打开哪一条。
         公式原子不可编辑，所以绝不能把光标停进 KaTeX 子树里。 */
      // Resolve the source boundary before replacing the static cell, so
      // bold, code, escaped pipes and math share the same coordinate mapping.
      const pos = (pointer.source != null)
        ? cellTextOffset(mapped, pointer.source - from)
        : cellPointerTextPosition(div, x, y);
      if (pos != null) {
        /* 【includeStart=true】pos 已经是"点中这条公式"的**精确起点**（静态层 sourceMap 换算），
           不是"点在公式右侧的文字边界"，所以起点必须开；否则点在公式第一个字形上会打不开
           （pointer=true 的默认口径是"起点不开"，那是给"点收尾 $ 之后"用的）。 */
        const open = cellProjectionOpen(mapped.text, pos, false);
        if (open !== edit.surface?.open) seedCellEditSurface(div, mapped.text, open);
        setCellDOMSelection(div, pos, pos);
        syncCellSelection(div);
        return;
      }
    }
    // Command offsets are source coordinates; pointer entry uses the live DOM
    // above. Convert command offsets with the same escaped-pipe source codec.
    if (selectAll) {
      /* 【β1】Ctrl+E / 递进第 1 级：**全选**格内文本（不折叠）。
         折叠到末尾是"点格落点"口径，与"选格"是两件事 —— 判据锚 getSelection().toString() == 该格源码。
         混排格必须先摊成纯源码（上面已按 CELL_OPEN_ALL 播种），否则选区里会混进公式原子。 */
      setCellDOMSelection(div, 0, mapped.text.length);
    } else if (typeof caretOffset === "number") {
      const at = cellTextOffset(mapped, Math.round(caretOffset));
      setCellDOMSelection(div, at, at);
    } else {
      /* 【editing-3616】默认落点＝**可见内容末尾**，不是格源码段的原始末尾：尾部填充空白不可见，
         落在它后面再退格会吃空白。坐标与播种文本 mapped.text 同一映射口径。 */
      const at = mapped.text.length - edit.padding.right.length;
      setCellDOMSelection(div, at, at);
    }
    syncCellSelection(div);
  };
  focusIt();
  /* 【首帧预览】点格/键盘换格时 DOM 选区是程序化设的，selectionchange 不保证在
     覆盖层落位之后到；这里显式排一次，保证"点进去就在公式上"时卡片同帧出现。 */
  noteCellMathInput();
}
function deactivateCellOverlay() {
  /* 【组字交接】收掉覆盖层 = 把编辑面从用户手里拿走。A 格若还在组词未上屏，
     必须先按原格安全收尾（否则这段中文永远不会上屏，cellComposing 也会卡在 true）。
     放在最前面：此时 cellEdit 还是原格，会话里的 from/to 校验才成立。 */
  handoffCellComposition();
  stopCellPointerSelection();
  resetCellProjectionState();
  if (cellOverlay) cellOverlay.style.display = "none";
  cellOverlayTextEl = null;
  clearCellMathPreview();
  if (cellMathFrame) { cancelAnimationFrame(cellMathFrame); cellMathFrame = 0; }
  /* 覆盖层收起 ⇒ 下一轮必须重量（不继承上一格/上一文档的判定）。 */
  invalidateCellAtomMetrics();
  cellEdit = null;
  activeCellLayout = null;
  cellComposing = false;
  cellCompositionSession = null;
  overlayStyledFor = "";
  cellMeasureIntent = null;
  cellRevealIntent = null;
  if (cellPositionFrame) { cancelAnimationFrame(cellPositionFrame); cellPositionFrame = 0; }
}
// A source range inside a replacement table row needs its existing cell owner.
// Search and split navigation share the exact codec mapping and one history.
function activateSourceCellSelection(inputView) {
  if (view !== inputView) return false;
  if (inputView.state.readOnly) return false; // CAND-S1: reading mode keeps the source click non-editing
  const state = inputView.state, sel = state.selection.main;
  if (state.selection.ranges.length !== 1 || !tableContaining(state, sel.head)) return false;
  const line = state.doc.lineAt(sel.head);
  if (isSeparatorBody(line.text.slice(tableLead(line.text).off))) return false;
  const ranges = cellRangesOf(line);
  const col = ranges.findIndex(range => sel.from >= range[0] && sel.to <= range[1]);
  if (col < 0) return false;
  const [from, to] = ranges[col], mapped = mappedEditableCell(state.doc.sliceString(from, to));
  // Preserve native source ranges that cannot be represented in the cell DOM.
  if ([sel.anchor, sel.head].some(pos => cellSourceOffset(mapped, cellTextOffset(mapped, pos - from)) !== pos - from)) return false;
  inputView.dispatch({ effects: [setActiveCell.of({ rowFrom: line.from, col }), setTableSel.of(null)],
    annotations: Transaction.addToHistory.of(false) });
  activateCellOverlay(line.from, col, ranges.length, from, to, undefined, false,
    { anchor: sel.anchor, head: sel.head });
  return true;
}
// Search returns to the cell owner after CM's focus() finishes.
const searchCellFocus = EditorView.domEventHandlers({
  focus(event, inputView) {
    if (event.target !== inputView.contentDOM || !event.relatedTarget?.closest?.('.cm-search')) return false;
    queueMicrotask(() => {
      if (view !== inputView || !document.hasFocus() || document.activeElement !== inputView.contentDOM || !inputView.hasFocus) return;
      activateSourceCellSelection(inputView);
    });
    return false;
  },
});
/** 【β1】覆盖层路径的**统一落点收场**：跑一个 apply*（它内部已经 dispatch 了文档/选区），
 *  然后把活动格与覆盖层搬到它返回的落点上。返回 null（表外）⇒ 什么也不做；
 *  返回 rejected/stopped（表内但零改动）⇒ 只重定位、不换格。
 *  ⚠️【陈旧选区】点格只 dispatch setActiveCell、**不落 CM 选区**（tableCellClick 末尾 return true
 *  阻断了 CM6 的选区更新）⇒ 直接按选区判"在不在表内"会落在文首（老症状："点着格子按表格键没反应"）。
 *  所以先把 CM 光标落到**活动格起点**，再跑键位层核心。 */
function moveActiveCellByKey(run) {
  if (!view) return;
  primeTableGeometry(view, activeCellDOM());
  if (cellEdit) {
    const cur = view.state.selection.main;
    if (!(cur.head >= cellEdit.from && cur.head <= cellEdit.to)) {
      view.dispatch({ selection: EditorSelection.cursor(cellEdit.from) });
    }
  }
  let dest = null;
  try { dest = run(); } catch (err) { console.error("[mp] 表格键位执行失败：", err); }
  if (!dest) return;
  if (dest.rejected || dest.stopped) { positionCellOverlay(); return; }
  const rowFrom = dest.rowFrom, col = dest.col;
  const line = view.state.doc.lineAt(rowFrom);
  const ranges = cellRangesOf(line);
  primeTableGeometry(view, view.contentDOM.querySelector(`.mp-row [data-mp-row="${rowFrom}"]`));
  view.dispatch({ effects: setActiveCell.of({ rowFrom, col }) });
  const range = ranges[col];
  if (range) {
    const caret = Number.isInteger(dest.pos) ? dest.pos - range[0] : undefined;
    activateCellOverlay(rowFrom, col, ranges.length, range[0], range[1], caret);
  }
  else deactivateCellOverlay();
}
/* ══ β1 选择层级（格 → 行 → 列 → 整表 → 全文档）══
 *  为什么**不**把 sel 塞进 activeCellField（`REVIEW-BETA.md` §3.1 的架构级反例）：
 *   行/列/整表三级必须**关掉覆盖层**，而关掉覆盖层（display:none）会让那个 contenteditable 失焦
 *   ⇒ blur 处理器同步 dispatch setActiveCell(null) ⇒ 刚设好的 sel 被一起清空、递进阶梯原地归零。
 *   所以另开一个与活动格**解耦**的 StateField（tableDecorations 同时读两个 field）。
 *  行/列/整表的高亮**不能靠原生选区**：表格源码行被 block widget 整行替换，那些选区在屏幕上不可见
 *  （`BETA-KEYS.md` §1.3-①）⇒ 只能走 widget DOM 的 class（.mp-sel-row / .mp-sel-col / .mp-sel-table）。
 *
 *  已知取舍（判据里锚住，不假装没有）：
 *   · 列层级没有线性文本选区可表达（CM6 只有线性选区）⇒ 文本选区收在当前格，"复制本列"必须是命令；
 *     Ctrl+C 在列层级给的是**当前格源码**（K20 的红侧就是这条）；
 *   · 整表层级 Ctrl+X 会删掉整块（可撤销），与"表消失"同义 —— 行层级的 Ctrl+X 另走"删除本行"
 *     （见 docSourceClipboard.cut 的 rowCut 分支：直接 replaceSelection 会把表切成"只剩表头"）。 */
const setTableImeTail = StateEffect.define();
const tableImeTailField = StateField.define({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setTableImeTail)) value = effect.value;
    if (!value || tr.state.readOnly) return null;
    if (tr.docChanged) {
      let changedBeforeTail = false;
      tr.changes.iterChangedRanges((from) => { if (from < value.from) changedBeforeTail = true; });
      if (changedBeforeTail) return null;
    }
    return value;
  },
});
const setMovedTableSel = StateEffect.define(); // owner coordinates in the reordered document
const setTableSel = StateEffect.define(); // { kind, rowFrom, col } | null
const tableSelectionField = StateField.define({
  create: () => null,
  update(value, tr) {
    let v = value, explicit = false, afterChange = false;
    for (const e of tr.effects) {
      if (e.is(setTableSel) || e.is(setMovedTableSel)) {
        v = e.value; explicit = true; afterChange = e.is(setMovedTableSel);
      }
    }
    if (!v) return null;
    if (tr.docChanged && !afterChange) {
      const rowFrom = tr.changes.mapPos(v.rowFrom, 1);
      const tables = tableTablesOf(tr.state);
      if (!tables.some((t) => rowFrom >= t.from && rowFrom <= t.to)) return null;   // 表没了/变形 ⇒ 收场
      v = { ...v, rowFrom };
    }
    /* 【#34·2026-10-18 实测缺陷】表级状态只由 setTableSel 清除，而"点表外正文"只改选区 ⇒
       field 残留，tableSelInputGuard 会把表外键入按记住的格搬回格内：
       实测行级选择后点段落打 X，字符落进 | Xa1 | a2 |、正文不变（focused-48）。
       修法：没有显式 setTableSel 的选区变化，必须仍与该层级应有的选区逐字一致，否则收场。 */
    if (!explicit && tr.selection) {
      const line = tr.state.doc.lineAt(v.rowFrom);
      const ranges = cellRangesOf(line);
      const r = ranges[Math.max(0, Math.min(v.col, ranges.length - 1))];
      let want = null;
      if (v.kind === "row") want = { from: line.from, to: line.to };
      else if (v.kind === "cell" || v.kind === "col") want = r ? { from: r[0], to: r[1] } : null;
      else if (v.kind === "table") {
        const tb = tableTablesOf(tr.state).find((t) => v.rowFrom >= t.from && v.rowFrom <= t.to);
        want = tb ? { from: tb.from, to: tb.to } : null;
      }
      const sel = tr.selection.main;
      if (!want || sel.from !== want.from || sel.to !== want.to) return null;
    }
    return v;
  },
});
function tableTablesOf(state) { try { return state.field(tableDataField) || []; } catch { return []; } }

/** 当前表目标：**活动格优先**（点格不落 CM 选区 —— 只看选区会落到文首），否则看 CM 选区。 */
function tableTargetOf(state) {
  const tables = tableTablesOf(state);
  const hit = (pos) => tables.find((t) => pos >= t.from && pos <= t.to) || null;
  const active = state.field(activeCellField, false);
  if (active) {
    const tb = hit(active.rowFrom);
    if (tb) return { table: tb, rowFrom: active.rowFrom, col: active.col, viaOverlay: true };
  }
  const head = state.selection.main.head;
  const tb = hit(head);
  if (!tb) return null;
  let line = state.doc.lineAt(head);
  /* 分隔行没有自己的 td（它被表头 widget 吃掉了）⇒ 落到分隔行时按表头行算，否则覆盖层无处可放。 */
  if (isSeparatorBody(line.text.slice(tableLead(line.text).off)) && line.number > 1) line = state.doc.line(line.number - 1);
  const ranges = cellRangesOf(line);
  let col = 0;
  for (let i = 0; i < ranges.length; i++) if (head >= ranges[i][0]) col = i;
  return { table: tb, rowFrom: line.from, col, viaOverlay: false };
}

/** Ctrl+E / 递进第 1 级：打开覆盖层并**全选**格内文本。
 *  ⚠️ 不能用 activateCellOverlay 的默认收尾（它 selectNodeContents 之后 collapse(false) ⇒ 光标折到格尾，
 *  那是"点格落点"口径）；全选与否是**两件事**，判据锚的是 getSelection().toString() == 该格源码。
 *  ⚠️ 第 1 级**也要把 kind 记进 field**：不记的话下一次 Ctrl+A 读到 null 又回到"格"级 —— 递进卡死。 */
function selectCellText() {
  if (!view) return false;
  const t = tableTargetOf(view.state);
  if (!t) return false;
  const line = view.state.doc.lineAt(t.rowFrom);
  const ranges = cellRangesOf(line);
  if (!ranges.length) return false;
  const col = Math.max(0, Math.min(t.col, ranges.length - 1));
  const r = ranges[col];
  view.dispatch({ effects: [setActiveCell.of({ rowFrom: t.rowFrom, col }), setTableSel.of({ kind: "cell", rowFrom: t.rowFrom, col })] });
  activateCellOverlay(t.rowFrom, col, ranges.length, r[0], r[1], undefined, true);
  return true;
}

/** 设/清选择层级。行、列、整表三级都要**先关覆盖层**（顺序写死：
 *  navigating=true → dispatch(setActiveCell null) → deactivateCellOverlay → view.focus()）。 */
function setSelLevel(kind, target) {
  if (!view) return false;
  const t = target || tableTargetOf(view.state);
  if (!t) return false;
  if (kind === "cell") return selectCellText();
  const st = view.state;
  const line = st.doc.lineAt(t.rowFrom);
  const ranges = cellRangesOf(line);
  const col = Math.max(0, Math.min(t.col, Math.max(0, ranges.length - 1)));
  let sel;
  if (kind === "row") sel = EditorSelection.range(line.from, line.to);
  /* 列层级：CM6 只有线性选区，"第 k 列"在源码里不是连续区间 ⇒ 文本选区**收在当前格**
     （整格区间，不是折叠光标 —— 折叠的话 Ctrl+C 会走 CM 的"复制整行"约定，给出的是整行源码）。 */
  else if (kind === "col") { const r = ranges[col]; sel = r ? EditorSelection.range(r[0], r[1]) : EditorSelection.cursor(line.from); }
  else sel = EditorSelection.range(t.table.from, t.table.to);
  if (cellEdit) cellEdit.navigating = true;                 // 【死开关用起来】挡住 blur 收场
  view.dispatch({ selection: sel, effects: [setTableSel.of({ kind, rowFrom: t.rowFrom, col }), setActiveCell.of(null)] });
  deactivateCellOverlay();
  view.focus();
  return true;
}

/** Ctrl+A 递进：无 → 格 → 行 → 列 → 整表 → 全文档（到顶再按＝让原生 selectAll 接手，**不循环回格**）。 */
function cycleTableSelection() {
  if (!view) return false;
  const st = view.state;
  const main = st.selection.main;
  if (main.from === 0 && main.to === st.doc.length) return false;   // 已是全文档 ⇒ 幂等，让原生接手
  const t = tableTargetOf(st);
  if (!t) return false;                                             // 表外 ⇒ 逐字节不变（原生全选）
  const cur = st.field(tableSelectionField, false);
  const kind = cur ? cur.kind : null;
  if (!kind) return setSelLevel("cell", t);
  if (kind === "cell") return setSelLevel("row", t);
  /* 【列号必须沿用**记下来的那一格**】行层级那一拍会把活动格清掉（关覆盖层），下一拍再按选区
     反推会落到"行尾那个格"（用户点的是 b1，反推出来是 c1）⇒ 行→列、列→整表都带上 rowFrom/col。 */
  if (kind === "row") return setSelLevel("col", { table: t.table, rowFrom: cur.rowFrom, col: cur.col });
  if (kind === "col") return setSelLevel("table", { table: t.table, rowFrom: cur.rowFrom, col: cur.col });
  view.dispatch({ selection: EditorSelection.range(0, st.doc.length), effects: setTableSel.of(null) });
  return true;
}

/** 行/列/整表层级下**用户打字**：先把表级状态清掉、把选区折叠到该格**内容起点**再放行
 *  （不然一个看不见的按键会插到 line.from 上、把表行结构改掉 —— `REVIEW-BETA.md` §3.5）。 */
const tableSelectionTextInput = EditorView.domEventHandlers({
  beforeinput(event, target) {
    const state = target.state, selected = state.field(tableSelectionField, false);
    if (state.readOnly || target.compositionStarted || event.isComposing || !event.cancelable ||
        event.inputType !== 'insertText' || typeof event.data !== 'string' || !event.data ||
        !selected || selected.kind === 'cell' || tableTablesOf(state).at(-1)?.to !== state.doc.length) return false;
    // The EOF carrier is a DOM input position; the logical table selection remains
    // the command target. Route the actual text before DOM diffing can include the row.
    event.preventDefault();
    target.dispatch({ ...state.replaceSelection(event.data), userEvent: 'input.type' });
    return true;
  },
});
const tableSelInputGuard = EditorState.transactionFilter.of((tr) => {
  const cur = tr.startState.field(tableSelectionField, false);
  /* 【#12 收窄·2026-10-17】守卫只承行/列/整表层级：格级选区下的替换是正常编辑，放行后行数才不会被改写掉。 */
  if (!cur || cur.kind === 'cell' || !tr.docChanged) return tr;
  /* 退格/删除也必须走本守卫（见下面的 deleted 分支）：delete.selection 不属于 input 事件族。 */
  /* 【表格命令不许被当键入改写·2026-10-17 实测缺陷 TBL-5b】rewriteTable / 删除表格 / 设对齐的事务
     都带 userEvent:'input.table'，而 isUserEvent("input") 对它**为真** ⇒ 行/列层级下任何表格命令
     都被本守卫"把输入搬进该格"整体改写：实测 Ctrl+Enter 插行得到 8 行、3 条分隔行 ——
     整张新表被塞进那条行级选区，后面的原表还在（文档被写坏）。
     同理 input.format：格内 Ctrl+B 的包裹事务也被改写成"在格内容起点插入 **a2**"，于是原文本没被
     替换、文档变成 **a2**a2。命令自己已经给出正确终态（含选区），守卫只承键入与删除。 */
  /* 【#37·2026-10-18 实测缺陷 N1】查找面板的 Replace / Replace-All 用 userEvent:'input.replace'
     （isUserEvent("input") 对它为真）⇒ 行级/整表级选择下整笔替换事务被守卫搬成
     "把 N 个替换文本串成一条插进格首"：实测 2 处 foo 一个都没被替换、格变成 | ZZZZa1 | a2 |。
     替换命令自己给出正确 changes（与表格命令同族），放行；选区收场由 #34 的选区一致性检查兜住。 */
  if (tr.isUserEvent("input.table") || tr.isUserEvent("input.format") || tr.isUserEvent("input.replace")) return tr;
  if (!(tr.isUserEvent("input") || tr.isUserEvent("delete"))) return tr;
  /* 【#36·2026-10-18】改写事务必须继承原 userEvent：命令族（input.emoji / input.paste 等）
     不能被改写成 input.type —— 否则会和紧邻键入并进同一撤销组（CAND-5 已验"表情单独一组"）；
     原生键入的 userEvent 本来就是 input.type，语义完全不变。 */
  const srcEvent = tr.annotation(Transaction.userEvent) || "input.type";
  let at = tr.startState.selection.main.head;
  try {
    const line = tr.startState.doc.lineAt(cur.rowFrom);
    const ranges = cellRangesOf(line);
    const r = ranges[Math.max(0, Math.min(cur.col, ranges.length - 1))];
    if (r) { const seg = line.text.slice(r[0] - line.from, r[1] - line.from); at = r[0] + (seg.length - seg.trimStart().length); }
  } catch { /* 算不出来就用原 head */ }
  /* 【改写而不是只折叠·2026-10-17 实测缺陷】旧实现返回数组 [「{selection, effects}」, tr]：
     CM6 把后一个 spec 的 changes 按绝对位置合进来 ⇒ 实测“表格行级选区 + 键入”**既没删掉选区、
     也没落在格内**：字符被插到表格**下方**的新行里（#12）。
     现在按本函数注释的既定契约自己发一次事务。 */
  let inserted = "", deleted = false;
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, ins) => { inserted += ins.toString(); if (toA > fromA) deleted = true; });
  if (inserted) {
    return { changes: { from: at, insert: inserted }, selection: EditorSelection.cursor(at + inserted.length), effects: setTableSel.of(null), userEvent: srcEvent };
  }
  if (deleted) {
    /* 【退格/删除同样不能毁表·2026-10-17 实测缺陷】改前门禁只认 input* 事件族，而 CM6 对
       "退格删掉一个非空选区"发的是 delete.selection ⇒ 守卫完全绕过：实测行级选区 30..41
       按 Backspace/Delete，整行数据被删掉、表被切成两段（TBL-2，S2 数据丢失）。
       口径与 Ctrl+X 的 row-delete 守卫一致：不删源码，只把表级状态收场、光标回到该格内容起点。 */
    return { selection: EditorSelection.cursor(at), effects: setTableSel.of(null) };
  }
  return { selection: EditorSelection.cursor(at), effects: setTableSel.of(null) };
});

/** 行层级的剪切判定：选区**正好是某一条完整表行**（[line.from, line.to]）且在表块里。 */
function isFullTableRowSelection(st) {
  const ranges = st.selection.ranges;
  if (ranges.length !== 1 || ranges[0].empty) return false;
  const r = ranges[0];
  let line;
  try { line = st.doc.lineAt(r.from); } catch { return false; }
  if (r.from !== line.from || r.to !== line.to) return false;
  return tableTablesOf(st).some((t) => line.from >= t.from && line.to <= t.to);
}

const tableRowSourceRanges = new WeakMap();
function tableBlockCellRanges(state, block) {
  // Each parser row owns its cells array, including the whitespace and escapes
  // in its original source. mapTables retains it only for untouched rows.
  const cacheable = !state.field(tableImeTailField, false);
  const known = cacheable && tableRowSourceRanges.get(block.cells);
  if (known) {
    const delta = block.from - known.from;
    return delta ? known.ranges.map(([a, b]) => [a + delta, b + delta]) : known.ranges;
  }
  const line = state.doc.lineAt(block.from);
  const ranges = cellRangesOf(line.to > block.to
    ? { from: line.from, text: line.text.slice(0, block.to - line.from) } : line);
  if (cacheable) tableRowSourceRanges.set(block.cells, { from: block.from, ranges });
  return ranges;
}
function tableRowWidgetFor(state,tb,block,isHeader,region) {
  const active = state.field(activeCellField);
  const freeze = state.field(tablePointerFreezeField, false);
  const srcSel = !!freeze && !freeze.cellDrag && blockHasSelectedText(state, block);
  const sel = state.field(tableSelectionField, false);
  /* 【β1】行/列/整表的高亮只能靠 widget DOM 的 class（源码行被 block widget 整行替换，
     原生选区在屏幕上不可见）⇒ 把选择状态编成一个短 key 传给 widget，由它在 toDOM 里落 class。 */
  const selKey = sel ? sel.kind + ":" + sel.rowFrom + ":" + sel.col : "";
  const ranges = tableBlockCellRanges(state, block);
  if (!ranges.length) return null;
  const activeCol = active && active.rowFrom === block.from ? active.col : -1;
  return new TableRowWidget(isHeader ? tb.headerBlock.cells : block.cells, tb.widths, isHeader, ranges, block.from, activeCol,
    tb.headerBlock.qDepth || 0, block.lead || 0, tb.allocation || tb.weights || null, selKey, tb.aligns || null, region, tableRowGeometry(state,tb,block,isHeader,region), srcSel);
}
// Native source ranges need real DOM text at every table-block endpoint without a cell/table owner.
function sourceTableBlockRange(state, previous = null) {
  if (state.readOnly || state.field(activeCellField, false) || state.field(tableSelectionField, false) ||
      state.selection.ranges.length !== 1) return null;
  const tables = state.field(tableDataField);
  if (!tables.length) return null;
  const sel = state.selection.main;
  const tail = state.field(tableImeTailField, false);
  if (tail && sel.from >= tail.from) return null;
  // scanTables and mapTables retain ordered, disjoint table and row source ranges.
  let lo = 0, hi = tables.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (tables[mid].to < sel.from) lo = mid + 1;
    else hi = mid;
  }
  const firstTable = lo;
  if (firstTable === tables.length || tables[firstTable].from > sel.to) return null;
  lo = firstTable; hi = tables.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (tables[mid].from <= sel.to) lo = mid + 1;
    else hi = mid;
  }
  const lastTable = lo - 1;
  const blockAt = (table, index) => index ? table.rows[index - 1] : table.headerBlock;
  const first = tables[firstTable], last = tables[lastTable];
  lo = 0; hi = first.rows.length + 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (blockAt(first, mid).to < sel.from) lo = mid + 1;
    else hi = mid;
  }
  const firstIndex = lo;
  if (firstIndex > first.rows.length) return null;
  const firstBlock = blockAt(first, firstIndex);
  lo = 0; hi = last.rows.length + 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (blockAt(last, mid).from <= sel.to) lo = mid + 1;
    else hi = mid;
  }
  const lastIndex = lo - 1;
  if (lastIndex < 0 || (firstTable === lastTable && firstIndex > lastIndex)) return null;
  const lastBlock = blockAt(last, lastIndex);
  if (firstBlock.from > lastBlock.to || firstBlock.to < sel.from || firstBlock.from > sel.to ||
      lastBlock.to < sel.from || lastBlock.from > sel.to) return null;
  if (previous && previous.from === firstBlock.from && previous.to === lastBlock.to) return previous;
  return { from: firstBlock.from, to: lastBlock.to };
}
// Keep a pointer-created range in Markdown coordinates, including after release.
// Source navigation and a later independent selection choose their own projection.
const renderedTableSelection = StateField.define({
  create: () => false,
  update(held, tr) {
    const sel = tr.newSelection;
    if (tr.docChanged || sel.main.empty || sel.ranges.length !== 1 || tr.state.readOnly ||
        tr.state.field(activeCellField, false) || tr.state.field(tableSelectionField, false) ||
        tr.state.field(tableImeTailField, false)) return false;
    const gesture = tr.state.field(tablePointerFreezeField, false);
    if (gesture?.cellDrag) return true;
    if (!tr.selection || tr.startState.selection.eq(sel)) return held;
    if (gesture && !gesture.range && tr.isUserEvent('select.pointer'))
      return held || !!sourceTableBlockRange(tr.state);
    return held && tr.isUserEvent('select') && sel.main.anchor === tr.startState.selection.main.anchor &&
      !tr.isUserEvent('select.search');
  },
});
const tableSourceRangeField = StateField.define({
  create(state) { return sourceTableBlockRange(state); },
  update(value, tr) {
    if (tr.state.field(renderedTableSelection, false)) return null;
    /* A pure readonly->editable reconfigure keeps the null value: the old
     * selection must not infer a source range at exit. */
    if (!tr.docChanged && !tr.selection && tr.startState.readOnly && !tr.state.readOnly) return value;
    if (!tr.docChanged && !tr.selection && tr.startState.readOnly === tr.state.readOnly &&
        tr.startState.field(activeCellField) === tr.state.field(activeCellField) &&
        tr.startState.field(tableSelectionField) === tr.state.field(tableSelectionField) &&
        tr.startState.field(tableImeTailField) === tr.state.field(tableImeTailField) &&
        tr.startState.field(renderedTableSelection, false) === tr.state.field(renderedTableSelection, false) &&
        tr.startState.field(tableDataField) === tr.state.field(tableDataField)) return value;
    return sourceTableBlockRange(tr.state, value);
  },
});
/* ── 指针手势期冻结表格投影（A′）──
 * 拖动时行 widget 与源码行互换会改块高；块高一变，同一屏幕点的 hit-test 就跨到相邻
 * 块边界（CM6 对 block widget 只返回 from/to）⇒ range 收缩/展开闭环 = 高频抖动。
 * 公式族已用 region-session 的 display 边界滞回收口；表格的源码显形本身是“选区端点
 * 要真文本”的既有契约，不能一刀切保持渲染 ⇒ 手势期冻结**有效投影**、用选中色覆盖
 * 真实选区（不改变任何几何），抬手后解冻；desired（tableSourceRangeField）仍是今天
 * 那条精确规则。只改显示：不动 selection / 文档 / 历史。
 * 冻结入口是 mouseSelectionStyle facet：排在 floatingSelectionStyle 之前，保证在 CM6
 * 首笔选区 dispatch 之前完成；点格由 tableCellClick 先返回 true，不会走到这里。 */
const setTablePointerFreeze = StateEffect.define();
let tableFreezeToken = 0;
const tablePointerFreezeField = StateField.define({
  create: () => null,
  update(value, tr) {
    let frozen = value;
    for (const effect of tr.effects) if (effect.is(setTablePointerFreeze)) frozen = effect.value;
    if (!frozen) return null;
    /* 守卫一旦成立（外部编辑/只读/活动格/表级选择/IME tail/多选区），冻结立即失效；
       desired 自己的 null 守卫一行不动。 */
    if (tr.docChanged || tr.state.readOnly || tr.state.field(activeCellField, false) ||
        tr.state.field(tableSelectionField, false) || tr.state.field(tableImeTailField, false) ||
        tr.state.selection.ranges.length !== 1) return null;
    return frozen;
  },
});
/** 冻结期的有效源码范围：冻结值优先，否则读今天的 desired。所有可见消费者读它。 */
function tableEffectiveSource(state) {
  const frozen = state.field(tablePointerFreezeField, false);
  return frozen ? frozen.range : state.field(tableSourceRangeField, false);
}
/** 闭合端点不参与着色：块里至少要有 1 个被选中的字符（与选区命中口径一致）。 */
function blockHasSelectedText(state, block) {
  const sel = state.selection.main;
  return !sel.empty && sel.from < block.to && sel.to > block.from;
}
const tablePointerFreezeStyle = EditorView.mouseSelectionStyle.of((owner, down) => {
  if (!down || down.button !== 0 || owner.state.readOnly) return null;
  const state = owner.state;
  if (state.field(activeCellField, false) || state.field(tableSelectionField, false) ||
      state.field(tableImeTailField, false) || state.selection.ranges.length !== 1) return null;
  const token = ++tableFreezeToken;
  const range = state.field(tableSourceRangeField, false);
  owner.dispatch({ effects: setTablePointerFreeze.of({ token, range }),
    annotations: Transaction.addToHistory.of(false) });
  return null;   // 选区样式交回默认/后续 facet
});
/* 解冻：mouseup 的微任务（保证 CM6 MouseSelection.up 的 final select 已派发）。
 * Escape 不解冻（CM 的拖选不由 Escape 结束）；doc 变化/守卫由 field 自己清。
 * 文档级监听保证在编辑器外松开也能收场；buttons===0 的 mousemove 兜底漏掉的 mouseup。 */
const tablePointerFreezeLifecycle = ViewPlugin.fromClass(class {
  constructor(owner) {
    this.owner = owner;
    this.document = owner.dom.ownerDocument;
    this.release = () => {
      const frozen = owner.state.field(tablePointerFreezeField, false);
      if (!frozen) return;
      const token = frozen.token;
      queueMicrotask(() => {
        if (!owner.dom.isConnected) return;
        const current = owner.state.field(tablePointerFreezeField, false);
        if (!current || current.token !== token) return;
        owner.dispatch({ effects: setTablePointerFreeze.of(null), annotations: Transaction.addToHistory.of(false) });
      });
    };
    this.move = event => { if (event.isTrusted && !(event.buttons & 1)) this.release(); };
    this.visibility = () => { if (this.document.visibilityState === "hidden") this.release(); };
    const doc = this.document;
    doc.addEventListener("mouseup", this.release, true);
    doc.addEventListener("pointercancel", this.release, true);
    doc.addEventListener("contextmenu", this.release, true);
    doc.addEventListener("compositionstart", this.release, true);
    doc.addEventListener("mousemove", this.move, true);
    doc.addEventListener("visibilitychange", this.visibility, true);
    window.addEventListener("blur", this.release);
  }
  destroy() {
    const doc = this.document;
    doc.removeEventListener("mouseup", this.release, true);
    doc.removeEventListener("pointercancel", this.release, true);
    doc.removeEventListener("contextmenu", this.release, true);
    doc.removeEventListener("compositionstart", this.release, true);
    doc.removeEventListener("mousemove", this.move, true);
    doc.removeEventListener("visibilitychange", this.visibility, true);
    window.removeEventListener("blur", this.release);
  }
});
// Only changes to an actual source projection or a generic pointer freeze
// invalidate table widgets. A rendered cell drag can finish without rebuilding them.
const tableWidgetSource = StateField.define({
  create: state => ({source:state.field(tableSourceRangeField), freeze:null}),
  update(previous, tr) {
    const gesture = tr.state.field(tablePointerFreezeField);
    const freeze = gesture?.cellDrag ? null : gesture;
    const source = gesture?.cellDrag ? null : tr.state.field(tableSourceRangeField);
    return previous.source === source && previous.freeze === freeze ? previous : {source, freeze};
  },
});
const cellDragTint = ViewPlugin.fromClass(class {
  constructor(owner) { this.owner = owner; this.frame = 0; this.painted = new Set(); this.cells = null; this.pending = null; }
  preview(range) {
    if (range === this.pending) return;
    this.pending = range;
    if (!this.frame) this.frame = requestAnimationFrame(() => this.paint());
  }
  update(update) {
    const held = update.state.field(renderedTableSelection);
    if (!held && !this.painted.size && !this.frame) return;
    if (!held || update.viewportChanged || update.geometryChanged || update.docChanged ||
        update.startState.field(activeCellField) !== update.state.field(activeCellField)) this.cells = null;
    if (held && this.cells && update.startState.selection.eq(update.state.selection)) return;
    if (!this.frame) this.frame = requestAnimationFrame(() => this.paint());
  }
  paint() {
    this.frame = 0;
    const next = new Set(), state = this.owner.state;
    if (state.field(renderedTableSelection)) {
      const sel = this.pending || state.selection.main;
      this.cells ??= Array.from(this.owner.contentDOM.querySelectorAll('table.mp-row [data-mp-from]'),
        el => ({el, from:Number(el.dataset.mpFrom), to:Number(el.dataset.mpTo)}));
      let lo = 0, hi = this.cells.length;
      while (lo < hi) {
        const mid = (lo+hi) >>> 1;
        if (this.cells[mid].to <= sel.from) lo = mid+1; else hi = mid;
      }
      for (let i=lo; i<this.cells.length && this.cells[i].from < sel.to; i++) next.add(this.cells[i].el);
    }
    for (const cell of this.painted) if (!next.has(cell)) cell.classList.remove('mp-cell-drag-selected');
    for (const cell of next) if (!this.painted.has(cell)) cell.classList.add('mp-cell-drag-selected');
    this.painted = next;
  }
  destroy() { cancelAnimationFrame(this.frame); }
});
const tableDecorations = EditorView.decorations.compute([tableDataField, activeCellField, tableSelectionField, tableWidgetSource, tableImeTailField], (state) => {
  const out = [];
  const source = tableEffectiveSource(state);
  const tail = state.field(tableImeTailField);
  for (const tb of tail ? tail.tables : state.field(tableDataField)) {
    const mk = (block, isHeader) => {
      if (source && block.from >= source.from && block.to <= source.to) return;
      const widget = tableRowWidgetFor(state,tb,block,isHeader,regionAt(tail ? tail.regions : state.field(regionIndexField),block.from,'table'));
      if (!widget) return;
      out.push(Decoration.replace({
        widget,
        block: true,
        inclusiveEnd: !(tail || (state.field(tableSelectionField)?.kind !== 'cell' && state.field(tableSelectionField))) || block.to !== (tail ? tail.from : state.doc.length),
      }).range(block.from, block.to));
    };
    mk(tb.headerBlock, true);
    for (const row of tb.rows) mk(row, false);
  }
  return Decoration.set(out, true);
});
/** 点单元格 → 激活格内编辑（覆盖层在 body 上；无格归属的原生表格范围显示对应源码） */
// Editor content uses selection, clipboard and insertion commands. Native drag
// transport is disabled here before CM or editable overlay drop handlers run.
// Never cancel dragenter: accepting it can inherit a stale native MOVE result.
const editorContentDragDisabled = ViewPlugin.fromClass(class {
  constructor(owner) {
    this.owner = owner; this.document = owner.dom.ownerDocument;
    this.capture = event => {
      if (!this.contains(event.target)) return;
      if (event.type === 'dragenter') { event.stopImmediatePropagation(); return; }
      if (event.type !== 'dragstart') {
        try { if (event.dataTransfer) event.dataTransfer.dropEffect = 'none'; } catch { /* Refusal does not read or rewrite the payload. */ }
      }
      event.preventDefault(); event.stopImmediatePropagation();
    };
    for (const type of ['dragstart', 'dragenter', 'dragover', 'drop']) this.document.addEventListener(type, this.capture, true);
  }
  contains(target) {
    if (!this.owner.dom.isConnected || !target) return false;
    if (this.owner.dom.contains(target)) return true;
    if (ownsCellOverlay(this.owner, cellOverlay) && cellOverlay?.contains(target)) return true;
    const element = target.nodeType === 1 ? target : target.parentElement;
    return target.ownerDocument === this.document && !!element?.closest?.('.mp-split-pane .cm-editor');
  }
  destroy() {
    for (const type of ['dragstart', 'dragenter', 'dragover', 'drop']) this.document.removeEventListener(type, this.capture, true);
  }
});

// Blank gutter beside a rendered row of the active table has no native text caret. Keep the
// existing cell owner; real text, modified selection and near cells retain
// their normal paths. This view's capture listener also covers scrollDOM.
const cellBackgroundClick = ViewPlugin.fromClass(class {
  constructor(owner) {
    this.owner = owner;
    this.down = event => {
      const edit = cellEdit, div = cellOverlay?.querySelector('.mp-cell-overlay-text');
      if (!event.isTrusted || event.defaultPrevented || event.button !== 0 || event.buttons !== 1 || event.detail !== 1 ||
          event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || view !== owner || owner.state.readOnly ||
          cellComposing || owner.composing || !edit || edit.navigating || !div || document.activeElement !== div ||
          !document.hasFocus() || !cellDOMSelection(div) || cellOverlay.style.display === 'none') return;
      const sc = owner.scrollDOM;
      if (event.target !== sc && event.target !== owner.contentDOM) return;
      const active = owner.state.field(activeCellField, false), selection = owner.state.selection;
      if (!active || active.rowFrom !== edit.rowFrom || active.col !== edit.col ||
          edit.epoch !== owner.state.field(regionIndexField).epoch || selection.ranges.length !== 1 ||
          selection.main.from < edit.from || selection.main.to > edit.to ||
          mappedEditableCell(owner.state.doc.sliceString(edit.from, edit.to)).text !== cellEditPlainText(div, edit)) return;
      const cell = activeCellDOM(), row = cell?.closest('table.mp-row');
      if (!row || !owner.contentDOM.contains(row)) return;
      const sr = sc.getBoundingClientRect(), z = sr.height / sc.offsetHeight;
      const left = sr.left + sc.clientLeft * z, top = sr.top + sc.clientTop * z;
      if (!(z > 0) || event.clientX <= left + 1 || event.clientX >= left + sc.clientWidth * z - 1 ||
          event.clientY <= top + 1 || event.clientY >= top + sc.clientHeight * z - 1) return;
      // Rows are separate widgets. Resolve their shared source owner instead
      // of using the active row's (or its per-row wrapper's) vertical bounds.
      const table = tableTablesOf(owner.state).find(tb => active.rowFrom >= tb.from && active.rowFrom <= tb.to);
      if (!table) return;
      const rowStarts = new Set([table.headerBlock.from, ...table.rows.map(r => r.from)]);
      let besideTableRow = false;
      for (const renderedRow of owner.contentDOM.querySelectorAll('table.mp-row')) {
        const firstCell = renderedRow.querySelector('th[data-mp-row], td[data-mp-row]');
        if (!firstCell || !rowStarts.has(Number(firstCell.dataset.mpRow))) continue;
        const r = renderedRow.getBoundingClientRect();
        if (event.clientY > r.top && event.clientY < r.bottom &&
            (event.clientX < r.left || event.clientX > r.right)) { besideTableRow = true; break; }
      }
      if (!besideTableRow) return;
      for (const c of owner.contentDOM.querySelectorAll('.mp-row th[data-mp-row], .mp-row td[data-mp-row]')) {
        const r = c.getBoundingClientRect();
        const dx = Math.max(r.left - event.clientX, 0, event.clientX - r.right);
        const dy = Math.max(r.top - event.clientY, 0, event.clientY - r.bottom);
        if (dx <= 24 && dy <= 10) return;
      }
      event.preventDefault();
    };
    owner.dom.addEventListener('mousedown', this.down, true);
  }
  destroy() { this.owner.dom.removeEventListener('mousedown', this.down, true); }
});
const tableCellClick = EditorView.domEventHandlers({
  mousedown(event, view) {
    /* 【阅读态不许改稿·2026-10-17 实测缺陷 #26】覆盖层挂在 body 上、改稿走 view.dispatch，
       EditorState.readOnly 只拦输入级命令、**不拦程序化 dispatch** ⇒ 阅读态点一格照样能打字改稿
       （实测 len 50→52）。这里与 syncCellEdit 双保险：入口不开、写口不写。 */
    if (view.state.readOnly) { if (event.isTrusted) readingSourceIntent = null; return false; }
    let cell = event.target && event.target.closest ? event.target.closest(".mp-row th[data-mp-row], .mp-row td[data-mp-row]") : null;
    if (!cell && event.target?.closest('.mp-inline-float, .mp-cm6-math, .mp-cm6-math-block')) return false;
    /* 【#66】点在表格**左/右边缘**（与某行同一水平带、距最近格 ≤24px）也归到该格：
       否则 CM6 把 caret 放进块 widget 的源码行、而 DOM 选区落在 widget 边界 ⇒ 随后键入
       （西文与 IME 都实测）被写到**表格之后**的新行（行级数据错位）。 */
    if (!cell) {
      const NEAR_X = 24, NEAR_Y = 10;
      let best = null, bestD = Infinity;
      for (const c of view.contentDOM.querySelectorAll(".mp-row th[data-mp-row], .mp-row td[data-mp-row]")) {
        const b = c.getBoundingClientRect();
        const dx = Math.max(b.left - event.clientX, 0, event.clientX - b.right);
        const dy = Math.max(b.top - event.clientY, 0, event.clientY - b.bottom);
        if (dx <= NEAR_X && dy <= NEAR_Y) { const d = dy * 4 + dx; if (d < bestD) { bestD = d; best = c; } }
      }
      cell = best;
    }
    if (!cell) return false;
    /* 【只在这里取"稳定目标"】rowFrom/col 来自 DOM dataset，是渲染时的文档位置，**只用于定位目标**；
       真正的格区间必须等交接之后再从当前 doc 重新取（见下）。 */
    const rowFrom = Number(cell.dataset.mpRow);
    const col = Number(cell.dataset.mpCol);
    if (!Number.isFinite(rowFrom) || !Number.isFinite(col)) return false;
    const line = view.state.doc.lineAt(rowFrom);
    const ranges = cellRangesOf(line);
    if (!ranges.length) return false;
    /* 【点击映射】幻影格（源码里没有这一列，见 toDOM 的 data-mp-phantom）**钳到最近的真实格**；
       无论哪种情况，setActiveCell 与覆盖层都必须一起动 —— 改前 setActiveCell 先动、覆盖层被
       「if (ranges[col])」挡下，于是"激活的是幻影列、显示的是上一格的字"，继续打字会写错格。 */
    const realCol = Math.min(Math.max(0, col), ranges.length - 1);
    const r = ranges[realCol];
    if (!r) return false;
    // Same-cell composition and right-click retain the native editor; never reseed an in-flight composition.
    if (cellEdit && cellEdit.rowFrom === rowFrom && cellEdit.col === realCol &&
        ((cellComposing || view.composing) || event.button !== 0)) return true;
    /* 【普通点击 vs 真实 IME 跨格】
       普通点击：直接复用这次 pointerdown 已从 table DOM 解析好的 parsed —— **零追踪、零额外
       dispatch、零表扫描**。只有"此刻确实有一笔未上屏的组字（A 格）"时才建立一次性源坐标
       映射：交接会在 A 上真正 dispatch 一次事务，那次事务的 ChangeDesc 才能把 B 的行首从
       改动前坐标搬到改动后坐标（ChangeDesc.mapPos）。拿不到可信终态就安全退出，
       绝不按行号/相同文本/X/Y 回找。 */
    const parsedTarget = { rowFrom, ranges, range: r };
    const target = liveCellComposition()
      ? cellTargetAcrossComposition(view, line.from, realCol, parsedTarget)
      : parsedTarget;
    if (!target) return true;
    /* 【唯一入口】激活用的 row/区间/列数**只能**来自 target（交接后的当前 doc），
       绝不再碰手边交接前的 rowFrom/ranges/r（真机回归点：那正是吞掉竖线的来源）。 */
    primeTableGeometry(view, cell);
    /* 【点静态层公式：命中信息必须在**重铺投影之前**确定】用户点的是渲染态那一格里的某条公式，
       而进入编辑态会把该格重铺成"文字 + 已排版原子"，两份 DOM 的垂直位置并不全等
       （实测同一条公式：静态层 y=165.6~195.6，覆盖层 atom y=151.8~189.6，整体上移约 14px）。
       若等重铺之后再拿指针坐标去命中，就会落到公式之外、只得到文字边界 ⇒ 点了第二条却打开
       第一条（实测 atoms 只剩 $x_1$、$y_2$ 仍是源码）。
       所以这里先在**静态层**把"点中哪一条公式"解析成格源码坐标，作为权威落点交给
       activateCellOverlay；覆盖层那边仍保留它自己的现算作为兜底（命令/搜索等非指针入口）。 */
    const sourceHit = tablePointerPosition(view, event);
    if (event.button === 0 && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && sourceHit != null) {
      continueTableSelection(view, event, view.state.selection.main.anchor, sourceHit);
      return true;
    }
    /* 【β1】点新格 ⇒ 清掉表级选择状态（行/列/整表高亮不该跨格留着） */
    view.dispatch({ effects: [setActiveCell.of({ rowFrom: target.rowFrom, col: realCol }), setTableSel.of(null)] });
    // Activation measures the current source layout before mapping this pointer;
    // the rendered cell may have been detached by the active-cell transaction.
    activateCellOverlay(target.rowFrom, realCol, target.ranges.length, target.range[0], target.range[1],
      undefined, false, undefined, { x: event.clientX, y: event.clientY, source: sourceHit });
    beginCellPointerSelection(event, view);
    return true;
  },
});
/** 【一次性源坐标映射】只在"真实 IME 跨格"这一刻使用：A 格还在组字，用户点了 B 格。
 *
 *  为什么需要映射：交接（blur 让 Chromium 上屏）会在 A 上真正 dispatch 事务，A 里插入
 *  字符 ⇒ A 及其后所有源码偏移都变，B 的行首也不例外。
 *
 *  为什么这是最优取法（而不是行号/文本回找）：
 *    · 提交那次事务的 `ChangeDesc` **就是**坐标变换本身 —— `mapPos` 把 B 的行首搬到改动后
 *      坐标，再 `cellRangesOf` 取当前列的新范围；插入/替换/删除/等长替换/首行边界全对。
 *    · 闭环条件（任一不满足即**作废这次激活**，不写任何东西）：
 *        ① 必须来自真实的 `ViewUpdate`：`u.startState.doc === appliedDoc`（同一对象链）
 *           且随后 `appliedDoc = u.state.doc`，保证映射链是连续的、不跳版；
 *        ② `ownerView === view`、`regionIndexField.epoch` 未换；
 *        ③ 交接返回时 `ownerView.state.doc === appliedDoc`（映射终态就是当前文档，
 *           不允许"settled 过一次就返回"）；
 *        ④ 改动必须**落在 A 格范围内**（用会话自带的 from/to 判定）。与 A 无关的目标行
 *           删除/替换即使碰巧还是同列数表行，也作废；
 *        ⑤ 只允许一笔原格提交：出现第二次独立 docChanged ⇒ 立即作废（不维护历史）。
 *    · 生命周期只有这一次：`try/finally` 清掉回调，不留全局修订日志、不手算 delta。 */
function cellTargetAcrossComposition(ownerView, targetFrom, realCol, parsed) {
  const session = liveCellComposition();
  if (!session || !ownerView) return null;
  const startDoc = ownerView.state.doc;
  const epoch = ownerView.state.field(regionIndexField, false)?.epoch;
  const probe = {
    owner: ownerView, epoch, startDoc, from: targetFrom, col: realCol,
    /* 目标行原有列数：映射后必须一致（交接只往 A 格里插字，不改表格结构）。 */
    cols: parsed && parsed.ranges ? parsed.ranges.length : 0,
    /* 提交允许落在的源码范围：会话记下的原格 A 的实际区间。 */
    allowFrom: session.from, allowTo: session.to,
    appliedDoc: startDoc,          // 同步到"最近一次已应用"的文档对象
    result: null, settled: false, cancelled: false, updates: 0,
  };
  compositionTargetProbe = probe;
  try {
    handoffCellComposition();
    /* ⑤ 出现第二次独立 docChanged ⇒ 有多笔改动，映射链不再可信，保守取消。 */
    if (probe.cancelled) return null;
    /* 没有任何已应用改动 ⇒ 文档必须仍是起始对象，直接复用解析结果。 */
    if (!probe.settled) return ownerView.state.doc === startDoc ? parsed : null;
    /* ③ 映射终态必须就是当前文档（不接受"settled 即返回"）。 */
    if (ownerView.state.doc !== probe.appliedDoc) return null;
    if (ownerView !== view) return null;
    if (ownerView.state.field(regionIndexField, false)?.epoch !== epoch) return null;
    return probe.result;
  } finally {
    if (compositionTargetProbe === probe) compositionTargetProbe = null;
  }
}
/** 既有 updateListener 里调用：把**真实已应用**的累积 changes 交给在等的那一次映射。
 *  只有 owner、epoch 对得上，且 `u.startState.doc` 就是上次同步到的 appliedDoc 才继续；
 *  否则作废（防止拿旧映射去写新文档）。 */
function noteCompositionTargetUpdate(update) {
  const probe = compositionTargetProbe;
  if (!probe || probe.cancelled) return;
  if (update.view !== probe.owner) return;
  if (update.state.field(regionIndexField, false)?.epoch !== probe.epoch) { probe.cancelled = true; return; }
  /* ① 连续性：这一次更新的起点必须正是我们记着的已应用文档对象。 */
  if (update.startState.doc !== probe.appliedDoc) { probe.cancelled = true; return; }
  probe.updates += 1;
  /* ⑤ 最多一笔原格提交；第二笔独立改动一律作废（不维护修订历史）。 */
  if (probe.settled) { probe.cancelled = true; probe.result = null; return; }
  /* ④ 只接受**落在 A 格范围内**的改动。与 A 无关的目标行删除/替换即使仍解析成同列数
     表行，也要作废 —— 用 iterChangedRanges 拿到真实改动区间再与 [allowFrom, allowTo] 比。 */
  let inside = false, outside = false;
  update.changes.iterChangedRanges((fromA, toA) => {
    if (fromA >= probe.allowFrom && toA <= probe.allowTo) inside = true;
    else outside = true;
  });
  if (outside || !inside) { probe.cancelled = true; probe.result = null; return; }
  probe.settled = true;
  try {
    const mapped = update.changes.mapPos(probe.from, probe.from === 0 ? 1 : -1);
    const doc = update.state.doc;
    if (mapped < 0 || mapped > doc.length) { probe.result = null; return; }
    const line = doc.lineAt(mapped);
    const ranges = cellRangesOf(line);
    if (!ranges.length || ranges.length !== probe.cols) { probe.result = null; return; }
    const range = ranges[probe.col];
    if (!range) { probe.result = null; return; }
    probe.result = { rowFrom: line.from, ranges, range };
  } catch {
    probe.result = null;
  } finally {
    probe.appliedDoc = update.state.doc;
  }
}
let compositionTargetProbe = null;
/* ══ 标题井号投影：把 **H1–H6 前缀**单独从「选区依赖」里拆出来 ═══════════════════
 * 【PATCH-5 起点】本段到 headingDecorations 的标题分支为止属于补丁 5（标题阅读态冻结）；
 *   其余改动（H1–H6 之外）不属于任何补丁，验收时按本注释边界单独回退即可。
 * 编辑态（原样，一字不改）：光标/选区入行显源码、离行隐藏 —— F7 同一手感，仍由
 *   headingDecorations 负责（它读 "selection"）。
 * 阅读态（新增约束）：标题**永远**保持排版，井号在任何选区下都不显形。阅读面是只读的，
 *   那里的点击/拖选/Shift+方向键只为"选中并复制"；若跟随选区把 `#` 翻出来，标题会当场
 *   重排（replace 装饰被撤销 ⇒ 行内多出 1–7 个字符宽），读者看到的是一行正文位移。
 *   ⇒ 阅读态下井号改由下面这条**不依赖 selection** 的静态派生提供。
 * 拆分边界（只拆标题，别的一律不动）：
 *   · 分隔线 mp-hr、围栏行 mp-fence、图表/markdown 围栏的显隐与交互**仍留在
 *     headingDecorations**，按原来的选区判据走 —— 它们的语义本来就与"复制时别翻源码"
 *     无关，且改道会连带改变阅读态围栏块的呈现；
 *   · 于是同一次选区变化里唯一不再翻转的装饰就是 H1–H6 前缀，资源/版式对比可归因于标题。
 * 代价：阅读态选区移动仍会重算 headingDecorations（围栏那部分需要），但标题分支 O(1) 跳过；
 *   能否就此省下可观工作量只看实测（装饰重建/布局计数），不预支结论。 */
const readingHeadingDecorations = EditorView.decorations.compute([EditorState.readOnly, lineStylesField], (state) => {
  if (!state.readOnly) return Decoration.none;
  const { headings } = state.field(lineStylesField);
  if (!headings.length) return Decoration.none;
  const out = [];
  for (const mark of headings) out.push(Decoration.replace({}).range(mark.from, mark.to));
  return Decoration.set(out, true);
});
function buildHeadingDecorations(state) {
  const out = [];
  const { headings, hrs } = state.field(lineStylesField);
  const notIn = (line) => !state.selection.ranges.some((r) => r.from <= line.to && r.to >= line.from);
  // 编辑态：光标/选区入行显源码（原样）。阅读态：井号由 readingHeadingDecorations 固定隐藏。
  if (!state.readOnly) {
    for (const mark of headings) {
      const line = state.doc.lineAt(mark.from);
      if (notIn(line)) out.push(Decoration.replace({}).range(mark.from, mark.to)); // 光标不在 → 隐藏井号
    }
  }
  // 以下 hrs / 围栏两段与改前逐字相同（两态都走选区判据，阅读态行为不变）。
  for (const line of hrs) {
    if (notIn(line)) {
      out.push(Decoration.line({ class: "mp-hr" }).range(line.from));
      // Structural lines have different height from prose. Keep their literal
      // source in a semantic span so CM's short-text metric sampling cannot
      // promote an HR's 34px line-height to the entire virtual document.
      out.push(Decoration.mark({ attributes: { 'data-mp-line-metric': 'structural' } }).range(line.from, line.to));
    }
  }
  // 围栏行（```）阅读态压扁隐藏（vditor 隐藏围栏观感）；**块被选区实际触及时，
  // 同一块已有的开/闭围栏一起显形**。只看围栏行本身会让光标停在块内内容行时
  // 两侧围栏都消失（本任务修复的视觉缺陷）；正向/反向/多范围统一按半开源码
  // 区间重叠判断，直接复用 markdownContext.blocks 的 from/closeFrom，不扫描文档。
  // 已闭合的图表块与显式 Markdown 围栏在未触及时会被整块 replace 成预览：
  // 不要再给它们的围栏行挂 mp-fence（那条规则会把整行及后代设成 transparent，
  // 可能连 SVG/预览一起吃掉）；未闭合块仍按普通源码块处理。
  const fenceBlocks = state.field(markdownContext).blocks.filter(
    (b) => !(b.closeFrom != null && (/^mermaid$/i.test(b.info || '') || isMarkdownFence(b.info))));
  for (const from of hiddenFenceLines(fenceBlocks, state.selection.ranges)) {
    out.push(Decoration.line({ class: "mp-fence" }).range(from));
  }
  return Decoration.set(out, true);
}
const headingDecorations = StateField.define({
  create: buildHeadingDecorations,
  update(value, tr) {
    const before = tr.startState, after = tr.state;
    const styles = after.field(lineStylesField);
    if (!tr.docChanged && !tr.selection && before.readOnly === after.readOnly &&
        before.field(lineStylesField) === styles && before.field(markdownContext) === after.field(markdownContext)) return value;
    if (before.readOnly === after.readOnly && mappedLineStyleEdits.has(tr) &&
        before.selection.ranges.length === 1 && after.selection.ranges.length === 1) {
      const plan = after.field(editPlan), a = before.selection.main, b = after.selection.main;
      // Staying on this physical line preserves which heading, rule or fence
      // is revealed. Interior edits cannot touch decorations on adjacent rows.
      if (a.empty && b.empty && a.head >= plan.before.from && a.head <= plan.before.to &&
          b.head >= plan.after.from && b.head <= plan.after.to &&
          plan.changes.every(c => c.fromA > plan.before.from && c.toA < plan.before.to)) return value.map(tr.changes);
    }
    return buildHeadingDecorations(after);
  },
  provide: field => EditorView.decorations.from(field),
});
function buildLineClasses(styles) {
  const out = [];
  const numbers = new Map(styles.codeLines.map(c => [c.line.from, String(c.n)]));
  for (const s of styles.styled) {
    const n = numbers.get(s.line.from);
    out.push(Decoration.line({ class: s.cls, ...(n ? { attributes: { 'data-mp-n': n } } : {}) }).range(s.line.from));
  }
  return Decoration.set(out);
}
const lineClassDecorations = StateField.define({
  create: state => buildLineClasses(state.field(lineStylesField)),
  update(value, tr) {
    const styles = tr.state.field(lineStylesField);
    if (styles === tr.startState.field(lineStylesField)) return value;
    return mappedLineStyleEdits.has(tr) ? value.map(tr.changes) : buildLineClasses(styles);
  },
  provide: field => EditorView.decorations.from(field),
});

/* ══ 行内标记投影（**、`、~~、[ ]( )——阅读态隐藏，光标入段显源码）══
 *  与标题井号同一 F7 架构：数据层 docChanged 重扫＋selection 派生 O(marks)。
 *  链接：隐藏 [ 与 ](url) 包裹件；强调对：隐藏两侧定界符。与数学 span 互斥
 *（重叠 replace 装饰会抛错——扫描时按 mathSpans 过滤）。 */
/** 图片 widget（编辑面真图）。
 *  · 两条来源共用它：markdown 的 ![](url) 与**裸 <img …>** HTML（Typora/Word 粘贴出来的形态）；
 *  · **src 在 toDOM 里才赋**：CM6 只为视口内的行建 widget ⇒ 只有可见的图会解码；
 *    本机复现的 8.13MB 文档有 20 张 500~900KB 的 data URI，打开时全部解码会拖垮首屏；
 *  · eq 逐项比 src/alt/title/宽高（src 相同时是字符串同引用比较，廉价）；
 *  · ignoreEvent() 返回 false：点图能把光标放进源码（与表格/公式的既有取舍一致）。 */

/** 图片地址解析的**基准目录**：相对路径必须相对**当前文档所在目录**，不能相对应用目录
 *  （否则会解析到 `…\resources\app.asar\…` 或便携解包临时目录 ⇒ ERR_FILE_NOT_FOUND，验收清单实测）。
 *  做法与浏览器同构：写一个 `<base href="file:///D:/docs/">`，让**所有**相对 URL（`<img>`/KaTeX 字体/…）
 *  自动按它解析；壳层在装载文档时把目录经 `window.mpEngine.setDocPath()` 送进来。
 *  拿不到目录（未命名文档/插件宿主）时不动 base，退回应用目录（现状），并在 console 说明一次。 */
let mpDocDir = "";
let mpImgPreviewEpoch = 0;
/** 入参可以是**文件路径**（`D:\docs\a.md`）也可以是**目录**（`D:/docs`、`D:/docs/`）——
 *  壳层两种都可能给，所以判据不能只看末尾有没有斜杠：
 *  ① 先统一成正斜杠；② 末尾是斜杠 ⇒ 已按目录处理；③ 否则看最后一段有没有扩展名，
 *  有扩展名（`a.md`）才砍掉最后一段，没有扩展名（`docs`、`v306`）就当成目录名原样保留。
 *  【踩坑】早先一律 `lastIndexOf('/')` 砍尾 ⇒ 传目录 `…/.mp-verify/v306` 会被砍成 `…/.mp-verify/`，
 *  图片于是解析到上一层（装机表现为"图还是裂的"，而 base 看着"设好了"）。 */
function mpSetDocPath(filePath, isDirectory = false) {
  try {
    let dir = "";
    if (filePath && typeof filePath === "string") {
      let norm = filePath.replace(/\\/g, "/").trim();
      if (norm && !norm.endsWith("/")) {
        const last = norm.slice(norm.lastIndexOf("/") + 1);
        if (!isDirectory && /\.[A-Za-z0-9]{1,8}$/.test(last)) norm = norm.slice(0, norm.lastIndexOf("/") + 1);  // 文件 ⇒ 取目录
        else norm += "/";                                                                        // 目录 ⇒ 补斜杠
      }
      dir = norm;
    }
    if (dir === mpDocDir) return mpDocDir;
    mpDocDir = dir;
    imgBlobInvalidate('docdir', null);
    let base = document.querySelector("base[data-mp-docbase]");
    if (dir) {
      if (!base) { base = document.createElement("base"); base.setAttribute("data-mp-docbase", "1"); document.head.insertBefore(base, document.head.firstChild); }
      base.href = fileUrlOfPath(dir);
    } else if (base) base.remove();
    return mpDocDir;
  } catch (e) { console.error("[mp] 文档目录设置失败：", e); return mpDocDir; }
}
/** 图片地址：相对路径按文档目录解析成绝对 URL；已是绝对/data/blob 的原样返回。
 *  【为什么在渲染时算而不是扫描时算】base 是文档级的，渲染时读一次最省；
 *  解析结果是稳定字符串 ⇒ widget 的 srcKey 也跟着稳定，不会每帧重建。 */
function mpImgSrc(src) {
  return resolveImageSource(src, mpDocDir);
}

/* ══ 【task-12】图片失败/加载中的**可见占位**（纯渲染层：只动 DOM，不进源码/复制/导出）════════
 *  来由（用户报障 + 真实主机实测）：远程图返回 403 时，widget 只剩一个 900×26.2 的空盒、
 *  文本为空、natural 0×0 ⇒ 用户看到"什么都没有，好似空内容"（他以为标题下没东西，其实那里有图）。
 *  不变量：**只要 mark 被识别成图片，屏幕上就必须有可见物**。
 *  原因文案纪律：`<img>` 的 error **不携带 HTTP 状态码** ⇒ 只许写"图片加载失败"/"加载超时"；
 *  真实状态码要等主进程 downloadImageToCache 那条通道接上（见 preload.js L30），**在那之前不许编原因**。 */
/* 【F7 两态】src 指纹 → 'ok' | 'loading-failed' | 'timeout'。
   用途：光标落在 mark 内（且 src≤512）时按 F7 露源码；**但若这张图已被判定取不到，就必须继续显示占位**，
   否则"我在编辑 URL"与"这张图是坏的"在屏幕上无法区分。 */
const mpImgLoadState = new Map();
/* 每个 src 已尝试的次数（配合上面的"最多 2 次"闩锁） */
const mpImgTries = new Map();
// Only short addresses need persistent failure state while their source is edited.
// Data URIs stay rendered and must not pin previous multi-megabyte documents here.
const mpImgKey = (s) => s.length <= 512 ? mpImgSrc(s) : null;
const MP_IMG_TIMEOUT_MS = 10000;
function mpImgFailGuard(wrap, img, rawSrc, lease = null, loaded = null, previous = null, assetEpoch = mpImgPreviewEpoch, inputView = null) {
  if (assetEpoch !== mpImgPreviewEpoch) return () => {};
  let done = false;
  let timer = 0;
  const settle = (state, reason) => {
    if (done) return;
    if (assetEpoch !== mpImgPreviewEpoch) return;
    if (lease && !lease.valid(false)) return;
    done = true;
    if (timer) clearTimeout(timer);
    const compensate = img.classList.contains('mp-img-awaiting-size') || previous ? beforeImageReveal(inputView, wrap, viewportIntent.serial) : null;
    wrap.classList.remove("is-loading");
    img.classList.remove('mp-img-awaiting-size');
    wrap.removeAttribute("data-mp-img-state");
    if (state === "ok") {
      if (previous && previous !== img) previous.remove();
      img.classList.remove('mp-img-pending');
      wrap.classList.remove("is-failed", 'is-stale');
      wrap.querySelector('.mp-img-fallback')?.remove();
      compensate?.(); loaded?.(); return;
    }
    wrap.classList.add("is-failed");
    wrap.classList.toggle('is-stale', !!previous);
    wrap.setAttribute("data-mp-img-state", state);          // 取证口：loading-failed / timeout
    if (wrap.querySelector(".mp-img-fallback")) { compensate?.(); return; }     // 同 src 只建一次，不狂重试
    const fb = document.createElement("span");
    fb.className = "mp-img-fallback";
    const icon = document.createElement("span");
    icon.className = "mp-img-broken";
    icon.textContent = "🖼";
    const why = document.createElement("span");
    why.className = "mp-img-why";
    why.textContent = reason;
    const url = document.createElement("span");
    url.className = "mp-img-url";
    url.textContent = rawSrc.length > 512 ? rawSrc.slice(0, 96) + `… (${rawSrc.length.toLocaleString()} 字符)` : rawSrc;
    fb.append(icon, why, url);
    wrap.appendChild(fb);
    compensate?.();
  };
  const key = mpImgKey(rawSrc);
  const prev = mpImgLoadState.get(key);
  /* 【闩锁·按 Lead 裁定】只允许"初始尝试 + widget 重建时重试一次" = 最多 2 次；
     超过才直接落定成占位（既不狂请求，也不会因一次瞬时超时把有效 URL 永久判死 —— L190 就是活例）。 */
  const tries = (mpImgTries.get(key) || 0) + 1;
  if (key !== null) mpImgTries.set(key, tries);
  if (prev && prev !== "ok" && tries > 2) { wrap.classList.add("is-failed"); wrap.setAttribute("data-mp-img-state", prev); }
  const remember = state => { if (key !== null && assetEpoch === mpImgPreviewEpoch) mpImgLoadState.set(key, state); };
  const load = () => { if (assetEpoch !== mpImgPreviewEpoch) return; if (lease && !lease.valid()) return; remember("ok"); settle("ok"); };
  const error = () => { if (assetEpoch !== mpImgPreviewEpoch) return; if (lease && !lease.valid()) return; remember("loading-failed"); settle("loading-failed", previous ? '图片加载失败，保留上一预览' : "图片加载失败"); };
  img.addEventListener("load", load);
  img.addEventListener("error", error);
  const cleanup = () => { done = true; clearTimeout(timer); img.removeEventListener('load', load); img.removeEventListener('error', error); };
  lease?.cleanup(cleanup);
  timer = setTimeout(() => { if (assetEpoch !== mpImgPreviewEpoch) return; if (lease && !lease.valid()) return; remember("timeout"); settle("timeout", "加载超时（10s）"); }, MP_IMG_TIMEOUT_MS);
  /* ⚠️ 不许用"同步读 img.complete"判失败：刚赋 src 时它可能已是 true 而 naturalWidth 仍为 0，
     会把**已缓存/正在加载**的图误标成失败；settle() 又是"首次落定即终局"，真正的 load 会被丢弃。
     实测后果：真 dev 引擎里图已 599×241 出图，却被 is-failed 的占位盖住（比原缺陷更糟）。
     ⇒ 只有 complete && naturalWidth>0 才算成功；其余一律交给 load/error/超时 三个事件。 */
  if (assetEpoch === mpImgPreviewEpoch) {
    if (img.complete && img.naturalWidth > 0) { remember("ok"); settle("ok"); }
    else wrap.classList.add("is-loading");
  }                    // 加载中也要可见（最小高度由 CSS 给）
  return cleanup;
}

const mpImgNodeEpoch = new WeakMap();

class ImageWidget extends WidgetType {
  constructor(src, alt, title, width, height, align, region = null, retained = false) {
    super();
    this.src = src; this.alt = alt || ""; this.title = title || "";
    this.width = width || ""; this.height = height || "";
    this.align = align || "";                    // left / center / right（来自 data-typora-align，见 scanImageMarks）
    this.resolvedSrc = mpImgSrc(src);
    this.region = region; this.retained = retained;
    this.assetEpoch = mpImgPreviewEpoch;
  }
  eq(o) {
    return o.src === this.src && o.resolvedSrc === this.resolvedSrc && o.alt === this.alt && o.title === this.title
      && o.width === this.width && o.height === this.height && o.align === this.align && o.retained === this.retained
      && o.region?.id === this.region?.id && o.region?.from === this.region?.from && o.region?.to === this.region?.to
      && o.region?.revision === this.region?.revision && o.region?.contextVersion === this.region?.contextVersion
      && o.assetEpoch === this.assetEpoch;
  }
  toDOM(inputView) {
    const wrap = document.createElement(this.retained ? 'div' : "span");
    this.updateDOM(wrap, inputView);
    return wrap;
  }
  updateDOM(wrap, inputView) {
    // Restored EditorState may reuse an older Widget object. Each new DOM mount
    // belongs to the current resource generation; callbacks capture this value.
    const assetEpoch = mpImgPreviewEpoch;
    wrap.className = "mp-img" + (this.align ? " is-" + this.align : "") + (this.retained ? ' mp-img-retained' : '');
    const region = this.region && inputView.state.field(regionIndexField).byId.get(this.region.id);
    if (region) {
      wrap.dataset.mpRegion = region.id;
      bindContainer(wrap, region.context, this.retained);
    }
    const lease = region ? rendererLifecycle.mount(inputView, region, wrap) : null;
    const previous = wrap.querySelector('img:not(.mp-img-pending)');
    wrap.querySelector('.mp-img-pending')?.remove();
    const reused = region && rendererLifecycle.image(inputView, region.id, this.resolvedSrc);
    const previousEpochOk = !!previous && previous.src === this.resolvedSrc && mpImgNodeEpoch.get(previous) === assetEpoch;
    const reusedEpochOk = !!reused && mpImgNodeEpoch.get(reused) === assetEpoch;
    let img = previousEpochOk ? previous : reusedEpochOk ? reused : document.createElement("img");
    mpImgNodeEpoch.set(img, assetEpoch);
    const retaining = previous && img !== previous && previous.complete && previous.naturalWidth > 0 ? previous : null;
    if (retaining) img.classList.add('mp-img-pending');
    else if (previous && img !== previous) previous.remove();
    img.alt = this.alt;
    img.title = this.title;
    if (this.width) img.setAttribute("width", this.width); else img.removeAttribute('width');
    if (this.height) img.setAttribute("height", this.height); else img.removeAttribute('height');
    img.decoding = "async";
    // Pending replacements sit outside the viewport while the previous preview
    // remains visible. Load them immediately; initial remote images stay lazy.
    const resolvedSrc = this.resolvedSrc;
    img.loading = (retaining || /^(?:data|file|blob):/i.test(resolvedSrc)) ? "eager" : "lazy";
    /* ⚠️ 远程图必须**不带 Referer**：本应用渲染进程是 file:// 页面，跨源取图默认带 `Referer: file:///`，
       而用户图床（华为云 WAF）**对带该 Referer 的请求直接 403**（实测：同一 URL 不带 Referer 是 200 + 34118 B webp，
       带上就 403 / 0 B）。本地 data: / 相对路径图不吃这条，保持原样。 */
    img.referrerPolicy = /^https?:/i.test(resolvedSrc) ? "no-referrer" : '';
    // Intrinsic size can become available before load. Until the owned
    // reveal, preserve an in-flow placeholder so lazy images still intersect.
    img.classList.toggle('mp-img-awaiting-size', !retaining && (!this.width || !this.height) &&
      !(img.src === resolvedSrc && img.complete && img.naturalWidth > 0));
    if (img.src !== resolvedSrc) img.src = resolvedSrc;
    if (img.parentNode !== wrap) wrap.appendChild(img);
    /* 【task-12 失败必可见】见 mpImgFailGuard：绝不允许"源码被遮住 + 图没出来"的空白态。 */
    mpImgFailGuard(wrap, img, this.src, lease, () => {
      if (region && assetEpoch === mpImgPreviewEpoch) rendererLifecycle.rememberImage(inputView, region.id, resolvedSrc, img);
      inputView.requestMeasure();
    }, retaining, assetEpoch, inputView);
    return true;
  }
  destroy(dom) { rendererLifecycle.release(dom); }
  ignoreEvent() { return false; }
}

/** 从 <img …> 标签里取属性：**单趟扫描**（一次遍历取全部需要的属性名）。
 *  · 属性名必须有**边界**（前一个字符是空白或 "<img"）：否则 `data-src="lazy.png"` 里的 `src=` 会先命中
 *    —— 实测坑，`data-src` 是常见懒加载写法，且在真 `src` 之前；
 *  · 引号感知：`<img alt="a>b" src=x>` 里的 `>` 不会提前截断标签；双引号/单引号/裸值都认；
 *  · 单趟是为了**每键成本**：改前 src/alt/title/width/height 各跑一遍正则 ⇒ 对 90 万字符的标签
 *    等于每键扫 6 遍；现在 1 遍。
 *  返回 { src, alt, title, width, height }（缺失为 undefined）。 */
/** 【task-12 真根因·2026-10-08】HTML 字符引用解码（**只解一层**）。
 *  为什么需要：Typora 的 HTML 属性里 & 写成实体 &amp;；而我们的路径是 img.src = mpImgSrc(属性原文) ——
 *  **JS 赋值绕过 HTML 解析器** ⇒ 实体原样上线 ⇒ 图床收到 …&state=SIG&amp;ty=p（参数名被污染成 amp;ty）⇒ 403 / 空白。
 *  实测 A/B（只差这一个变量）：&amp; 版 403 + 空白；裸 & 版 200 + 真图 815×509。
 *  口径：**只解一层**（&amp;amp; 只变 &amp;）；白名单命名实体 + 数字引用；非法码点给 U+FFFD，**不抛**；
 *  非白名单命名实体（如 &notanentity;）**原样保留**（不许猜）。
 *  只用在**裸 <img> 分支**；markdown 的 ![]() 是文档源码语义，**不解析**。 */
const MP_ENTITIES = { amp: 38, lt: 60, gt: 62, quot: 34, apos: 39, nbsp: 160 };
function mpHtmlUnescape(s) {
  const str = String(s);
  /* 【2026-10-09·按行成本】没有 `&` 就没有任何实体可解（正则不可能命中）⇒ 先做一次原生 `indexOf`
     直接返回。实测夹具里 23 行"单行内联大图"的 src 各 5~90 万字符且**不含 `&`**，
     改前每次都要把整条 base64 送进 replace 的匹配器。 */
  if (str.indexOf("&") < 0) return str;
  return str.replace(/&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,31});/g, (m, body) => {
    if (body.charAt(0) === "#") {
      const cp = (body.charAt(1) === "x" || body.charAt(1) === "X") ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(cp) || cp < 0 || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return "\uFFFD";
      try { return String.fromCodePoint(cp); } catch (e) { return "\uFFFD"; }
    }
    const v = MP_ENTITIES[body];
    if (v === undefined) return m;
    try { return String.fromCodePoint(v); } catch (e) { return "\uFFFD"; }
  });
}
function imgAttrs(tag) {
  const out = {};
  const n = tag.length;
  let i = tag[0] === "<" ? 4 : 0;          // 跳过 "<img"
  while (i < n) {
    while (i < n && (tag[i] === " " || tag[i] === "\t" || tag[i] === "\n" || tag[i] === "\r" || tag[i] === "/")) i++;
    if (i >= n || tag[i] === ">") break;
    const start = i;
    while (i < n && !" \t\n\r=/>".includes(tag[i])) i++;
    const name = tag.slice(start, i).toLowerCase();
    while (i < n && " \t\n\r".includes(tag[i])) i++;
    let val = "", valueFrom = i, valueTo = i;
    if (tag[i] === "=") {
      i++;
      while (i < n && " \t\n\r".includes(tag[i])) i++;
      const q = tag[i];
      if (q === '"' || q === "'") {
        i++;
        valueFrom = i;
        const end = tag.indexOf(q, i);
        valueTo = end < 0 ? n : end;
        val = end < 0 ? tag.slice(i) : tag.slice(i, end);
        i = end < 0 ? n : end + 1;
      } else {
        const vs = i;
        valueFrom = vs;
        while (i < n && !" \t\n\r>".includes(tag[i])) i++;
        valueTo = i;
        val = tag.slice(vs, i);
      }
    }
    /* 【task-12】属性值要按 HTML 字符引用解码：Typora 写 &amp;，而 JS 赋值绕过 HTML 解析器 ⇒ 不解码就会把
       &amp;ty=p 原样发给图床（参数名被污染成 amp;ty）⇒ 403。只解这一处（裸 <img> 分支）。 */
    if ((name === "src" || name === "alt" || name === "title" || name === "width" || name === "height") && out[name] === undefined) {
      out[name] = mpHtmlUnescape(val);
      if (name === 'src') out.payload = [valueFrom, valueTo];
      if (name === 'alt') out.editFrom = valueFrom;
    }
  }
  return out;
}

/** 扫一行里的图片：裸 <img …> 与 ![](url)（含 <url> 与可选 title）。
 *  · 标签用**引号感知**的单趟扫描（改前用 /<img\b[^>]*>/ 正则会忽略引号里的 `>`）；
 *  · markdown 的 URL 支持**配平括号**（改前 `[^)\s]+` 会把 `https://x/y(1).png` 截成 `https://x/y(1`）；
 *  · 命中即 take(a,b)，后面的链接扫描不会把 "](…)" 再隐藏一遍。 */
function scanImageMarks(line, content, free, take, qoff = 0) {
  const out = [];
  /* 【引用区坐标·2026-10-09 修】`content` = **去掉引用前缀后的行内容**（`> ` 之后那部分）。
     改前这里拿 `line.text`（整行、含前缀）扫，而 `base` 已经加了 `qoff` ⇒ 前缀长度被**重复计算一次**
     ⇒ 图片 mark 的区间整体右移 `qoff` 字节：引用行里写 `![图](地址)` 时，行首那两个字符（`![`）留在屏幕上、
     行尾又多吃掉 `qoff` 个字符（实测：彩排 1.14 / 4.8 的"行内残留字面图片源码"即此）。
     `free`/`take` 与同函数里的正则扫描器一律按 `content` 的相对下标工作，所以这里必须传 `content` 才同源。 */
  const t = content;
  const base = line.from + qoff;
  const add = (a, b, src, alt, title, w, h, payload, form, editOffset = null) => {
    if (!src) return;
    out.push({ from: base + a, to: base + b, hides: [], form, payload: payload ? payload.map(p => base + p) : null,
      editFrom: base + (editOffset ?? a + (form === 'markdown' ? 2 : 4)),
      image: { src, alt: alt || "", title: title || "", width: w || "", height: h || "" } });
    take(a, b);
  };
  /* ① 裸 <img …>：手工扫描，尊重引号（标签内出现 > 不算结束） */
  if (t.indexOf("<img") >= 0 || t.indexOf("<IMG") >= 0) {
    let i = 0;
    for (;;) {
      const lt = t.indexOf("<", i);
      if (lt < 0) break;
      if (!/^<img[\s/>]/i.test(t.slice(lt, lt + 5))) { i = lt + 1; continue; }
      let j = lt + 4, quote = 0, gt = -1;
      /* 【2026-10-09·按行成本】改前是逐字符 for 循环：这份实测夹具里有 23 行"单行内联大图"
         （每行 5~90 万字符），光是"找标签的 `>`"就要走完整条 base64 ⇒ 每键白跑上千万次字符比较
         （实测 `scanInlineMarks` 54ms/键，占四个扫描器总和的 93%）。
         现在**遇到引号就用原生 `indexOf` 跳到收尾引号**——语义与原循环等价（引号内的 `>` 不算结束、
         未闭合引号则扫到行尾 ⇒ `gt = -1`），但把 O(值长度) 的 JS 循环换成 O(属性个数) + 原生扫描。 */
      while (j < t.length) {
        const ch = t[j];
        if (quote) {
          /* 【对抗复核抓到的不等价·2026-10-09】`j` 此时指向**值里的当前字符**；当值是**空串**
             （`<img src="" alt="">`）或闭引号紧邻另一个引号时，闭引号就在 `j` 本身，
             直接 `indexOf(quote, j + 1)` 会**跳过它** ⇒ 引号态奇偶错位 ⇒ 一路"未闭合"到行尾、
             `gt = -1` ⇒ 图片整张不渲染（显示字面 HTML），同行后面的 `<img>` 也一起丢。
             所以**先自检紧邻闭引号**，再走跳步。 */
          if (ch === quote) { quote = 0; j++; continue; }
          const e = t.indexOf(quote, j + 1);
          if (e < 0) { j = t.length; break; }
          j = e + 1; quote = 0; continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; j++; continue; }
        if (ch === ">") { gt = j; break; }
        j++;
      }
      if (gt < 0) break;
      const a = lt, b = gt + 1;
      i = b;
      if (!free(a, b)) continue;
      const at = imgAttrs(t.slice(a, b));
      add(a, b, at.src, at.alt, at.title, at.width, at.height, at.payload?.map(p => a + p), 'html',
        a + (at.editFrom ?? at.payload?.[0] ?? 4));
      /* 【对齐·2026-10-10 对标 2.x】2.x 用 <img … data-typora-align="center"> 表达图片对齐，
         渲染交给 CSS。改前本引擎**忽略**这个属性（对齐写了也不生效），这里把它读进 mark。 */
      {
        const am = /data-typora-align\s*=\s*["']?(left|center|right)/i.exec(t.slice(a, b));
        if (am && out.length) {
          const last = out[out.length - 1];
          if (last && last.image && last.to === base + b) last.image.align = am[1].toLowerCase();
        }
      }
    }
  }
  /* ② ![](url)：]( 之后找**深度为 0 的 )**，URL 里的配平括号不算结束 */
  if (t.indexOf("![") >= 0) {
    let i = 0;
    for (;;) {
      const bang = t.indexOf("![", i);
      if (bang < 0) break;
      const close = t.indexOf("]", bang + 2);
      if (close < 0) break;
      if (t[close + 1] !== "(") { i = bang + 2; continue; }
      let j = close + 2, depth = 0, end = -1;
      /* 【2026-10-09·按行成本】同上一处：改前逐字符走完整条 URL（实测夹具里有 4 行 `![image](data:…)`
         各 20~52 万字符）。用一条 `[\\()]` 原生正则**只跳到"有意思的字符"**上：
         `\` 跳过下一字符（原语义 `j += 2`）、`(` 加深、`)` 在深度 0 时收尾。 */
      const __URLJUMP = /[\\()]/g;
      __URLJUMP.lastIndex = j;
      for (;;) {
        const m = __URLJUMP.exec(t);
        if (!m) break;
        const ch = m[0];
        if (ch === "\\") { __URLJUMP.lastIndex = m.index + 2; continue; }
        if (ch === "(") { depth++; continue; }
        if (depth === 0) { end = m.index; break; }
        depth--;
      }
      j = end < 0 ? t.length : end;
      if (end < 0) break;
      const a = bang, b = end + 1;
      i = b;
      const literal = t.slice(close + 2, end);
      const leading = literal.length - literal.trimStart().length;
      let raw = literal.trim();
      let title = "";
      const tm = /^(<[^>]*>|\S+)\s+["']([^"']*)["']\s*$/.exec(raw);
      if (tm) { raw = tm[1]; title = tm[2]; }
      /* 【2026-10-09·与裸 <img> 路径对齐】markdown 路径的地址也要过 `mpHtmlUnescape`：
         改前只有裸 `<img>` 属性解码字符引用 ⇒ Typora/HTML 来源写出的 `![图](a&amp;b.png)`
         会带着 `&amp;` 去打真实地址（远程图 403/404）。无 `&` 时该函数已早退，零成本。 */
      const angled = raw.startsWith("<") && raw.endsWith(">");
      const payloadFrom = close + 2 + leading + (angled ? 1 : 0);
      const payloadTo = close + 2 + leading + raw.length - (angled ? 1 : 0);
      const src = mpHtmlUnescape(angled ? raw.slice(1, -1) : raw);
      if (!free(a, b)) continue;
      add(a, b, src, t.slice(bang + 2, close), title, "", "", [payloadFrom, payloadTo], 'markdown');
    }
  }
  return out;
}
/* ── 公开文法注释区间（3.6.21·sem）──────────────────────────────────────────
 * 真源：analyzePublic(全文) 一次给出 comments/code；不再逐行 indexOf("<!--") +
 * 单行 inlineCodeSpans 猜。注释在真源里是**一条整 range**（旧实现逐行 push
 * [cmtFrom,line.to] 形成嵌套 ⇒ 屏幕整篇缺失）。渲染仍按行切 hides，replace 不跨行。
 * 无 `<!--` 文档零解析（plan §2.1/§2.2 口径）。 */
const EMPTY_PUBLIC_ANNOTATIONS = Object.freeze({ comments: Object.freeze([]), code: Object.freeze([]), version: 0, opener: false });
/* public-markdown.js 的 code.kind 取自 lezer 节点名：'InlineCode' | 'FencedCode' | 'CodeBlock'。 */
const isInlineCodeKind = kind => kind === 'InlineCode';
const isBlockCodeKind = kind => kind === 'FencedCode' || kind === 'CodeBlock';
/* 行结构签名：只保留会影响 HTML 注释 / 缩进代码 / 围栏 / HTML block / 列表 / front-matter
 * 分类的块级前缀。0-3 空格与 0 空格对块起点等价（围栏/HTML block/列表都允许 ≤3），
 * 所以只区分「<4 列」与「≥4 列」。**不再用"行首前 N 字符"这种位置兜底**——普通行打字
 * 只要前后签名一致就不重算。 */
const publicLineShape = text => {
  let i = 0, quote = 0;
  for (;;) {
    const m = /^ {0,3}>[ \t]?/.exec(text.slice(i));
    if (!m) break;
    i += m[0].length; quote++;
  }
  const rest = text.slice(i);
  const ws = /^[ \t]*/.exec(rest)[0];
  let cols = 0;
  for (let k = 0; k < ws.length; k++) cols = ws[k] === '\t' ? cols + 4 - (cols % 4) : cols + 1;
  const body = rest.slice(ws.length);
  return {
    quote,
    indented: cols >= 4,
    blank: body === '',
    fence: /^(?:```|~~~)/.test(body),
    html: /^(?:<!--|<\/?[A-Za-z][A-Za-z0-9-]*(?:[ \t>\/]|$)|<[!?])/.test(body),
    list: /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/.test(body),
    fm: /^---[ \t]*$/.test(body),
  };
};
const publicShapeKey = s => [s.quote, s.indented ? 1 : 0, s.fence ? 1 : 0, s.html ? 1 : 0, s.list ? 1 : 0, s.fm ? 1 : 0].join('');
const publicShapeRisky = s => s.indented || s.fence || s.html || s.list || s.fm;
/* 改动缝里是否拼出了完整注释标记；只认与本次改动 ±1 相交的那一处（附近既有的不算）。 */
const publicDelimiterTouchingChange = (doc, fromB, toB, openerOnly) => {
  const start = Math.max(0, fromB - 3), end = Math.min(doc.length, toB + 3);
  const slice = doc.sliceString(start, end);
  const tokens = openerOnly ? ['<!--'] : ['<!--', '-->'];
  for (const token of tokens) {
    let at = slice.indexOf(token);
    while (at >= 0) {
      const a = start + at, b = a + token.length;
      if (a <= toB + 1 && b >= fromB - 1) return true;
      at = slice.indexOf(token, at + 1);
    }
  }
  return false;
};
/* 注释标记/端点附近才算结构变化；注释正文里的普通编辑只映射。 */
const publicCommentDelimiterTouched = (ranges, fromA, toA) => ranges.some(c =>
  (fromA < c.from + 4 && toA > c.from) || (fromA < c.to && toA > c.to - 3) ||
  (fromA <= c.from + 1 && toA >= c.from - 1) || (fromA <= c.to + 1 && toA >= c.to - 1));
/* 代码区间：普通内容编辑只映射；边界、缩进代码里的换行、围栏内容里的反引号另由结构字符/签名闸门处理。 */
const publicCodeEditRisky = (ranges, fromA, toA, hasNewline) => {
  for (const c of ranges) {
    if (!(fromA - 1 < c.to && toA + 1 > c.from)) continue;
    if (fromA <= c.from + 1 || toA >= c.to - 1) return true;   // 代码区间边界
    if (hasNewline && c.kind === 'CodeBlock') return true;      // 缩进代码里换行可能把后半行变成散文
    return false;
  }
  return false;
};
/* 回车/多行改动：只有碰到缩进代码、围栏、HTML block、列表、front-matter 或把新行拆成
 * 这些形态时才重算；普通段落回车只映射。 */
const publicNewlineRisky = (tr, fromA, fromB, toB) => {
  const oldDoc = tr.startState.doc, newDoc = tr.state.doc;
  if (publicShapeRisky(publicLineShape(oldDoc.lineAt(Math.min(fromA, oldDoc.length)).text))) return true;
  const first = newDoc.lineAt(Math.min(fromB, newDoc.length));
  if (publicShapeRisky(publicLineShape(first.text))) return true;
  const last = newDoc.lineAt(Math.min(toB, newDoc.length));
  if (publicShapeRisky(publicLineShape(last.text))) return true;
  if (last.number < newDoc.lines && publicShapeRisky(publicLineShape(newDoc.line(last.number + 1).text))) return true;
  return false;
};
/* 围栏内容内部：回车/普通文本编辑不改变围栏边界（边界行由签名/反引号闸门管）。 */
const publicInsideFence = (ranges, fromA, toA) => ranges.some(c =>
  c.kind === 'FencedCode' && fromA > c.from && toA < c.to);
const publicLowerBound = (ranges, pos) => {
  let lo = 0, hi = ranges.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (ranges[mid].from < pos) lo = mid + 1; else hi = mid; }
  return lo;
};
/* parser 产出的区间互不重叠且有序 ⇒ O(log n)。端点相碰不算相交。 */
const publicRangeTouching = (ranges, a, b) => {
  if (!ranges || !ranges.length) return null;
  const i = publicLowerBound(ranges, b) - 1;
  return i >= 0 && ranges[i].to > a ? ranges[i] : null;
};
const publicCodeBlockAt = (annotations, pos) => {
  const r = publicRangeTouching((annotations && annotations.code) || [], pos, pos + 1);
  return r && isBlockCodeKind(r.kind) ? r : null;
};
function analyzePublicAnnotations(doc, mathSpans, previous) {
  const version = ((previous && previous.version) || 0) + 1;
  const src = doc.toString();                 // 只在闸门命中/首次构建时全文一次
  const opener = src.indexOf('<!--') >= 0;
  if (!opener) return EMPTY_PUBLIC_ANNOTATIONS;
  try {
    /* 契约：analyzePublic(source, { mathRanges }) -> { comments:[{from,to,block,closed}], code:[{from,to,kind}] }。
       comments/code 是冻结数组 ⇒ 先复制再排序，不能原地 sort。 */
    const res = analyzePublic(src, { mathRanges: mathSpans || [] }) || {};
    const comments = [...(res.comments || [])];
    const code = [...(res.code || [])];
    comments.sort((a, b) => a.from - b.from || a.to - b.to);
    code.sort((a, b) => a.from - b.from || a.to - b.to);
    return { comments, code, version, opener: true };
  } catch {
    /* 解析异常：文档已变，**绝不复用旧坐标**（旧位置会被映射成错的隐藏区）。
       返回空区间 ⇒ 注释按字面显示（不吞正文），保留 opener 让后续语法改动继续重算。 */
    return { comments: [], code: [], version, opener: true };
  }
}
const publicAnnotationsField = StateField.define({
  create(state) { return analyzePublicAnnotations(state.doc, state.field(mathSpansField).spans, null); },
  update(value, tr) {
    if (!tr.docChanged) return value;
    const nextMath = tr.state.field(mathSpansField).spans;
    let reparse = false;
    /* 只读局部：删除串/插入串 + 改动缝；普通行打字/回车不重算。不碰整篇 toString。 */
    tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
      if (reparse) return;
      const removed = tr.startState.doc.sliceString(fromA, toA), added = inserted.toString();
      /* 空态进入：只有改动缝真的拼出 `<!--` 才进入解析。 */
      if (!value.opener) {
        if (publicDelimiterTouchingChange(tr.state.doc, fromB, toB, true)) reparse = true;
        return;
      }
      const hasNewline = /[\r\n]/.test(removed) || /[\r\n]/.test(added);
      /* 能改变代码/数学/缩进解析的字符；`< ! > -` 不再一刀切，交给标记缝/端点/行签名判定。 */
      const structural = /[`~$\t]/.test(removed) || /[`~$\t]/.test(added);
      const delimiter = publicDelimiterTouchingChange(tr.state.doc, fromB, toB, false) ||
        publicCommentDelimiterTouched(value.comments, fromA, toA);
      const insideFence = publicInsideFence(value.code, fromA, toA);
      const shapeChanged = hasNewline ? (!insideFence && publicNewlineRisky(tr, fromA, fromB, toB)) :
        publicShapeKey(publicLineShape(tr.startState.doc.lineAt(Math.min(fromA, tr.startState.doc.length)).text)) !==
        publicShapeKey(publicLineShape(tr.state.doc.lineAt(Math.min(fromB, tr.state.doc.length)).text));
      if (structural || delimiter || shapeChanged ||
          publicCodeEditRisky(value.code, fromA, toA, hasNewline)) reparse = true;
    });
    if (!value.opener && !reparse) return EMPTY_PUBLIC_ANNOTATIONS;   // 零注释文档：永不解析
    if (reparse) return analyzePublicAnnotations(tr.state.doc, nextMath, value);
    /* 普通编辑（无语法变化）：区间随文档映射，版本不变 ⇒ 不触发编辑态全量重扫。 */
    const mapFrom = p => tr.changes.mapPos(p, 1), mapTo = p => tr.changes.mapPos(p, -1);
    const remap = c => { const f = mapFrom(c.from); return { ...c, from: f, to: Math.max(f + 1, mapTo(c.to)) }; };
    return { ...value, comments: value.comments.map(remap), code: value.code.map(remap) };
  },
});
function scanInlineMarks(doc, mathSpans, blocks = scanFencedBlocks(doc), annotations = EMPTY_PUBLIC_ANNOTATIONS) {
  const yamlEnd = frontMatterOf(doc)?.to ?? -1;
  const ann = annotations || EMPTY_PUBLIC_ANNOTATIONS;
  const commentRanges = ann.comments || [], parserCodeRanges = ann.code || [];
  const marks = []; // { from, to, hides: [[a,b],...], bullet? } wrapper 与隐藏件
  const overlapsMath = (a, b) => rangesTouching(mathSpans, a, b).some(s => a < s.to && b > s.from);
  /* 整条注释 mark：一条 range（不再逐行嵌套），hides 按行切开供零宽 replace。 */
  const commentHides = c => {
    const hides = [];
    let line = doc.lineAt(Math.min(c.from, doc.length));
    for (;;) {
      const a = Math.max(c.from, line.from), b = Math.min(c.to, line.to);
      if (b > a) hides.push([a, b]);
      if (line.to >= c.to || line.number >= doc.lines) break;
      line = doc.line(line.number + 1);
    }
    return hides;
  };
  for (const c of commentRanges) marks.push({ from: c.from, to: c.to, comment: true, block: !!c.block, hides: commentHides(c) });
  let cmtLine = 0;         // 当前行可能相交的注释下标
  let olCtx = null;        // 【有序列表】当前列表的计数上下文 { key, n }（key = 引用前缀+缩进+分隔符）
  let from = 0;
  for (const t of doc.iterLines()) {
    const line = { from, to: from + t.length, text: t };
    from += t.length + 1;
    if (line.from <= yamlEnd) continue;
    /* 【引用区前缀·唯一判据】所有"行首"假定一律先过 `tableLead()`（= tables.js 里那条唯一前缀正则，
     *  与表格 widget/命令/导出三处同源）。`qoff` ＝ 引用前缀（`>`、`> `、`> > `、`>\t` 等）的长度，
     *  `c` ＝ **去掉前缀后的内容**。改前这里全部直接拿 `t` 做行首判据 ⇒ 四类形态在引用区里全被前缀挡掉：
     *   · 无序列表圆点 `/^([ \t]*)([-*+])([ \t]+)(?=\S)/` 被 `>` 挡住 ⇒ 引用区里不画 •；
     *   · 围栏 ` ``` `/`~~~` 同样被挡住 ⇒ 引用区代码块不成块；
     *   · 尖括号自动链接没有 autolink 分支 ⇒ `<https://x>` 原样显示尖括号；
     *   · HTML 注释在编辑面没有概念 ⇒ `<!-- … -->` 字面显示。 */
    const code = blockAt(blocks, line.from);
    const lead = code ? codeBody(t,code) : tableLead(t);
    const qoff = lead.off;
    const c = qoff ? t.slice(qoff) : t;
    /* 【引用前缀先隐藏·2026-10-08】这一步必须在围栏判断**之前**做：
       否则 `inFence) continue` 会把引用区代码块行整个跳过 ⇒ 那些行的 `> ` 留在屏幕上
       （实测：`> ```js ` 已经成块、但每行都还挂着字面 `> `）。 */
    if (qoff) {
      const quoteDepth = Math.min(3, Math.max(1, (lead.q.match(/>/g) || []).length));
      marks.push({ from: line.from, to: line.from + qoff, qmark: true, quoteDepth, hides: [[line.from, line.from + qoff]] });
    }
    if (code || publicCodeBlockAt(ann, line.from)) { olCtx = null; continue; }
    /* 【HTML 注释·3.6.21】注释区间来自 analyzePublic 的全文分析（见文件上方 publicAnnotationsField）：
     *   · 整行被真注释覆盖 ⇒ 直接跳过其它行内扫描（注释 mark 已按整条 range 发过）；
     *   · 部分覆盖 ⇒ 行内格式/转义/图片一律不得与注释区间相交（free/inComment 守卫）。
     *   代码（围栏/缩进/跨行行内代码）里的 `<!--` 不再被当注释 ⇒ 不吞正文。 */
    while (cmtLine < commentRanges.length && commentRanges[cmtLine].to <= line.from) cmtLine++;
    const wholeLineComment = commentRanges[cmtLine] &&
      commentRanges[cmtLine].from <= line.from && commentRanges[cmtLine].to >= line.to;
    if (wholeLineComment) continue;
    const huge = t.length > 20000;
    const codeRecords = huge ? [] : inlineCodeSpans(c);
    const codeSpans = huge ? inlineCodeRanges(c) : codeRecords.map(s => [s.from, s.to]);
    const cBase = line.from + qoff, cEndPos = cBase + c.length;
    /* 跨行行内代码：至多一条区间从本行之前延续进来（parser 区间互不重叠）。 */
    const parserCode = [];
    let firstCode = publicLowerBound(parserCodeRanges, cBase);
    if (firstCode > 0 && parserCodeRanges[firstCode - 1].to > cBase) {
      firstCode -= 1;
      const r = parserCodeRanges[firstCode];
      if (isInlineCodeKind(r.kind))
        parserCode.push([Math.max(r.from, cBase) - cBase, Math.min(r.to, cEndPos) - cBase]);
      firstCode += 1;
    }
    for (let i = firstCode; i < parserCodeRanges.length; i++) {
      const r = parserCodeRanges[i];
      if (r.from >= cEndPos) break;
      if (!isInlineCodeKind(r.kind) || r.to <= cBase) continue;
      parserCode.push([Math.max(r.from, cBase) - cBase, Math.min(r.to, cEndPos) - cBase]);
    }
    const inCodeSpan = (a, b) => parserCode.some(([x, y]) => a < y && b > x) || codeSpans.some(([x, y]) => a < y && b > x);
    /* 本行相交的注释：从游标向后走，条数与相交数同阶（不再每行 filter 全部注释）。 */
    const lineComments = [];
    for (let i = cmtLine; i < commentRanges.length && commentRanges[i].from < line.to; i++) {
      if (commentRanges[i].to > line.from) lineComments.push(commentRanges[i]);
    }
    const inComment = (a, b) => lineComments.some(r => a < r.to && b > r.from);
    // 无序列表标记：- / * / + ＋空格 → 阅读态换 • 圆点（光标入行显源码，同 F7 规则）
    // 【引用区】判据对象换成 `c`（去前缀后的内容），`base` 把索引加回前缀长度。
    const base = line.from + qoff;
    const lm = /^([ \t]*)([-*+])([ \t]+)(?=\S)/.exec(c);
    if (lm && !overlapsMath(base, base + lm[0].length)) {
      const a = lm[1].length;
      marks.push({ from: base + a, to: base + lm[0].length, bullet: true, hides: [] });
      olCtx = null;                                   // 列表类型切换 ⇒ 有序计数重新起算
    }
    /* 【有序列表】`1.` / `3)`：显示**序号本身**（Typora/CommonMark 口径），不是圆点。
     *  改前这里也发 `bullet: true` ⇒ 有序项被画成 `•`（Lead 用 Typora 同屏对照实锤）。
     *  序号规则按 **CommonMark**：计数从**列表首项声明的数字**起步（`3. c` 起首就是 `3.`），
     *  其后**逐项 +1**（`1. a / 3. b` ⇒ `1. / 2.`，不是 `1. / 3.`）；空行或非列表行打断列表。
     *  与 Typora 实测一致（同一夹具：引用区 `> 1./> 2./> 3.` 渲染成 `1./2./3.`）。 */
    const ol = /^([ \t]*)(\d{1,9})([.)])([ \t]+)(?=\S)/.exec(c);
    const olKey = ol ? (qoff + "|" + ol[1].length + "|" + ol[3]) : null;
    if (ol && !overlapsMath(base, base + ol[0].length)) {
      /* 【空行断列表】CommonMark：空行结束列表 ⇒ 计数必须**重新起算**。
         改前只有"非列表行"才清 `olCtx`，于是两段列表（中间隔一个空行）会被当成同一段继续加下去
         （实测：第二段 `1. 从 1 开始` 被显示成 `5.`）。 */
      if (olCtx && olCtx.broke) olCtx = null;
      if (!olCtx || olCtx.key !== olKey) olCtx = { key: olKey, n: parseInt(ol[2], 10) || 1 };
      marks.push({ from: base + ol[1].length, to: base + ol[0].length, ordered: olCtx.n, hides: [] });
      olCtx.n += 1;
      olCtx.broke = false;
    } else if (!ol && !lm) {
      if (c.trim() === "") { if (olCtx) olCtx.broke = true; }   // 空行：标记"下次要重起"
      else olCtx = null;                                        // 别的行：直接结束
    }
    /* 引用记号（`> `、`> > ` 等）的隐藏已经**上移到围栏判断之前**统一做（见本函数开头），
       这样围栏行与普通行走同一条路径，不会因为 `inFence) continue` 被漏掉。 */
    /* 【长行护栏】本机复现的 8.13MB 文档有 20 行 5~90 万字符：逐字符转义循环＋行内标记正则
       在那种行上等于每键扫 850 万字符。图片扫描（上面已跑完）不受影响。 */

    // 【A2-P0①补全】转义序列的「\」本身阅读态隐藏（vditor 语义：\* 显示为 *）
    for (let k = 1; !huge && k < t.length; k++) {
      if (t[k - 1] === "\\" && "*~`[]()#_$".includes(t[k]) && !inCodeSpan(k - qoff - 1, k - qoff) && !inComment(line.from + k - 1, line.from + k) && !overlapsMath(line.from + k - 1, line.from + k)) {
        marks.push({ from: line.from + k - 1, to: line.from + k, hides: [[line.from + k - 1, line.from + k]] });
      }
    }
    const consumed = []; // 已占用区间（防止 bold/em/链接互相啃）
    const pureFormats = new Set(); // parallel pure-format record identities only
    // 【A2-P0①】转义禁区：\X（X∈标记字符）不是标记——\*text\* 必须显示 *text*
    /* 【2026-10-09·按行成本】先做一次整行**原生** `indexOf("\\")`：整个函数里 `escapedAt` 会被
       每个候选调用一次，改前每次都要逐字符扫它自己的 [a,b) 区间（大图行上合计上千万次）。
       一行里没有反斜杠时**语义上必然返回 false** ⇒ 这一次原生扫描就是全部成本。 */
    const __hasEsc = c.indexOf("\\") >= 0;
    const escapedAt = (a, b) => {
      if (!__hasEsc) return false;
      /* 【`<` 与 `>` 也要算标记字符·2026-10-11】改前集合是 "*~`[]()#" ✗，**不含尖括号** ✗
         ⇒ 写 `\<u>x</u>` 时 `escapedAt` 恒 false ✗ ⇒ 转义的那对标签照样被投影成下划线 ✗
         （实测验收 U7：屏幕上 `\不该有下划线` 带了下划线、`<u>`/`</u>` 被吃掉 ✗，
         而 Typora/CommonMark 的口径是"**反斜杠转义 ⇒ 这一对按字面**" ✓）。 */
      for (let k = a; k < b; k++) if (t[k - 1] === "\\" && "*~`[]()#<>".includes(t[k])) return true;
      return false;
    };
    /* 【5.8·嵌套强调·2026-10-09】重叠只在**严格内含**时放行 —— 但**只对强调类**（粗体/斜体/三连星）：
       外层 `**…**` 是包裹件（只替换两侧定界符），它里面的 `*斜体*` 必须还能被扫到；
       若把这条放给**链接/行内代码**，链接扫描就会钻进行内代码把 `[` 与 `](…)` 隐掉
       （实测：`![行内码图](data:…)` 被吃成 `!行内码图`，把清单 1.17 打红）。
       ⇒ `nest` 由调用点显式声明，默认 false（严格）。 */
    const free = (a, b, nest) =>
      !consumed.some(([x, y, edge = 0]) => a < y && b > x && !(nest && a > x && b < y && a >= x + edge && b <= y - edge))
      && !overlapsMath(base + a, base + b) && !inComment(base + a, base + b) && !escapedAt(a, b);
    const take = (a, b, edge = 0) => { const record = [a, b, edge]; consumed.push(record); return record; };
    /* 【图片】两条写法都替换成真图。**传 `c` 而不是 `line`**：`scanImageMarks` 内部 `base` 已含 `qoff`，
       它自己再拿整行扫就会把前缀算两遍（见该函数注释）——`free`/`take` 也按 `c` 的相对下标工作。 */
    /* 【1.17·行内代码优先】行内代码里的图片写法必须保持**字面**（Typora 口径：代码里一律原文）。
       图片扫描在本函数里**先跑**，此刻行内代码还没被扫描 ⇒ 必须在图片扫描的 free 里**额外排除行内代码区间**，
       否则写在反引号里的 `![x](y)` 会变成真图（清单 1.17 就是这么红的）。
       注意用**独立的 codeSpans**、不调 take()：take 会把它算作已占用，后面真正的行内代码扫描就再也吃不到它了。 */

    for (const mk of scanImageMarks(line, c, (a, b) => !inCodeSpan(a, b) && !inComment(base + a, base + b) && free(a, b), take, qoff)) marks.push(mk);
    const push = (a, b, hides) => marks.push({
      from: base + a, to: base + b,
      hides: hides.map(([x, y]) => [base + x, base + y]),
    });
    // 逐类扫描：拒绝（占用/数学重叠）时 lastIndex 只进 1——matchAll 的整段推进
    // 会吞掉后续配对的定界符（实测 *楷体* 的开星被前一个被拒匹配吃掉、永不隐藏）。
    // 【2026-10-07 修·判据对象错位】冲突只按**真正会被替换的定界符区间**判定：
    // 包裹件本身不替换内容（只 replace 两侧定界符），所以"**加粗里裹着行内公式**"不是冲突。
    // 旧判据拿整个 [a,b] 去测数学重叠 ⇒ `称为 $X$ **诱导的 $\sigma$-域（$\sigma$-field …）**。`
    // 这种最常见写法整对被拒 ⇒ 星号原样露出（实测：正文行 127）。
    let sharedFormats;
    const inlineFormats = () => {
      if (sharedFormats === undefined) {
        try {
          let source = c;
          if (source.includes('$')) {
            const masked = source.replaceAll('$', '%').split('');
            for (const span of rangesTouching(mathSpans, base, base + c.length))
              masked.fill('%', Math.max(0, span.from - base), Math.min(c.length, span.to - base));
            source = masked.join('');
          }
          const spans = inlineEmphasisSpans(source);
          sharedFormats = {
            strong: new Set(spans.filter(span => span.width === 2).map(span => span.from + ':' + span.to)),
            emphasis: spans.filter(span => span.width === 1),
          };
        } catch { sharedFormats = { strong: new Set(), emphasis: [] }; }
      }
      return sharedFormats;
    };
    const ownsSharedStrong = (from, to) => inlineFormats().strong.has(from + ':' + to);
    const scan = (re, width, hideTail, nest, openLen, closeLen, pureFormat) => {
      if (huge) return;   // 【长行护栏】巨行只做图片扫描
      let m;
      re.lastIndex = 0;
      while ((m = re.exec(c))) {
        let a = m.index;
        const b = m.index + m[0].length;
        const shiftedStrong = pureFormat === 'strong' && width === 2 && c[a + 2] === '*' &&
          a > 0 && c[a - 1] !== '*' && !/\s/.test(c[a - 1]) && ownsSharedStrong(a + 1, b);
        if (shiftedStrong) a++;
        /* 【开/闭标记长度可以不等·2026-10-11 实测缺陷】原实现只有**一个** `width` ✗ ——
           对 `**`/`~~`/`__`（开闭都是 2）够用 ✓，但 `<u>…</u>` 是 **3 与 4** ✗
           ⇒ 开标签只隐掉前 2 个字符（`<u` ✓、`>` 留在屏幕上 ✗）、收标签只隐掉末 2 个（`u>` ✓、`</` 留着 ✗）。
           实测屏幕文本：`'甲词2020<'` + 游离 `'u'`(8.05px) + `'>年5月1号是</'` + 游离 `'u'` + `'>周几（周五）'`
           —— 这正是用户看到"下划线没渲染、只多出两个 u"的原因 ✓（本轮就此定案 ✓）。
           ⇒ 允许分开给 openLen / closeLen ✓（不传则退回 width ✓，既有调用一行都不用改 ✓）。 */
        const oL = openLen || width, cL = closeLen || width;
        const hides = hideTail
          ? [[a, a + 1], [c.indexOf("]", a), b]]
          : [[a, a + oL], [b - cL, b]];
        if (!hides.every(([x, y]) => x >= 0 && y > x && !(nest === true && inCodeSpan(x, y)) && free(x, y, nest === true))) { re.lastIndex = m.index + 1; continue; }
        push(a, b, hides);
        const strongEdge = pureFormat === 'strong' && c[a] === '*' &&
          (shiftedStrong || c[a - 1] !== '*' && c[b] !== '*' &&
            (width === 3 || width === 2 && c[a + 2] !== '*' && c[b - 3] !== '*')) ? width : 0;
        const record = take(a, b, strongEdge);
        if (pureFormat) pureFormats.add(record);
      }
    };
    for (const { from: a, to: b, innerFrom, innerTo } of codeRecords) {
      // The parser owns literal escapes inside code; a backslash before its
      // closing fence cannot turn that delimiter into prose.
      if (consumed.some(([x, y]) => a < y && b > x) || inComment(base + a, base + b) || overlapsMath(base + a, base + b)) continue;
      push(a, b, [[a, innerFrom], [innerTo, b]]);
      take(a, b);
    }
    scan(/\*\*\*[^*\n]+\*\*\*/g, 3, false, true, undefined, undefined, 'strong');   // 三连星
    /* 【5.8·嵌套强调】粗体的内容类必须**允许内部单个星**（`**粗体里 *斜体* 缀**`）：
       改前是 `[^*\n]+` ⇒ 整对匹配不上 ⇒ 斜体正则从第二个星起匹配、把**内侧**两个星隐掉，
       结果外面留一对星（实测文本 `*粗体里 斜体 收尾*` 就是这么来的）。
       用 `(?:\*(?!\*)|[^*\n])+`：单个星可入内容，**双星仍然终止**匹配 ⇒ 不会跨段吞并两个独立粗体。 */
    scan(/\*\*(?:\*(?!\*)|[^*\n])+\*\*/g, 2, false, true, undefined, undefined, 'strong');      // strong
    scan(/__[^_\n]+__/g, 2, false, false, undefined, undefined, 'strong');
    scan(/~~[^~\n]+~~/g, 2, false, false, undefined, undefined, 'strike');          // strike
    /* 【下划线 `<u>…</u>`·2026-10-11 用户报障补齐】Typora 口径的下划线存的就是 `<u>…</u>`
       （Ctrl+U ✓，与 2.x 线同口径 ✓）。改前**根本没有这条规则** ✗ ⇒ 快捷键插进去的标签
       **原样显示**在屏幕上 ✗（实测：`行textContent="<u>前向词</u>"`、可见字形 `["u","u"]` ✗
       = 只隐藏了尖括号、字母 u 与斜杠都露着 ✗）。
       放在这里（`~~` 之后、自动链接之前）：与 `<https://…>` 的自动链接规则**形态不同** ✓
       （后者要求 scheme ✓）⇒ 两条不会互相啃 ✓；命中后 `take()` 占位 ⇒ 内层 `*`/`**` 不再被当强调 ✓。
       转义守位（`\<u>x</u>`）走 free() 里的 escapedAt ✓ ⇒ 反斜杠转义的尖括号保持字面 ✓。 */
    /* 【下划线 <u>…</u>·2026-10-11 定案】真因是**开闭标记长度不等**（`<u>` 3、`</u>` 4）✗ ——
       而 `scan()` 原来只有一个 `width` ⇒ 开标签只隐 `<u`、收标签只隐 `u>` ⇒ 屏幕上留下 `>` 与 `</`，
       外加两个被高亮拆出来的游离 `u` 字形 ✗（用户看到的"下划线没渲染"就是这个 ✓）。
       这里用**自带配对的正则**逐段算实际长度 ✓（顺带支持 `<u >` / `</u >` 这类带空格写法 ✓），
       并把**内文区间**记下来 ✓ —— 标签由通用的 hides 隐掉 ✓，内文由 `mp-u` 类加下划线 ✓。 */
    if (!huge) {
      let um;
      /* 【配对的硬约束·2026-10-11 实测事故】第一版正则写成 `/<u(?:\s[^<>\n]*)?>([^<\n]+)<\/u\s*>/`
         ✗ —— 内文那段**不排除 `<`** ✗ ⇒ 一行里没有 `<u>` 时，它会把**另一行**的 `<u>` 当成
         "本行的开标签"、一路吃到本行的 `</u>` ✗ ⇒ 实测**对照行**（压根没有标签）整段被套上下划线 ✓，
         而且出现 span 套 span 的错乱嵌套 ✗。
         ⇒ 两条硬约束：① **不许跨行**（内文与标签里都不含 `\n` ✓）；② **内文不许含 `<`** ✗
         （否则就会"吃"到别处的标签 ✓）。这样"最近的一对 `<u>…</u>`"才唯一 ✓。 */
      const ure = /<(u|sup|sub)(?:\s[^<>\n]*)?>([^<\n]+?)<\/\1\s*>/gi;
      while ((um = ure.exec(c))) {
        const a = um.index, b = a + um[0].length;
        /* 【开/闭长度都按**实际标记**算·2026-10-11】开长 = 到第一个 `>` 为止（`<u>` / `<u >` 都吃 ✓）；
           内容长 = 捕获组长度 ✓；收长 = 总长 − 开长 − 内容长 ✓（只减一次 ✗ 见下）。
           【为什么用"算长度"而不是"搜内文"】先前写成 `um[0].indexOf(um[1])` ✗ ——
           内文与标签**重字**时（`<u>u</u>`、`<u>/u/u</u>`）会搜到**开标签里的那个字符** ✗
           ⇒ 内文区间落进标签、hides 与 mark 重叠 ✗（调研臂与我这边的重字形态都指向这一处 ✓）。
           用长度算**与内容无关** ✓，不存在这个歧义 ✓。 */
        const openLen = um[0].indexOf(">") + 1;                  // `<u>` / `<u >` 的实际长度 ✓
        const innerLen = um[2].length;
        /* 【长度算式要"只减一次"·2026-10-11 当场踩到】第一版写成
           `um[0].length - (innerTo - a) - (innerFrom - a)` ✗ —— 把内文长度**减了两次**
           ⇒ 收尾长度算成 2（真值 4）⇒ 只隐掉 `u>`，屏幕上留 `/` 与游离 `u` ✗。
           正解：收尾长度 = 总长 − 开的长度 − 内文长度 ✓。 */
        const closeLen = um[0].length - openLen - innerLen;
        const innerFrom = a + openLen;
        const innerTo = innerFrom + innerLen;
        if (!free(a, innerFrom) || !free(innerTo, b)) { ure.lastIndex = um.index + 1; continue; }
        push(a, b, [[a, a + openLen], [innerTo, innerTo + closeLen]]);
        const mk = marks[marks.length - 1];
        mk.textStyle = um[1].toLowerCase();
        mk.uOnly = mk.textStyle === 'u';
        /* 【uInner 必须是绝对坐标·2026-10-11 实测事故】`push()` 会把 `hides` 加上 `base` ✓，
           但 `uInner` 是我**自己挂上去的附加字段** ⇒ `push` 不会管它 ✗ ——
           第一版直接存了**相对行首**的偏移 ✗ ⇒ 装饰层把它当绝对位置用 ✗
           ⇒ 下划线贴到了**别的行**上（实测：两行文档，第 2 行的下划线跑到第 1 行，
           自报区间 `data-mpu="3-10"` 与第 1 行的 `：2020年5` 正好对上 ✓ —— 靠这个自证一眼定案 ✓）。
           ⇒ 统一口径：**引擎里所有位置字段都是文档绝对坐标** ✓。 */
        mk.uInner = [base + innerFrom, base + innerTo];
        const uRecord = take(a, b);
        pureFormats.add(uRecord);
      }
    }
    if (!huge) for (const span of inlineLinkSpans(c)) {
      const blocked = consumed.some((rec) =>
        span.hides.some(([a, b]) => a < rec[1] && b > rec[0]) &&
        !(pureFormats.has(rec) && span.from > rec[0] && span.to < rec[1]));
      const hideBlocked = span.hides.some(([a, b]) =>
        inCodeSpan(a, b) || overlapsMath(base + a, base + b));
      if (blocked || hideBlocked) continue;
      push(span.from, span.to, span.hides);
      marks[marks.length - 1].href = webLink(span.href);
      take(span.from, span.to);
    }
    /* 【尖括号自动链接 `<https://…>` / `<mailto:…>`】与链接同一观感：**两侧尖括号都隐去**、文字保留。
     *  只认带 scheme 的（`https:`/`http:`/`mailto:`/`ftp:`…）⇒ `<不是链接>` 保持字面。
     *  行内代码里的 `<https://x>` 不受影响：`scan(/`…`/)` 更早跑并 `take()` 占位，这里 `free()` 会拒。
     *  放在最后扫：链接/代码已占位，避免互相啃。 */
    scan(/<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^<>\s]*)>/g, 1);
    scan(/\*[^*\n]+\*/g, 1, false, true);          // 斜体（最后扫：避免啃粗体内部；nest=true 才能落在粗体里）
    if (!huge && c.includes('**') && /(^|[^*])\*(?!\*)/.test(c)) {
      for (const span of inlineFormats().emphasis) {
        const a = span.from, b = span.to;
        if (!c.slice(a + 1, b - 1).includes('**')) continue;
        if (consumed.some(([x, y]) => a < y && b > x &&
            !(a < x && b > y || a > x && b < y))) continue;
        const hides = [[a, a + 1], [b - 1, b]];
        if (!hides.every(([x, y]) => !inCodeSpan(x, y) && free(x, y, true))) continue;
        push(a, b, hides);
        take(a, b, 1);
      }
    }

  }
  return marks;
}
// A local scan owns the entire edited line. All coordinates in a retained
// mark belong to its source span, including payload, editable image text and
// styled text bounds. Before that line they stay fixed. After it they shift together.
function shiftInlineMark(mark, delta) {
  if (!delta) return mark;
  const moved = { ...mark, from: mark.from + delta, to: mark.to + delta,
    hides: mark.hides.map(([a,b]) => [a + delta, b + delta]) };
  if (mark.uInner) moved.uInner = mark.uInner.map(pos => pos + delta);
  if (mark.payload) {
    moved.payload = mark.payload.map(pos => pos + delta);
    moved.editFrom = mark.editFrom + delta;
  }
  return moved;
}

function replaceInlineMarkLine(previous, local, before, after, delta) {
  const prefix = [], suffix = [];
  for (const mark of previous) {
    if (mark.to < before.from) prefix.push(mark);
    else if (mark.from > before.to) suffix.push(shiftInlineMark(mark, delta));
  }
  const combined = prefix.concat(local.map(mark => shiftInlineMark(mark, after.from)), suffix);
  // Full scans emit comments first and can group different mark types on one
  // line. Keep the stable source ordering established by the previous algorithm.
  for (let i = 1; i < combined.length; i++)
    if (combined[i].from < combined[i - 1].from) return combined.sort((a,b) => a.from - b.from);
  return combined;
}

// Marks outside the edited physical line were carried forward by the producer.
// Keep the proof on the transaction so it cannot retain a chain of old documents.
const localInlineMarkEdits = new WeakSet();
const inlineMarksField = StateField.define({
  create(state) { return scanInlineMarks(state.doc, state.field(mathSpansField).spans, state.field(markdownContext).blocks, state.field(publicAnnotationsField)); },
  update(value, tr) {
    if (!tr.docChanged) return value;
    const context = tr.state.field(markdownContext);
    const annotations = tr.state.field(publicAnnotationsField);
    /* 注释/代码区间重算过（版本变）⇒ 不许走局部路径：局部扫描拿不到全文文法上下文。 */
    const annotationsFresh = annotations.version !== tr.startState.field(publicAnnotationsField).version;
    const plan = tr.state.field(editPlan), map = p => tr.changes.mapPos(p, 1);
    const mapMark = m => ({ ...m, from: map(m.from), to: map(m.to), hides: m.hides.map(([a,b]) => [map(a),map(b)]),
      ...(m.uInner ? { uInner: m.uInner.map(map) } : {}), ...(m.payload ? { payload: m.payload.map(map), editFrom: map(m.editFrom) } : {}) });
    /* 行首不再有独立闸门：缩进/围栏等结构变化会由 publicAnnotationsField 的签名/标记闸门
     * 触发重算并抬高 version ⇒ annotationsFresh；普通行首打字照旧走单行局部路径。 */
    const commentDelim = !!plan && (/<!--|-->/.test(plan.before.text) || /<!--|-->/.test(plan.after.text));
    if (!context.rebuilt && plan && plan.after.from > (frontMatterOf(tr.state.doc)?.to ?? -1) && !annotationsFresh && !commentDelim &&
        !blockAt(context.blocks, plan.after.from) && !publicCodeBlockAt(annotations, plan.after.from) &&
        !publicCodeBlockAt(annotations, plan.before.from) &&
        !/<!--|-->|^\s*(?:\d+[.)]|[-+*])\s/.test(plan.before.text.slice(quoteLead(plan.before.text).off)) &&
        !value.some(m => m.comment && m.from <= plan.before.to && m.to >= plan.before.from) &&
        !rangesTouching(value, plan.before.from, plan.before.to).some(m => m.from < plan.before.from || m.to > plan.before.to)) {
      const from = plan.after.from, to = plan.after.to;
      const localMath = rangesTouching(tr.state.field(mathSpansField).spans, from, to).map(s => a1MapSpan(s, p => p-from));
      /* 本篇无注释标记、行首未动 ⇒ 该行不可能是真注释/缩进代码边界，空 annotations 安全。 */
      const local = scanInlineMarks(Text.of([plan.after.text]), localMath, [], EMPTY_PUBLIC_ANNOTATIONS);
      localInlineMarkEdits.add(tr);
      return replaceInlineMarkLine(value, local, plan.before, plan.after, tr.newDoc.length - tr.startState.doc.length);
    }
    let touched = context.rebuilt || !plan || annotationsFresh;
    tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
      if (touched) return;
      const removed = tr.startState.doc.sliceString(fromA, toA), added = inserted.toString();
      if (/[`*_~$\\\n\r<>!\[\]()]/.test(removed) || /[`*_~$\\\n\r<>!\[\]()]/.test(added) ||
          /<!--|-->/.test(removed) || /<!--|-->/.test(added) ||
          value.some(m => fromA <= m.to && toA >= m.from) ||
          !!publicRangeTouching(annotations.code, fromA, toA) ||
          hasImageCandidate(tr.startState.doc.lineAt(fromA).text) || hasImageCandidate(tr.state.doc.lineAt(fromB).text)) touched = true;
    });
    if (touched) return scanInlineMarks(tr.state.doc, tr.state.field(mathSpansField).spans, context.blocks, annotations);
    return value.map(mapMark);
  },
});
// An interior insertion with an unchanged structural parse moves the end of the
// edited line and both endpoints of later lines. The structure field maps both
// container endpoints with positive association (including an exact start).
function insertionMathContexts(previous, tr, structure, count) {
  const rows = previous?.byKind.get("math");
  if (!rows || rows.length !== count || !tr?.docChanged || structure?.rebuilt !== false) return null;
  const plan = tr.state.field(editPlan);
  if (!plan || plan.changes.length !== 1) return null;
  const change = plan.changes[0], at = change.fromA, n = change.toB - change.fromB;
  if (at !== change.toA || at !== change.fromB || n <= 0 || at <= plan.before.from || at >= plan.before.to)
    return null;
  let last = null, mapped = null;
  const paths = new WeakMap();
  const byLine = new Map();
  let lastLine = null;
  const right = p => p < at ? p : p + n;
  function move(context) {
    if (context === last) return mapped;
    last = context;
    const from = context.from > at ? context.from + n : context.from, to = right(context.to);
    let path = context.path;
    if (path.length && path.some(p => p.to >= at)) {
      let current = paths.get(path);
      if (!current) {
        current = path.map(p => p.to < at ? p : { ...p, from: right(p.from), to: right(p.to) });
        paths.set(path, current);
      }
      path = current;
    }
    return mapped = from === context.from && to === context.to && path === context.path ? context :
      { depth: context.depth, lead: context.lead, indent: context.indent, from, to, path, key: context.key };
  }
  function remember(c) {
    if (lastLine?.from === c.from) return lastLine;
    lastLine = byLine.get(c.from) || c;
    if (lastLine === c) byLine.set(c.from,c);
    return lastLine;
  }
  return { rows, at, n, move, remember, byLine };
}

const regionIndexField = createRegionIndex((state, previous, tr) => {
  const base = state.field(imgBaseField), structure = state.field(markdownContext), blocks = structure.blocks;
  const contextReader = createContainerContextReader(state.doc,structure);
  const context = pos => contextReader(pos,blockAt(blocks,pos));
  const spans = state.field(mathSpansField).spans;
  const move = previous && tr ? insertionMathContexts(previous, tr, structure, spans.length) : null;
  const rows = spans.map((s, i) => {
    const prior = move?.rows[i];
    let descriptor;
    if (prior && s.from === (prior.from < move.at ? prior.from : prior.from + move.n)) {
      descriptor = move.move(prior.context);
    } else descriptor = context(s.from);
    if (move) descriptor = move.remember(descriptor);
    if (prior && s === prior.data && descriptor === prior.context) return prior;
    return { kind: 'math', form: s.display ? 'display' : 'inline', from: s.from, to: s.to,
      data: s, content: s.tex, context: descriptor, id: null, revision: 0, contextVersion: 0 };
  });
  const otherContext = pos => (move && move.byLine.get(state.doc.lineAt(pos).from)) || context(pos);
  for (const m of state.field(inlineMarksField)) if (m.image) rows.push({ kind: 'image', form: m.form, scanOrder: rows.length,
    from: m.from, to: m.to, data: m, payload: m.payload, editFrom: m.editFrom,
    content: [m.image.src, m.image.alt, m.image.title, m.image.width, m.image.height, m.image.align],
    context: move && base === 0 && !blockAt(blocks,m.from) ? otherContext(m.from) : contextReader(m.from,null,base) });
  const diagrams = new Map(state.field(mermaidBlocksField).map(b => [b.from, b]));
  const markdownFences = new Map(state.field(markdownFenceBlocksField).map(b => [b.from, b]));
  for (const b of blocks) {
    const diagram = diagrams.get(b.from), mdFence = markdownFences.get(b.from);
    rows.push({ kind: diagram ? 'mermaid' : mdFence ? 'markdown' : 'code', form: b.char,
      from: b.from, to: b.to, data: diagram || mdFence || b, sourceOwned: !diagram && !mdFence,
      content: diagram?.src ?? mdFence?.src ?? null, context: otherContext(b.from) });
  }
  for (const t of state.field(tableDataField)) rows.push({ kind: 'table', from: t.from, to: t.to,
    data: t, sourceOwned: true, content: null, context: otherContext(t.from) });
  return rows;
}, [imgBaseField], true);
const regionSessionField = createRegionSession(regionIndexField);
// Normal editing needs a small end margin. An active image/source session needs
// the viewport-sized margin used by the locked CM6 scrollPastEnd implementation
// so expansion can retain its visual anchor, including in a short document.
const tailSpacePlugin = ViewPlugin.fromClass(class {
  constructor() { this.height = 48; this.attrs = { style: 'padding-bottom: 48px' }; }
  update({ view }) {
    const activeImage = !!view.state.field(regionSessionField).imageId;
    const height = activeImage ? Math.max(48, view.viewState.editorHeight - view.defaultLineHeight - view.documentPadding.top - 0.5) : 48;
    if (height !== this.height) { this.height = height; this.attrs = { style: `padding-bottom: ${height}px` }; }
  }
});
const tailSpace = [tailSpacePlugin, EditorView.contentAttributes.of(view => view.plugin(tailSpacePlugin)?.attrs || null)];
const rendererLifecycle = createRenderLifecycle(regionIndexField);
const viewportIntent = createViewportIntent(regionIndexField, mpZoomOf);

class ImagePayloadWidget extends WidgetType {
  constructor(id, length) { super(); this.id = id; this.length = length; }
  eq(o) { return o.id === this.id && o.length === this.length; }
  toDOM(inputView) {
    const chip = document.createElement('span'); chip.className = 'mp-image-payload';
    chip.textContent = `… ${this.length.toLocaleString()} 字符 · 展开`;
    chip.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      const r = inputView.state.field(regionIndexField).byId.get(this.id);
      if (!r?.payload) return;
      viewportIntent.cancel(inputView);
      inputView.dispatch({ effects: expandRegionPayload.of(this.id), selection: { anchor: r.payload[0] + 24 },
        annotations: Transaction.addToHistory.of(false) });
      inputView.focus();
    });
    return chip;
  }
  ignoreEvent() { return false; }
}
function imageSessionDecorations(state) {
  const session = state.field(regionSessionField), region = state.field(regionIndexField).byId.get(session.imageId);
  if (!region) return Decoration.none;
  const m = region.data, im = m.image, out = [Decoration.widget({
    widget: new ImageWidget(im.src, im.alt, im.title, im.width, im.height, im.align, region, true), block: true, side: 1,
  }).range(m.to)];
  if (isEmbeddedImage(region)) out.push(protectedPayloadDecoration(region));
  else if (!session.expanded && m.payload && m.payload[1] - m.payload[0] > 512) {
    const from = m.payload[0] + 24, to = m.payload[1] - 16;
    out.push(Decoration.replace({ widget: new ImagePayloadWidget(region.id, to - from) }).range(from, to));
  }
  return Decoration.set(out, true);
}
const imageSessionField = StateField.define({
  create: imageSessionDecorations,
  update(value, tr) {
    if (!tr.docChanged && tr.startState.field(regionSessionField) === tr.state.field(regionSessionField) &&
        tr.startState.field(regionIndexField) === tr.state.field(regionIndexField) &&
        tr.startState.field(imgPreviewField) === tr.state.field(imgPreviewField)) return value;
    return imageSessionDecorations(tr.state);
  },
  provide: f => EditorView.decorations.from(f),
});
/* 【前沿机制】长 src 的图当**原子区间**：方向键/选区整块跳过，避免把巨串灌回 DOM。
   短 URL 的图不加原子 —— 保留"光标入内即可改地址"的既有手感。 */
const imageAtomicRanges = EditorView.atomicRanges.of((view) => {
  const marks = view.state.field(inlineMarksField, false) || [];
  const rs = [];
  const session = view.state.field(regionSessionField), index = view.state.field(regionIndexField);
  for (const m of marks) if (m.image) {
    const r = regionAt(index, m.from, 'image');
    const protectedImage = isEmbeddedImage(r), tableSource = tableEffectiveSource(view.state);
    if (!protectedImage && m.image.src.length <= 512) continue;
    if (r?.id === session.imageId || protectedImage && tableSource && r.from >= tableSource.from && r.to <= tableSource.to) {
      if (protectedImage) { rs.push(Decoration.replace({}).range(...r.payload)); continue; }
      if (!session.expanded && m.payload && m.payload[1] - m.payload[0] > 512) rs.push(Decoration.replace({}).range(m.payload[0] + 24, m.payload[1] - 16));
    } else rs.push(Decoration.replace({}).range(m.from, m.to));
  }
  return Decoration.set(rs, true);
});
// Keyboard extension across a math boundary includes the complete expression.
// Pointer gestures use glyph/source positions, including when one end is outside.
function mathSnapRange(spans, r, previousMain) {
  if (r.empty || previousMain && previousMain.eq(r)) return null;
  let anchor = r.anchor, head = r.head;
  for (const s of spans) {
    if (s.display) continue;
    if (anchor > s.from && anchor < s.to) {
      if (head >= s.to) anchor = s.from;
      else if (head <= s.from) anchor = s.to;
    }
    if (head > s.from && head < s.to) {
      if (anchor >= s.to) head = s.from;
      else if (anchor <= s.from) head = s.to;
    }
  }
  return anchor === r.anchor && head === r.head ? null : EditorSelection.range(anchor, head, r.goalColumn, r.bidiLevel, r.assoc);
}
const mathPointerSelectionSnap = EditorState.transactionFilter.of((tr) => {
  if (tr.docChanged) return tr;
  const ev = tr.annotation(Transaction.userEvent) || '';
  if (!ev.startsWith('select') || tr.isUserEvent('select.pointer') || tr.isUserEvent('select.cell')) return tr;
  const sel = tr.selection;
  if (!sel || !sel.ranges.length) return tr;
  if (sel.ranges.length === 1 && !sel.main.empty && tr.startState.field(renderedTableSelection, false) &&
      sel.main.anchor === tr.startState.selection.main.anchor) return tr;
  const spans = tr.state.field(mathSpansField, false)?.spans;
  if (!spans || !spans.length) return tr;
  let changed = false, oldIndex = 0;
  const previous = tr.startState.selection.ranges;
  const ranges = sel.ranges.map((r) => {
    // Adding a caret must not widen an earlier precise glyph selection.
    while (oldIndex < previous.length && previous[oldIndex].from < r.from) oldIndex++;
    const snapped = mathSnapRange(spans, r, previous[oldIndex]);
    if (!snapped) return r;
    changed = true;
    return snapped;
  });
  if (!changed) return tr;
  return [tr, { selection: EditorSelection.create(ranges, sel.mainIndex) }];
});
/** 引用标记的零宽占位（见 scanInlineMarks 里的说明）：不显示任何字形，但**在行盒里留一个零宽盒**，
 *  让整段引用被选中时原生高亮仍然是连续的一块。`aria-hidden` 免得读屏念出一串空。 */
class QuoteMarkWidget extends WidgetType {
  constructor(depth) { super(); this.depth = depth; }
  eq(other) { return other.depth === this.depth; }
  toDOM() {
    const span = document.createElement("span");
    span.className = "mp-qmark";
    span.dataset.mpQd = String(this.depth);
    span.setAttribute("aria-hidden", "true");
    return span;
  }
  ignoreEvent() { return true; }
}
/* 【PATCH-5·标题行查找】阅读态要把"落点在某标题行内"的行内定界符冻结（见
 *  inlineMarkDecorations）。判据必须来自 lineStylesField —— 它是**唯一真源**：
 *  scanLineStyles 先跳过了 ``` 围栏块与 frontMatter，才跑 `^( {0,3})(#{1,6})([ \t]+|$)`
 *  ⇒ 这里天然不会把三反引号里的 `# 注释` 当成标题，也不需要在本模块再实现一次 ATX 识别。
 *
 *  性能纪律（改前是 O(H) 建表 + O(M×H) 查找，而选区每动一次就要重算）：
 *   · 缓存键 = lineStylesField 的**值身份**。该字段只在文档变化时换对象（mapLineStyles /
 *     重扫都返回新对象），纯选区移动拿到的是同一个值 ⇒ 整段生命周期只建一次表；
 *   · WeakMap ⇒ 条目随字段值一起被回收，**不会常驻多文档**、也没有模块级数组累积；
 *   · 表是**按 line.from 升序**的紧凑区间，查找用二分 O(log H)，不是 some 的 O(H)；
 *   · 判据仍是"mark 整段落在同一标题行内"（from >= 行首 && to <= 行尾），与改前逐字等价。 */
const readingHeadingSpanCache = new WeakMap();
function readingHeadingSpans(styles, doc) {
  if (!styles || !styles.headings.length) return null;
  const cached = readingHeadingSpanCache.get(styles);
  // doc 校验只是保险：值身份变化本来就意味着文档变了。
  if (cached && cached.doc === doc) return cached.spans;
  /* headings 由 scanLineStyles 按 doc.iterLines() 顺序 push ⇒ **from 天然升序**，
   * 每行最多一条（同一行只有一次正则命中）⇒ 不需要再排序、也不需要去重。
   * 这里只把"标题行首/行尾"物化成紧凑区间，供二分使用。 */
  const spans = new Array(styles.headings.length);
  for (let i = 0; i < spans.length; i++) {
    const line = doc.lineAt(styles.headings[i].from);
    spans[i] = { from: line.from, to: line.to };
  }
  readingHeadingSpanCache.set(styles, { doc, spans });
  return spans;
}
/** 二分：最后一个 lineFrom <= pos 的区间，再看 mark 是否整段落在该行内。 */
function markInHeadingSpan(spans, from, to) {
  let lo = 0, hi = spans.length - 1, hit = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].from <= from) { hit = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return hit >= 0 && to <= spans[hit].to;
}

const quotePrefixDecorations = [1, 2, 3].map(depth => Decoration.replace({ widget: new QuoteMarkWidget(depth) }));
const hiddenInlineDelimiter = Decoration.replace({});
function inlineMarkRanges(state, marks) {
  const out = [];
  const tables = state.field(tableDataField, false) || [];
  const inTable = (pos) => tables.some((t) => pos >= t.from && pos <= t.to);   // 表格行走块级 widget，行内装饰必须让位
  /* 【阅读态·ATX 内联格式】标题里的 `**`／`_`／`` ` ``／`~~` 也是"标题排版"的一部分：
   *  阅读面选中一个 `## **粗体** 标题` 时，若按 inSel 把这些定界符翻出来，标题会当场
   *  重排（每对定界符 2–3 个字符宽、且 strong 的 900 字重描边随之消失），读者看到的
   *  是标题位移＋字重跳变 —— 与井号翻源码是同一类缺陷。故阅读态下**整行标题**冻结
   *  行内定界符的显隐，只保留选区高亮与复制（复制仍走 sliceDoc 的源码）。
   *  编辑态完全不变：光标/选区入段照旧显源码。
   *  【PATCH-5】本块（headingSpans 惰性解析 + inHeadingLine + frozenHeading，以及下面那处
   *  `&& !frozenHeading`）与 readingHeadingDecorations 同属补丁 5，可整块摘除回退。
   *  【惰性】表只在**真的遇到 inSel mark**时构造一次；没有选区命中就没有任何遍历。 */
  let headingSpans;                       // undefined = 未解析；null = 本文档没有标题
  const inHeadingLine = (from, to) => {
    if (headingSpans === undefined)
      headingSpans = state.readOnly
        ? readingHeadingSpans(state.field(lineStylesField, false), state.doc)
        : null;
    return !!headingSpans && markInHeadingSpan(headingSpans, from, to);
  };
  for (const mark of marks) {
    const inSel = state.selection.ranges.some((r) => r.from <= mark.to && r.to >= mark.from);
    const frozenHeading = inSel && inHeadingLine(mark.from, mark.to);
    /* 【图片优先判】先于 "inSel ⇒ 显源码"：data URI 一旦展开就是 90 万字符回灌 DOM，
       前沿线实测那种行"折行"要 50~78ms/键。所以**长 src 的图永远保持 widget**（要改地址走"编辑源码"）。 */
    if (mark.image) {
      const region = regionAt(state.field(regionIndexField), mark.from, 'image');
      const tableSource = tableEffectiveSource(state);
      if (isEmbeddedImage(region) && tableSource && mark.from >= tableSource.from && mark.to <= tableSource.to) {
        out.push(protectedPayloadDecoration(region));
        continue;
      }
      if (state.field(regionSessionField).imageId !== region?.id) {
        out.push(Decoration.replace({ widget: new ImageWidget(mark.image.src, mark.image.alt, mark.image.title,
          mark.image.width, mark.image.height, mark.image.align, region) }).range(mark.from, mark.to));
      }
      continue;
    }
    if (mark.qmark) {
      if (inTable(mark.from)) continue;                          // 引用区表格：竖条/缩进由 widget 自己画
      out.push(quotePrefixDecorations[mark.quoteDepth - 1].range(mark.from, mark.to));
      continue;
    }
    if (mark.href && !inTable(mark.from)) {
      const from = mark.hides[0][1], to = mark.hides[1][0];
      if (from < to) out.push(Decoration.mark({tagName:'a', attributes:linkAttributes(mark.href)}).range(from,to));
    }
    if (inSel && !frozenHeading && !(mark.href && state.readOnly)) continue; // 光标在包裹段 → 显示源码标记
    /* 【下划线 <u>…</u>·2026-10-11 已按"隐藏区间"落地 ✓】走过的三条路（留档，别再回头）：
       ① `hides` 零宽替换 + **单个 width** ⇒ 开闭标记长度不等（3 与 4）⇒ 屏幕上留 `>` 与 `</`、
          外加两个高亮拆出来的游离 `u` 字形 ✗（**真因**见上面 `scan()` 的 openLen/closeLen 注释 ✓）；
       ② `Decoration.mark` + `attributes` 把标签收成零宽 ⇒ 同样留游离 `u` ✗（属性落不到同一词法单元的其余字符）；
       ③ 正解＝**把 ① 的宽度按实际标记长度分开给** ✓ —— 与 `**`/`~~`/行内代码**完全同形态** ✓（零成本、零新概念 ✓）。
       ⇒ 现在这条规则走的就是通用的 `mark.hides` 分支（文件末尾那条 `for` 循环 ✓），此处**不需要特判** ✓。
       唯一额外的一步：给**内文**加一条 `mp-u` 的 mark ✓（下面的 uOnly 分支 ✓）——
       标签靠 hides 隐掉 ✓，下划线靠这条类 ✓；两者作用在不同字符上 ⇒ **互不干扰** ✓。 */
    if (mark.textStyle && mark.uInner) {
      /* 【类名要用 `attributes`·2026-10-11 实测】`Decoration.mark({ class })` 在这个 bundle 里
         **没把类挂上去** ✗（实测：内文那个文本节点的 parent 仍是 `.cm-line`、没有 `mp-u` 类 ✗），
         而引擎里既有写法是 `Decoration.line({ class: … })` ✓ —— 两者语义其实一致，但保险起见
         改用**与 `mp-math-src`/`mp-hr` 同款**的 `attributes` 形态 ✓（`mark` 装饰支持 attributes ✓）。 */
      /* 【可辨识标记·2026-10-11】除了 `mp-u` 再挂一个 `data-mpu=from-to` ✓ ——
         先前出现"DOM 里有 mp-u 但引擎标记表里没有对应条目"的矛盾 ✗，两处口径打架时
         **必须能一眼分清"这个 span 是谁加的、它自报的区间是多少"** ✓（错-27 的自证思路 ✓）。 */
      const attributes = { class: "mp-" + mark.textStyle };
      if (mark.uOnly) attributes["data-mpu"] = mark.uInner[0] + "-" + mark.uInner[1];
      out.push(Decoration.mark({ attributes }).range(mark.uInner[0], mark.uInner[1]));
      /* 不 continue：继续走到末尾那条 hides 循环 ✓（标签照样隐掉 ✓）。 */
    }
    /* 【HTML 注释】F7 **按"光标进入该行"口径**（与圆点/标题的既有手感一致）：只按"选区是否相交"
       会让附近选中一段文字就令注释跳出来变源码；改成"光标所在行与注释有交集才展开"——
       想改注释时把光标点到那一行即可，平时始终隐藏。 */
    if (mark.comment) {
      const head = state.selection.main.head;
      const hl = state.doc.lineAt(head);
      if (head >= hl.from && head <= hl.to && mark.to >= hl.from && mark.from <= hl.to) continue;
      for (const [a, b] of mark.hides) out.push(hiddenInlineDelimiter.range(a, b));
      continue;
    }    if (mark.bullet) { out.push(Decoration.replace({ widget: new BulletWidget() }).range(mark.from, mark.to)); continue; }
    /* 【有序列表】序号 widget（Typora 观感：1.  顶替源码里的 1. ——与 • 同一套 F7 规则）。 */
    if (mark.ordered) {
      out.push(Decoration.replace({ widget: new OrderedWidget(mark.ordered) }).range(mark.from, mark.to)); continue;
    }
    for (const [a, b] of mark.hides) out.push(hiddenInlineDelimiter.range(a, b));
  }
  return out;
}

function buildInlineMarkDecorations(state, marks = state.field(inlineMarksField)) {
  return Decoration.set(inlineMarkRanges(state, marks), true);
}

function replaceInlineDecorationBand(value, state, from, to, marks) {
  // Use the same source order as the full projection (including overlapping
  // decorations with equal starts), and let RangeSet keep unaffected chunks.
  return value.update({ filterFrom: from, filterTo: to, filter: () => false,
    add: inlineMarkRanges(state, marks), sort: true });
}

const inlineMarkDependencies = [lineStylesField, inlineMarksField, tableDataField, tableSourceRangeField,
  tablePointerFreezeField, imgBaseField, imgPreviewField, regionIndexField, regionSessionField];

function patchInlineMarkDecorations(value, tr, marks) {
  const before = tr.startState, after = tr.state, plan = after.field(editPlan);
  if (!localInlineMarkEdits.has(tr) || !plan || tr.effects.length || tr.reconfigured ||
      before.readOnly !== after.readOnly || before.selection.ranges.length !== 1 || after.selection.ranges.length !== 1) return null;
  const left = before.selection.main, right = after.selection.main;
  if (!left.empty || !right.empty || left.head < plan.before.from || left.head > plan.before.to ||
      right.head < plan.after.from || right.head > plan.after.to) return null;
  for (const state of [before, after]) {
    if (state.field(regionSessionField).imageId || state.field(tablePointerFreezeField) || state.field(tableSourceRangeField)) return null;
  }
  const oldIndex = before.field(regionIndexField), nextIndex = after.field(regionIndexField);
  for (const id of nextIndex.invalidated) {
    if ((nextIndex.byId.get(id) || oldIndex.byId.get(id))?.kind !== 'math') return null;
  }
  // Underlines contain absolute DOM attributes and image widgets retain their
  // region. Refresh their lines with the same projector used for the edited line.
  const currentLine = [];
  const grows = after.doc.length > before.doc.length;
  let prefixFrom = Infinity, prefixTo = -1, suffixFrom = Infinity, suffixTo = -1;
  for (const mark of marks) {
    if (mark.to < plan.after.from) {
      if (mark.image) {
        prefixFrom = Math.min(prefixFrom, mark.from);
        prefixTo = Math.max(prefixTo, mark.to);
      }
    } else if (mark.from > plan.after.to) {
      if (mark.uOnly || mark.image) {
        // Removing text can invalidate many height decorations at once. Keep
        // the established full projection for that transition, including undo.
        if (!grows) return null;
        suffixFrom = Math.min(suffixFrom, mark.from);
        suffixTo = Math.max(suffixTo, mark.to);
      }
    } else {
      if (mark.from < plan.after.from || mark.to > plan.after.to) return null;
      currentLine.push(mark);
    }
  }
  let mapped = value.map(tr.changes);
  if (suffixTo !== -1) {
    // The former full rebuild refreshed even unmoved images with the current
    // region object. Keep that binding. Rebuild entire lines to preserve the
    // original order of nested ranges with equal starts. Each side of the edit
    // needs at most one RangeSet update, regardless of the number of pictures.
    for (const [start, end] of [[prefixFrom, prefixTo], [suffixFrom, suffixTo]]) {
      if (end < 0) continue;
      const from = after.doc.lineAt(start).from, to = after.doc.lineAt(end).to;
      const band = [];
      for (const mark of marks) {
        if (mark.to < from || mark.from > to) continue;
        if (mark.from < from || mark.to > to) return null;
        band.push(mark);
      }
      mapped = replaceInlineDecorationBand(mapped, after, from, to, band);
    }
  }
  return replaceInlineDecorationBand(mapped, after, plan.after.from, plan.after.to, currentLine);
}

const inlineMarkDecorations = StateField.define({
  create: state => buildInlineMarkDecorations(state),
  update(value, tr) {
    const after = tr.state, marks = after.field(inlineMarksField);
    if (!tr.docChanged && !tr.selection && !tr.reconfigured && tr.startState.readOnly === after.readOnly &&
        inlineMarkDependencies.every(field => tr.startState.field(field) === after.field(field))) return value;
    return (tr.docChanged && patchInlineMarkDecorations(value, tr, marks)) || buildInlineMarkDecorations(after, marks);
  },
  provide: field => EditorView.decorations.from(field),
});

/** 无序列表圆点（Typora 观感：• 顶替 -/+/＊ 记号） */
class BulletWidget extends WidgetType {
  eq() { return true; }
  toDOM() {
    const span = document.createElement("span");
    span.textContent = "• ";
    span.className = "mp-bullet";
    return span;
  }
  ignoreEvent() { return false; }
}

/** 有序列表序号（Typora 观感：`1. ` 顶替源码里的 `1. `）。
 *  与圆点同一套规则：光标进入该行 ⇒ 显源码（F7）；序号由 `scanInlineMarks` 按 CommonMark 算好传进来。 */
class OrderedWidget extends WidgetType {
  constructor(n) { super(); this.n = n; }
  eq(other) { return other.n === this.n; }
  toDOM() {
    const span = document.createElement("span");
    span.textContent = this.n + ". ";
    span.className = "mp-ordered";
    return span;
  }
  ignoreEvent() { return false; }
}

/** 行内/块公式编辑浮动预览（Typora 行为：浮于真文本之上，不占排版流）。
 *  display=true 渲 displayMode 数学。
 *  定位契约（2026-10-06 定稿）：**锚在源码 span 上、摆在源码正下方 6px**——
 *  · 纵向锚点＝span.to 的行盒底（块级＝闭围栏行底、行内＝该行行底）；
 *  · 横向锚点＝span.from 的左缘（块级居中）；
 *  · estHeight=-1 纯浮动层，永不进高度图（零排版挤压）。 */
class InlineFloatWidget extends WidgetType {
  constructor(tex, display = false, from = null, to = null, texFrom = null, region = null) {
    super(); this.tex = tex; this.display = display; this.from = from; this.to = to; this.texFrom = texFrom;
    this.region = region;
  }
  eq(other) { return other.tex === this.tex && other.display === this.display && other.from === this.from && other.to === this.to && other.texFrom === this.texFrom
    && other.region?.id === this.region?.id && other.region?.contextVersion === this.region?.contextVersion; }
  bindContent(box, view) {
    if (this.region) { box.dataset.mpRegion = this.region.id; bindContainer(box, this.region.context, false); }
    if (this.from != null) box.dataset.mpFrom = String(this.from);
    if (this.to != null) box.dataset.mpTo = String(this.to);
    if (this.texFrom != null) box.dataset.mpTexFrom = String(this.texFrom);
    const html = renderMathHTML(this.tex, this.display);
    if (html != null) box.innerHTML = html;
    else box.textContent = this.tex;
    return this.region ? rendererLifecycle.mount(view, this.region, box) : null;
  }
  toDOM(view) {
    const box = document.createElement("span");
    box.className = "mp-inline-float" + (this.display ? " mp-inline-float-display" : "");
    const lease = this.bindContent(box, view);
    // 【点预渲染框 ⇒ 精确回源码】浮层是渲染体，不是死图：点哪个字形就落到源码里那个
    // token（与点渲染体同一套 K10 五级判定）。此前 pointer-events:none，点击直接穿到
    // 被盖住的下一行——用户实测「点框里的 λ，光标飞到别处、公式塌回渲染态」。
    box.addEventListener("mousedown", (e) => {
      const current = floatRegistry.get(view)?.get(box);
      if (!current || (current.lease && !current.lease.valid()) || e.button !== 0 || e.ctrlKey || e.metaKey || e.altKey) return;
      // Native scrollbar reading must not dispatch a glyph selection or block
      // Chromium's default scrolling. Stop only CM's bubbling mouse handler.
      if (floatScrollbarHit(box, e)) { e.stopPropagation(); return; }
      const pos = floatSourcePosition(box, view, e);
      if (pos == null) return;
      if (e.detail === 1 && e.isTrusted) {
        floatingPointerStarts.set(e, pos);
      } else {
        setMathPointerSelection(view, pos, { shift: e.shiftKey, anchor: view.state.selection.main.anchor });
        e.preventDefault(); e.stopPropagation();
      }
    });
    registerFloat(view, box, lease, this);
    return box;
  }
  updateDOM(box, view, previous) {
    const entries = floatRegistry.get(view), entry = entries?.get(box);
    const region = this.region, index = view.state.field(regionIndexField);
    if (!entry?.geometry || entry.phase !== 2 || !region || this.display || previous.display ||
        view.compositionStarted || view.composing || !box.isConnected || !view.dom.contains(box) ||
        box.contains(view.dom.ownerDocument.activeElement) || entry.lease?.epoch !== index.epoch ||
        !entry.widget.eq(previous) || previous.region?.id !== region.id ||
        previous.region.contextVersion !== region.contextVersion || previous.from !== this.from ||
        previous.texFrom !== this.texFrom || previous.tex === this.tex || index.byId.get(region.id) !== region ||
        region.kind !== 'math' || region.from !== this.from || region.to !== this.to || region.data.tex !== this.tex ||
        region.data.texFrom !== this.texFrom || !view.state.field(regionSessionField).presentation.get(region.id)?.preview ||
        entry.geometry.layoutVersion !== floatLayoutVersion) return false;

    // A reused preview can grow past the scroller at its old horizontal anchor.
    box.style.left = '';
    const geometry = entry.geometry, lease = this.bindContent(box, view);
    const next = { widget: this, lease, phase: 0, inherited: geometry, afterMeasureQueued: true };
    entries.set(box, next);
    box.style.height = 'auto';
    box.style.visibility = 'hidden';
    box.dataset.mpPlacement = 'pending';

    // CM scrolls to its input target after measure writes. Let that cycle run
    // before measuring the new source anchors and the new TeX's natural size.
    positionInlineFloats(view);
    const win = view.dom.ownerDocument.defaultView;
    const frame = win.requestAnimationFrame(() => {
      if (entries.get(box) !== next) return;
      next.afterMeasureQueued = false;
      if (next.phase === 1 && next.inherited && floatLayoutVersion === geometry.layoutVersion && lease.valid())
        positionInlineFloats(view);
    });
    lease.cleanup(() => win.cancelAnimationFrame(frame));
    return true;
  }
  get estimatedHeight() { return -1; } // 纯浮动层：不参与高度图
  destroy(dom) {
    const entry = floatRegistry.get(floatOwners.get(dom))?.get(dom);
    if (entry && entry.widget.eq(this)) { unregisterFloat(dom); rendererLifecycle.release(dom); }
  }
  ignoreEvent() { return false; }
}
/** 浮动预览框内点击 → 源码精确落位（与点渲染体同一套 K10 五级判定）。
 *  tex 与源码映射从 mathSpansField 现取；旧浮层已失去对应 span 时不写选区。
 *  命令口径一致：点 \lambda 落 `\` 与 `l` 之间（mathGlyphOffset 的既有契约）。 */
function floatSourcePosition(box, view, event) {
  const from = Number(box.dataset.mpFrom), to = Number(box.dataset.mpTo);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  const region = view.state.field(regionIndexField).byId.get(box.dataset.mpRegion);
  const span = region?.kind === 'math' && region.from === from && region.to === to ? region.data : null;
  if (!span || !Number.isFinite(span.texFrom)) return null;
  const offset = span.tex && mathGlyphOffset(box, event, span.tex);
  return typeof offset === 'number' ? mathSourcePosition(span, offset) : span.texFrom;
}

// CM owns pointer tracking and edge scrolling; the float contributes its glyph
// position because its pixels are painted over a different source line.
const floatingPointerStarts = new WeakMap();
/* 【浮层手势·选区所有权】get() 只向真实改写了选区、切换了文档会话（regionIndexField.epoch）
   或进入组字的后续意图粘滞让位；裸修饰键、滚动与异步布局噪音不再取消手势，glyph→源码映射逐事件实读。 */
const floatingSelectionStyle = EditorView.mouseSelectionStyle.of((owner, down) => {
  const pos = floatingPointerStarts.get(down);
  if (pos == null) return null;
  const anchor = down.shiftKey ? owner.state.selection.main.anchor : pos;
  const epoch = owner.state.field(regionIndexField, false)?.epoch;
  let conceded = false, last = owner.state.selection;
  return {
    update() { return false; },
    get(event) {
      if (conceded || owner.composing || owner.state.field(regionIndexField, false)?.epoch !== epoch ||
          !owner.state.selection.eq(last)) { conceded = true; return owner.state.selection; }
      const head = event === down ? pos : pointerSourcePosition(owner, event);
      const selection = EditorSelection.single(anchor, head ?? anchor);
      last = selection;
      return selection;
    },
  };
});
// CM tracks movement, scrolling and release. Only rendered math needs a different
// hit test; an exposed source line uses the native character coordinates.
function correctMathPointerHolder(holder, event) {
  const inRect = el => {
    const r = el.getBoundingClientRect(), x = event.clientX, y = event.clientY;
    return r.width > 0 && r.left - 1 <= x && x <= r.right + 1 && r.top - 1 <= y && y <= r.bottom + 1;
  };
  if (holder && !inRect(holder)) {
    for (const el of holder.ownerDocument.elementsFromPoint(event.clientX, event.clientY)) {
      const candidate = el.closest('.mp-cm6-math, .mp-cm6-math-block, .mp-inline-float');
      if (candidate && inRect(candidate)) return candidate;
    }
  }
  return holder;
}
function renderedMathPointerPosition(owner, event, target = owner.dom.ownerDocument.elementFromPoint(event.clientX, event.clientY)) {
  const holder = correctMathPointerHolder(target?.closest('.mp-cm6-math, .mp-cm6-math-block, .mp-inline-float'), event);
  if (!holder || !owner.contentDOM.contains(holder)) return null;
  if (holder.classList.contains('mp-inline-float')) return floatSourcePosition(holder, owner, event);
  const region = owner.state.field(regionIndexField, false)?.byId.get(holder.dataset.mpRegion);
  if (region?.kind !== 'math') return null;
  const span = region.data;
  const offset = mathGlyphOffset(holder, { target, clientX: event.clientX, clientY: event.clientY }, span.tex);
  return mathSourcePosition(span, offset ?? 0);
}

function pointerSourcePosition(owner, event) {
  const target = owner.dom.ownerDocument.elementFromPoint(event.clientX, event.clientY);
  return tablePointerPosition(owner, event, target) ?? renderedMathPointerPosition(owner, event, target)
    ?? owner.posAtCoords({x: event.clientX, y: event.clientY}, false);
}
const mathGlyphDragStyle = EditorView.mouseSelectionStyle.of((owner, down) => {
  if (down.button !== 0 || down.detail !== 1 || down.ctrlKey || down.metaKey || down.altKey ||
      owner.state.readOnly || (!owner.state.field(mathSpansField, false)?.spans.length && !owner.state.field(tableDataField, false)?.length)) return null;
  const start = owner.posAndSideAtCoords({x: down.clientX, y: down.clientY}, false);
  const glyph = owner.__mpMathClick?.pos ?? renderedMathPointerPosition(owner, down);
  const original = owner.state.selection;
  let last = original, conceded = false, dragging = false;
  return {
    update(update) {
      if (update.docChanged) conceded = true;
      for (const tr of update.transactions) {
        if (tr.selection && (tr.selection === last || mathFencePointerWrites.get(last) === tr.selection)) {
          last = tr.newSelection;
        }
      }
    },
    get(event, extend) {
      if (conceded || owner.composing || !owner.state.selection.eq(last)) { conceded = true; return owner.state.selection; }
      if (Math.abs(event.clientX - down.clientX) + Math.abs(event.clientY - down.clientY) > 4) dragging = true;
      const anchor = (dragging ? glyph : null) ?? start.pos;
      const pos = event === down || (!dragging && glyph != null) ? anchor : pointerSourcePosition(owner, event) ?? anchor;
      last = extend ? original.replaceRange(original.main.extend(pos, pos))
        : EditorSelection.create([pos === anchor ? EditorSelection.cursor(anchor, start.assoc) : EditorSelection.range(anchor, pos)]);
      return last;
    }
  };
});
function setMathPointerSelection(view, pos, gesture) {
  const anchor = gesture?.shift ? gesture.anchor : pos;
  // A Ctrl-click may add, remove, or (after copying) replace a caret. Honor CM's
  // choice and calibrate only the active point of a retained/added selection.
  if (gesture?.multiple && view.state.selection.ranges.length < gesture.rangesBefore) return;
  const selection = gesture?.multiple ? view.state.selection.replaceRange(EditorSelection.cursor(pos)) : { anchor, head: pos };
  view.dispatch({ selection, userEvent: gesture?.shift ? 'select.pointer.glyph' : 'select.pointer' });
  view.focus();
}
function floatScrollbarHit(box, event) {
  const r = box.getBoundingClientRect();
  return horizontalScrollbarHit({
    left: r.left, right: r.right, top: r.top, bottom: r.bottom,
    zoom: mpZoomOf(box), clientTop: box.clientTop,
    clientWidth: box.clientWidth, clientHeight: box.clientHeight,
    scrollWidth: box.scrollWidth,
    borderBottom: parseFloat(getComputedStyle(box).borderBottomWidth) || 0,
  }, event.clientX, event.clientY);
}
const mathPointerGesture = EditorView.domEventObservers({
  mousedown(event, inputView) {
    inputView.__mpMathGesture = { shift: event.shiftKey, anchor: inputView.state.selection.main.anchor };
  },
});

// Floats use their actual offsetParent (quote line or scroller). DOMRects and
// coordsAtPos both report viewport CSS pixels; zoom and parent border/scroll
// are applied only when converting to its local padding-box coordinates.
/** 【task-10】取元素所处的有效缩放。先看**祖先链上的 CSS zoom**（.cm-editor{zoom:var(--mp-zoom)}，
 *  见本文件 .cm-editor 规则），再退回 token --mp-zoom（偏好层会写 root 与 zoomWrap 两处）。
 *  为什么不在元素自己身上读：多数元素没有 zoom 属性，getComputedStyle(el).zoom 会拿到 "normal"。
 *  ⚠️ 全仓**只此一条** zoom 判定路径（表格浮条与浮动公式预览共用），别在别处再写第二套。
 *  取值域：非有限值 / ≤0 / >3 ⇒ 当 1（避免把坐标算成 Infinity）。 */
function mpZoomOf(el, cache = null) {
  const visited = [];
  const resolved = value => {
    if (cache) for (const node of visited) cache.set(node, value);
    return value;
  };
  let n = el;
  while (n && n !== document.documentElement) {
    if (cache?.has(n)) return resolved(cache.get(n));
    if (cache) visited.push(n);
    const z = parseFloat(getComputedStyle(n).zoom);
    if (Number.isFinite(z) && z > 0 && z !== 1) return resolved(z > 3 ? 1 : z);
    n = n.parentElement;
  }
  const t = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--mp-zoom"));
  return resolved((Number.isFinite(t) && t > 0 && t <= 3) ? t : 1);
}
const floatMeasureKey = {};
const floatRegistry = new WeakMap(), floatOwners = new WeakMap(), floatSettlements = new WeakMap();
const floatViews = new Set();
let floatAvoidanceEnabled = !!mpPref('floatAvoidance'), floatLayoutVersion = 0;
function applyFloatPreference() {
  const enabled = !!mpPref('floatAvoidance');
  if (enabled === floatAvoidanceEnabled) return;
  floatAvoidanceEnabled = enabled; floatLayoutVersion++;
  for (const v of floatViews) {
    const pending = floatSettlements.get(v);
    if (pending) cancelAnimationFrame(pending.raf);
    floatSettlements.delete(v);
    for (const entry of floatRegistry.get(v)?.values() || []) entry.phase = 0;
    positionInlineFloats(v);
  }
}
window.addEventListener('storage', event => {
  if (event.key === 'mp-pref-floatAvoidance' || event.key === null) {
    applyFloatPreference(); mpPrefNotify(['floatAvoidance']);
  }
});
/* 【C15·跨窗 pageWidth 直播】D05 冻结政策要求已开窗实时同步：远端窗口写
 * mp-pref-pageWidth 后，本窗经 storage 事件收到同一值。这里只做消费者——
 * 复用既有 applyEnginePrefs()（写 token + 既有 rAF 版心调度，不新增计时器）
 * 与既有 mpPrefNotify(['pageWidth']) 广播；绝不回写 storage（远端事件不会
 * 触发 mpSetPref，本地回写会造成环）；不动 float 监听器与其它任何键。 */
window.addEventListener('storage', event => {
  if (event.key === 'mp-pref-pageWidth' || event.key === 'mp-pref-fitMath' || event.key === null) {
    applyEnginePrefs(); mpPrefNotify(event.key ? [event.key.slice(8)] : ['pageWidth', 'fitMath']);
  }
});
function registerFloat(v, box, lease, widget) {
  let entries=floatRegistry.get(v);if(!entries)floatRegistry.set(v,entries=new Map());
  floatViews.add(v);
  entries.set(box,{lease,widget,phase:0});floatOwners.set(box,v);
  positionInlineFloats(v);
}
function unregisterFloat(box) {
  const v=floatOwners.get(box);if(!v)return;
  floatOwners.delete(box);const entries=floatRegistry.get(v);entries?.delete(box);
  if(!entries?.size){floatViews.delete(v);const pending=floatSettlements.get(v);if(pending)cancelAnimationFrame(pending.raf);floatSettlements.delete(v);}
}
function settleFloats(v,epoch,layoutVersion) {
  const previous=floatSettlements.get(v);if(previous?.epoch===epoch&&previous.layoutVersion===layoutVersion)return;
  if(previous)cancelAnimationFrame(previous.raf);
  const task={epoch,layoutVersion,raf:0};floatSettlements.set(v,task);
  // Leave this CM measure cycle so its initial scrollTarget can run. This is a
  // single mount settlement, never a scroll/resize/caret tracking loop.
  task.raf=requestAnimationFrame(()=>{
    if(floatSettlements.get(v)!==task)return;floatSettlements.delete(v);
    // Unrelated edits may reuse this valid pending widget. Read the current
    // document; the per-node lease still rejects obsolete regions and results.
    if(v.state.field(regionIndexField).epoch===epoch&&floatLayoutVersion===layoutVersion)positionInlineFloats(v);
  });
}
function positionInlineFloats(inputView) {
  if (!inputView || !floatRegistry.get(inputView)?.size) return;
  inputView.requestMeasure({
    key: floatMeasureKey,
    read(v) {
      const entries=floatRegistry.get(v),index=v.state.field(regionIndexField),session=v.state.field(regionSessionField);
      const measured = {doc:v.state.doc,epoch:index.epoch,layoutVersion:floatLayoutVersion,rows:[]};
      if(!entries?.size)return measured;
      const sc = v.scrollDOM, content = v.contentDOM;
      const sr = sc.getBoundingClientRect(), cr = content.getBoundingClientRect();
      // The cache lives for this read only, so zoom changes never reuse stale geometry.
      const zoomCache = new Map();
      const sz = mpZoomOf(sc,zoomCache), cz = mpZoomOf(content,zoomCache), cs = getComputedStyle(content);
      const px = (style, key) => parseFloat(style[key]) || 0;
      const columnLeft = Math.max(sr.left + sc.clientLeft * sz + 6,
        cr.left + (content.clientLeft + px(cs, 'paddingLeft')) * cz);
      const columnRight = Math.min(sr.left + (sc.clientLeft + sc.clientWidth) * sz - 6,
        cr.right - (px(cs, 'paddingRight') + px(cs, 'borderRightWidth')) * cz);
      for (const [f,entry] of entries) {
        if(entry.phase>=2||!f.isConnected||!v.dom.contains(f)||entry.lease&&!entry.lease.valid())continue;
        const from = Number(f.dataset.mpFrom), to = Number(f.dataset.mpTo);
        const region=index.byId.get(f.dataset.mpRegion);
        if(!region||region.kind!=='math'||region.from!==from||region.to!==to||!session.presentation.get(region.id)?.preview)continue;
        const parent = f.offsetParent || v.dom, z = mpZoomOf(parent,zoomCache);
        const line = f.closest('.cm-line') || content, lr = line.getBoundingClientRect();
        const ls = getComputedStyle(line), lz = mpZoomOf(line,zoomCache);
        const left = Math.max(columnLeft, lr.left + (line.clientLeft + px(ls, 'paddingLeft')) * lz);
        const right = Math.min(columnRight, lr.right - (px(ls, 'paddingRight') + px(ls, 'borderRightWidth')) * lz);
        if(right<=left)continue;
        const resetScroll = !!entry.inherited && !entry.phase && f.scrollLeft !== 0;
        const base={f,entry,phase:entry.phase,id:region.id,contextVersion:region.contextVersion,from,to,maxWidth:(right-left)/z,parent,line,zoom:z,resetScroll};
        const previous = entry.inherited;
        const sameWidth = previous && previous.layoutVersion === measured.layoutVersion &&
          previous.parent === parent && previous.line === line && previous.zoom === z &&
          previous.width === base.maxWidth && previous.appliedWidth === f.style.maxWidth;
        if (!entry.phase || previous && !sameWidth) {
          measured.rows.push({...base,widthOnly:true,keepWidth:!!sameWidth});
          continue;
        }
        if (previous && entry.afterMeasureQueued) continue;
        const pr = parent.getBoundingClientRect(), r = f.getBoundingClientRect();
        const naturalWidth = r.width + Math.max(0, f.scrollWidth - f.clientWidth) * z;
        // The preview is a zero-length widget at `to`. Bias toward the source
        // on both boundaries so the widget can never become its own anchor.
        let a,b;try{a=v.coordsAtPos(from,1);b=v.coordsAtPos(to,-1);}catch{}
        const frame = horizontalFrame({left, right, naturalWidth, preferredLeft: a?.left??left,
          center: f.classList.contains('mp-inline-float-display')});
        if(!frame)continue;
        if(!a||!b){measured.rows.push({...base,hidden:true});continue;}
        const naturalHeight = Math.ceil(Math.max(r.height/z,f.scrollHeight+f.offsetHeight-f.clientHeight))*z;
        const bounds={top:Math.max(sr.top,0)+4,bottom:Math.min(sr.bottom,innerHeight)-4},minimumHeight=(parseFloat(getComputedStyle(f).fontSize)||14)*z+6;
        const offscreen=b.bottom<bounds.top||a.top>bounds.bottom;
        const legacyTop=!floatAvoidanceEnabled||offscreen?b.bottom+6:Math.max(bounds.top,Math.min(b.bottom+6,bounds.bottom-minimumHeight));
        let vertical={top:legacyTop,height:naturalHeight,constrained:false,overlay:true};
        if(floatAvoidanceEnabled&&!offscreen){
          const interest={left:frame.left,right:frame.left+frame.width,top:Math.max(bounds.top,legacyTop-PREVIEW_MAX_DISPLACEMENT-2),bottom:Math.min(bounds.bottom,legacyTop+PREVIEW_MAX_DISPLACEMENT+naturalHeight+2)};
          vertical=previewFrame({bounds,legacyTop,anchor:{top:a.top,bottom:b.bottom},left:frame.left,width:frame.width,height:naturalHeight,
            obstacles:[...textObstacles(v,interest),...controlObstacles(v)],minimumHeight});
        }
        const point = vertical && localPoint({left: frame.left, top: vertical.top}, {
          left: pr.left, top: pr.top, zoom: z, clientLeft: parent.clientLeft,
          clientTop: parent.clientTop, scrollLeft: parent.scrollLeft, scrollTop: parent.scrollTop,
        });
        if (point) measured.rows.push({...base,left:point.left,top:point.top,maxHeight:vertical.height/z,constrained:vertical.constrained,overlay:vertical.overlay});
        else measured.rows.push({...base,hidden:true});
      }
      return measured;
    },
    write(measured, v) {
      const index=v.state.field(regionIndexField),entries=floatRegistry.get(v);
      if(v.state.doc!==measured.doc||index.epoch!==measured.epoch||floatLayoutVersion!==measured.layoutVersion)return;
      let settle=false;
      for (const row of measured.rows) {
        const {f, from, to} = row;
        const region=index.byId.get(row.id);
        if(!region||region.contextVersion!==row.contextVersion||!v.state.field(regionSessionField).presentation.get(row.id)?.preview||entries?.get(f)!==row.entry||row.entry.phase!==row.phase||!f.isConnected||!v.dom.contains(f)||row.entry.lease&&!row.entry.lease.valid()||Number(f.dataset.mpFrom)!==from||Number(f.dataset.mpTo)!==to)continue;
        const styles = row.widthOnly ? {left:'',maxWidth:row.maxWidth+'px',height:'auto',maxHeight:'none',overflowY:'hidden',visibility:'hidden'} : row.hidden ? {left:'',visibility:'hidden'} : {left: row.left + 'px', top: row.top + 'px', maxWidth: row.maxWidth + 'px',boxSizing:'border-box',height:row.maxHeight+'px',maxHeight:'none',overflowY:'hidden', visibility: 'visible', zIndex: '20'};
        f.dataset.mpPlacement = row.widthOnly?'pending':row.hidden?'no-room':row.overlay?'overlay':row.constrained?'constrained':'free';
        for (const [key, value] of Object.entries(styles)) if (f.style[key] !== value) f.style[key] = value;
        if (row.resetScroll) f.scrollLeft = 0;
        if (!row.keepWidth) row.entry.inherited = null;
        row.entry.geometry = row.widthOnly || row.hidden ? null : {
          parent: row.parent, line: row.line, zoom: row.zoom, width: row.maxWidth,
          appliedWidth: f.style.maxWidth, layoutVersion: measured.layoutVersion,
        };
        row.entry.phase = row.widthOnly ? 1 : 2;
        settle ||= row.widthOnly && !(row.keepWidth && row.entry.afterMeasureQueued);
      }
      if(settle)settleFloats(v,measured.epoch,measured.layoutVersion);
    },
  });
}

/* ══ 行中段 `$$…$$`「收笔即换行」（用户 2026-10-07 裁定）══
 *  场景：正文写着写着突然要一个公式，没敲回车就直接打了 `$$…$$`——希望它自己独占一行成块公式，
 *  而不是挤在句子中间。触发时机（用户口径：出现完整一对 fence 就立刻）＋三道闸：
 *    ① 光标必须**紧跟闭合的 `$$`**（收笔瞬间；之后又打了字就不再触发——自限）；
 *    ② 该行在 `$$` 之前**必须有文字**（行首形态已由既有规则渲染成块，无需换行）；
 *    ③ **保护块内不动**：代码围栏 / 表格行 / 引用块 / 列表项（那些地方换行会改结构语义）。
 *  另：IME 组字态不动；换行是**一次独立事务**（userEvent=input.autobreak），Ctrl+Z 一步还原。
 *  渲染与换行是两件事：即使闸门拦下（例如在引用块里），行内渲染也已经让公式正常显示。 */
const autoBreakMath = ViewPlugin.fromClass(class {
  constructor(v) { this.view = v; this.raf = 0; }
  update(u) {
    if (!u.docChanged && !u.selectionSet) return;
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
    if (!u.docChanged) return;
    // 【中文输入安全·2026-10-07】只认"普通键入"这一种用户事件：
    // · 输入法组字期间 CM6 把 DOM 变更作为 `input.type.compose` 事务下发（isUserEvent("input.type")
    //   对它是 **true**——前缀匹配，会误放行）；这里显式排除，组字的每一笔都不触发换行；
    // · 组字态另有 view.composing 闸（见 autoBreakCheck 首行），两道一起兜。
    const plainType = u.transactions.some((tr) => tr.isUserEvent("input.type") && !tr.isUserEvent("input.type.compose"));
    if (!plainType) return;
    const { doc, selection } = u.state, head = selection.main.head;
    // Auto-break can only apply immediately after a closing double dollar.
    // Ordinary edits do not need a frame callback or a Markdown context lookup.
    if (selection.ranges.length !== 1 || !selection.main.empty || head < 2 ||
        doc.sliceString(head - 2, head) !== '$$') return;
    const serial = viewportIntent.serial(this.view);
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      const v = this.view;
      if (v.hasFocus && !v.state.readOnly && v.state.doc === doc && v.state.selection.eq(selection) &&
          viewportIntent.serial(v) === serial) autoBreakCheck(v);
    });
  }
  destroy() { if (this.raf) cancelAnimationFrame(this.raf); }
});
function autoBreakCheck(v) {
  if (!v || v.composing) return;
  const st = v.state;
  const sel = st.selection.main;
  if (st.selection.ranges.length !== 1 || !sel.empty || codeBlockAt(st, sel.head)) return;
  const head = sel.head;
  const line = st.doc.lineAt(head);
  const col = head - line.from;
  if (!line.text.slice(0, col).endsWith("$$")) return;          // ① 光标紧跟闭合 $$
  const atom = inlineMathSpans(line.text).find(span => span.width === 2 && span.to === col);
  if (!atom || !line.text.slice(0, atom.from).trim()) return;    // Only a real, midline math atom.
  const open = atom.from;
  if (/^\s*(```|~~~)/.test(line.text)) return;                   // ③ 保护块
  if (/^\s*([-*+]|\d+[.)])\s/.test(line.text)) return;
  if (!/^\s*\|/.test(line.text) && line.text.includes("|") && /^\s*\|.*\|\s*$/.test(line.text)) return;
  const styles = st.field(lineStylesField, false);
  const tables = st.field(tableDataField, false);
  if (tables && tables.some((t) => line.from >= t.from && line.from <= t.to)) return;
  if (styles && styles.styled.some((s) => s.line.from === line.from && (s.cls === "mp-code" || String(s.cls).startsWith("mp-quote")))) return;
  const fromOpen = line.from + open;
  // 尾随换行只在"闭合 $$ 之后不是行尾"时才插——否则会白送一个空行（原行尾已有换行）。
  const needTail = !(head >= st.doc.length || st.doc.sliceString(head, head + 1) === "\n");
  const changes = [{ from: fromOpen, insert: "\n" }];
  if (needTail) changes.push({ from: head, insert: "\n" });
  v.dispatch({
    changes,
    selection: { anchor: head + (needTail ? 2 : 1) },
    userEvent: "input.autobreak",
    scrollIntoView: true,
  });
}

/* ── 点公式 → 源码落位（竖切门①；K10 五级判定＝2.x math-source-map 口径平移）── */

/** 渲染像素点 → tex 源偏移（五级判定，render 时 sourceMap、绝不事后猜）：
 *  ① 分数线/上下划线命中 → 其映射元素取 before；
 *  ② 最小包含盒的叶子映射字形 → 半格归侧（左半前/右半后）；
 *  ③ direct 叶子（无子元素有文本）含点 → before（容器不给 after：end 是组的右界）；
 *  ④ 盒内缝隙 → 最近叶子字形＋半格归侧（防「点中段跑公式最前」）；
 *  ⑤ 全不中 → null（调用方回退）。
 *  行末口径（2026-09-14 第7轮）：最后一个可见叶子字形整格 after 连右空白带 → 源码末尾，
 *  且压过命令规则。命令口径（第6轮）：tex[start]=='\\' 的 token 左右半都落 start+1
 *  （\ 与命令首字母之间）。display 模式的 \sum 大字没有自带映射时，按字形矩形
 *  找到外层 .mop 容器，仍走本口径。 */
function mathGlyphOffset(holder, event, tex) {
  const LOC = "[data-typora-source-start]";
  const containsPoint = (rect) => rect.width > 0 && rect.height > 0 &&
    event.clientX >= rect.left && event.clientX <= rect.right &&
    event.clientY >= rect.top && event.clientY <= rect.bottom;
  const half = (rect) => event.clientX >= rect.left + rect.width / 2;
  let tail = null; // 行末锚：最后一个可见叶子映射字形（文档序）
  for (const node of holder.querySelectorAll(LOC)) {
    if (node.querySelector(LOC)) continue;
    for (const rect of node.getClientRects()) if (rect.width && rect.height) { tail = node; break; }
  }
  const at = (node, after) => {
    const s = Number(node.getAttribute("data-typora-source-start"));
    const e = Number(node.getAttribute("data-typora-source-end"));
    if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || e <= s || e > tex.length) return null;
    if (node === tail) return e;                      // 行末整格 after（压过命令规则）
    if (tex[s] === "\\" && e > s + 1) return s + 1;   // 命令 token：进 \ 之后
    return after ? e : s;                             // 半格归侧
  };
  for (const rule of holder.querySelectorAll(".frac-line,.overline-line,.underline-line")) {
    if (containsPoint(rule.getBoundingClientRect())) {
      const n = rule.closest(LOC);
      if (n) { const o = at(n, false); if (o != null) return o; }
    }
  }
  /* display 模式的 \sum 大字没有自带标注（标注在外层 .mop 容器），\boxed 的
     fbox 边框又会挡住命中。命中字形矩形且比既有叶子更小时并入同一 closest，
     仍走 at(owner, false) 的既有命令/行末口径；同面积保留原叶子。 */
  let closest = null;
  for (const node of holder.querySelectorAll(LOC)) {
    if (node.querySelector(LOC)) continue;
    for (const rect of node.getClientRects()) {
      if (!rect.width || !rect.height) continue;
      if (containsPoint(rect) && (!closest || rect.width * rect.height < closest.rect.width * closest.rect.height)) closest = { node, rect };
    }
  }
  if (tex.includes("\\sum")) {
    for (const glyph of holder.querySelectorAll(".mop.op-symbol")) {
      if (glyph.hasAttribute("data-typora-source-start")) continue;
      const owner = glyph.closest(LOC);
      if (!owner || !owner.classList || !owner.classList.contains("mop")) continue;
      const s = Number(owner.getAttribute("data-typora-source-start"));
      const e = Number(owner.getAttribute("data-typora-source-end"));
      if (!Number.isInteger(s) || !Number.isInteger(e) || e <= s || e > tex.length) continue;
      if (tex.slice(s, e) !== "\\sum") continue;
      const rect = glyph.getBoundingClientRect();
      if (!containsPoint(rect)) continue;
      if (!closest || rect.width * rect.height < closest.rect.width * closest.rect.height) closest = { node: owner, rect, after: false };
    }
  }
  if (closest) { const o = at(closest.node, closest.after ?? half(closest.rect)); if (o != null) return o; }
  const direct = event.target && event.target.closest ? event.target.closest(LOC) : null;
  if (direct && direct.children.length === 0 && (direct.textContent || "").length && containsPoint(direct.getBoundingClientRect())) {
    const o = at(direct, false); if (o != null) return o;
  }
  const box = holder.getBoundingClientRect();
  const insideBox = box.width > 0 && box.height > 0 &&
    event.clientX >= box.left - 1 && event.clientX <= box.right + 1 &&
    event.clientY >= box.top - 1 && event.clientY <= box.bottom + 1;
  if (!insideBox) return null;
  let nearest = null, gap = Infinity;
  for (const node of holder.querySelectorAll(LOC)) {
    if (node.querySelector(LOC)) continue;
    for (const rect of node.getClientRects()) {
      if (!rect.width || !rect.height) continue;
      const dx = event.clientX < rect.left ? rect.left - event.clientX : event.clientX > rect.right ? event.clientX - rect.right : 0;
      const dy = event.clientY < rect.top ? rect.top - event.clientY : event.clientY > rect.bottom ? event.clientY - rect.bottom : 0;
      const d = dx || dy ? Math.hypot(dx, dy) : 0;
      if (d < gap) { gap = d; nearest = { node, rect }; }
    }
  }
  if (nearest) { const o = at(nearest.node, half(nearest.rect)); if (o != null) return o; }
  return null;
}

/* ══ 【B-1·③ 折中】"文档里选中整张表" ⇒ TSV + `<table>` 剪贴板载荷 ══════════════════
 *  `PLAN-3.1.0 §4`：整表选区的 `text/plain` = TSV、`text/html` = `<table>`（与右键菜单
 *  「复制表格（可粘 Excel）」**同一个** `tableClipPayload`）；不含表的选区行为逐字节不变（D8 口岸不变）。
 *  性能：只查 `lineStylesField.tables`（文档变化时已经算好的字段）＋一次 find，**不做任何扫描**。 */
/** 字段里的表 ⇒ 按行按列的格源码（表头 + 数据行；分隔行在 `tables` 字段里本来就不成行）。 */
function tableRowCells(tb) {
  return [tb && tb.headerBlock ? tb.headerBlock.cells : [], ...((tb && tb.rows) || []).map((r) => r.cells)];
}
/** 表记录 ⇒ 剪贴板载荷。构造器只有一份（在 extras.js 的 tableClipPayload）。 */
function tableClipPayloadOf(tb) {
  const api = window.mpExtras;
  if (!tb || !api || typeof api.tableClipPayload !== "function") return null;
  try { return api.tableClipPayload(tableRowCells(tb), tb.aligns); } catch { return null; }
}
/** 【N1】活动格所在的表（字段查询，无扫描）。 */
function tableContaining(state, pos) {
  return tableTablesOf(state).find((t) => pos >= t.from && pos <= t.to) || null;
}
/* 选区是不是"**正好**这张表块"（允许把表尾那一个换行一起选中）。
   刻意只认这一种形态：选区里只要还夹着表外的字，就不是"复制表格" —— 给 TSV 会把表外的字吃掉；
   那种选区继续走 markdown 源码出口（判据 5 的"逐字节不变"就锚在这条边界上）。 */
function tableClipForSelection(state) {
  const ranges = state.selection.ranges.filter((r) => !r.empty);
  if (ranges.length !== 1) return null;                  // 多光标（罕见的跨表选择）⇒ 交回源码出口
  const r = ranges[0];
  const tb = tableTablesOf(state).find((t) => t.from === r.from && (t.to === r.to || t.to + 1 === r.to));
  return tb ? tableClipPayloadOf(tb) : null;
}

/* ══ 复制/剪切：一律给**文档源码**（D8 的必备配套）══
 *  阅读态里 DOM 已经不是源码：公式是 KaTeX 字形、加粗的 `**` 被隐藏、列表 `-` 换成了 `•`、
 *  表格是行 widget。浏览器默认复制只会拿到这些"转写后的字形"，粘到别处就丢语法。
 *  所以只要选区非空就由我们写 text/plain = state.sliceDoc(range)（逐字等于文件内容）。
 *  注意：本条接管 text/plain；将来"复制表格到 Excel"的 CF_HTML 富文本要在同一个处理器里
 *  另写 text/html（浏览器默认路径已被 preventDefault 挡住，这是有意的，避免两套内容打架）。 */
const docSourceClipboard = EditorView.domEventHandlers({
  copy(event, view) {
    /* 【图片口味·2026-10-06】选区含图时先补二进制图片（微信/DeepSeek 网页端只认 `image/png`）。
       为什么**合进这一个处理器**而不是再注册一个 domEventHandlers：实测两个 `copy` 处理器
       同时注册时**只有文档序里靠前的那个会被调用**（后一个 `imgCopyDiag.calls` 恒为 0，
       而 document 层监听证明 copy 事件确实派发到了 contentDOM）⇒ 图片分支必须并入这里，
       否则永远不执行。文本口味保持"文档源码"（D8 口径）不变。 */
    const transfer = beginNativeImageTransfer(event, view.state, view.state.field(regionIndexField));
    if (imgCopyFill(event, view, transfer)) return true;
    const st = view.state;
    const ranges = st.selection.ranges.filter((r) => !r.empty);
    if (!ranges.length) return false;
    /* 【B-1·③ 折中】选区**正好是一张表块**（例如 Ctrl+A 递进到"整表"那一级）⇒ TSV + `<table>`：
       Excel/Word 直接铺成真表格，粘网页也是表。其余选区（含"表 + 表外的字"）一律往下走源码出口，
       即 D8 口径在这一支继续生效 ⇒ 判据 5（不含表的选区逐字节不变）由这条 if 的边界保证。 */
    const tablePayload = tableClipForSelection(st);
    if (tablePayload) {
      try { event.clipboardData?.setData("text/plain", tablePayload.tsv); } catch { /* 宿主禁止 */ }
      try { event.clipboardData?.setData("text/html", tablePayload.html); } catch { /* 宿主禁止 */ }
      event.preventDefault();
      return true;
    }
    // Native copy reads state.sliceDoc and resets its linewise-copy metadata.
    return false;
  },
  cut(event, view) {
    const st = view.state;
    beginNativeImageTransfer(event, st, st.field(regionIndexField));
    const ranges = st.selection.ranges.filter((r) => !r.empty);
    if (!ranges.length) { event.preventDefault(); return true; }
    /* 【整表剪切·2026-10-17 实测缺陷 TBL-6】整表选区（Ctrl+A 递进到"整表"）下 Ctrl+X 与 Ctrl+C 两条口径：
       复制给 TSV+<table>，剪切却落到原生路径给 markdown 源码；更糟的是原生删除被 tableSelInputGuard 按
       "行级删除不许毁表"的口径拦下 ⇒ **一个字都没删**（实测：doc 一字不变、剪贴板已被换掉）。
       这里与复制同源：同一份表格载荷 + 一次整块删除（userEvent:'input.table' 让守卫放行，撤销一步）。 */
    const tablePayload = tableClipForSelection(st);
    if (tablePayload) {
      try { event.clipboardData?.setData("text/plain", tablePayload.tsv); } catch { /* 宿主禁止 */ }
      try { event.clipboardData?.setData("text/html", tablePayload.html); } catch { /* 宿主禁止 */ }
      event.preventDefault();
      const cutRange = ranges[0];
      try {
        view.dispatch({ changes: { from: cutRange.from, to: cutRange.to, insert: "" }, selection: { anchor: cutRange.from }, effects: setTableSel.of(null), userEvent: "input.table" });
      } catch (e) { console.error("[mp] 整表剪切失败：", e); }
      return true;
    }
    /* 【β1】行层级的选区是**整行源码**（[line.from, line.to]）：直接 replaceSelection("") 会把那一行
       变成空行 ⇒ scanTables 在这里 break ⇒ **表被切成"只剩表头 + 余下塌成源码"**（用户看见"我的表被切了"）。
       整行选区落在表块里时改走 tableOp('row-delete')（与右键菜单同一实现，守卫/提示一致）。 */
    if (isFullTableRowSelection(st)) {
      const text = ranges.map((r) => st.sliceDoc(r.from, r.to)).join(st.lineBreak);
      event.clipboardData?.setData("text/plain", text);
      event.preventDefault();
      try { window.mpExtras?.tableOp?.("row-delete"); } catch (e) { console.error("[mp] 行剪切失败：", e); }
      return true;
    }
    return false;
  },
});

/* ══ 选区含图片 → 剪贴板里给**二进制图片口味**（image/png 等）═══════════════════════
 *  问题：选中一张内联大图复制，粘到微信/DeepSeek 网页端这类目标会变成一长串
 *  `<img src="data:image/png;base64,…">` 文本 —— 因为它们只认 `image/png`（或 Files），
 *  不认 data URI 的 HTML。而 `setData` **不支持二进制**，必须走 `clipboardData.items.add(File)`。
 *  又因为 **copy 事件里不能 await**，图片必须在选区变化/图片就绪时就**预取成 Blob 并缓存**。
 *
 *  口径：
 *   · 按 `src` 去重缓存（LRU 上限 8 条 / 总字节上限 48MB，超限跳过并在 console 说明）；
 *   · data URI 用 `fetch(dataURI).blob()` 取字节；MIME 以 data URI 头里的声明为准（GIF/JPEG 原样保留）；
 *   · 本地相对路径走宿主桥读字节再 `new Blob`（懒加载进 bundle，失败就静默跳过）；
 *   · 只对"选区**完整包含**某个图片 mark"的情况补图片口味；纯文字选区一律不碰（交回既有处理器）。 */
const IMG_BLOB_MAX = 48 * 1024 * 1024;      // 单张上限：超过不缓存（避免把整篇图灌进内存）
/* 【缓存条数·2026-10-17 实测缺陷】改前 8 条：而预取也恰好"单轮最多 8 张、按文档顺序"⇒
   一屏图超过 8 张时，第 9 张之后**永远进不了缓存**，选中它 Ctrl+C 拿不到位图口味（复制事件已被接管）。
   条数上限只是内存护栏，真正的上限是下面的 48MB 总量；提到 32 后一次多选的多张图也留得住。 */
const IMG_BLOB_KEEP = 32;                   // 缓存条数上限（LRU）
const IMG_RASTER_MAX_PIXELS = 64000000;
const IMG_RASTER_MAX_SIDE = 32768;
const IMG_RASTER_TIMEOUT_MS = 10000;

const imgBlobs = new Map();                 // src -> { blob, mime, name, bytes } | 'pending' | null(取不到)
let imgBlobBytes = 0;
let imgBlobEpoch = 0;
let imgBlobToken = 0;
let imgBlobEpochReason = '';
const imgPending = new Map(); // key -> unique pending identity {epoch,token}; imgBlobs value stays 'pending'
/** data URI → { mime, base64 }；不是 data URI 返回 null。 */
function imgParseDataUri(src) {
  const m = /^data:([^;,]*)(;[^,]*)?,/.exec(src);
  if (!m) return null;
  return { mime: (m[1] || "").toLowerCase(), base64: /;base64/i.test(m[2] || "") };
}
function imgBlobGet(src) {
  const rec = imgBlobs.get(src);
  if (rec === "pending" || rec === null) return rec;
  return rec && rec.epoch === imgBlobEpoch ? rec : undefined;
}
function imgBlobCost(rec) {
  if (!rec || rec === "pending" || rec === null || rec.state !== "ready") return 0;
  return (rec.bytes || 0) + (rec.raster && rec.raster.data && typeof rec.raster.data.byteLength === "number" ? rec.raster.data.byteLength : 0);
}
function imgBlobDrop(src) {
  if (!imgBlobs.has(src)) { imgPending.delete(src); imgRasterPrune(); return; }
  const old = imgBlobs.get(src);
  if (old !== "pending" && old !== null && old.state === "ready") imgBlobBytes -= imgBlobCost(old);
  imgBlobs.delete(src);
  imgPending.delete(src);
  imgRasterPrune();
}
function imgBlobSet(src, value) {
  if (value !== "pending" && value !== null && value.state === "ready" && imgBlobCost(value) > IMG_BLOB_MAX) return;
  if (imgBlobs.has(src)) imgBlobDrop(src);
  imgBlobs.set(src, value);
  if (value !== "pending" && value !== null && value.state === "ready") imgBlobBytes += imgBlobCost(value);
  while (imgBlobs.size > IMG_BLOB_KEEP) imgBlobDrop(imgBlobs.keys().next().value);
  while (imgBlobBytes > IMG_BLOB_MAX && imgBlobs.size > 1) imgBlobDrop(imgBlobs.keys().next().value);
}
function imgBlobSetPending(src, pending) {
  imgBlobSet(src, "pending");
  imgPending.set(src, pending);
}
function imgBlobOwned(src, pending, epoch) {
  return !!pending && pending.epoch === epoch && imgBlobEpoch === epoch
    && imgPending.get(src) === pending && imgBlobs.get(src) === "pending";
}
function imgBlobCommit(src, pending, rec) {
  if (!imgBlobOwned(src, pending, pending.epoch)) return false;
  if (imgBlobCost(rec) > IMG_BLOB_MAX) return false;
  imgBlobSet(src, rec);
  imgPending.delete(src);
  return true;
}
function imgBlobNull(src, pending) {
  if (!imgBlobOwned(src, pending, pending.epoch)) return false;
  imgBlobSet(src, null);
  imgPending.delete(src);
  return true;
}
function imgBlobInvalidate(reason, targetView) {
  imgBlobEpoch++;
  imgBlobs.clear();
  imgPending.clear();
  imgBlobBytes = 0;
  imgBlobEpochReason = reason;
  imgRasterPrune();
  const refreshPreview = reason === 'replaceDocument' || reason === 'setValue' || reason === 'docdir';
  if (refreshPreview) {
    mpImgPreviewEpoch++;
    mpImgLoadState.clear();
    mpImgTries.clear();
  }
  if (targetView) {
    try {
      cancelImgPrefetch(targetView);
      if (reason === 'replaceDocument' || reason === 'setValue') {
        targetView.dispatch({ effects: [imgPreviewBump.of(null)], annotations: Transaction.addToHistory.of(false) });
      }
      prefetchSelectionImages(targetView);
      scheduleImgPrefetch(targetView);
    } catch { /* lifecycle must not throw */ }
  }
}

async function imgFetchLocal(src) {
  const value = typeof src === 'string' ? src : '';
  if (!value) return null;
  const BS = String.fromCharCode(92);
  const host = window.mpHost;
  const hasHost = !!(host && typeof host.readFileBase64 === 'function');
  let resolved = null;
  try { resolved = new URL(value, document.baseURI); } catch { resolved = null; }
  const httpLike = /^https?:/i.test(value) || !!(resolved && (resolved.protocol === 'http:' || resolved.protocol === 'https:'));
  if (hasHost && httpLike) return null; // remote HTTP never becomes a local host read

  const winAbs = value.length >= 3 && /^[A-Za-z]$/.test(value[0]) && value[1] === ':' && (value[2] === '/' || value[2] === BS);
  const uncRaw = value.startsWith(BS + BS) || value.startsWith('//');
  let localPath = null;
  if (winAbs) localPath = value.split('/').join(BS);
  else if (uncRaw) localPath = value.split('/').join(BS);
  else if (resolved && resolved.protocol === 'file:') localPath = imgFileUrlPath(resolved);
  else if (value.startsWith('/')) {
    try { localPath = imgFileUrlPath(new URL(value, document.baseURI)); } catch { localPath = null; }
  }

  if (hasHost) {
    // Desktop host first; host failure returns null and must not fall into fetch(file).
    if (!localPath) return null;
    let r = null;
    try { r = await host.readFileBase64(localPath, { maxBytes: IMG_BLOB_MAX }); } catch { r = null; }
    if (!r || r.ok !== true || typeof r.base64 !== 'string' || !r.base64) return null;
    if (Number.isFinite(r.bytes) && r.bytes > IMG_BLOB_MAX) return null;
    if (r.base64.length > Math.ceil(IMG_BLOB_MAX * 4 / 3) + 8) return null;
    const bin = atob(r.base64);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    const ext = (localPath.split('.').pop() || '').toLowerCase();
    const extMime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'gif' ? 'image/gif'
      : ext === 'webp' ? 'image/webp' : ext === 'bmp' ? 'image/bmp' : 'image/png';
    const mime = (typeof r.mime === 'string' && /^image\//i.test(r.mime)) ? r.mime : extMime;
    if (/svg/i.test(mime)) return null;
    return new Blob([buf], { type: mime });
  }

  // Non-desktop fallback: keep prior fetch behavior; absolute HTTP still not newly prefetched.
  if (/^https?:/i.test(value)) return null;
  try {
    const res = await fetch(value);
    if (res && res.ok) { const b = await res.blob(); if (b && b.size) return b; }
  } catch { /* no host bridge; preserve original fallback */ }
  return null;
}
function imgToBackslash(s) {
  return s.split('/').join(String.fromCharCode(92));
}
function imgFileUrlPath(u) {
  let p;
  try { p = decodeURIComponent(u.pathname || ''); } catch { return null; }
  const BS = String.fromCharCode(92);
  const host = String(u.hostname || '').toLowerCase();
  if (host && host !== 'localhost') return BS + BS + u.hostname + imgToBackslash(p);
  if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
  return imgToBackslash(p);
}
/** data URI → Blob，**不走 fetch**。
 *  【为什么不能用 fetch(dataURI)】独立桌面壳的 CSP 是 `connect-src 'none'`
 *  （见 `MarkPilot-CM6\renderer\index.html`）⇒ 打包后的渲染进程里 `fetch("data:…")` 被 CSP 直接拒掉，
 *  Blob 永远取不到。装机实测：copy 处理器跑了、`imgs=1`，但 `added=0` —— 剪贴板里只剩文本。
 *  自己解 base64 / 百分号转义：零网络、零 CSP 依赖，任何宿主一个样。 */
function imgDataUriToBlob(src) {
  const m = /^data:([^,]*),([\s\S]*)$/.exec(src);
  if (!m) return null;
  const meta = m[1] || "";
  const body = m[2] || "";
  const mime = (meta.split(";")[0] || "").toLowerCase();
  try {
    if (/;base64/i.test(meta)) {
      const bin = atob(body.replace(/\s+/g, ""));
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      return { blob: new Blob([u8], { type: mime || "application/octet-stream" }), mime };
    }
    const u8 = new TextEncoder().encode(decodeURIComponent(body));
    return { blob: new Blob([u8], { type: mime || "text/plain" }), mime };
  } catch { return null; }
}
const imgRasterQueue = [];
let imgRasterActive = null;
let imgRasterQueuedBytes = 0;
let imgRasterQuarantine = null;
function imgRasterReleaseQueued(job) {
  imgRasterQueuedBytes = Math.max(0, imgRasterQueuedBytes - (job.blobBytes || 0));
  job.queued = false; job.done = true; job.blob = null; job.owned = null; job.maxBytes = 0;
  try { job.resolve(null); } catch { }
}
function imgRasterDrain() {
  while (imgRasterQueue.length) imgRasterReleaseQueued(imgRasterQueue.shift());
}
function imgRasterPrune() {
  for (let i = imgRasterQueue.length - 1; i >= 0; i--) {
    const job = imgRasterQueue[i];
    let ok = false; try { ok = job.owned ? job.owned() : false; } catch { ok = false; }
    if (ok) continue;
    imgRasterQueue.splice(i, 1); imgRasterReleaseQueued(job);
  }
  if (imgRasterActive) {
    let ok = false; try { ok = imgRasterActive.owned ? imgRasterActive.owned() : false; } catch { ok = false; }
    if (!ok) { try { imgRasterActive.cancel(); } catch { } }
  }
}
function imgRasterPump() {
  if (imgRasterQuarantine || imgRasterActive || imgRasterQueue.length === 0) return;
  const job = imgRasterQueue.shift();
  imgRasterQueuedBytes = Math.max(0, imgRasterQueuedBytes - (job.blobBytes || 0));
  job.queued = false;
  let ok = false; try { ok = job.owned ? job.owned() : false; } catch { ok = false; }
  if (!ok) { job.done = true; job.blob = null; job.owned = null; job.maxBytes = 0; try { job.resolve(null); } catch { } imgRasterPump(); return; }
  imgRasterActive = job;
  const registerCancel = (cancel) => { job.cancel = cancel; };
  imgPngRasterNow(job, registerCancel)
    .then((v) => { try { job.resolve(v); } catch { } })
    .catch(() => { try { job.resolve(null); } catch { } })
    .finally(() => {
      if (imgRasterActive !== job) return;
      if (!job.phaseSettled && job.pendingPhase) {
        const phase = job.pendingPhase;
        imgRasterQuarantine = job;
        imgRasterActive = null;
        imgRasterDrain();
        job.blob = null; job.owned = null; job.maxBytes = 0; job.pendingPhase = null;
        phase.then(() => { }, () => { }).finally(() => {
          if (imgRasterQuarantine === job) imgRasterQuarantine = null;
          job.done = true; job.phaseSettled = true;
          imgRasterPump();
        });
        return;
      }
      imgRasterActive = null;
      job.done = true; job.blob = null; job.owned = null; job.maxBytes = 0; job.cancel = null;
      imgRasterPump();
    });
}
function imgPngRaster(blob, owned, maxBytes) {
  let ok = false;
  try { ok = !!blob && !!owned() && Number.isFinite(maxBytes) && maxBytes > 0 && Number.isFinite(blob.size) && blob.size > 0; } catch { ok = false; }
  if (!ok) return Promise.resolve(null);
  imgRasterPrune();
  if (imgRasterQuarantine) return Promise.resolve(null);
  if (imgRasterQueue.length >= IMG_BLOB_KEEP) return Promise.resolve(null);
  const activeBytes = imgRasterActive && imgRasterActive.blob ? imgRasterActive.blob.size : 0;
  if (activeBytes + imgRasterQueuedBytes + blob.size > IMG_BLOB_MAX) return Promise.resolve(null);
  return new Promise((resolve) => {
    const job = { blob, blobBytes: blob.size, owned, maxBytes, resolve, queued: true, done: false, cancel: null, pendingPhase: null, phaseSettled: true };
    imgRasterQueue.push(job); imgRasterQueuedBytes += job.blobBytes;
    imgRasterPump();
  });
}
async function imgPngRasterNow(job, registerCancel) {
  const blob = job.blob, owned = job.owned, maxBytes = job.maxBytes;
  if (!blob || !owned() || !Number.isFinite(maxBytes) || maxBytes <= 0) return null;
  let url = null, timer = 0, img = null, canvas = null;
  let cancelReject = null;
  const cancelPromise = new Promise((_, reject) => { cancelReject = reject; });
  if (typeof registerCancel === "function") registerCancel(() => { try { cancelReject(new Error("raster cancel")); } catch { } });
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('raster timeout')), IMG_RASTER_TIMEOUT_MS); });
  const track = (p) => {
    job.pendingPhase = p; job.phaseSettled = false;
    p.then(() => { job.phaseSettled = true; }, () => { job.phaseSettled = true; });
    return p;
  };
  try {
    url = URL.createObjectURL(blob);
    img = new Image(); img.src = url;
    await Promise.race([track(img.decode()), timeout, cancelPromise]);
    if (!owned()) return null;
    const w = img.naturalWidth, h = img.naturalHeight;
    if (!w || !h || w > IMG_RASTER_MAX_SIDE || h > IMG_RASTER_MAX_SIDE || w * h > IMG_RASTER_MAX_PIXELS) return null;
    canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d'); if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);
    if (!owned()) return null;
    const encodeP = track(new Promise((resolve, reject) => canvas.toBlob((b) => b ? resolve(b) : reject(new Error('png encode failed')), 'image/png')));
    const pngBlob = await Promise.race([encodeP, timeout, cancelPromise]);
    if (!owned()) return null;
    if (!pngBlob || pngBlob.size <= 0 || pngBlob.size > maxBytes) return null;
    const abP = track(pngBlob.arrayBuffer());
    const ab = await Promise.race([abP, timeout, cancelPromise]);
    if (!owned()) return null;
    return new Uint8Array(ab);
  } catch { return null; }
  finally {
    if (timer) clearTimeout(timer);
    try { if (url) URL.revokeObjectURL(url); } catch { }
    try { if (img) img.src = ''; } catch { }
    try { if (canvas) { canvas.width = 0; canvas.height = 0; } } catch { }
  }
}
function imgCopyDiagMeta(u8, type, name) {
  let h = 0;
  for (let i = 0; i < u8.length; i++) h = ((h * 31) + u8[i]) >>> 0;
  return { type, name, size: u8.length, hash: h.toString(16), head: [...u8.slice(0, 8)].join(",") };
}
/** 预取一张图的字节（幂等；同一个 src 只会有一个 in-flight）。 */
function imgPrefetch(src) {
  if (!src || typeof src !== "string") return;
  src = mpImgSrc(src); // Resource ownership includes the captured document base.
  if (src.startsWith("http://") || src.startsWith("https://")) return;   // 网图不预取（离线取不到，也不该偷偷发请求）
  const epoch = imgBlobEpoch;
  const existing = imgBlobs.get(src);
  if (existing === "pending" || existing === null) return;
  if (existing && existing.epoch === epoch) {
    if (existing.state === "ready") imgBlobSet(src, existing);
    return;
  }
  const pending = { epoch, token: ++imgBlobToken };
  imgBlobSetPending(src, pending);
  const data = imgParseDataUri(src);
  const run = async () => {
    let blob = null, mime = "";
    try {
      if (data) {
        const dec = imgDataUriToBlob(src);
        if (dec) { blob = dec.blob; mime = data.mime || dec.mime || ""; }
      } else {
        blob = await imgFetchLocal(src);
        mime = (blob && blob.type) || "";
      }
    } catch { blob = null; }
    if (!imgBlobOwned(src, pending, epoch)) return;
    if (!blob || !blob.size) { imgBlobNull(src, pending); return; }
    if (blob.size > IMG_BLOB_MAX) { imgBlobNull(src, pending); return; }     // 超大图不缓存（首屏优先）
    if (!/^image\//i.test(mime)) mime = blob.type && /^image\//i.test(blob.type) ? blob.type : "image/png";
    if (/svg/i.test(mime)) { imgBlobNull(src, pending); return; }            // SVG 不是位图，不做图片口味
    let name = "image";
    if (data) name = "pasted-image";
    else {
      try { const u = new URL(src, "file:///"); name = decodeURIComponent((u.pathname || "").split("/").pop() || "image").replace(/[^\w.\-]/g, "_").slice(0, 40) || "image"; }
      catch { /* 解析不了就用默认名 */ }
    }
    if (!/\.[a-z0-9]{2,5}$/i.test(name)) name += "." + (mime.split("/")[1] || "png").replace(/[^a-z0-9]/gi, "");
    if (!imgBlobOwned(src, pending, epoch)) return;
    let rawBytes = null;
    try { rawBytes = new Uint8Array(await blob.arrayBuffer()); } catch { rawBytes = null; }
    if (!imgBlobOwned(src, pending, epoch)) return;
    if (!rawBytes || rawBytes.byteLength !== blob.size) { imgBlobNull(src, pending); return; }
    let raster = null;
    if (/^image\/(?:gif|webp|bmp)$/i.test(mime)) {
      const png = await imgPngRaster(blob, () => imgBlobOwned(src, pending, epoch), IMG_BLOB_MAX - rawBytes.byteLength);
      if (!imgBlobOwned(src, pending, epoch)) return;
      if (png && png.byteLength > 0 && rawBytes.byteLength + png.byteLength <= IMG_BLOB_MAX) raster = { mime: "image/png", data: png };
    }
    if (!imgBlobOwned(src, pending, epoch)) return;
    if (rawBytes.byteLength + (raster ? raster.data.byteLength : 0) > IMG_BLOB_MAX) raster = null;
    const rec = { epoch, token: pending.token, state: "ready", data: rawBytes, mime, name, bytes: rawBytes.byteLength,
      raster, diag: imgCopyDiagMeta(rawBytes, mime, name) };
    imgBlobCommit(src, pending, rec);
  };
  run();
}
// The clipboard consumes images in scanner order. HTML and Markdown images
// on the same line can be discovered in a different order from their offsets.
function imageRegionsInScanOrder(regions) {
  return regions.sort((a, b) => a.scanOrder - b.scanOrder);
}

/** 选区里"被完整包含"的图片 mark（用于 copy 补口味）。 */
function imagesInSelection(state) {
  const ranges = state.selection.ranges;
  if (!ranges.some(r => !r.empty)) return [];
  const index = state.field(regionIndexField, false);
  const selected = [];
  for (const range of ranges) {
    if (range.empty) continue;
    for (const image of regionsBetween(index, range.from, range.to, 'image')) {
      if (range.from <= image.from && image.to <= range.to) selected.push(image);
    }
  }
  return imageRegionsInScanOrder(selected).map(image => image.data.image);
}
/** 【选区优先预取·2026-10-17 实测缺陷】复制是**同步**事件、不能 await，所以图片必须在按下 Ctrl+C
 *  之前就已经在 `imgBlobs` 里。改前只有"视口 ±20 行、单轮最多 8 张、按文档顺序"的惰性预取 ⇒
 *  一屏 10 张图时第 9/10 张永远不会被取，选中它复制只剩 markdown 文本（实测 `imgs=1/added=0`）。
 *  这里把"用户当前选中的图"单独拉出来、**立即**预取（不排队、不受 8 张预算限制）——
 *  用户在选中一张图到按 Ctrl+C 之间通常有几百毫秒，足够把一张图解码进缓存。 */
function prefetchSelectionImages(view) {
  try {
    const imgs = imagesInSelection(view.state);
    for (const im of imgs) imgPrefetch(im.src);
  } catch { /* 忽略 */ }
}
/** 选区/视口变化后预取（**停稳再做 + 空闲时段 + 只做视口附近**；纯文字文档零成本）。
 *  【滚动卡顿·2026-10-09 修复】改前：每次视口变化（滚轮每一格）都在 **requestAnimationFrame** 里
 *  遍历**全文**行内标记逐个预取 —— 8MB 含图文档上实测（长任务口径）6 次长任务 / 总阻塞 556ms / 最长 132ms
 *  （用户报障原话"滚动中卡顿跳动"）。现在三层收敛：
 *  ① 140ms 去抖：滚动过程中不再往帧里塞活；
 *  ② requestIdleCallback（timeout 兜底）：不占帧预算；
 *  ③ 只做**可视行 ±20 行**、单轮最多 8 张：远处的图等滚过去再说。
 *  A/B（同尺子，24 格滚轮）：长任务 6→1、总阻塞 556→76ms、最长 132→76ms。 */
function scheduleImgPrefetch(view) {
  if (imgPrefetchOwner !== view) {
    cancelImgPrefetch();
    imgPrefetchOwner = view;
  }
  if (imgPrefetchTimer || imgPrefetchIdle) return;
  const generation = ++imgPrefetchGeneration;
  imgPrefetchTimer = setTimeout(() => {
    if (generation !== imgPrefetchGeneration || imgPrefetchOwner !== view) return; // stale timeout cannot touch new state
    imgPrefetchTimer = 0;
    const run = () => {
      if (generation !== imgPrefetchGeneration || imgPrefetchOwner !== view) return;
      imgPrefetchIdle = 0;
      try {
        prefetchSelectionImages(view);
        const index = view.state.field(regionIndexField, false);
        if (!index?.byKind.get('image')?.length) return;
        const doc = view.state.doc;
        const vp = view.viewport;
        const from = doc.line(Math.max(1, doc.lineAt(vp.from).number - 20)).from;
        const to = doc.line(Math.min(doc.lines, doc.lineAt(vp.to).number + 20)).to;
        let done = 0;
        for (const region of imageRegionsInScanOrder(regionsBetween(index, from, to, 'image'))) {
          const image = region.data.image;
          if (region.from < from || !image.src) continue;
          imgPrefetch(image.src);
          if (++done >= 8) break;
        }
      } catch { /* 忽略 */ }
    };
    if (typeof requestIdleCallback === "function") imgPrefetchIdle = requestIdleCallback(run, { timeout: 600 });
    else imgPrefetchIdle = setTimeout(run, 0);
  }, 140);
}
function cancelImgPrefetch(view = null) {
  if (view && imgPrefetchOwner && imgPrefetchOwner !== view) return;
  imgPrefetchGeneration++;
  if (imgPrefetchTimer) { clearTimeout(imgPrefetchTimer); imgPrefetchTimer = 0; }
  if (imgPrefetchIdle) {
    try { if (typeof cancelIdleCallback === "function") cancelIdleCallback(imgPrefetchIdle); else clearTimeout(imgPrefetchIdle); } catch { }
    imgPrefetchIdle = 0;
  }
  if (!view) imgPrefetchOwner = null;
}
let imgPrefetchTimer = 0;
let imgPrefetchIdle = 0;
let imgPrefetchGeneration = 0;
let imgPrefetchOwner = null;
const imgPrefetchPlugin = ViewPlugin.fromClass(class {
  constructor(view) { this.view = view; scheduleImgPrefetch(view); }
  update(u) {
    if (u.selectionSet) prefetchSelectionImages(u.view);     // 选中即取：复制前把缓存备好
    if (u.docChanged || u.selectionSet || u.viewportChanged) scheduleImgPrefetch(u.view);
  }
  destroy() { cancelImgPrefetch(this.view); }
});
/** 取证计数：copy 处理器被调用的次数与分支（排障"复制没带上图"用；零成本，只在 copy 时自增）。
 *  `addedInfo` 记下**真正写进 clipboardData 的那一份**（type/size/前 8 字节 + 全字节简单哈希）——
 *  "字节是否与源一致"因此可以在**源侧**断言死，不依赖粘贴端（headless 的粘贴端拿不到字节）。 */
const imgCopyDiag = { calls: 0, imgs: 0, added: 0, lastErr: null, addedInfo: null, transport: null, writeAttempts: 0, syncResult: null, generation: 0 };
/** 图片口味填充器（**由 docSourceClipboard.copy 调用**，见那边的说明：两个 copy 处理器只会有第一个生效）。
 *  返回 true ＝ 已写入"含图片"的剪贴板载荷（调用方据此直接收工），false ＝ 让文字路径照旧走。 */
function imgCopyFill(event, view, transfer) {
  imgCopyDiag.calls++;
  ++imgCopyDiag.generation;
  const st = view.state;
  if (st.selection.main.empty) return false;
  const imgs = imagesInSelection(st);
  imgCopyDiag.imgs = imgs.length;
  imgCopyDiag.added = 0;
  imgCopyDiag.addedInfo = null;
  imgCopyDiag.lastErr = null;
  imgCopyDiag.transport = null;
  imgCopyDiag.writeAttempts = 0;
  imgCopyDiag.syncResult = null;
  if (!imgs.length) return false;
  const cb = event.clipboardData;
  if (!cb) return false;
  const ranges = st.selection.ranges.filter((r) => !r.empty);
  const text = ranges.map((r) => st.sliceDoc(r.from, r.to)).join("\n");
  let htmlBody = "";
  try {
    htmlBody = text.split("\n").map((ln) => {
      const esc = ln.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      return esc.replace(/!\[([^\]]*)\]\((<[^>]*>|[^)\s]+)(?:\s+["'][^"']*["'])?\)/g, (w0, alt, url) => {
        const u = String(url).replace(/^<|>$/g, "").replace(/"/g, "&quot;");
        return `<img src="${u}" alt="${String(alt).replace(/"/g, "&quot;")}">`;
      });
    }).join("<br>");
  } catch { htmlBody = ""; }
  const receipt = transfer ? ' data-markpilot-image-transfer="' + transfer + '"' : '';
  const html = '<div data-markpilot-source="markdown"' + receipt + '>' + htmlBody + '</div>';
  let chosen = null;
  for (const im of imgs) {
    const rec = imgBlobGet(mpImgSrc(im.src));
    if (!rec || rec === "pending" || rec === null) { imgPrefetch(im.src); continue; }
    if (rec.data instanceof Uint8Array && rec.data.byteLength === rec.bytes) { chosen = rec; break; }
  }
  const host = window.mpHost;
  if (chosen && host && typeof host.writeClipboardImage === "function") {
    imgCopyDiag.writeAttempts = 1;
    try {
      const payload = { text, html, mime: chosen.mime, name: chosen.name, bytes: chosen.data };
      if (chosen.raster && chosen.raster.mime === "image/png" && chosen.raster.data instanceof Uint8Array) {
        payload.raster = { mime: "image/png", bytes: chosen.raster.data };
      }
      const eventToken = host && typeof host.eventClipboardIntent === 'function' ? host.eventClipboardIntent('copy') : null;
      const result = host.writeClipboardImage(payload, eventToken);
      if (result && result.canceled) { imgCopyDiag.syncResult = { ok: false, canceled: true, status: 'canceled' }; imgCopyDiag.transport = 'native-sync-canceled'; event.preventDefault(); return true; }
      if (!result || result.ok !== true) throw new Error((result && result.error) || "native-sync-failed");
      imgCopyDiag.added = 1;
      imgCopyDiag.transport = "native-sync";
      imgCopyDiag.addedInfo = { ...chosen.diag, transport: "native-sync" };
      imgCopyDiag.syncResult = { ok: true, width: result.width, height: result.height };
      event.preventDefault();
      return true; // clipboardData empty; native clipboard already has all flavors
    } catch (err) {
      imgCopyDiag.lastErr = String(err && err.message || err);
      imgCopyDiag.transport = "native-sync-failed";
      imgCopyDiag.syncResult = { ok: false, error: imgCopyDiag.lastErr };
    }
  }
  try { cb.setData("text/plain", text); } catch { /* 某些宿主禁止 */ }
  try { if (html) cb.setData("text/html", html); } catch { /* 忽略 */ }
  let added = 0;
  for (const im of imgs) {
    const rec = imgBlobGet(mpImgSrc(im.src));
    if (!rec || rec === "pending" || rec === null) { imgPrefetch(im.src); continue; }
    try {
      const file = new File([rec.data], rec.name, { type: rec.mime });
      cb.items.add(file, rec.mime);
      added++;
      imgCopyDiag.added = added;
      imgCopyDiag.transport = "browser-file";
      imgCopyDiag.lastErr = null;
      imgCopyDiag.addedInfo = { ...rec.diag, transport: "browser-file" };
      break;
    } catch (err) { imgCopyDiag.lastErr = String(err && err.message || err); console.error("[mp] 图片进剪贴板失败：", err); }
  }
  event.preventDefault();
  return true;
}

/* 扩展包（更多菜单/大纲/导出/表格操作）与可重配 keymap 的挂载点：CM6 只允许在创建时给扩展，故用 Compartment 事后注入。 */
const extrasCompartment = new Compartment();
const keyCompartment = new Compartment();
/* 【阅读模式只读·2026-10-17】阅读模式此前只是 CSS 面具（隐藏光标、收窄版心），编辑器本身仍可编辑
   ⇒ 真机实测在阅读态点正文敲 ZZ，文档长度 17→19（静默改稿）。这里给它一个 Compartment 挂
   readOnly + editable(false)，由 mpEngine.setReadingMode 切换。 */
const readingCompartment = new Compartment();

const clickToSource = EditorView.domEventHandlers({  mousedown(event, view) {
    view.__mpMermaidClick = null;
    view.__mpMdFenceClick = null;
    const image = event.target?.closest?.('.mp-img[data-mp-region]');
    if (image) {
      view.__mpImageClick = null;
      if (event.button !== 0 || event.shiftKey || event.ctrlKey || event.metaKey) return false;
      const index = view.state.field(regionIndexField), r = index.byId.get(image.dataset.mpRegion);
      if (r?.kind !== 'image') return false;
      if ((event.detail || 1) >= 2) {
        if (view.state.field(regionSessionField).imageId !== r.id) return false;
        view.dispatch({ selection: { anchor: r.from, head: r.to }, userEvent: 'select.pointer' });
        view.focus(); return true;
      }
      const shown = image.querySelector('img:not(.mp-img-pending)') || image;
      view.__mpImageClick = { id: r.id, epoch: index.epoch, node: image, x: event.clientX, y: event.clientY,
        top: shown.getBoundingClientRect().height ? shown.getBoundingClientRect().top : image.getBoundingClientRect().top,
        moved: false, serial: viewportIntent.serial(view), revision: r.revision, contextVersion: r.contextVersion };
      view.__mpRegionGesture = { phase: 'down', id: r.id, epoch: index.epoch, serial: viewportIntent.serial(view) };
      return trackImageMove(view, event, r,
        () => view.state.field(regionIndexField).byId.get(r.id),
        () => syntaxTree(view.state).topNode,
        changes => view.dispatch({ changes, userEvent: 'move.drop', annotations: isolateHistory.of('full') }));
    }
    /* 点击显式 Markdown 围栏的预览 = 进源码。和图表块同一套 click-vs-drag：
       mousedown 只记录，mouseup 时位移 ≤4px 才落位。图内链接不参与点击：
       预览里的 a 已去掉 href，首次点击属于“进块”。 */
    const mdFence = event.target?.closest?.('.mp-md-fence[data-mp-region]');
    if (mdFence) {
      if (view.state.readOnly || event.button !== 0 || event.shiftKey || event.ctrlKey || event.metaKey ||
          event.altKey || (event.detail || 1) >= 2) return false;
      const index = view.state.field(regionIndexField), r = index.byId.get(mdFence.dataset.mpRegion);
      if (r?.kind !== 'markdown') return false;
      /* Land on the clicked block's source line when the fragment renderer
         emitted an anchor (heading, paragraph, table row, formula, fenced code
         or Mermaid). Everything else falls back to the fragment's first line;
         Mermaid SVG internals are never mapped character by character. */
      let fragmentLine = 0;
      const anchorEl = event.target?.closest?.('[data-mp-src-line]');
      if (anchorEl && mdFence.contains(anchorEl)) {
        const raw = Number(anchorEl.dataset.mpSrcLine);
        if (Number.isFinite(raw)) fragmentLine = raw;
      }
      const bodyLine = Number(mdFence.dataset.mpBodyLine) || 0;
      let targetLine = bodyLine > 0 ? bodyLine + fragmentLine : view.state.doc.lineAt(r.from).number;
      targetLine = Math.max(1, Math.min(view.state.doc.lines, targetLine));
      const target = view.state.doc.line(targetLine);
      const pos = Math.max(r.from, Math.min(r.to, target.from));
      view.__mpMdFenceClick = { id: r.id, epoch: index.epoch, x: event.clientX, y: event.clientY, pos,
        moved: false, serial: viewportIntent.serial(view), revision: r.revision, contextVersion: r.contextVersion };
      return false;
    }
    /* 点击已渲染的 Mermaid = 进源码；但只接**普通单击**。mousedown 只记录，
       修饰键/双击/图内链接/只读态一律放行（原生拖选、Shift+点、链接都保留）；
       mouseup 时位移 ≤4px 才显式落位 —— 与块公式的 click-vs-drag 同一套判据。 */
    const mermaid = event.target?.closest?.('.mp-mermaid[data-mp-region]');
    if (mermaid) {
      if (event.target?.closest?.('.mp-diagram-expand')) return true;
      if (view.state.readOnly || event.button !== 0 || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey ||
          (event.detail || 1) >= 2 || (event.target?.closest?.('a'))) return false;
      const index = view.state.field(regionIndexField), r = index.byId.get(mermaid.dataset.mpRegion);
      if (r?.kind !== 'mermaid') return false;
      view.__mpMermaidClick = { id: r.id, epoch: index.epoch, x: event.clientX, y: event.clientY,
        moved: false, serial: viewportIntent.serial(view), revision: r.revision, contextVersion: r.contextVersion };
      return false;
    }
    // Modified/secondary clicks keep CM's native selection and menu ownership.
    view.__mpMathClick = null;
    const modified = event.ctrlKey || event.metaKey;
    if (event.button !== 0 || event.altKey || (modified && (event.shiftKey || event.detail > 1))) return false;
    // 【交互审计 B 修复·位级】双击（detail≥2）：落点在任一数学 span 内（含首击后
    // 已显源码的文本侧——widget 分支够不着）→ 选区钳到 span 整体，防原生 groupAt
    // 把无空格 CJK 串与公式并成一个词（「紧贴$x+a$紧贴」整段选中）。
    if ((event.detail || 1) >= 2) {
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos != null) {
        const sp = view.state.field(mathSpansField).spans.find((s) => pos > s.from && pos < s.to);
        if (sp) {
          view.dispatch({ selection: { anchor: sp.from, head: sp.to } });
          view.focus();
          return true;
        }
      }
    }
    // 【U-094】块公式类名是 mp-cm6-math-block——.mp-cm6-math 选择器从不匹配它，
    // 块级点击全靠原生落位彩票（落 span 内才展开，落边界外无反应）。
    let holder = event.target && event.target.closest ? event.target.closest(modified ? ".mp-cm6-math, .mp-cm6-math-block, .mp-inline-float" : ".mp-cm6-math, .mp-cm6-math-block") : null;
    if (!holder) return false;
    // 【K10 验证族①修复】溢出像素纠正：根号 surd SVG 等绝对定位溢出会盖住**上一行**
    // 公式的分母像素并赢下命中测试（event.target 落进别人的 widget），宿主盒几何
    // 校验失败时沿 elementsFromPoint 栈找「自身盒真正含点击点」的公式 widget。
    holder = correctMathPointerHolder(holder, event);
    // Adjacent formulas share a source boundary. The mounted widget's owner,
    // rather than an inclusive position search, identifies the clicked atom.
    const owner = view.state.field(regionIndexField).byId.get(holder.dataset.mpRegion);
    if (owner?.kind !== 'math') return false;
    const spans = view.state.field(mathSpansField).spans;
    const span = spans.find((s) => s.from === owner.from && s.to === owner.to);
    if (!span) return false;
    let pos = span.texFrom ?? span.from + 1;
    if (span && span.texFrom != null && span.tex.length) {
      const offset = mathGlyphOffset(holder, event, span.tex);
      if (offset != null) pos = mathSourcePosition(span, offset);
    }
    /* 【块公式拖选修复·2026-10-10（普查根因）】原来这里直接精确落位并 `return true`：
       CM6 的 domEventHandlers 返回 true ＝ 该事件已处理 ⇒ **不再走默认处理** ⇒ 拖拽选区机制
       根本不启动（实测拖完选区塌陷、落到"无选区＝整行复制"，Ctrl+C 载荷是缺 $$ 的半截）。
       改成 click vs drag 分离：mousedown 只**记录**落点并放行（return false）⇒ 拖拽正常；
       mouseup 时几乎没有位移（≤4px）才执行精确落位 ⇒ **单击行为与原来完全一致**。
       状态挂在 view 上（expando），不新增模块级变量。 */
    try { view.__mpMathClick = { x: event.clientX, y: event.clientY, pos, multiple: modified, rangesBefore: view.state.selection.ranges.length,
      serial: viewportIntent.serial(view), ...view.__mpMathGesture, moved: false, scrollTop: view.scrollDOM.scrollTop }; } catch { /* 忽略 */ }
    return false;
  },
  mousemove(event, view) {
    const p = view.__mpMathClick;
    if (p && (event.buttons & 1) && Math.abs(event.clientX - p.x) + Math.abs(event.clientY - p.y) > 4) p.moved = true;
    const image = view.__mpImageClick;
    if (image && (event.buttons & 1) && Math.abs(event.clientX - image.x) + Math.abs(event.clientY - image.y) > 4) image.moved = true;
    const mermaid = view.__mpMermaidClick;
    if (mermaid && (event.buttons & 1) && Math.abs(event.clientX - mermaid.x) + Math.abs(event.clientY - mermaid.y) > 4) mermaid.moved = true;
    const mdFence = view.__mpMdFenceClick;
    if (mdFence && (event.buttons & 1) && Math.abs(event.clientX - mdFence.x) + Math.abs(event.clientY - mdFence.y) > 4) mdFence.moved = true;
    return false;
  },
  mouseup(event, view) {
    const mdFence = view.__mpMdFenceClick; view.__mpMdFenceClick = null;
    if (mdFence) {
      const index = view.state.field(regionIndexField), r = index.byId.get(mdFence.id);
      const current = [...view.dom.querySelectorAll('.mp-md-fence[data-mp-region]')].find(n => n.dataset.mpRegion === mdFence.id);
      const sameSource = r?.revision === mdFence.revision && r?.contextVersion === mdFence.contextVersion;
      if ((event.detail || 1) === 1 && event.button === 0 && !mdFence.moved &&
          !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey &&
          index.epoch === mdFence.epoch && r && sameSource && mdFence.serial === viewportIntent.serial(view) &&
          (!current || current.isConnected) &&
          Math.abs(event.clientX - mdFence.x) + Math.abs(event.clientY - mdFence.y) <= 4) {
        const pos = Math.max(r.from, Math.min(r.to, Number.isFinite(mdFence.pos) ? mdFence.pos : r.from));
        view.dispatch({ selection: { anchor: pos }, userEvent: 'select.pointer', scrollIntoView: true });
        view.focus();
      }
      return false;
    }
    const mermaid = view.__mpMermaidClick; view.__mpMermaidClick = null;
    if (mermaid) {
      const index = view.state.field(regionIndexField), r = index.byId.get(mermaid.id);
      const current = [...view.dom.querySelectorAll('.mp-mermaid[data-mp-region]')].find(n => n.dataset.mpRegion === mermaid.id);
      const sameSource = r?.revision === mermaid.revision && r?.contextVersion === mermaid.contextVersion;
      if ((event.detail || 1) === 1 && event.button === 0 && !mermaid.moved &&
          !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey &&
          index.epoch === mermaid.epoch && r && sameSource && mermaid.serial === viewportIntent.serial(view) &&
          current?.isConnected && Math.abs(event.clientX - mermaid.x) + Math.abs(event.clientY - mermaid.y) <= 4) {
        view.dispatch({ selection: { anchor: r.from }, userEvent: 'select.pointer', scrollIntoView: true });
        view.focus();
      }
      return false;
    }
    const image = view.__mpImageClick; view.__mpImageClick = null;
    if (image) {
      const index = view.state.field(regionIndexField), r = index.byId.get(image.id);
      const currentMount = [...view.dom.querySelectorAll('.mp-img[data-mp-region]')].find(n => n.dataset.mpRegion === image.id);
      const rect = currentMount?.getBoundingClientRect();
      const sameSource = r?.revision === image.revision && r?.contextVersion === image.contextVersion;
      const hit = !!rect && event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom;
      view.__mpRegionGesture = { phase: 'up', id: image.id, detail: event.detail, moved: image.moved,
        sameEpoch: index.epoch === image.epoch, regionPresent: !!r, sameIntent: image.serial === viewportIntent.serial(view),
        connected: !!currentMount?.isConnected, sameSource, hit, remounted: image.node !== currentMount,
        distance: Math.abs(event.clientX - image.x) + Math.abs(event.clientY - image.y) };
      if ((event.detail || 1) === 1 && !image.moved && index.epoch === image.epoch && r &&
          image.serial === viewportIntent.serial(view) && currentMount?.isConnected && sameSource && hit &&
          Math.abs(event.clientX - image.x) + Math.abs(event.clientY - image.y) <= 4) {
        view.dispatch({ effects: activateRegion.of({ id: r.id }), selection: { anchor: r.editFrom },
          userEvent: 'select.pointer', annotations: Transaction.addToHistory.of(false) });
        view.focus();
        viewportIntent.anchorImage(view, r.id, image.top);
        view.__mpRegionGesture.phase = 'activated';
      }
      return false;
    }
    let p = null;
    try { p = view.__mpMathClick; view.__mpMathClick = null; } catch { p = null; }
    if (!p) return false;
    if ((event.detail || 1) !== 1) return false;                                   // 双击那段由 mousedown 负责
    if (event.button !== 0 || p.serial !== viewportIntent.serial(view) ||
        p.moved || view.scrollDOM.scrollTop !== p.scrollTop) return false;
    if (Math.abs(event.clientX - p.x) + Math.abs(event.clientY - p.y) > 4) return false;  // 拖过 ⇒ 不抢选区
    try { setMathPointerSelection(view, p.pos, p); } catch { /* 忽略 */ }
    return false;                                                                  // 放行，不影响后续默认行为
  },
});
const regionKeys = Prec.highest(keymap.of([
  { key: 'Escape', run(v) {
    const s = v.state.field(regionSessionField), r = v.state.field(regionIndexField).byId.get(s.imageId);
    if (!r || !v.hasFocus) return false;
    const after = Math.min(v.state.doc.length, v.state.doc.lineAt(r.to).to + 1);
    viewportIntent.cancel(v);
    v.dispatch({ effects: retireRegion.of({ id: r.id }), selection: { anchor: after },
      annotations: Transaction.addToHistory.of(false), userEvent: 'select' });
    return true;
  } },
  ...['ArrowLeft', 'ArrowRight'].map(key => ({ key, run(v) {
    if (!v.state.selection.main.empty || v.state.field(regionSessionField).imageId) return false;
    const pos = v.state.selection.main.head, r = regionAt(v.state.field(regionIndexField), pos, 'image');
    if (!r || (key === 'ArrowRight' ? pos !== r.from : pos !== r.to)) return false;
    v.dispatch({ effects: activateRegion.of({ id: r.id }), selection: { anchor: key === 'ArrowRight' ? r.editFrom : r.to - 1 },
      annotations: Transaction.addToHistory.of(false), userEvent: 'select' });
    return true;
  } })),
]));

/* ══ 【图片右侧空白·2026-10-31】点图片右侧 ⇒ 落下一行行首 ═══════════════════════════
 * 用户可见缺陷（真实文档 + 装机 EXE 实测）：图片（`![](url)` 独占一行）被点开源码后，
 * 点其右侧空白有两种坏结果 ——
 *   ① 近侧（仍在 `.cm-content` 宽度内）：CM6 把落点映射到图片 Markdown 行的 r.to（`）`之后），
 *      该位置仍在图片 region 的闭区间 [from,to] 内 ⇒ `region-session` 不退休、源码行继续展开，
 *      光标停在图片源码区；继续输入会改到图片语法。
 *   ② 远侧（`.cm-scroller` 空白/装订线）：CM6 的 mousedown 只装在 `.cm-content` 上 ⇒
 *      编辑器失焦（activeElement 变 `.cm-scroller`），光标消失。
 * 目标语义（用户确认）：无论图片是否已被点开，点图片右侧任意横向距离都在**图片下一行行首**
 * 编辑；点击本身不改文档、不展开源码、不失焦。图片本身的点击仍进入源码（光标在 `[]` 之间）。
 *
 * 为什么挂在 scrollDOM 的 capture：一条监听同时覆盖上面两个入口（content 空白 + scroller 空白），
 * 且先于 CM6 装在 contentDOM 上的 mousedown 处理器；`stopPropagation` 让原生落点逻辑不参与。
 * 修饰键（Shift/Ctrl/Alt/Meta）一律放行：Shift+点扩选、Ctrl+点加光标是既有契约。
 * 拖拽保留：按下后把 head 跟着指针用 `posAtCoords` 扩展（selection-only，不进历史）。
 * 只接管"图片是该行最后一个非空白内容"的行；`![x](y) 后文` 的右侧仍是原生文本点击。
 * 滚动条、块级交互物（图片/公式浮层/表格/单元格覆盖层/面板）一律不接管。 */
function imageRightBlankTarget(view, event) {
  /* 只认真实、单次、无修饰的主键按下；双击/三击的第二、三下交还原生（取词/整行），
     组字中与已被前置处理器吃掉的事件也不接管。 */
  if (!event.isTrusted || event.defaultPrevented || event.button !== 0 || event.detail !== 1 ||
      event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return null;
  if (view.composing) return null;
  const state = view.state;
  const scroll = view.scrollDOM, box = scroll.getBoundingClientRect();
  if (!(event.clientX >= box.left && event.clientX < box.right && event.clientY >= box.top && event.clientY < box.bottom)) return null;
  /* 滚动条口径要按**当前内容缩放**换算：clientWidth/clientLeft 是布局像素，
     clientX 是视口像素；直接相加在 200% 档会把内容右缘外一大段误判成滚动条。 */
  const zoom = mpZoomOf(scroll) || 1;
  const bar = scroll.offsetWidth - scroll.clientWidth;
  if (bar > 1 && event.clientX >= box.left + (scroll.clientLeft + scroll.clientWidth) * zoom) return null;
  const hit = document.elementFromPoint(event.clientX, event.clientY);
  const hitMount = hit && hit.closest ? hit.closest('.mp-img') : null;
  if (hit && hit.closest && hit.closest('.mp-inline-float, .mp-row, .mp-cell-overlay, .mp-table-bar, .mp-image-payload, .cm-panel, .cm-tooltip, .mp-pop, .mp-dlg')) return null;
  const index = state.field(regionIndexField, false);
  if (!index) return null;
  const context = state.field(markdownContext, false);
  const doc = state.doc;
  const tables = state.field(tableDataField, false) || [];
  const displayMath = state.field(mathSpansField).spans.filter((s) => s.display);
  let best = null;
  for (const mount of view.dom.querySelectorAll('.mp-img[data-mp-region]')) {
    if (!mount.isConnected) continue;
    /* 点到**另一张**图片 widget（含它的空白外层）不是本图右侧；交还原生。 */
    if (hitMount && hitMount !== mount) continue;
    const region = index.byId.get(mount.dataset.mpRegion);
    if (!region || region.kind !== 'image') continue;
    const img = mount.querySelector('img:not(.mp-img-pending)') || mount;
    const ir = img.getBoundingClientRect(), area = mount.getBoundingClientRect();
    if (!(ir.width > 0 && ir.height > 0)) continue;
    if (event.clientX <= ir.right) continue;                        // 只接管绘制图片的右缘之外
    if (event.clientY < area.top || event.clientY > area.bottom) continue;  // 同一图片高度带
    const line = doc.lineAt(region.from);
    /* 图片之后还有正文（`![x](y) 后文`）⇒ 右侧是真实文字区，交还原生点击；
       只有行尾空白允许改落点。 */
    if (line.text.slice(Math.max(0, region.to - line.from)).trim()) continue;
    /* 下一行落点：普通/引用/列表跳过容器前缀；标题跳过 `# `；任务项跳过 `[ ] `；
       表格/围栏/分隔线/块公式/缩进代码/围栏体内没有"同行可安全插入的内容起点"
       ⇒ 退化为图片紧右侧（光标在图片语法之后，不把结构行写坏；仍收起源码会话）。 */
    let pos = region.to;
    if (line.number < doc.lines) {
      const next = doc.line(line.number + 1);
      const lead = Math.max(0, Math.min(next.length, structuralContextAt(context, next.from)?.lead || 0));
      const rest = next.text.slice(lead);
      const structural = /^(?:`{3,}|~{3,})/.test(rest) || /^\${2,}/.test(rest) ||
        /^(?:-{3,}|\*{3,}|_{3,})\s*$/.test(rest) || /^ {4,}\S/.test(next.text) || /^\t\S/.test(next.text) ||
        !!codeBlockAt(state, next.from) || tables.some((t) => next.from >= t.from && next.from <= t.to) ||
        displayMath.some((s) => next.from >= s.from && next.from <= s.to);
      if (!structural) {
        let off = lead;
        const heading = /^#{1,6}[ \t]+/.exec(rest);
        if (heading) off += heading[0].length;
        const task = /^\[[ xX]\][ \t]+/.exec(next.text.slice(off));
        if (task) off += task[0].length;
        pos = next.from + Math.min(next.length, off);
      }
    }
    if (!best || ir.right > best.right) best = { region, pos, line: line.number, right: ir.right };
  }
  return best;
}

const imageRightBlankClick = ViewPlugin.fromClass(class {
  constructor(view) {
    this.view = view;
    this.drag = null;
    this.doc = null;
    this.onDown = (event) => this.mousedown(event);
    this.onMove = (event) => this.mousemove(event);
    this.onUp = () => this.mouseup();
    view.scrollDOM.addEventListener('mousedown', this.onDown, true);
  }
  mousedown(event) {
    const target = imageRightBlankTarget(this.view, event);
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();
    this.drag = { anchor: target.pos, head: target.pos, x: event.clientX, y: event.clientY, moved: false, serial: viewportIntent.serial(this.view) };
    this.view.dispatch({
      /* 显式退休：末行图片没有"下一行"时落点退化为 doc.length==region.to，
         仅靠"head 落在 region 外"的规则不会收起源码；退休效果保证任何情况下
         点右侧都不会把图片留在源码会话里。 */
      effects: [retireRegion.of({ id: target.region.id })],
      selection: { anchor: target.pos }, scrollIntoView: true,
      userEvent: 'select.pointer', annotations: Transaction.addToHistory.of(false),
    });
    this.view.focus();
    if (!this.doc) {
      this.doc = this.view.dom.ownerDocument;
      this.doc.addEventListener('mousemove', this.onMove, true);
      this.doc.addEventListener('mouseup', this.onUp, true);
    }
    /* 取证口：真实入口若被别的东西抢走，探针可以一眼看出最后是谁落的点。 */
    try {
      this.view.__mpImageRightBlank = { region: target.region?.id ?? null, pos: target.pos,
        line: this.view.state.doc.lineAt(target.pos).number, at: Date.now() };
    } catch { /* 忽略 */ }
  }
  mousemove(event) {
    const drag = this.drag;
    if (!drag) return;
    if (!event.isTrusted || !(event.buttons & 1) || !this.view.hasFocus || viewportIntent.serial(this.view) !== drag.serial) {
      this.mouseup(); return;
    }
    if (Math.abs(event.clientX - drag.x) + Math.abs(event.clientY - drag.y) > 2) drag.moved = true;
    if (!drag.moved) return;
    const pos = this.view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (pos == null || pos === drag.head) return;
    drag.head = pos;
    this.view.dispatch({
      selection: { anchor: drag.anchor, head: pos },
      userEvent: 'select.pointer', annotations: Transaction.addToHistory.of(false),
    });
  }
  mouseup() {
    this.drag = null;
    if (!this.doc) return;
    this.doc.removeEventListener('mousemove', this.onMove, true);
    this.doc.removeEventListener('mouseup', this.onUp, true);
    this.doc = null;
  }
  destroy() {
    this.view.scrollDOM.removeEventListener('mousedown', this.onDown, true);
    this.mouseup();
  }
});

/* ══ Telari（宋体-朙/暗）主题系统——2.3.3 观测等价，CSS 全面模拟 ══
 *  权威源与 vditor 引擎同键同默认（renderer/js/themes.js preferredTheme）：
 *  localStorage['editor-theme']，未选过时 'dark'!=='false' → telari-dark。
 *  双引擎同源即收敛（A-052 解）；跨 iframe 切主题经 storage 事件跟随（零轮询）。
 *  规格：renderer/css/{telari,typography,fontsize}.css——颜色逐项取自
 *  Telari 0.4.8 toml；正文 14px/1.8 宋体+Georgia（正文描边 .007em）；
 *  H1..H6＝30/24/18/16/14/12（H1 行高 38、H2 32）半加粗 700 衬线；
 *  strong 900+.015em；em 楷体 1.18em+.025em 字距；版心 1280（左 46/右 28 垫边）；
 *  引用/表格/代码同 telari 色板；公式裸排（vditor 观感，无胶囊底）。 */

const TELARI = {
  light: {
    mode: "light", bg: "#FAF9F6", fg: "#31312F", heading: "#242423",
    muted: "#636362", faint: "#9A9A98", primary: "#006FB0", border: "#D8D7D4",
    codeBg: "#EDECE9", capsule: "#EDECE9", quoteBg: "#F1EFE9", quoteBar: "#C9C4B8",
    evenRow: "#F1EFE9", markBg: "#F5E9C8", sel: "rgba(0,111,176,0.18)",
    kw: "#000342", str: "#004E36", com: "#616A70", num: "#844500", typ: "#001D4B",
  },
  dark: {
    mode: "dark", bg: "#2E3440", fg: "#C3C7CF", heading: "#EAEDF3",
    muted: "#A4A8AE", faint: "#76797F", primary: "#28AAF1", border: "#4B505B",
    codeBg: "#232935", capsule: "#232935", quoteBg: "#353C4A", quoteBar: "#53607A",
    evenRow: "#353C4A", markBg: "#4A4433", sel: "rgba(40,170,241,0.28)",
    kw: "#E4E7FF", str: "#5EB597", com: "#757E84", num: "#C97F3D", typ: "#96DCFF",
  },
};

function preferredEditorTheme() {
  try {
    const saved = localStorage.getItem("editor-theme");
    /* 【第二波普查·theme-switch 缺陷·2026-10-10】原来的白名单只认宋韵系列（telari 明/暗）、
       裸 light/dark、以及 konayuki 明/暗：用户选「护眼米黄」「GitHub 深色」等其它配色时
       **全部落到下面的回落分支**被映射回宋韵，
       紧接着调用方又把结果写回 localStorage ⇒ **重启必退回宋韵并改写用户选择**
       （普查 R 臂：护眼米黄→telari-light、GitHub 深色→telari-dark；宋韵浅色正常）。
       改为"存什么就尊重什么"：只要有值就原样返回；仅对旧版遗留的裸 light/dark 保持兼容映射。 */
    if (saved) {
      if (/^(light|dark)$/.test(saved)) return saved === "dark" ? "telari-dark" : "telari-light";
      return saved;
    }
    return localStorage.getItem("dark") === "false" ? "telari-light" : "telari-dark";
  } catch { return "telari-dark"; }
}
function applyEditorTheme() {
  mathGeometryVersion++; window.mpEngine?.commands.geometryIntent();
  const id = preferredEditorTheme();
  const root = document.documentElement;
  // 【单一渲染事务·2026-10-07】原先 --mp-* 上坐着四个互不认识的写者（本函数、面板 applyPalette、
  // 工具栏 theme-toggle、EXE 壳 host.js applyTheme），靠"谁后写"定胜负；实测病象：github-dark 后点
  // 一次「切换明暗」→ 整页翻成 telari-light，localStorage 里 editor-theme=telari-light 与 dark=true
  // 自相矛盾，菜单却仍显示「GitHub 深色 · 当前」。现在有登记表（window.mpTheme，由 installExtras 建立）
  // 就**全部委托给它**——它是唯一写者；本函数只在登记表就位前用 TELARI 兜底，
  // 保证 --mp-bg 从第一帧起就有值（否则 html 透明露出原生底，比现状更糟）。
  if (window.mpTheme) { window.mpTheme.apply(id); return; }
  const t = TELARI[id.endsWith("dark") ? "dark" : "light"];
  root.dataset.editorTheme = id;
  root.dataset.mode = t.mode;
  // 【D-8】`mode` 是主题的**字符串**字段（light/dark），不是颜色 token：早先被原样写成
  // `--mp-mode: dark` 挂到 :root 上（零消费者的伪 token）。这里显式跳过。
  for (const [k, v] of Object.entries(t)) { if (k === 'mode') continue; root.style.setProperty(`--mp-${k}`, v); }
}
applyEditorTheme();
window.addEventListener("storage", (e) => { if (e.key === "editor-theme" || e.key === "dark") applyEditorTheme(); });

(function injectTelariCss() {
  const css = `
/* 楷体字面（typography.css 同源：只声明 CJK 码位，西文走真斜体） */
@font-face {
  font-family: 'markpilot-kai';
  src: local('KaiTi'), local('楷体'), local('STKaiti'), local('Kaiti SC'), local('KaiTi SC'), local('DFKai-SB'), local('BiauKai');
  unicode-range: U+2E80-2FDF, U+3005, U+3007, U+3021-3029, U+3038-303A, U+3041-30FF, U+3105-312F, U+31F0-31FF, U+3190-319F, U+3200-33FF, U+3400-4DBF, U+4E00-9FFF, U+A960-A97F, U+AC00-D7A3, U+F900-FAFF, U+FE10-FE19, U+FE30-FE4F, U+FF00-FFEF, U+20000-2FFFD, U+30000-3FFFD;
  font-style: italic;
  /* 【楷体 3%·2026-10-07】1.18em 那个数是补**光学重量**（楷体落墨只有宋体九成，不是字面偏小），
     用 size-adjust 而不是 font-size：①只缩这一款字面——unicode-range 只声明 CJK，西文斜体零影响；
     ②不改 computed font-size ⇒ 无单位 line-height:1.8 的 used 值不变、行盒高度零扰动
     （改 font-size 会让含中文斜体的行矮 ~0.9px，正好撞下面那条高度图纪律）。
     注意：「:1270 的 .cm-content em」是死规则（CM6 产 span 不产 em 元素，元素选择器打不中），
     真正生效的是 :1441 的 HighlightStyle——所以这一处 descriptor 才是唯一改点。 */
  size-adjust: 97%;
}
/* 【复判❷】深色 8px 白边根因：iframe body 默认 margin＋白底——清零铺满 */
html, body { margin: 0; padding: 0; height: 100%; background: var(--mp-bg); }
:root {
  ${editorFontVarsCss()}
}
.cm-editor { background: var(--mp-bg); color: var(--mp-fg); }
.cm-scroller { font-family: var(--mp-font-body); }
/* 中西文/中文数字自动间距（A2-P2：vditor text-autospace 同源；公式/代码退出） */
.cm-content { text-autospace: normal; }
.cm-content :is(.mp-cm6-math, .mp-cm6-math-block, code) { text-autospace: no-autospace; }
/* 【零宽空格必须真的零宽·2026-10-09】CM6 的 highlightSpecialChars（随 basicSetup 进来）会把
 *  "不可见控制字符"画成一个**可见占位字形**（span.cm-specialChar，默认红色圆点，实测占宽 5.5px）。
 *  对**零宽空格 U+200B** 来说这是错的观感：它在正文里就是"看不见、不占位"，
 *  用户看到的是一个凭空冒出来的红点（实测截图 shots/zwsp-before.png），
 *  而且光标跨过它时会白走 5.5px。这里只针对**这一个**控制字符把占位字形压成零宽
 *  （font-size:0：字形 0×0、行高不受影响——实测 25.2px 不变；另两个候选
 *  inline-block;width:0 会把行高顶到 33.7px、display:none 会把它从行盒里摘掉，都不用）。
 *  其它控制字符（软连字符、双向控制符等）**保留**默认红点提示——那些字符出现在正文里通常是事故，
 *  看得见比看不见好。
 *  【选择器的脆弱点，必须知道】这里靠 CM6 自己写上的 title 文本精确匹配；CM6 若改文案，
 *  规则就会失效 ⇒ 观感回到"有红点"。**拦住它的是验收清单 §5.12**（它直接量该 span 的实占宽，
 *  期望 ≤2px）——文案一改那条就会红，届时按新的 title 更新本选择器即可。 */
.cm-content .cm-specialChar[title="Control character zero width space"] { font-size: 0; }
.cm-content {
  font-family: var(--mp-type-body, var(--mp-font-body));
  /* 正文微加肥（telari：宋体单字重，0.007em 描边常态）；公式/标题/代码清零见下 */
  ${editorContentMetricsCss()}
  caret-color: var(--mp-primary);
}
.cm-content .mp-cm6-math, .cm-content .mp-cm6-math-block, .cm-content .cm-line.mp-hx, .cm-content code, .cm-content .mp-code {
  -webkit-text-stroke-width: 0;
}
/* 标题：衬线半加粗＋分级字号＋H1/H2 下边线（vditor --heading-border-color 观感）。
 * 【高度图纪律】行级类禁 margin/padding/min-height（不进 CM6 高度图→光标系统性
 * 漂移，实测首段偏 1 行、块公式后偏 2 行）；全部用 line-height 承担间距。 */
/* 标题阶（字号/行高/下边线来自 typography.js 唯一真源，与导出件同表） */
${editorHeadingsCss()}
/* H 级别徽标（A1-D2：vditor gutter 徽标观感；46px 左垫给悬挂位） */
.cm-line[class*="mp-h"] { position: relative; }
.cm-line.mp-h1::before { content: "H1"; }
.cm-line.mp-h2::before { content: "H2"; }
.cm-line.mp-h3::before { content: "H3"; }
.cm-line.mp-h4::before { content: "H4"; }
.cm-line.mp-h5::before { content: "H5"; }
.cm-line.mp-h6::before { content: "H6"; }
.cm-line[class*="mp-h"]::before {
  position: absolute; left: -30px; top: 50%; transform: translateY(-50%);
  font-family: var(--mp-font-latin); font-size: 12px; font-weight: 400;
  color: var(--mp-muted); opacity: 0.85; pointer-events: none;
}
/* 强调：strong 900+.015em 描边（fontsize.css）；em 楷体斜体（1.18em/字距/字号调整来自唯一真源） */
.cm-content strong { font-weight: 900; -webkit-text-stroke: .015em currentColor; font-family:var(--mp-type-bold, inherit); }
${editorKaiRuleCss()}
/* 公式：裸排（vditor 观感——无胶囊底/无面板），保留命中区与光标语义。
 * 【高度图纪律】widget 元素自身禁 vertical margin（同不进高度图）；间距用 padding。 */
/* 公式：裸排（vditor 观感）。【高度图纪律·A3 复盘】widget 根必须 display:block
 * 且吸收 KaTeX .katex-display 的 1em margin——内联根会让子 margin 漏出盒外
 * （DOM 与高度图差 ~15px→点击漂移一行）；间距一律走自身 padding。 */
.mp-cm6-math { background: transparent; padding: 0; border-radius: 0; font-size: 1em; }
/* 【窄列公式排版·纯 CSS 原生方案】
   现象：表格列由 table-layout:fixed 分配，窄列里一条 f_t(u,x,z) 装不下，
   右括号/等号被 td 的 overflow 裁掉；而 KaTeX 默认 nowrap 让整条公式成为不可分片。
   做法（不起 JS 解析器、不做逐格宽度补丁、不隐藏滚条）：
     1. 公式内部允许换行：放开 white-space，让浏览器按原生排版决定在哪断；
     2. .katex-base 从 inline-block 改回 inline，并解除 width:min-content 限制，
        否则整段仍被锁成一个盒子、min-content 会把它压成很窄的多行；
     3. 唯一断点由 CSS 提供：顶层标点 .mpunct 之后追加零宽空格（content 反斜杠 200b），
        即「逗号后可断」这一条数学上明确允许的规则；
     4. 逐个原子重新 nowrap：只有标点处能断，根式/分数/上下标/函数名内部仍不可断。
   四条合起来 = 按顶层逗号等数学安全位置换行且保住内部布局，全部由浏览器原生完成。
   祖先链上的 break-spaces / overflow-wrap:anywhere 会把原子也切开，所以这里显式复位。
   内边距由 --mp-cell-pad-x 按列宽收窄（见 applyCellPadX），减少需要换行的场合。
   极窄列（连一个原子都放不下）仍由 td 的横向滚动兜底，绝不裁字。
   注意：本注释在注入 CSS 的模板体内，不许出现反引号。 */
/* 【超宽兜底·必须保留】极宽原子（\left( \right) 包一大串、矩阵）在极窄列里仍可能超过格宽。
   这时必须允许横向滚动，否则 overflow:hidden 会把字直接裁掉（实测基线 800px@150% 有 3 格被裁）。
   .mp-row 上原本是 overflow:hidden，这里对"含公式的格"显式改回 auto。
   配合下面按列宽分档的内边距，常规格不会出现滚动条（内容放得下就没有可滚距离）。 */
.mp-row td.mp-cell-has-math, .mp-row td.mp-cell-editing:has(.mp-cm6-math) {
  padding-inline: var(--mp-cell-pad-x, 16px);
  overflow-x: auto; overflow-y: hidden;
}
.mp-row .mp-cm6-math,
.mp-row .katex,
.mp-row .katex-html,
.mp-row .katex-html > .katex-base {
  white-space: normal; word-break: normal; overflow-wrap: normal;
}
.mp-row .katex-html > .katex-base { display: inline; width: auto; min-width: 0; max-width: none; }
/* 零宽空格的 CSS 转义要写成双反斜杠：本行在 JS 模板字符串内，
   CSS 侧只写一个反斜杠会被 JS 当成八进制转义并直接报语法错误。 */
.mp-row .katex-html > .katex-base > .mpunct::after { content: "\\200b"; }
.mp-row .katex-html > .katex-base > span:not(.katex-strut) {
  white-space: nowrap; word-break: normal; overflow-wrap: normal;
}
.mp-inline-math-space { display: inline-block; width: 0; overflow: visible; visibility: hidden; pointer-events: none; user-select: none; }
/* ══ 代码块行号栏（3.0.9 · 对齐 Typora 实测规格）═══════════════════════════════════
 *  规格：行号在代码块**左侧独立栏**、右对齐、字号略小、低对比灰、与代码之间有**1px 细竖线**；
 *  每个块**从 1 重新计数**；**空行也占号**（号挂在行元素上，空行一样 +1）；带语言/不带语言都有号。
 *  【号从哪来·2026-10-09 修】号**直接画行属性 data-mp-n**（引擎按块内序号算好）。
 *  改前这里用的是 **CSS 计数器**（counter-increment + content: counter(...)）：计数器**全文档连续**、
 *  没有任何 counter-reset（上面那句"counter-reset 挂在块容器上"**从未落地** —— 代码块没有容器元素）
 *  ⇒ 屏幕上第二块接着第一块往下编（实测：三块 3/2/2 行画成 1,2,3 → 4,5 → 6,7），
 *  与"每个块从 1 开始"冲突，也与属性里本来就正确的号**不一致**。改用 attr() 后二者合一。
 *  纯渲染层：号来自 data-mp-n（行属性）＋CSS attr()，DOM 文本里没有它 ⇒ 复制/导出拿不到。
 *  栏宽按块内最大位数自适应（1/10/100 位）：用 ch 单位，:has() 逐级加宽。 */
/* 【行号栏落位·零布局改动】不额外加 padding（.cm-content 的 24px 左内边距本就是引用框的落位留白），
   把号**画进那 24px 留白里**：行盒从正文列开始，号用负偏移贴到它左边。
   好处：正文列、引用框、选中高亮、高度图**全部不动**（不留 19px 级的横向位移），
   也不会与其它 .cm-line 的 padding-left !important 规则打架（踩过：加了 padding 被后面的 !important 覆盖，
   实测计算值仍是 19.04px）。 */
.cm-content .cm-line.mp-code[data-mp-n] { position: relative; }
/* 1px 细竖分隔线：画在**行盒左缘**（＝正文列）。为什么不挂在 code 子元素上：CM6 的围栏代码行
   实际渲染成 SPAN.ͼx，**没有 code 元素**（实测 DOM 是 .cm-line.mp-code > span）⇒ 早先那条
   .mp-code > code { border-left } 从不命中（计算值 0px，竖线自然看不见）。
   行盒自带 border 会占 1px 布局，但那 1px 落在 24px 留白之内，**正文列不动**。 */
.cm-content .cm-line.mp-code[data-mp-n] { border-left: 1px solid var(--mp-border); }
.cm-content .cm-line.mp-code[data-mp-n]::before {
  content: attr(data-mp-n);
  position: absolute;
  top: 0; bottom: 0;
  left: -1px;                                     /* 贴到行的左缘（含那条 1px 线） */
  transform: translateX(-100%);                   /* 整块挪到行盒左边 = 落进 24px 留白 */
  width: calc(1.35em + var(--mp-codeln, 0ch));    /* 右对齐区：按位数留宽（em 计在 ::before 的字体上） */
  padding-right: .45em;
  box-sizing: border-box;
  text-align: right;
  color: var(--mp-muted);
  opacity: .6;                                    /* 低对比（Typora 观感）；暗/亮主题都用 muted */
  font-size: .82em;
  line-height: inherit;
  font-variant-numeric: tabular-nums;
  user-select: none;                              /* 拖选代码时不会把号选进去 */
  pointer-events: none;
}
/* Only gutter labels use this width. A virtualized code line entering or leaving
   the viewport must not invalidate inherited styles throughout nearby math tables. */
.cm-content:has(> .cm-line.mp-code[data-mp-n="10"]) .cm-line.mp-code[data-mp-n]::before { --mp-codeln: 1ch; }
.cm-content:has(> .cm-line.mp-code[data-mp-n="100"]) .cm-line.mp-code[data-mp-n]::before { --mp-codeln: 2ch; }
.cm-content:has(> .cm-line.mp-code[data-mp-n="1000"]) .cm-line.mp-code[data-mp-n]::before { --mp-codeln: 3ch; }
/* 【有序列表】序号观感与圆点同族：等宽数字（tabular-nums）＋一点右空隙，避免 10 项以上串位。 */
.mp-ordered { color: var(--mp-muted); font-variant-numeric: tabular-nums; padding-right: 2px; }
/* 选区里的公式（光标不在其中）＝保持渲染 ＋ 选中底色。原生 ::selection 盖不到 widget 内部字形，
   故自带类；色值＝主题 bg↔fg 混色（--mp-sel-tint 可被自有主题覆盖），不写任何硬编码色。 */
.mp-cm6-math.mp-math-selected, .mp-cm6-math-block.mp-math-selected {
  background: var(--mp-sel-tint, color-mix(in srgb, var(--mp-bg) 72%, var(--mp-fg)));
  border-radius: 3px;
}
.mp-cm6-math-block { display: block; background: transparent; margin: 0; padding: 0.15em 0; border-radius: 0; }
.mp-cm6-math-block .katex-display { margin: 0; }
.mp-math-fit {
  display:block; position:relative; min-width:0;
  --dot-size:calc(3px / var(--mp-zoom, 1));
}
.mp-math-scroll {
  display:block; position:relative; overflow:auto hidden; overscroll-behavior-x:contain;
  scrollbar-width:thin; scrollbar-color:transparent transparent;
}
.mp-math-scroll > .katex-display { width:max-content; margin:0 auto; }
.mp-math-fit:not(.is-wide) .katex:has(> .katex-html > .katex-tag),
.mp-math-fit:not(.is-wide) .katex-html:has(> .katex-tag) { position:static; }
.mp-math-fit:is(:hover,:focus-within,:active) .mp-math-scroll { scrollbar-color:var(--mp-muted) transparent; }
.mp-math-fit.is-wide { padding-bottom:calc(6 * var(--dot-size)); }
.mp-math-more {
  position:absolute; bottom:0; width:calc(10 * var(--dot-size)); height:calc(6 * var(--dot-size));
  border:none; padding:0; background:transparent; color:var(--mp-muted); cursor:pointer;
  border-radius:calc(2 * var(--dot-size)); user-select:none;
}
.mp-math-more.is-left { left:0; }
.mp-math-more.is-right { right:0; }
.mp-math-more::before {
  content:""; display:block; margin:auto; border-radius:50%; background:currentColor;
  width:var(--dot-size); height:var(--dot-size);
  box-shadow:calc(-2 * var(--dot-size)) 0 currentColor,calc(2 * var(--dot-size)) 0 currentColor;
}
.mp-math-more:is(:hover,:focus-visible) { color:var(--mp-primary); background:color-mix(in srgb,currentColor 10%,transparent); }
/* 块公式**源码展开**期间：与渲染态同轴居中（防"居中→左"横跳；纯视觉行类，不进高度图） */
.cm-line.mp-math-src { text-align: center; }
.mp-cm6-math-live { display: block; border: 1px dashed var(--mp-border); background: var(--mp-codeBg); margin: 0; padding: 0.4em 1em; }
.mp-cm6-math-live .katex-display { margin: 0; }
/* 行内/块编辑浮动预览（Typora 行为）：absolute 浮于真文本之上，不占排版流。
 * 【配色纪律·主题无关】底色＝当前主题 bg↔fg 的混色（color-mix），**不写任何硬编码色值**：
 *   · 用户自带 CSS 主题只要定义 --mp-bg/--mp-fg 即自动适配（浅色主题偏灰、深色主题偏亮）；
 *   · 边线/投影同样由主题色派生（border 向 fg 靠、投影用 fg 的透明色）——深浅主题方向自适应。
 * 【毛玻璃·2026-10-07】在「与页面有差色」之上再叠一层背景模糊：下方正文被磨成色块轮廓，
 *   能辨认"这里原本是公式还是文字"，但读不出字，避免浮层内容与下方文字混读。
 *   两个参数写死在此处（--mp-float-blur / --mp-float-alpha），要做成设置项只动这两行；
 *   兜底链：不支持 color-mix → 主题代码底色；不支持 backdrop-filter → 不透明派生色（仍与页面有差色）。 */
.mp-inline-float {
  --mp-float-tint: color-mix(in srgb, var(--mp-bg) 84%, var(--mp-fg));
  /* 表面参数已提到 :root（--mp-float-alpha / --mp-float-blur），此处只消费不声明：
     这样「更多 → 设置 → 界面透明度」才能逐项调整预渲染框，且与其它浮层互不捆绑。 */
  position: absolute;
  /* A hidden box still contributes to scrollWidth. Measure from the containing
     block's left edge until the source anchor has been placed. */
  left: 0;
  visibility: hidden;
  box-sizing: border-box;
  font-size: 93%;
  width: max-content;
  max-width: 100%;
  overflow-x: auto;
  overflow-y: hidden;
  background: var(--mp-codeBg);
  background: var(--mp-float-tint);
  border: 1px solid var(--mp-border);
  border-color: color-mix(in srgb, var(--mp-border) 82%, var(--mp-fg));
  border-radius: 4px;
  padding: 2px 3px;
  box-shadow: 0 1px 4px rgba(0,0,0,0.08);
  box-shadow: 0 1px 4px color-mix(in srgb, var(--mp-fg) 12%, transparent),
              0 0 0 1px color-mix(in srgb, var(--mp-fg) 5%, transparent);
  pointer-events: auto; /* 浮层可点：点字形 → 精确回源码（见 floatClickToSource）；不可点时点击会穿到被盖住的下一行 */
  cursor: text;
  white-space: nowrap;
}
.mp-inline-float::-webkit-scrollbar { height: 3px; }
.mp-inline-float::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
.mp-inline-float::-webkit-scrollbar-track {
  background: color-mix(in srgb, var(--mp-fg) 5%, transparent);
  border-radius: 2px;
}
.mp-inline-float::-webkit-scrollbar-thumb {
  background: var(--mp-border);
  background: color-mix(in srgb, var(--mp-fg) 28%, transparent);
  border-radius: 2px;
  min-width: 24px;
}
.mp-inline-float::-webkit-scrollbar-thumb:hover {
  background: color-mix(in srgb, var(--mp-fg) 42%, transparent);
}
@supports ((backdrop-filter: blur(2px)) or (-webkit-backdrop-filter: blur(2px))) {
  .mp-inline-float {
    background: color-mix(in srgb, var(--mp-float-tint) var(--mp-float-alpha), transparent);
    -webkit-backdrop-filter: blur(var(--mp-float-blur)) saturate(1.05);
    backdrop-filter: blur(var(--mp-float-blur)) saturate(1.05);
  }
}
.mp-inline-float-display { display: inline-block; padding: 2px 3px; }
.mp-inline-float .katex-display { margin: 0; text-align: left; }
.mp-inline-float .katex-display > .katex { text-align: left; }
.mp-cm6-math-live-chip { background: var(--mp-codeBg); border: 1px dashed var(--mp-border); border-radius: 4px; padding: 0 4px; margin-left: 6px; font-size: 0.95em; cursor: text; }
/* 代码：胶囊（inline，token=codeBg 对齐 vditor 实测）与块底（telari 色板）；引用块底纹＋左缘条 */
.cm-content code { background: var(--mp-codeBg); border-radius: 3px; padding: .2em .4em; font-size: .9em; font-family: var(--mp-font-mono); }
/* 【行内代码胶囊·outerDecorations 标记·2026-11-14】胶囊只挂在单一标记上（两个 CodeMark 之间的内容），
   语法高亮给 token 打的 span 不再带内边距/底色/圆角 ⇒ span 被切成多段时接缝不会叠加内边距。
   内边距按原胶囊折算：原值 0.15em/0.3em 作用在 0.9em 的 token 上，外层标记继承正文字号 ⇒ 乘 0.9。 */
.cm-content .mp-inline-code-capsule {
  background: var(--mp-codeBg); border-radius: 3px;
  padding: 0.135em 0.27em;
}
/* 【胶囊内选区可见·2026-11-14】basicSetup 带入的 drawSelection 用 transparent !important 藏掉
   .cm-line 内的原生 ::selection（官方 hideNativeSelection，主题类前缀后特异度约 (0,2,1)，
   压过本仓 .cm-content ::selection 的 (0,1,1)），选区改由 z-index -1 的 .cm-selectionLayer
   绘制；胶囊底色在内容层，把层内选区矩形盖住 ⇒ 拖选行内代码时看不见高亮（CE-2）。
   此处以 (0,3,1) 更高特异度在胶囊内恢复原生 ::selection——与官方对层盖不到处的 :focus
   carve-out 同款手法——色值与选区层同用 --mp-sel，不产生第二种蓝；纯 CSS，零重绘/布局开销。
   .cm-editor 前缀是必要的：缺它特异度回落到 (0,2,1)，与藏选区规则打平、胜负取决于挂载顺序。
   主控两端对照实测：修前 alpha 0 → 修后 0.26。 */
.cm-editor .cm-content .mp-inline-code-capsule::selection,
.cm-editor .cm-content .mp-inline-code-capsule ::selection {
  background-color: var(--mp-sel) !important;
}
.cm-content .cm-line.mp-code { font-family: var(--mp-font-mono); font-size: .93em; }
.cm-content .cm-line.mp-quote { background: var(--mp-quoteBg); border-left: 3px solid var(--mp-quoteBar); color: var(--mp-muted); font-size: 90%; padding-left: .8em; }
.cm-content .cm-line.mp-quote-d2 { padding-left: 1.8em; }
.cm-content .cm-line.mp-quote-d3 { padding-left: 2.8em; font-size: 85%; }
/* 分割线投影：--- 整行透明＋通宽下边线（光标入行显源码）；line-height 承担上下呼吸（高度图纪律） */
.cm-content .cm-line.mp-hr { color: transparent; -webkit-text-stroke-width: 0; border-bottom: 1px solid var(--mp-border); line-height: 34px; }
/* 围栏行（三反引号）阅读态隐藏。【终判 B3 根因】围栏 token 走 lezer
 * processingInstruction → HighlightStyle 内联 color 压过行类 transparent——
 * ！important＋text-fill 双保险压平一切内联着色。 */
.cm-content .cm-line.mp-fence, .cm-content .cm-line.mp-fence * {
  color: transparent !important;
  -webkit-text-fill-color: transparent !important;
  -webkit-text-stroke-width: 0 !important;
  font-size: 10px; line-height: 12px;
}
/* 代码块观感对齐（终判差异清单：字号 −9%、行距收敛） */
.cm-content .cm-line.mp-code { font-family: var(--mp-font-mono); font-size: 0.85em; --mp-code-token-size: 1em; line-height: 1.55; position: relative; }
/* 【代码块底色·选区层·2026-11-13】与 .mp-quote 同族缺陷：行元素上的不透明底色会盖住
   CM6 原生选区层（drawSelection 的 .cm-selectionLayer，负 z-index）⇒ 选中代码块时
   只有块外/边缘看得到高亮，块内中段仍是代码底色。底色改由 ::after 画并放到 -2
   （代码行的 ::before 已被行号占用，::after 空着），顺序变成
   代码底色 < 原生选区层 < 文字；未选中的代码仍是原底色，只读/光标/语义零改动。
   ⚠️ 本注释在 CSS 模板字符串体内，不许出现反引号。 */
.cm-content .cm-line.mp-code::after {
  content: ""; position: absolute; inset: 0; z-index: -2;
  background: var(--mp-codeBg); pointer-events: none;
}
/* 【引用区代码块·两类共存·2026-10-08】引用区的围栏行/代码行同时带 mp-code 与 mp-quote：
   · 竖条：必须压过 .mp-code[data-mp-n] 那条 **1px 行号分隔线**（同特异度 (0,4,0)、靠后胜）
     —— 不压的话代码行只剩 1px，引用竖条在这几行断开（checklist §7 实测 blw=1 vs 相邻引用行 3）。
   · 底色：仍是**代码底色**（不许把代码块身份丢掉）；引用底色只画在普通引用行上。
   · 字色：回到正文字色（.mp-quote 的 muted 会把代码压灰）。
   两类共存 = 同一行既有引用装饰（竖条/缩进）又有代码装饰（等宽/底色）。
   ⚠️ 本注释里**不许出现反引号**：它就在 CSS 模板体内，一个反引号会把模板提前结束
      （CSS 被切断、后面的规则变成游离 JS，而语法仍合法 ⇒ 引擎照样起得来、样式静默失效）。
      guard-css-template.cjs 就是查这个的；这条注释在 2026-10-08 因写了反引号真的踩过一次。 */
.cm-content .cm-line.mp-code.mp-quote,
.cm-content .cm-line.mp-code.mp-quote[data-mp-n] {
  border-left: 3px solid var(--mp-quoteBar);
  color: var(--mp-fg);
}
/* 表格投影（telari：表头底 capsule、边框 border、斑马行 evenRow、8/16 padding）；
 * 行级 widget：table-layout fixed＋colgroup 比例列宽（各行列宽一致＝视觉对齐） */
.mp-table-wrap { margin: 0; padding: 0; overflow-x: auto; }
table.mp-row { table-layout: fixed; width: 100%; border-collapse: collapse; }
.mp-frontmatter-preview { margin: .5em 0; padding: .35em .8em; border: 1px solid var(--mp-border); border-radius: 5px; background: var(--mp-codeBg); color: var(--mp-fg); font-size: .92em; }
.mp-metadata-row { display: grid; grid-template-columns: minmax(6ch, 30%) minmax(0, 1fr); gap: .8em; min-height: 1.35em; white-space: pre-wrap; overflow-wrap: anywhere; }
.mp-metadata-literal { display: block; color: var(--mp-fg); }
.mp-frontmatter-source { font-family: var(--mp-font-mono), monospace; }
.cm-editor .mp-doc-link { color: var(--mp-primary); text-decoration: underline; text-underline-offset: .13em; overflow-wrap: anywhere; }
/* 【列内边距自适应】左右内边距本是给正文留的气口，但在窄格里它正是把公式挤出格外的
   那 32px（实测 670px 窗口下 V(t,x) 所在列内容宽仅 31.95px，而公式需要 50.19px ⇒ 被裁）。
   这里只声明变量与默认值；**按列实际宽度收窄由 JS 负责**（applyCellPadX，在量宽后逐列写值）。
   为什么不用容器查询/vw：@container 不能查询被声明的容器自身（td 既是容器又是目标，
   实测完全不生效），而 vw 是视口宽度、与"这一列有多宽"无关（7 列时每列只有 60~180px，
   用 vw 永远算出 16px）。JS 按列宽设值同时避开了这两个陷阱，也不动 table-layout 的列宽分配
   ⇒ 全表列线不动；静态层与活动覆盖层读同一组变量 ⇒ 两层一致。 */
table.mp-row th, table.mp-row td {
  --mp-cell-pad-x: 16px;
  border: 1px solid var(--mp-border); padding: 8px var(--mp-cell-pad-x); text-align: left; overflow: hidden;
}
table.mp-row th { background: var(--mp-capsule); font-weight: 500; }
/* 格内编辑覆盖层（body 挂载，观察器免疫；固定定位**贴合**活动格；只放源码原文，不再做格内预览） */
/* 编辑面真图：不超宽、行内块、未加载时留最小占位（避免行高跳动） */
.mp-img { display: inline-block; max-width: 100%; vertical-align: middle; }
/* 【对齐·对标 2.x】<img … data-typora-align> ⇒ 居中/右对齐。
   注意：**不能**给 wrapper 设 display:block + auto margin —— span 在行内上下文里会撑成整行宽
   （实测 wrapper 822px 全宽、图还在左边）。正解：wrapper 保持行内，让**父行**对齐（:has 选择器）。 */
.mp-img.is-center, .mp-img.is-right { display: inline-block; }
.cm-line:has(> .mp-img.is-center) { text-align: center; }
.cm-line:has(> .mp-img.is-right) { text-align: right; }
/* 【task-12】失败/加载中的可见占位：最小高度 + 破损标记 + 原因 + 完整 URL（可选中复制）。
   不透明实底，暗亮两主题都用既有 token。⚠️ 本注释在 CSS 模板体内，不许出现反引号。 */
.mp-img.is-loading { min-height: 22px; }
.mp-img.is-failed { min-height: 22px; }
.mp-img.is-failed > img { display: none; }
.mp-img.is-failed.is-stale > img:not(.mp-img-pending) { display: inline; }
.mp-img .mp-img-pending { position: absolute; left: -10000px; opacity: 0; pointer-events: none; }
.mp-img-retained { display: block; width: 100%; box-sizing: border-box; line-height: 1.8; }
.mp-img-retained.is-center { display: block; text-align: center; }
.mp-img-retained.is-right { display: block; text-align: right; }
.mp-image-payload { color: var(--mp-muted); border: 1px solid var(--mp-border); border-radius: 3px; padding: 0 4px; cursor: pointer; }
.mp-image-payload-protected { cursor: default; white-space: nowrap; font: inherit; }
.mp-image-removal-dialog { width: min(508px, calc(100vw - 40px)); max-height: calc(100vh - 40px); box-sizing: border-box; overflow: auto; padding: 24px; border: 1px solid var(--mp-border, #888); border-radius: 10px; background: var(--mp-bg, #fff); color: var(--mp-fg, #222); font: 15px/1.6 system-ui, sans-serif; }
.mp-image-removal-dialog::backdrop { background: #0008; }
.mp-image-removal-dialog h3 { margin: 0 0 12px; font-size: 19px; }
.mp-image-removal-dialog p { margin: 10px 0; }
.mp-image-removal-actions { display: flex; flex-wrap: wrap; gap: 10px; justify-content: flex-end; margin-top: 20px; }
.mp-image-removal-actions button { font: inherit; padding: 6px 12px; cursor: pointer; border: 1px solid var(--mp-border, #888); border-radius: 5px; color: inherit; background: transparent; }
.mp-image-removal-actions button:first-child { background: var(--mp-accent, #286bb2); color: white; }
.mp-image-removal-actions button:disabled { opacity: .5; cursor: default; }
.mp-image-removal-actions button:focus-visible { outline: 2px solid var(--mp-accent, #286bb2); outline-offset: 3px; }
.mp-image-removal-status { min-height: 1.6em; }
.mp-img .mp-img-fallback {
  display: inline-flex; flex-wrap: wrap; align-items: baseline; gap: 6px; max-width: 100%;
  padding: 6px 10px; border: 1px dashed var(--mp-border); border-radius: 6px;
  background: var(--mp-codeBg); color: var(--mp-muted); font-size: 12px; line-height: 1.5;
  user-select: text; cursor: text;
}
.mp-img .mp-img-broken { filter: grayscale(1); opacity: .75; }
.mp-img .mp-img-why { white-space: nowrap; }
.mp-img .mp-img-url {
  font-family: var(--mp-font-mono); font-size: 11px; color: var(--mp-fg);
  word-break: break-all; flex: 1 1 100%; user-select: text;
}

.mp-img img { max-width: 100%; border-radius: 4px; background: var(--mp-capsule); min-height: 18px; }
/* 【1.13】属主用 {width=… height=…} 指定了尺寸时，height 属性必须生效 ——
   改前这里恒写 height: auto，把指定的 height 覆盖掉（实测：指定 48 却渲染成 128）。
   只在**没有** height 属性时才 auto（保持普通图的等比缩放）。 */
.mp-img img:not([height]) { height: auto; }
.mp-img > img.mp-img-awaiting-size:not([height]) { height: 18px; }
.mp-img > img.mp-img-awaiting-size:not([width]) { width: 18px; }
/* 【3.8 / 1.16】格内投影出来的行内代码与图片（cellHTML 产出，见该函数注释） */
.mp-cell-code { font-family: var(--mp-font-mono); background: var(--mp-capsule); border-radius: 3px; padding: 0 3px; }
.mp-cell-img { max-width: 100%; max-height: 160px; vertical-align: middle; border-radius: 3px; }
/* 内边距走同一组变量：positionCellOverlay 会按真实 sizer 的 padding 覆盖它，这里只做首帧兜底，
   保证"静态层怎么排、活动层就怎么排"。 */
.mp-cell-overlay { position: fixed; display: none; background: transparent; border: 0; padding: 8px var(--mp-cell-pad-x, 16px); z-index: 30; box-sizing: border-box; outline: none; min-width: 40px; overflow: visible; }
.mp-cell-overlay-text { outline: none; white-space: pre-wrap; word-break: break-all; min-height: 1.3em; }
.mp-cell-layout { display: grid; min-width: 0; visibility: hidden; pointer-events: none; user-select: none; }
.mp-cell-layout > div { grid-area: 1 / 1; min-width: 0; align-self: center; }
.mp-cell-source-size { white-space: pre-wrap; word-break: break-all; min-height: 1.3em; }
.mp-cell-editing { outline: 1px solid color-mix(in srgb, var(--mp-primary) 45%, transparent); outline-offset: -1px; }
/* 【活动格混排投影】未打开的公式在编辑面里是一个排版原子（见 cell-math-projection.js）：
   · inline-block + contenteditable=false：占一个内联盒、光标只能停在它两侧，不会被拆开编辑；
   · vertical-align:baseline 让它的基线与会话正文一致，行高由本格自己的行高决定；
   · user-select:none 只影响**拖选落点**，不改复制口径（复制仍由 cellOverlayCopyAtoms 给源码）；
   · .mp-cell-atom-display 是整格 $$…$$：独占一行、可横向滚动。
   ⚠️ 本注释在注入 CSS 的模板体内，不许出现反引号。 */
.mp-cell-atom {
  display: inline-block; vertical-align: baseline;
  /* 【不用 max-width:100% 压窄盒子】曾经写 max-width:100%，结果是 atom 盒被压到格宽
     （实测 Λ_t(x)=∇²ₓV 的盒只有 86.7px），而内容实际需要约 140px ⇒ 内容溢出盒子，
     又被外层 .mp-cell-overlay-text 的 overflow:clip 裁掉（实测少 59.91px，末项 V 看不见）。
     盒子必须按内容撑开；真的超宽时由 .mp-cell-atom-wide 提供横向滚动可达，
     普通公式本就不超宽，撑开不会影响排版。 */
  /* 【排版必须与静态格一致】公式内部布局（根式、分数、上下标、成对伸缩括号）全部交给
     KaTeX 自己的 nowrap 结构：一旦放开换行，.katex-base 的 min-content 会把整条公式
     塌成每行一两个原子（实测 formulaWidth 47.88 -> 13.19px），根式/分数被拆散。
     所以这里**保持 nowrap**，不碰公式内部任何断行行为。 */
  white-space: nowrap; overflow-wrap: normal; word-break: normal;
  /* 【默认不成为滚动容器】曾经在这里写 overflow-x: auto，结果是：只要 atom 成为滚动容器，
     浏览器就按**整像素**算 clientWidth，而盒宽是小数 ⇒ 24.02px 的盒得 clientWidth 16，
     凭空"溢出" 2px ⇒ 立刻出现一条 7.8px 高的横向滚动条，右侧全白。
     实测就是用户报的"小公式正下方只有双箭头的白滚条"（$P_t$：盒 24x37.8，内容高 30，滚条 7.8）。
     所以普通情形下保持 visible：不滚动、不占高度、不裁字（内容本来就在盒内）。
     ⚠️ 极宽不可断公式的横向可达性由下面的 .mp-cell-atom-wide 单独接管，见该规则。 */
  overflow: visible;
  user-select: none; cursor: text;
}
/* 【极宽不可断公式的可达性】只有显式标记 .mp-cell-atom-wide 的原子才成为滚动容器。
   这类原子是"内容真的比格宽还宽、且不可断"（长矩阵、嵌套分式等），保留横向滚动是必要的；
   普通公式**不会**带这个类，因此不会出现"内容明明放得下却有条白滚条"。
   触发点见 syncCellAtomOverflow：只量当前活动格，一次批量读写，由已有的
   positionCellOverlay 几何时机驱动（宽度没变就不改），不做全表扫描。 */
.mp-cell-atom.mp-cell-atom-wide {
  max-inline-size: 100%;
  overflow-x: auto; overflow-y: hidden;
  scrollbar-width: thin;
}
.mp-cell-atom.mp-cell-atom-wide::-webkit-scrollbar { height: 6px; }
.mp-cell-atom.mp-cell-atom-wide::-webkit-scrollbar-thumb { background: var(--mp-border); border-radius: 3px; }
/* 【字号必须与静态格一致】KaTeX 根是 font: 1.21em（见 katex.min.css 的 .katex）。
   静态格走 cellHTML ⇒ .mp-cm6-math 只把 font-size 归一到自己（1em），KaTeX 的 1.21em
   相对它放大，屏幕上得到正文级别的公式尺寸。活动格的 atom 早先额外写了
   .mp-cell-atom .katex { font-size: 1em }，把那一层 1.21em 也压成 1em ⇒ 同一格
   进编辑态后公式**明显缩小**（实测 katex/cell 比值 1.21 -> 1.0，约小 17%），
   且与静态格基线不一致。
   这里不再改 .katex 字号，只把 atom 自身归一到 1em，让 KaTeX 自己那层 1.21em 生效，
   与静态格逐像素对齐；不全局缩字、不动表格列宽、不按字符测量。
   ⚠️ 本注释在注入 CSS 的模板体内，不许出现反引号。 */
.mp-cell-atom { font-size: 1em; }
.mp-cell-atom .katex-display { margin: 0; text-align: left; }
.mp-cell-atom.mp-cell-atom-display { display: block; white-space: nowrap; }
/* 活动格公式预览卡片：贴本格的一张浮卡，绝对定位在覆盖层盒子里 ⇒ 不占排版流、表格零跳动。
   表面**与正文公式浮框同一套变量**（--mp-float-tint / --mp-float-alpha / --mp-float-blur）：
   设置里调"公式预渲染框"的透明度/模糊，表格卡片跟着一起变，不出现"唯独表格不随"。
   字形可点击回到源码；普通卡片的留白穿透，溢出时用自身滚动条。
   宽度/高度由 JS 按可用列宽写，这里只给排版、边框盒与溢出行为。
   ⚠️ 本注释在注入 CSS 的模板体内，不许出现反引号。 */
.mp-cell-math-preview {
  --mp-float-tint: color-mix(in srgb, var(--mp-bg) 84%, var(--mp-fg));
  position: absolute; z-index: 2; visibility: hidden; pointer-events: none;
  box-sizing: border-box; display: block;
  padding: 2px 4px; border-radius: 4px;
  font-size: 93%; line-height: 1.2; text-align: left;
  border: 1px solid var(--mp-border);
  border-color: color-mix(in srgb, var(--mp-border) 82%, var(--mp-fg));
  background: var(--mp-codeBg);
  background: var(--mp-float-tint);
  box-shadow: 0 1px 4px color-mix(in srgb, var(--mp-fg) 12%, transparent),
              0 0 0 1px color-mix(in srgb, var(--mp-fg) 5%, transparent);
  white-space: nowrap; /* 长公式向右滚（overflow-x），不做不可读的折行 */
}
/* 与 .mp-inline-float 完全同一条毛玻璃配方（同两个 token、同一 fallback 顺序）。 */
@supports ((backdrop-filter: blur(2px)) or (-webkit-backdrop-filter: blur(2px))) {
  .mp-cell-math-preview {
    background: color-mix(in srgb, var(--mp-float-tint) var(--mp-float-alpha), transparent);
    -webkit-backdrop-filter: blur(var(--mp-float-blur)) saturate(1.05);
    backdrop-filter: blur(var(--mp-float-blur)) saturate(1.05);
  }
}
/* 字形命中与滚动条分开，短公式周围的空白保留原编辑面命中。 */
.mp-cell-math-preview.is-interactive { pointer-events: auto; }
.mp-cell-math-preview .katex { font-size: 1em; pointer-events: auto; cursor: text; }
.mp-cell-math-preview .katex-display { margin: 0; text-align: left; }
.mp-cell-math-preview .katex-display > .katex { text-align: left; }
.mp-cell-math-preview::-webkit-scrollbar { height: 3px; width: 3px; }
.mp-cell-math-preview::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
.mp-cell-math-preview::-webkit-scrollbar-track {
  background: color-mix(in srgb, var(--mp-fg) 5%, transparent);
  border-radius: 2px;
}
.mp-cell-math-preview::-webkit-scrollbar-thumb {
  background: var(--mp-border);
  background: color-mix(in srgb, var(--mp-fg) 28%, transparent);
  border-radius: 2px; min-width: 24px;
}
.mp-cell-math-preview::-webkit-scrollbar-thumb:hover {
  background: color-mix(in srgb, var(--mp-fg) 42%, transparent);
}
/* 【β2 表格工具栏】浮在表格上方空行里，不占排版流（出现/消失时正文与表格一个像素都不动）。
   z-index 48 = 盖住格编辑覆盖层(30)、被右键菜单(60)/补全(50)盖住；表面语言与工具岛同源（不写死色值）。
   【⑥ 实底不透明·2026-10-08】用户实测：条是半透明浮层，表格内容从底下透出来 ⇒ 观感"条压住了表头"。
   原写法是 color-mix(--mp-bg 掺 --mp-surface-alpha 76%, transparent) 再加 backdrop-filter: blur()：
   那是**顶部工具岛**的可调透明度（用户可在设置里调到 20%）；表格条贴着表格边缘，半透必然读成"盖住内容"。
   故本条的底色**恒为实底**（同源 token --mp-bg，只是不掺 alpha）、**去掉一切 backdrop-filter**。
   ⚠️ 本注释不许出现反引号：它就在注入 CSS 的模板体内，一个反引号会把模板提前结束、样式静默失效
      （2026-10-08 我在这一条注释上连踩两次，都是 guard-css-template.cjs 立刻抓出来的）。 */
/* 【表格浮动条·2026-10-09 用户要求】三条一起改：
   ① 更小：高度 34px→22px、字号 13→11px、内距收紧（不再压住表头文字）；
   ② 底色走 --mp-table-bar-alpha（透明度进设置，默认 88%）；
   ③ 定位优先落在**表头上方**（见 tableBarPlace 的分支）。
   ⚠ 本注释在注入 CSS 的模板体内，不许出现反引号。 */
.mp-table-bar { position: absolute; z-index: 48; display: flex; align-items: center; justify-content: space-between;
  gap: 4px; box-sizing: border-box; height: 22px; padding: 0 5px; border-radius: 6px;
  background: color-mix(in srgb, var(--mp-bg) var(--mp-table-bar-alpha, 88%), transparent);
  backdrop-filter: blur(4px);
  border: 1px solid var(--mp-border); color: var(--mp-fg); }
.mp-table-bar-l, .mp-table-bar-r { display: flex; align-items: center; gap: 4px; }
.mp-table-bar .mp-table-bar-item { background: transparent; border: 0; color: inherit; cursor: pointer;
  font: inherit; font-size: 11px; line-height: 1; padding: 2px 4px; border-radius: 4px; }
.mp-table-bar .mp-table-bar-item svg { width: 12px; height: 12px; }
/* 三档列对齐的图标单独放大到 16px（只作用于带 .mp-table-align 的三个按钮） */
.mp-table-bar .mp-table-bar-item.mp-table-align svg { width: 16px; height: 16px; }
.mp-table-bar .mp-table-bar-item:hover { background: color-mix(in srgb, var(--mp-primary) 18%, transparent); }
.mp-table-bar .mp-table-bar-item.is-active { background: color-mix(in srgb, var(--mp-primary) 30%, transparent); }
/* 【β1 选择层级】行/列/整表高亮：原生选区在表格源码行上不可见（整行被 block widget 替换）⇒ 自己画。
   色值全部由主题变量派生（--mp-primary），不写死色值。 */
table.mp-row tr.mp-sel-row > th, table.mp-row tr.mp-sel-row > td { background: color-mix(in srgb, var(--mp-primary) 16%, transparent) !important; }
table.mp-row td.mp-sel-col, table.mp-row th.mp-sel-col { background: color-mix(in srgb, var(--mp-primary) 13%, transparent) !important; }
table.mp-row .mp-cell-drag-selected, table.mp-row tr.mp-src-sel > th, table.mp-row tr.mp-src-sel > td { background: color-mix(in srgb, var(--mp-sel) 38%, transparent) !important; }
.mp-table-wrap.mp-sel-table { outline: 2px solid color-mix(in srgb, var(--mp-primary) 55%, transparent); outline-offset: -2px; border-radius: 3px; }
/* 补全菜单（数学命令 / 块片段）：色值全部由主题变量派生，深浅与用户自带主题自适应 */
.mp-complete { position: fixed; z-index: 50; min-width: 200px; max-height: 264px; overflow-y: auto;
  background: var(--mp-bg); border: 1px solid var(--mp-border); border-radius: 6px; padding: 4px;
  box-shadow: 0 6px 20px color-mix(in srgb, var(--mp-fg) 22%, transparent); }
.mp-complete-item { display: flex; gap: 10px; align-items: baseline; padding: 3px 8px; border-radius: 4px; cursor: pointer; white-space: nowrap; }
.mp-complete-item .k { font-family: var(--mp-font-mono); color: var(--mp-primary); min-width: 96px; }
.mp-complete-item .d { color: var(--mp-muted); font-size: 12px; }
.mp-complete-item.is-active { background: color-mix(in srgb, var(--mp-primary) 16%, transparent); }
/* 工具栏（顶部固定条；CM6 未实现的按钮置灰，悬停标注原因）。
 * 换行而非横向滚动：面板可能只有 600px 宽，35 个按钮必须全在视野里（用户要求"全摆上"）；
 * 高度由 ResizeObserver 写进 --mp-toolbar-h，正文 padding-top 随之联动（不遮正文）。 */
/* 工具栏岛（同 v2.3.3 观感）：**样式只在这一处定义**（extras 里不许再写一份，否则两条规则打架、
   实测出现"看着是通栏方角"的假绿）。岛＝内容宽 + 水平居中 + 两端半圆 + 半透明毛玻璃 + 投影。
   【表面 token 层·架构级】不透明度与模糊**不是写死在规则里的字面量**，而是两个 token：
     --mp-surface-alpha / --mp-surface-blur
   消费者：工具栏（本规则）+ 更多→界面透明度（设置面板写这两个 token）+ 将来的其它浮层。
   色相仍由 --mp-bg 派生（不写死颜色）。与浮动预览的 --mp-float-alpha/-blur 是同一设计范式。 */
:root {
  --mp-surface-alpha: 0.76; --mp-surface-blur: 10px; --mp-toolbar-fold: 35px;   /* 折叠圆岛直径：44 的 80%（用户要求缩小） */
  /* 公式预渲染框的表面 token（原先写死在 .mp-inline-float 规则里 ⇒ 设置面板改不动它）。
     提到 :root 后与工具岛同一范式：一个消费者一组 token，设置面板逐项写、互不捆绑。 */
  --mp-float-alpha: 65%; --mp-float-blur: 7px;
}
.mp-toolbar { position: fixed; top: 6px; left: 12px; right: 12px; z-index: 45;
  display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 1px;
  /* 【真·岛·2026-10-07 实锤】只写 left/right:12 + width:auto 是**通栏**（左右各留 12px 的长条），不是岛。
     收敛样式时把 fit-content ＋ margin:auto 删掉，外观就悄悄退化成通栏——而"左右缝 12/12 ＋ 圆角 999px"
     这两种形态**都成立**，所以那把验收尺子报了假绿。岛＝内容宽（fit-content）＋左右 auto 外边距等分剩余空间。 */
  width: fit-content; max-width: calc(100% - 24px); margin-inline: auto; overflow: hidden;
  box-sizing: border-box; padding: 3px 12px; border-radius: 999px;
  background: color-mix(in srgb, var(--mp-bg) calc(var(--mp-surface-alpha) * 100%), transparent);
  -webkit-backdrop-filter: blur(var(--mp-surface-blur)) saturate(1.25); backdrop-filter: blur(var(--mp-surface-blur)) saturate(1.25);
  border: 1px solid var(--mp-border);
  box-shadow: 0 6px 20px color-mix(in srgb, var(--mp-fg) 22%, transparent);
  /* 收起/展开动画：只动外壳属性（width/height/padding/圆角）＋子项淡出，**由用户点击触发**（一次 220ms），
     不在键入路径上 ⇒ 不违反"无新增每键 O(整篇)"。interpolate-size 让 fit-content/auto ↔ 44px 也能插值
     （Chromium 129+，本机 Electron 33＝Chromium 130）；不支持的宿主退化为瞬跳，功能不受影响。 */
  interpolate-size: allow-keywords;
  /* 【折叠位·2026-11-15】折叠态由 CSS 锚到编辑区右上（见 .mp-toolbar.is-folded），这里不再叠
     transform。旧做法在每次 resize 时用 JS 标定 --mp-fold-shift（临时写 0px/100px 各读一次 rect），
     拖动分隔条时每帧都跑 ⇒ 采样帧里能读到 transform 停在 100px、折叠柄 x 单向拖动反向 160 次。
     transform 留在 transition 里没有意义了（没有消费方），一并删掉，免得将来又有人往这写位移。 */
  /* 展开态换行档（toolbar.js syncFit 写）：row＝能单行（钉住不折），stack＝多行（岛宽钉满，
     行宽不再随换行次数变化 ⇒ 按钮不会左右跳）。迟滞见 FIT_JOIN_SLACK。 */
  transition: width .22s cubic-bezier(.22,.61,.36,1), height .22s cubic-bezier(.22,.61,.36,1),
              padding .22s cubic-bezier(.22,.61,.36,1), border-radius .22s cubic-bezier(.22,.61,.36,1); }
.mp-toolbar[data-mp-fit="row"] { flex-wrap: nowrap; }
.mp-toolbar[data-mp-fit="stack"] { width: 100%; max-width: calc(100% - 24px); }
/* 折叠柄：**不参与换行流**，钉在岛的右上角（内边距与岛自身一致：3px），
   于是多行岛上它不会跟着最后一行左移右移；折叠态里回到静态居中。 */
.mp-toolbar { padding-right: 33px; }
:root[data-editor-theme^="textus-paper-"] .cm-content {
  font-family: var(--mp-type-body, Charter, Cambria, "Noto Serif CJK SC", SimSun, serif);
}
:root:is([data-editor-theme^="textus-slate-"], [data-editor-theme^="textus-forest-"]) .cm-content {
  font-family: var(--mp-type-body, system-ui, "Microsoft YaHei", sans-serif);
}
:root[data-editor-theme="textus-prism-light"] :is(.mp-toolbar, .mp-outline-dock, .mp-outline) {
  background-image: linear-gradient(170deg, #6ec5e6, #a9c4e4 50%, #f6cde1);
}
:root[data-editor-theme="textus-prism-dark"] :is(.mp-toolbar, .mp-outline-dock, .mp-outline) {
  background-image: linear-gradient(170deg, #0f3346, #1f2a48 50%, #3b2440);
}
.mp-tb-item.mp-tb-fold { position: absolute; top: 3px; right: 3px; }
.mp-toolbar.is-folded { padding-right: 0; }
.mp-toolbar.is-folded .mp-tb-item.mp-tb-fold { position: static; }
/* 滚动条（前沿编辑器口径：细、圆角、低对比、悬停提亮、无轨道底色、稳定槽位不跳版）
   为什么不是一条补丁：滚动条是**表面系统**的一部分——所有可滚面板（正文、弹层、大纲、对话框）
   共用同一套 token 化外观；色相由 --mp-fg 派生（不写死颜色），因此任何主题都自动跟随。
   用 scrollbar-gutter:stable 保证滚动条出现/消失时正文不横跳（与工具栏岛同一"不改排版流"纪律）。 */
/* 大纲停靠模式（「设置」里可选左/右）：编辑容器变 flex，编辑器让位出一列；两种外壳共用同一份
   大纲数据与同一套跳转偏移。**版心公式必须同时切换**——停靠后编辑器不再是整视口宽，继续按 100vw
   算会把正文推偏（这是"动版面"最容易踩的一处）。 */
.mp-dock-host { display: flex; align-items: stretch; }
.mp-dock-host > .cm-editor { flex: 1 1 auto; min-width: 0; }
[data-mp-dock="left"] .cm-content, [data-mp-dock="right"] .cm-content {
  padding-left: max(46px, calc((100% - 1280px) / 2)) !important;
  padding-right: max(28px, calc((100% - 1280px) / 2)) !important; }
.mp-outline-dock { flex: 0 0 var(--mp-dock-width, 232px); overflow: auto; box-sizing: border-box;
  /* 与工具岛/浮层同一套表面语言：圆角 ＋ 细边框 ＋ 半透明毛玻璃 ＋ 主题派生投影。
     参数与浮层**共用**同一组 token（--mp-outline-alpha / --mp-outline-blur），在
     「设置 → 界面透明度 → 大纲面板」一项里同时管两种外壳。 */
  margin: calc(var(--mp-toolbar-h, 32px) + 8px) 8px 8px 8px; padding: 8px 6px 20px;
  background: color-mix(in srgb, var(--mp-bg) var(--mp-outline-alpha, 78%), transparent);
  -webkit-backdrop-filter: blur(var(--mp-outline-blur, 10px)) saturate(1.15); backdrop-filter: blur(var(--mp-outline-blur, 10px)) saturate(1.15);
  border: 1px solid var(--mp-border); border-radius: 10px;
  box-shadow: 0 8px 28px color-mix(in srgb, var(--mp-fg) 22%, transparent);
  color: var(--mp-fg); font: 13px/1.6 var(--mp-font-body); }

/* ── 阅读模式（骨架）────────────────────────────────────────────────────────
 * 只改呈现：藏工具栏岛与 H 徽标、隐光标、行距加宽、版心收窄到 780px；出口＝右上角胶囊 ＋ Esc
 * （工具栏在阅读态是隐藏的，所以必须留一条看得见的出口）。配色另由 reading-palette 用行内 token 覆盖。
 * KP（Knuth-Plass）留作第二步：骨架不引入任何断行算法，故不与"无新增每键 O(整篇)"冲突。 */
[data-mp-reading="1"] .mp-toolbar, [data-mp-reading="1"] .mp-table-bar, [data-mp-reading="1"] .mp-pop:not(.mp-pop-keep) { display: none !important; }
/* 【例外·2026-10-08】「更多」菜单在阅读态里必须能开：三档阅读配色就住在它里面
   （用户要求把「阅读调色盘」收进菜单）。改前 .mp-pop 被一并隐藏 ⇒ 进阅读模式后点开菜单
   是**空的一下**（pop 的 rect 全 0），既看不到当前档也切不了档。
   只放行"更多"这一只（.mp-pop-keep），其余浮层在阅读态照旧隐藏。 */
[data-mp-reading="1"] .cm-editor:not(.mp-split-source) .cm-content { max-width: 780px !important; margin: 0 auto !important;
  /* 【页首物理边界·2026-11-26】scrollTop 已 = 0 时，上方留白是唯一还能调的排版量：
     编辑态 padding-top = var(--mp-toolbar-h)+2，阅读态固定 56px，窄窗两者差 ~28px；
     此时再往上滚不可能（scrollTop 不能为负）。于是用**阅读视图专有**变量补足那段留白：
     只影响阅读态、只影响顶部内边距，退出即清零；默认 0 时逐像素等同改前。 */
  padding: calc(56px + var(--mp-reading-top-pad, 0px)) 28px 40vh !important; font-size: 16px !important; line-height: 1.95 !important;
  /* 阅读态才要的两条：strict 收紧行首行尾禁则；justify 让中文两端对齐（编辑态不给，避免光标/选区手感变化） */
  line-break: strict !important; text-align: justify !important; }
/* 页末边界：不在此处写 padding-bottom 规则。尾部留白由 tailSpacePlugin
   用行内 style 动态决定（常规 48px / 图片会话时视口高），任何带 !important
   的规则都会压掉它，并且会连分栏的 contentDOM 一起命中。需要补偿时由
   restoreReadingAnchor 只对主编辑器 contentDOM 临时写行内值并即时还原。 */
[data-mp-reading="1"] .cm-editor:not(.mp-split-source) .cm-line[class*="mp-h"]::before { display: none; }
[data-mp-reading="1"] .cm-editor:not(.mp-split-source) .cm-content * { -webkit-text-stroke-width: 0 !important; }
[data-mp-reading="1"] .cm-editor:not(.mp-split-source) .cm-cursor, [data-mp-reading="1"] .cm-editor:not(.mp-split-source) .cm-dropCursor { display: none; }
.mp-reading-exit { position: fixed; right: 12px; top: 12px; z-index: 60; display: none; align-items: center;
  padding: 6px 12px; border-radius: 999px; cursor: pointer; font: 12px var(--mp-font-body); color: var(--mp-fg);
  background: color-mix(in srgb, var(--mp-bg) calc(var(--mp-surface-alpha) * 100%), transparent);
  -webkit-backdrop-filter: blur(var(--mp-surface-blur)) saturate(1.25); backdrop-filter: blur(var(--mp-surface-blur)) saturate(1.25);
  border: 1px solid var(--mp-border); box-shadow: 0 6px 20px color-mix(in srgb, var(--mp-fg) 22%, transparent); }
[data-mp-reading="1"] .mp-reading-exit { display: inline-flex; }
/* 【排版美化·2026-10-09】阅读模式右上角那一簇：**排版方式开关** + 退出胶囊。
 *  "不挡阅读位置"的做法：整簇 fixed 在**视口右上角**（正文列是居中的，右上角在列外）；
 *  容器 pointer-events:none、只有按钮自己 auto（簇里多余的区域不挡点击）；纵向排列、不压正文行。 */
.mp-read-cluster { position: fixed; right: 12px; top: 12px; z-index: 61; display: none; flex-direction: column;
  align-items: flex-end; gap: 8px; pointer-events: none; }
[data-mp-reading="1"] .mp-read-cluster { display: flex; }
.mp-read-cluster > * { pointer-events: auto; }
.mp-typography-btn { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 999px;
  cursor: pointer; font: 12px var(--mp-font-body); color: var(--mp-fg);
  background: color-mix(in srgb, var(--mp-bg) calc(var(--mp-surface-alpha) * 100%), transparent);
  -webkit-backdrop-filter: blur(var(--mp-surface-blur)) saturate(1.25); backdrop-filter: blur(var(--mp-surface-blur)) saturate(1.25);
  border: 1px solid var(--mp-border); box-shadow: 0 6px 20px color-mix(in srgb, var(--mp-fg) 22%, transparent); }
.mp-typography-btn:hover { border-color: var(--mp-primary); }
.mp-typography-btn .k { opacity: .72; margin-left: 2px; }
/* 阅读模式下 .mp-reading-exit 由簇接管定位（不再各自 fixed） */
[data-mp-reading="1"] .mp-read-cluster .mp-reading-exit { position: static; }
/* Knuth–Plass 断行产物：**行内**内容 + br 断行（行盒模型与普通段落一致；块级子元素那条路实测
   会多撑一层 leading、把行高设成 0 又会压塌，见 KpWidget.toDOM 的注释）。
   【写作纪律】本段是**模板字符串**，注释里不许出现反引号（会提前结束字符串）——已踩三次，务必记住。 */
.mp-kp-para { display: inline; white-space: pre-wrap; }
.cm-scroller { scrollbar-gutter: stable; }
.cm-scroller::-webkit-scrollbar, .mp-pop::-webkit-scrollbar, .mp-outline::-webkit-scrollbar, .mp-outline-dock::-webkit-scrollbar, .mp-dlg::-webkit-scrollbar { width: 10px; height: 10px; background: transparent; }
.cm-scroller::-webkit-scrollbar-track, .mp-pop::-webkit-scrollbar-track, .mp-outline::-webkit-scrollbar-track, .mp-outline-dock::-webkit-scrollbar-track, .mp-dlg::-webkit-scrollbar-track { background: transparent; }
.cm-scroller::-webkit-scrollbar-thumb, .mp-pop::-webkit-scrollbar-thumb, .mp-outline::-webkit-scrollbar-thumb, .mp-outline-dock::-webkit-scrollbar-thumb, .mp-dlg::-webkit-scrollbar-thumb {
  background: color-mix(in srgb, var(--mp-fg) 24%, transparent); border-radius: 999px;
  border: 2px solid transparent; background-clip: padding-box; }
.cm-scroller::-webkit-scrollbar-thumb:hover, .mp-pop::-webkit-scrollbar-thumb:hover, .mp-outline::-webkit-scrollbar-thumb:hover, .mp-outline-dock::-webkit-scrollbar-thumb:hover, .mp-dlg::-webkit-scrollbar-thumb:hover {
  background: color-mix(in srgb, var(--mp-fg) 44%, transparent); background-clip: padding-box; }
.cm-scroller::-webkit-scrollbar-corner, .mp-pop::-webkit-scrollbar-corner, .mp-outline::-webkit-scrollbar-corner, .mp-outline-dock::-webkit-scrollbar-corner, .mp-dlg::-webkit-scrollbar-corner { background: transparent; }
/* 折叠态＝**小圆岛**（直径 --mp-toolbar-fold），只留折叠按钮本身；其余项直接不参与布局，
   外壳宽度由 width/max-width 驱动 ⇒ 宽度动画平滑（子项消失不会让宽度瞬跳）。
   【右上锚定·2026-11-15】折叠柄贴编辑区右上角，内边距与展开态一致（top 6 / right 12），
   位置只由编辑区右界决定：拖动分隔条时随右界平滑跟随，不再有 JS 位移与中间写入。
   left:auto 必须显式写 —— 展开态的 left:12 仍在，不覆盖的话圆岛会被拉成通栏。 */
.mp-toolbar.is-folded { left: auto; right: 12px; margin-inline: 0;
  width: var(--mp-toolbar-fold); max-width: var(--mp-toolbar-fold); height: var(--mp-toolbar-fold);
  padding: 0; flex-wrap: nowrap; justify-content: center; align-items: center; }
.mp-toolbar.is-folded .mp-tb-item:not(.mp-tb-fold) { display: none; }
.mp-toolbar.is-folded .mp-tb-sep { display: none; }
.mp-tb-item { flex: 0 0 auto; width: 26px; height: 24px; display: inline-flex; align-items: center; justify-content: center;
  border: 0; border-radius: 4px; background: transparent; color: var(--mp-fg); cursor: pointer; opacity: .82; padding: 0;
  transition: opacity .18s ease, transform .18s ease, background-color .12s ease; }
.mp-tb-item:hover:not(:disabled) { background: color-mix(in srgb, var(--mp-primary) 16%, transparent); opacity: 1; }
.mp-tb-item.is-todo { opacity: .3; cursor: not-allowed; }
.mp-tb-sep { flex: 0 0 auto; width: 1px; height: 16px; margin: 0 5px; background: var(--mp-border); }
/* 顶部工具栏占位（高度动态，见 --mp-toolbar-h） */
.cm-content { padding-top: calc(var(--mp-toolbar-h, 32px) + 2px) !important; }
/* 选区/活动行/补全观感 */
.cm-selectionBackground, .cm-content ::selection { background: var(--mp-sel) !important; }.cm-activeLine { background: color-mix(in srgb, var(--mp-fg) 3%, transparent); }
.cm-gutters { background: transparent; color: var(--mp-faint); border: none; }
.cm-activeLineGutter { color: var(--mp-muted); }

/* ══ 版心宽度（设置项「页面宽度」）══════════════════════════════════════════════════
   只作用于**正文内容**：.cm-content 居中 + max-width；工具栏（body 上的固定定位）与状态栏
   完全不在这个盒子里，宽度/缩放都不受影响。数值由 JS 按「窗口宽 × 百分比 ÷ 缩放」算成
   文档坐标像素写进 --mp-page-width（zoom 的百分比按未缩放父盒解析，见 applyEnginePrefs 注释）。 */
.mp-zoom-wrap { width: 100%; height: 100%; }
/* The fixed footer sits outside content zoom. Reserve its actual viewport space
   so it cannot cover the native scrollbar's bottom hit target. */
html[data-mp-statusbar="1"] .mp-zoom-wrap { height: calc(100% - 24px); }
/* 版心（正文列）＝ max(1240px, 视口−320px)，居中：与「页面宽度」设置叠加时取更窄的那个。
   左内边距 24px 是**引用框的落位留白**（3px 竖条 + 呼吸）：引用行把方框画进这段留白里，
   ⇒ 引用框与选中高亮都不会越过正文列、也不会挤窄正文。
   （导出件的版心常量仍是 1280/46，与本条无关：那条链在 typography.js。） */
.cm-scroller > .cm-content {
  --mp-measure: max(1240px, calc(100% - 320px));
  max-width: min(var(--mp-page-width, 100%), var(--mp-measure));
  margin-inline: auto !important;
  padding-left: 24px !important;
  padding-right: 24px !important;
}
/* 阅读模式自己那套版心（780px）优先级更高，保持原样；状态栏不参与缩放 */

/* ══ 引用区：竖条 + 零宽标记占位（选区高亮口径见 scanInlineMarks / QuoteMarkWidget）══
   --mp-q-inset 是引用**方框**相对文本列的左移量：竖条与底色都从它起算。
   --mp-q-pad 是竖条到引用文字的呼吸位（1–3 层同为 .8em，与改前逐像素一致：0.8×12.6=10.08px）。
   每层再叠「本行前缀的视觉缩进」（d2 = 1em + 前缀字形宽，d3 = 2em + 前缀字形宽），
   于是"被隐藏的 > 原来占的那段宽度"由前缀字符自己的宽度补回来——文字横向位置零跳变。
   --mp-q-inset 是引用**方框**相对正文列的左移量：竖条与底色都从它起算。默认 0：
   正文列自己已经预留了 16px 左内边距（见 .cm-scroller > .cm-content），引用框就落在这段留白里，
   于是**引用框内外都在正文列之内**、文字位置与改前逐像素一致，选中时高亮从框左端起连续覆盖。
   （踩过的两条路：inset=0 且不留白 ⇒ 框比文字列宽 10.08px，高亮从文字起画、左侧空一块；
   用负外边距把框推出去 ⇒ 框反而越过正文列、底色画到正文列外面。） */
:root { --mp-q-inset: 0px; --mp-q-pad: .8em; }
.cm-content .cm-line.mp-quote {
  background: none;   /* 底色改由 ::before 画，见下（否则盖住选区层）*/
  position: relative;
  border-left: 3px solid var(--mp-quoteBar);
  color: var(--mp-muted);
  font-size: 90%;
  /* 【引用块的左右轴·2026-10-08】行盒左边距 = **引用框留白**（--mp-q-inset）：
     竖条左缘落在「正文列左缘 + 留白」这条轴上，与正文文字列、表格首列同一竖轴；
     宽度补回 3px（竖条自身宽），padding-left 再补 3px ⇒ **文字横向位置逐像素不变**
     （改前留的是负的 (.8em + inset)，多左移 10.08px ⇒ 引用框比正文列凸出一截，选中高亮也跟着凸）。 */
  margin-left: var(--mp-q-inset, 0px);
  width: calc(100% + 3px);
  box-sizing: border-box;
  padding-left: calc(var(--mp-q-pad, .8em) + 3px);
}
/* 【引用区选中高亮·2026-10-09 用户要求】行元素上的不透明底色会把 CM6 的选区层（z-index:-1）盖住
   ⇒ 引用区里选中"看着没高亮"。底色挪到伪元素并放到 -2：选区层（-1）在它之上、文字在更上层，
   视觉与"先画底色、再画选区、最后画字"一致；引用块的边框/内距仍留在行元素上，横轴逐像素不变。 */
.cm-content .cm-line.mp-quote::before { content: ""; position: absolute; inset: 0; z-index: -2;
  background: var(--mp-quoteBg); pointer-events: none; }
.cm-content .cm-line.mp-quote-d2 { padding-left: calc(var(--mp-q-pad, .8em) + 3px + 1em); }
.cm-content .cm-line.mp-quote-d3 { padding-left: calc(var(--mp-q-pad, .8em) + 3px + 2em); font-size: 85%; }
/* One quote surface and font base for direct block projections of every kind. */
.cm-content .mp-region-container { margin-inline-start: var(--mp-region-indent, 0ch); }
.cm-content .mp-region-container.mp-container-quote {
  position: relative; background: none; border-left: 3px solid var(--mp-quoteBar);
  color: var(--mp-muted); font-size: 90%; margin: 0;
  width: calc(100% + 3px); box-sizing: border-box;
  padding-left: calc(var(--mp-q-pad, .8em) + 3px + var(--mp-region-depth, 0) * 1em + var(--mp-region-indent, 0ch));
}
.cm-content .mp-region-container.mp-container-quote::before {
  content: ''; position: absolute; inset: 0; z-index: -2; background: var(--mp-quoteBg); pointer-events: none;
}
.cm-content .mp-region-container.mp-container-quote[data-mp-quote-level='3'] { font-size: 85%; }
/* 零宽占位：DOM 里存在（选区盒子因此连续），但一个像素都不占 */
.mp-qmark { display: inline-block; width: 0; height: 1em; overflow: hidden; opacity: .001; pointer-events: none; vertical-align: baseline; }
/* 【mermaid 图表块·2026-10-11】整块（含两侧围栏）被 replace 成这个盒子：居中、限宽、随主题底色，
   内部 SVG 由 mermaid 自带的内联 style 负责配色（主题通过 initialize 的 theme 给）。
   ⚠️ 本注释在 CSS 模板字符串体内，**不许出现反引号**。 */
.mp-mermaid { display: block; padding: 8px 0 12px; text-align: center; overflow-x: auto; }
.mp-mermaid svg { max-width: 100%; height: auto; }
.mp-mermaid[data-mp-mermaid] { position:relative; padding:34px 0 12px; }
.mp-mermaid[data-mp-mermaid] > svg { max-height:70vh; vertical-align:middle; }
.mp-diagram-expand, .mp-diagram-tools button {
  box-sizing:border-box; display:inline-grid; place-items:center; min-width:31px; height:31px; padding:0 8px;
  border:1px solid var(--mp-border); border-radius:8px; cursor:pointer;
  color:var(--mp-fg); background:var(--mp-bg); font:500 13px/1 system-ui,sans-serif;
}
.mp-diagram-expand { position:absolute; top:2px; right:2px; z-index:1; }
.mp-diagram-expand::before {
  content:""; width:14px; height:14px; box-sizing:border-box; border:1.6px solid currentColor; border-radius:2px;
  clip-path:polygon(0 0,36% 0,36% 36%,64% 36%,64% 0,100% 0,100% 36%,64% 36%,64% 64%,100% 64%,100% 100%,64% 100%,64% 64%,36% 64%,36% 100%,0 100%,0 64%,36% 64%,36% 36%,0 36%);
}
.mp-diagram-expand:hover, .mp-diagram-tools button:hover { background:var(--mp-codeBg); border-color:var(--mp-primary); }
.mp-diagram-expand:focus-visible, .mp-diagram-tools button:focus-visible { outline:2px solid var(--mp-primary); }
.mp-diagram-dialog {
  box-sizing:border-box; width:calc(100vw - 32px); height:calc(100vh - 32px); max-width:none; max-height:none;
  margin:auto; padding:0; border-radius:15px; border:1px solid var(--mp-border); overflow:hidden;
  color:var(--mp-fg); background:var(--mp-bg); box-shadow:0 18px 72px #0004; -webkit-app-region:no-drag;
}
.mp-diagram-dialog[open] { display:flex; flex-direction:column; }
.mp-diagram-dialog::backdrop { background:rgb(8 12 18 / 50%); }
.mp-diagram-tools { display:flex; justify-content:center; align-items:center; gap:6px; padding:10px; border-bottom:1px solid var(--mp-border); flex-wrap:wrap; }
.mp-diagram-tools output { min-width:50px; font:500 13px system-ui,sans-serif; text-align:center; font-variant-numeric:tabular-nums; }
.mp-diagram-tools button:is([data-action=in],[data-action=out],[data-action=close]) { font-size:19px; }
.mp-diagram-tools button[data-action=close] { margin-left:12px; }
.mp-diagram-stage { flex:1; min-height:0; overflow:hidden; position:relative; outline:none; user-select:none; touch-action:none; }
.mp-diagram-stage.pannable { cursor:grab; }
.mp-diagram-stage.pannable:active { cursor:grabbing; }
.mp-diagram-stage > div { position:absolute; left:50%; top:50%; width:max-content; pointer-events:none; }
@media print { .mp-diagram-expand, .mp-diagram-dialog { display:none !important; } }
.mp-mermaid[data-mp-mermaid]:empty::after { content: 'mermaid 图表（渲染中…）'; color: var(--mp-muted); font-size: 12px; }
/* 【显式 Markdown 围栏预览·2026-11-16】整块替换成它自己的内容，不加卡片、边框、
   按钮或切换壳；排版只用主题变量，与正文/公式/表格/图表同一套配色。
   ⚠️ 本注释在 CSS 模板字符串体内，不许出现反引号。 */
.mp-md-fence { display: block; padding: 2px 0 10px; cursor: text; white-space: normal; }
.mp-md-fence > :first-child { margin-top: 0; }
.mp-md-fence > :last-child { margin-bottom: 0; }
.mp-md-fence p { margin: .42em 0; }
.mp-md-fence h1, .mp-md-fence h2, .mp-md-fence h3,
.mp-md-fence h4, .mp-md-fence h5, .mp-md-fence h6 {
  margin: .8em 0 .35em; font-weight: 700; color: var(--mp-heading);
  font-family: var(--mp-font-body); line-height: 1.3; }
${MP_TYPO.headings.map((h) => `.mp-md-fence h${h.level} { font-size: ${h.size}px; }`).join('\n')}
${MP_TYPO.headings.filter((h) => h.border).map((h) => `.mp-md-fence h${h.level} { border-bottom: 1px solid var(--mp-border); padding-bottom: .16em; }`).join('\n')}
.mp-md-fence ul, .mp-md-fence ol { margin: .35em 0 .7em; padding-left: 1.7em; }
.mp-md-fence li { margin: .12em 0; }
.mp-md-fence li > p { margin: 0; }
.mp-md-fence .mp-task-item { list-style: none; margin-left: -1.25em; }
.mp-md-fence blockquote {
  margin: .5em 0; padding: .12em 0 .12em .9em;
  border-left: 3px solid var(--mp-quoteBar); background: var(--mp-quoteBg); color: var(--mp-muted);
}
.mp-md-fence pre {
  margin: .5em 0; padding: .62em .8em; background: var(--mp-codeBg);
  border-radius: 4px; overflow-x: auto; line-height: 1.55;
}
.mp-md-fence pre code { padding: 0; background: transparent; font-size: .9em; }
.mp-md-fence code { font-family: var(--mp-font-mono); font-size: .9em; }
.mp-md-fence table { margin: .5em 0; border-collapse: collapse; max-width: 100%; }
.mp-md-fence th, .mp-md-fence td { border: 1px solid var(--mp-border); padding: .3em .65em; text-align: left; vertical-align: top; }
.mp-md-fence th { background: var(--mp-capsule); font-weight: 600; }
.mp-md-fence hr { margin: .8em 0; border: 0; border-top: 1px solid var(--mp-border); }
.mp-md-fence a { color: var(--mp-primary); text-decoration: none; }
.mp-md-fence img { max-width: 100%; height: auto; }
.mp-md-fence .mp-mermaid { padding: 4px 0 6px; }
.mp-md-fence .mp-math-block { margin: .55em 0; text-align: center; }
.mp-md-fence .mp-md-fence-img-alt {
  display: inline-block; padding: 0 .4em; border: 1px dashed var(--mp-border);
  border-radius: 3px; color: var(--mp-muted); font-size: .88em;
}
.mp-md-fence-fallback { margin: 0; white-space: pre-wrap; }
/* 【下划线 u 标签·2026-10-11 已落地】标签由 scanInlineMarks 的 hides（零宽 replace ✓）收掉，
   内文由下面这条类加下划线 ✓ —— 两者作用在不同字符上，互不干扰 ✓。
   .mp-u-tag **已废弃**（曾用于"把标签收成零宽"的旧方案 ✗，实测会留游离字形 ✗）⇒ 已删除 ✓，
   避免以后有人照着它再走一遍弯路 ✓。
   ⚠️ 本注释在 CSS 模板字符串体内，**不许出现反引号**（这是第五次踩了，写注释前先自查 ✓）。 */
.mp-u { text-decoration: underline; text-underline-offset: .18em; text-decoration-thickness: .06em; }
.mp-sup, .mp-sub { font-size: .75em; line-height: 0; }
.mp-sup { vertical-align: super; }
.mp-sub { vertical-align: sub; }

/* ══ 引用区里的表格（widget 是整行块级替换 ⇒ 行类失效，竖条与缩进必须在这里补齐）══════
   padding-left 由 widget 按「--mp-q-inset + --mp-q-pad + 层级缩进 + 本行前缀字宽」内联写入。 */
.mp-table-wrap.mp-table-quote {
  border-left: 3px solid var(--mp-quoteBar);
  background: var(--mp-quoteBg);
  box-sizing: border-box;
}
.mp-table-wrap.mp-table-quote table.mp-row th,
.mp-table-wrap.mp-table-quote table.mp-row td { color: var(--mp-muted); background: transparent; }
.mp-table-wrap.mp-table-quote table.mp-row th { background: color-mix(in srgb, var(--mp-capsule) 70%, transparent); }

/* ══ 内容缩放：只影响正文与公式/表格，绝不作用于工具栏岛与状态栏 ══════════════════════
   注意 zoom 放在 .cm-editor 上（而不是 body）：工具栏是 body 的子元素、fixed 定位，
   天生在缩放盒之外 ⇒ 岛的大小与位置与缩放完全解耦（这正是用户要的）。 */
.cm-editor { zoom: var(--mp-zoom, 1); }

/* ══ 工具岛尺寸（设置项，与缩放解耦）════════════════════════════════════════════════
   岛自己 zoom 一档：按钮、内边距、圆角、小圆岛直径、投影全部按同一比例走；
   正文只关心它的视觉高度（--mp-toolbar-h 由 rect 量得，见 toolbar.js sync）。 */
.mp-toolbar { zoom: var(--mp-island-scale, 1); }

/* ══ 底部状态栏（v2.3.3 观感）══════════════════════════════════════════════════════ */
html[data-mp-statusbar="0"] .mp-statusbar { display: none; }
.mp-statusbar {
  position: fixed; left: 0; right: 0; bottom: 0; height: 24px; z-index: 46;
  display: flex; align-items: center; gap: 12px; padding: 0 12px; box-sizing: border-box;
  font: 11.5px/1 var(--mp-font-body); color: var(--mp-muted);
  background: color-mix(in srgb, var(--mp-bg) calc(var(--mp-surface-alpha) * 100%), transparent);
  -webkit-backdrop-filter: blur(var(--mp-surface-blur)) saturate(1.15); backdrop-filter: blur(var(--mp-surface-blur)) saturate(1.15);
  border-top: 1px solid var(--mp-border);
  pointer-events: none;                      /* 空白处点击穿透到正文（右空白回车照旧可用） */
  user-select: none;
  transition: opacity .2s ease;
}
.mp-statusbar .mp-sb-item { white-space: nowrap; }
.mp-statusbar .mp-sb-spacer { flex: 1 1 auto; }
.mp-statusbar .mp-sb-sel { color: var(--mp-primary); min-width: 0; }
.mp-statusbar .mp-sb-brand { opacity: .6; letter-spacing: .04em; }
.mp-statusbar .mp-sb-zoomwrap { display: inline-flex; align-items: center; gap: 4px; pointer-events: auto; }
.mp-statusbar .mp-zoom-badge {
  cursor: text; padding: 2px 7px; border-radius: 999px; border: 1px solid transparent;
  color: var(--mp-fg); font-family: var(--mp-font-mono); font-size: 11px; opacity: .82;
  transition: opacity .15s ease, border-color .15s ease, background-color .15s ease;
}
.mp-statusbar .mp-zoom-badge:hover { opacity: 1; border-color: color-mix(in srgb, var(--mp-primary) 55%, transparent); }
.mp-statusbar .mp-zoom-badge.is-live { opacity: 1; border-color: var(--mp-primary); background: color-mix(in srgb, var(--mp-primary) 14%, transparent); }
.mp-statusbar .mp-sb-zoom-input {
  display: none; width: 46px; box-sizing: border-box; text-align: right;
  background: var(--mp-codeBg); color: var(--mp-fg); border: 1px solid var(--mp-primary);
  border-radius: 4px; padding: 1px 5px; font: 11px var(--mp-font-mono); outline: none;
}
.mp-statusbar.is-editing .mp-sb-zoom-input { display: inline-block; }
.mp-statusbar.is-editing .mp-zoom-badge { display: none; }
.mp-statusbar .mp-sb-pct { display: none; cursor: text; opacity: .8; }
.mp-statusbar.is-editing .mp-sb-pct { display: inline; }
/* 正文给状态栏让位：滚动区底部呼吸位加到 24px（只在状态栏开着时） */
html[data-mp-statusbar="1"] .cm-scroller { padding-bottom: 24px !important; }
/* 顶部提示条避让（导出 PDF 进度等复用 #mp-banner，宿主页在 iframe 外面，这里只管引擎自己的 toast 层） */
html[data-mp-statusbar="1"] .mp-pop { bottom: 24px; }
`;
  const style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);
})();

/* ── dream-skin 基调的 CM6 主题（克制、清透：低饱和冷灰蓝 + 单强调色） ── */

/* Telari 版式基线（字体/颜色/版心由注入 CSS 承担；这里只留 CM6 结构性样式） */
const themeVars = EditorView.theme({
  "&": { height: "100%", fontSize: "14px", color: "var(--mp-fg)", backgroundColor: "var(--mp-bg)" },
  ".cm-scroller": {
    fontFamily: "var(--mp-font-body)", lineHeight: "1.8", letterSpacing: "0",
    overflow: "auto", padding: "16px 0 24px 0", backgroundColor: "var(--mp-bg)",
  },
  ".cm-content": { caretColor: "var(--mp-primary)" },
  /* 【A3-D12/A7-D9】CM6 基主题给 .cm-line 6px/2px 内边距＝正文全局右移 6px
   * （标题因行类遮蔽不显）——清零对齐 vditor 文本列。 */
  ".cm-line": { padding: "0" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--mp-primary)", borderLeftWidth: "2px" },
  /* 2.3.3 观测等价：无行号槽、无活动行带（vditor 皆无） */
  ".cm-gutters": { display: "none" },
  ".cm-activeLine": { backgroundColor: "transparent" },
  ".cm-activeLineGutter": { backgroundColor: "transparent" },
  ".mp-cm6-check": { border: "1.5px solid var(--mp-muted)" },
  ".mp-cm6-check:checked": { borderColor: "var(--mp-primary)", color: "var(--mp-primary)" },
}, { dark: false });

/* 语义高亮：lezer tag → 主题变量色（井号、星号、尖括号等源码标记弱化为冷灰——flash 实测旧版与正文同黑） */
/* 语义高亮：字号/字重/衬线由行级类（mp-h1..h6/strong/em）承担；这里只管
 * 语法着色（标记弱化、链接主色、行内代码胶囊、删除线）——telari 语法梯子。 */
const mdHighlight = HighlightStyle.define([
  /* strong/em 走 tag 规则（CM6 产 span 不产 strong/em 元素——CSS 元素选择器打不中） */
  { tag: t.strong, fontWeight: "900", WebkitTextStroke: ".015em currentColor", fontFamily: "var(--mp-type-bold, inherit)" },
  { tag: t.emphasis, ...editorKaiStyle() },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: t.link, color: "var(--mp-primary)", textDecoration: "none" },
  { tag: t.url, color: "var(--mp-muted)", fontSize: "0.92em" },
  { tag: [t.processingInstruction, t.meta], color: "var(--mp-faint)" },
  { tag: t.quote, color: "var(--mp-muted)" },
  { tag: t.monospace, fontFamily: "var(--mp-type-code, var(--mp-font-mono))", fontSize: "var(--mp-code-token-size, 0.9em)" },
  /* 代码围栏语法梯子（telari 六级，2.3.3 hljs 对齐） */
  { tag: t.keyword, color: "var(--mp-kw)" },
  { tag: t.string, color: "var(--mp-str)" },
  { tag: t.comment, color: "var(--mp-com)" },
  { tag: [t.literal, t.number], color: "var(--mp-num)" },
  { tag: [t.typeName, t.className], color: "var(--mp-typ)" },
  { tag: [t.atom, t.bool], color: "var(--mp-num)" },
]);

/* ── 桥（与 vditor 版同契约） ─────────────────────────────── */

const post = (type, content) => {
  try { window.parent.postMessage({ __dshmp: true, dir: "up", type, content }, "*"); } catch { /* 父不在 */ }
};

let view = null;
let documentExtensions = null;
let suppressChange = false;
let composingDirty = false; // IME 组字期间挂起的脏标（compositionend 一笔补发）
let sourceRevision = 0;
/* Reading position: capture/restore only; persistence belongs to the host.
   The controller is attached once the view exists and is armed by the host
   after a document was fully applied (never on a blank first frame). */
const readingPosition = createReadingPositionController({
  getView: () => view,
  epochOf: v => v.state.field(regionIndexField, false)?.epoch ?? -1,
  scrollIntoView: pos => EditorView.scrollIntoView(pos, { y: 'start' }),
});
const commands = createCommandContext({
  getView: () => view,
  epochOf: v => v.state.field(regionIndexField).epoch,
  owner: () => {
    const active = document.activeElement, edit = cellOverlay?.querySelector('.mp-cell-overlay-text');
    if (cellEdit && active === edit) return { kind: 'cell', edit };
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(active?.tagName || '')) return { kind: 'native' };
    return { kind: view?.hasFocus ? 'cm' : 'none' };
  },
  flushOwner: input => { if (cellEdit && input.edit?.isConnected) syncCellEdit(input.edit); },
  resumeOwner: input => {
    if (input.kind === 'cell' && activateSourceCellSelection(view)) return true;
    view.focus(); return true;
  },
  composing: () => cellComposing || !!view?.composing,
  cancelViewport: (v, event) => viewportIntent.cancel(v, event),
});
/* 【CM Live】共享文档客户端：transport 由宿主注入（桌面壳=preload IPC，DSH 插件=自有路由）。
   远端事务 addToHistory:false + Transaction.remote —— 不进本地撤销；observe 用同一注解跳过
   自己 apply 的增量，避免回声。对外仅 mpEngine.liveDocument（bind/unbind/flush/status/refresh）。 */
const liveGroup = Annotation.define();
const liveClient = createLiveDocument({
  getView: () => view,
  composing: () => cellComposing || !!view?.composing,
  apply: (changes, groupId, ownsHistory) => dispatchExternalCellChange({
    changes,
    // liveRemoteAccepted：权威已入账的可信远端回放标记（图片删除守卫据此放行，见 image-removal.js）；
    // marksForChanges：把远端插入/删除的落点记入 history-guard 台账（撤销保护用）。
    effects: ownsHistory ? [] : liveHistoryGuard.marksForChanges(changes),
    annotations: [ownsHistory ? isolateHistory.of('full') : Transaction.addToHistory.of(false),
      Transaction.remote.of(true), liveRemoteAccepted.of(true), liveGroup.of(groupId || null)],
    scrollIntoView: false,
  }),
});
const imageRemoval = createImageRemovalGate({
  getView: () => view,
  images: state => embeddedImages(state, regionIndexField),
  identity: state => state.field(imageInsertions).identity,
  bypass: () => suppressChange,
  afterApply: () => { if (cellEdit && cellOverlay) resyncCellEdit(cellOverlay.querySelector('.mp-cell-overlay-text')); },
});
/* 【CM Live×history-guard】外部/远端正文保护：台账 StateField 记录"外部写入且仍在文档中的
   字节区间"；危险撤销（把旧字塞回对方内容之前/删掉对方内容）以一次 view.dispatch([undo步,
   补偿]) 收口——净文档逐字节不变，观察者（updateListener/镜像/live observe/autosave）只见
   净结果；历史侧透明截断该段，不相交的用户编辑照常撤销/重做。接线范围：live 权威回放
   （apply 的 marksForChanges）、同文档 reload setValue（插入段 foreignMark）；正常用户操作
   零台账、零打扰。菜单/快捷键/单元格/工具栏的撤销全部收口在 historyCommand 一处。 */
const liveHistoryGuard = createHistoryGuard({
  state: { StateField, StateEffect, Transaction, EditorSelection },
  // invertedEffects（v4 必需）：给每个历史事件存创建时的台账代数，危险判据按代数隔离。
  commands: { undo, redo, undoDepth, invertedEffects },
});
const historyGuardNotify = why => {
  const what = why?.kind === 'delete' ? '删掉其他窗口或重新载入带来的内容' : '把你删除的内容塞回到其他窗口或重新载入带来的内容之前';
  try { window.mpExtras?.toast?.(`已跳过这一步撤销：它会把${what}（这段历史在此截断）。`); } catch { /* 提示通道异常不得反噬编辑 */ }
};

// A checkpoint owns the exact CM state, including history and region epoch.
// Its lifetime is one synchronous turn, so a delayed reply cannot restore over
// subsequent user input. Command intent serials and allocated epochs never rewind.
// Reading reflow keeps the same source paragraph and its fractional viewport
// position. The synchronous CSS/readonly turn may invalidate geometry itself;
// only that turn may arm a ticket. Later user intent always cancels restoration.
let readingAnchorTicket = null;
const readingAnchorMeasureKey = {};
/* 段落行盒（legacy 比例路径专用，保持原语义）。 */
function readingParagraphBox(target, from, to) {
  try {
    const at = target.domAtPos(from);
    const node = at.node.nodeType === 1 ? at.node : at.node.parentElement;
    const element = node?.closest('.cm-line');
    if (!element || !target.contentDOM.contains(element)) return null;
    const line = target.state.doc.lineAt(target.posAtDOM(element, 0));
    if (line.from !== from || line.to !== to) return null;
    const box = element.getBoundingClientRect();
    return box.height > 0 && box.width > 0 ? box : null;
  } catch { return null; }
}
/* 阅读锚点：**当刻真实屏幕中央的可见正文字符**。
 *
 * 旧实现取 scroller 左缘 +4、30% 段落比例，恢复时按切换后的 scroller 几何换算，
 * 实测仍差 20–50px（正文列在两种外壳下宽度/字号不同，比例换算把版式差当成了位置）。
 * 新做法全部基于**同一个字符**：
 *   · 捕获：用视口中线取一个真实可见的正文字符，记它的源码偏移 + 该字符 DOM Range
 *     的绝对屏幕 Y（iframe 内的 CSS px，不乘 DPR）；
 *   · 恢复：切换完成后重新量**同一字符**的 DOM Range，差量除以真实 scroller scale
 *     修正 scrollTop。没有比例换算，也就没有版式差进入结果。
 * 分帧等待真实工具栏/CM 布局收敛（原生 rAF，严格有界，零常驻）；边界钳制；
 * 用户滚轮/触控/编辑/切档即取消。显隐或 selection 姿态的内部变化不算用户意图，
 * 允许本次合法恢复继续。 */
/* 帧上限。稳定判定需要：至少两帧比对 + 写后至少确认一帧 ⇒ 4 帧偏紧，给到 6。 */
const READING_MAX_FRAMES = 6;
/* 取视口中线附近一个真实可测的正文字符。只读，不滚动、不改选区。 */
function readingVisibleChar(target) {
  let sc, rect, content;
  try {
    sc = target.scrollDOM;
    rect = sc.getBoundingClientRect();
    content = target.contentDOM.getBoundingClientRect();
  } catch { return null; }
  if (!(rect.height > 0)) return null;
  const colLeft = content && content.width > 0 ? content.left : rect.left;
  const colW = content && content.width > 0 ? content.width : rect.width;
  const x = colLeft + Math.min(Math.max(24, colW * 0.3), Math.max(24, colW - 24));
  const midY = rect.top + rect.height / 2;
  const doc = target.state.doc;
  /* 从中线向上下交替探：就近命中，避开空行与块级 widget。 */
  for (let i = 0; i < 8; i++) {
    const off = i === 0 ? 0 : Math.ceil(i / 2) * 20 * (i % 2 ? 1 : -1);
    const y = midY + off;
    if (y < rect.top + 2 || y > rect.bottom - 2) continue;
    let pos = null;
    try { pos = target.posAtCoords({ x, y }); } catch { pos = null; }
    if (pos == null) continue;
    const at = Math.max(0, Math.min(pos, doc.length));
    const line = doc.lineAt(at);
    if (!line.text.trim()) continue;
    const ch = Math.max(0, Math.min(at - line.from, line.length));
    const box = readingCharRect(target, line.from, ch);
    if (!box) continue;
    if (box.top < rect.top - 1 || box.bottom > rect.bottom + 1) continue;
    return { pos: line.from + ch, line, ch, box };
  }
  return null;
}
/* 某字符的 DOM Range 矩形（CSS px）。取不到就返回 null，绝不推断。 */
function readingCharRect(target, from, ch) {
  try {
    const start = target.domAtPos(from + ch, 1);
    const end = target.domAtPos(Math.min(from + ch + 1, target.state.doc.length), 1);
    const range = document.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    const box = range.getBoundingClientRect();
    if (!(box.width > 0.5 && box.height > 0.5)) return null;
    return box;
  } catch { return null; }
}
/* 光标优先：用户真实的光标 / 阅读选区 head。
 * 与"显示中心找正文"相比，它才是读者认知里的那个点（V2 实测：pos72030 正是
 * selection.main.head，用它做锚点才能保证退出后回到同一处）。
 * 条件：单 range、非空行、DOM Range 可测、且矩形完整落在 scroller 内。
 * 全程只读 —— **不** scrollIntoView、不为了取锚点把视口滚回光标。 */
function readingCaretChar(target) {
  try {
    const sel = target.state.selection;
    if (!sel || sel.ranges.length !== 1) return null;
    const head = sel.main.head;
    if (!Number.isInteger(head) || head < 0) return null;
    const doc = target.state.doc;
    const line = doc.lineAt(head);
    if (!line.text.trim()) return null;
    const ch = Math.max(0, Math.min(head - line.from, line.length));
    const box = readingCharRect(target, line.from, ch);
    if (!box) return null;
    const scRect = target.scrollDOM.getBoundingClientRect();
    if (!(scRect.height > 0)) return null;
    /* 必须在有效正文视区内且无遮挡 */
    if (box.top < scRect.top - 1 || box.bottom > scRect.bottom + 1) return null;
    return { pos: line.from + ch, line, ch, box, fromCaret: true };
  } catch { return null; }
}
/* Reading source intent: the original logical source selection plus its live
 * read-only projection and the intent serial; consumed only by a real exit. */
let readingSourceIntent = null;
function captureReadingAnchor(on) {
  if ((document.documentElement.dataset.mpReading === '1') === !!on) return null;
  /* 模式切换必须走 mode=true（字符 + 绝对屏幕 Y）；宽度滑杆仍走 false。 */
  return captureParagraphAnchor(on, true);
}
/**
 * `mode` 区分两类调用者：
 *   · true  —— 阅读/编辑切换，走字符 + 绝对屏幕 Y 的路径；
 *   · false —— 既有的同面调用者（页面宽度重排，~L1108），**保持原几何语义**。
 */
function captureParagraphAnchor(on, mode = false) {
  const target = view;
  if (!target || target.composing || cellComposing) return null;
  try {
    if (mode) {
      /* 优先级：① 用户真实光标/选区 head（视口内、有效正文字形）
       *          ② 显示中心附近的可见正文。
       * 用 Range 的 **TOP** 而不是 center：两态字号/行高不同，用 center 会把
       * 半字高差直接算成偏差（书页 16px/31.2px 与编辑态 25.2px 的行高差尤其明显）。 */
      const hit = readingCaretChar(target) || readingVisibleChar(target);
      if (!hit) return null;
      /* 【清除上一轮留白：只在此处、且在捕获旧锚点之后】
       * 顺序要求：先把 hit 的 box 量完（上面已经完成），再清留白，然后才由
       * restore 重新测量。否则旧留白会污染本次的字符 TOP。
       * 过期票据不能清新票据的留白：这里无条件清，但清完立刻由本次切换重新决定
       * 是否需要留白；票据本身用 readingAnchorTicket 的当前值判归属，旧 ticket
       * 的 finish 已经不碰留白了。 */
      try { document.documentElement.style.removeProperty('--mp-reading-top-pad'); } catch { /* 无样式不影响 */ }
      const ticket = readingAnchorTicket = { target, doc: target.state.doc,
        selection: target.state.selection, epoch: target.state.field(regionIndexField).epoch,
        revision: sourceRevision, pos: hit.pos, ch: hit.ch, lineFrom: hit.line.from,
        screenTop: hit.box.top, mode: true, on: !!on,
        fromCaret: !!hit.fromCaret,
        canArm: true, armed: false };
      queueMicrotask(() => {
        ticket.canArm = false;
        if (readingAnchorTicket === ticket && !ticket.armed) readingAnchorTicket = null;
      });
      return ticket;
    }
    /* legacy 路径：逐字保留原语义。 */
    const sc = target.scrollDOM, rect = sc.getBoundingClientRect();
    const scale = rect.height / sc.offsetHeight;
    if (!(Number.isFinite(scale) && scale > 0)) return null;
    const y = rect.top + sc.clientHeight * .30 * scale;
    const pos = target.posAtCoords({ x: rect.left + 4, y });
    if (pos == null) return null;
    const line = target.state.doc.lineAt(pos), box = readingParagraphBox(target, line.from, line.to);
    if (!box) return null;
    const fraction = (y - box.top) / box.height;
    if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) return null;
    const ticket = readingAnchorTicket = { target, doc: target.state.doc,
      selection: target.state.selection, epoch: target.state.field(regionIndexField).epoch,
      revision: sourceRevision, from: line.from, to: line.to, fraction, mode: false, on: !!on,
      canArm: true, armed: false };
    queueMicrotask(() => {
      ticket.canArm = false;
      if (readingAnchorTicket === ticket && !ticket.armed) readingAnchorTicket = null;
    });
    return ticket;
  } catch { return null; }
}
function restoreReadingAnchor(ticket, reboundSelection = null) {
  const target = view;
  /* 显隐/selection 姿态的内部变化（进入阅读时 dispatch 会动 selection）不算用户意图：
   * 票据记录的是**源码字符**，字符还在就允许恢复。用户真实意图由下面的
   * commands/viewportIntent 序号单独判。 */
  const sameSource = () => readingAnchorTicket === ticket && view === ticket.target &&
    target.dom.isConnected && target.state.doc === ticket.doc &&
    target.state.field(regionIndexField).epoch === ticket.epoch &&
    sourceRevision === ticket.revision &&
    (document.documentElement.dataset.mpReading === '1') === ticket.on;
  if (!ticket || !ticket.canArm || !target || !sameSource()) return;
  ticket.canArm = false; ticket.armed = true;
  const serial = commands.serial(), viewportSerial = viewportIntent.serial(target);
  /* 用户意图：滚轮/触控/编辑/切档任一发生，序号前进 ⇒ 本次恢复作废。 */
  const valid = () => sameSource() && commands.serial() === serial &&
    viewportIntent.serial(target) === viewportSerial;
  /* 本次已追加的额外尾部补偿量（CSS px）。0 表示当前未补偿。
   * 声明位置必须在 finish/writeBottomPad 使用之前（避免 TDZ）。 */
  let bottomExtra = 0;
  /* 票据收尾：**只释放票据**，不动顶部留白。
   * 顶部留白要"进入后保持直到退出"——首帧对齐靠它，300ms 后仍在靠它。把它在这里
   * 清掉会让字符立刻回退 −28/−17.84（V4 实测）。顶部留白只在**下一次真实切换捕获
   * 旧锚点之后**由 captureParagraphAnchor 清除。
   * 尾部补偿不同：它是行内样式、且只在退出方向临时加，所以收尾时立即还原，
   * 让 tailSpacePlugin 的原行内声明自然生效（不必等下一次切换）。 */
  const finish = () => {
    if (bottomExtra !== 0) { writeBottomPad(0); bottomExtra = 0; }
    if (readingAnchorTicket === ticket) readingAnchorTicket = null;
  };

  if (!ticket.mode) {
    /* legacy：逐字保留原比例换算路径。 */
    let remaining = 3;
    const measure = () => {
      if (!valid()) { finish(); return; }
      target.requestMeasure({ key: readingAnchorMeasureKey,
        read() {
          if (!valid()) return null;
          const sc = target.scrollDOM, rect = sc.getBoundingClientRect();
          const scale = rect.height / sc.offsetHeight;
          if (!(Number.isFinite(scale) && scale > 0)) return null;
          const box = readingParagraphBox(target, ticket.from, ticket.to);
          if (!box) return { retry: true };
          const delta = (box.top + ticket.fraction * box.height -
            (rect.top + sc.clientHeight * .30 * scale)) / scale;
          const top = sc.scrollTop + delta, max = Math.max(0, sc.scrollHeight - sc.clientHeight);
          return Number.isFinite(top) && top >= 0 && top <= max ? { top } : null;
        },
        write(value) {
          if (!value || !valid()) { finish(); return; }
          queueMicrotask(() => {
            if (!valid()) { finish(); return; }
            if (!value.retry) target.scrollDOM.scrollTop = value.top;
            if (--remaining > 0) measure(); else finish();
          });
        },
      });
    };
    measure();
    return;
  }

  /* ── mode：同一字符的 DOM Range 差量修正 ────────────────────────────────
   * 分帧等真实工具栏/CM 布局收敛；每帧只读几何。
   * 【早停条件·已修正】不能"首帧 delta<0.5 就收尾"——首帧对齐时工具栏往往还没
   * 恢复显示，正文 padding-top 随后才从 34 涨到 84，字符会被整体推走。所以要求
   * **相邻两帧**同时满足：① 字符 Y 相对上一帧变化 <0.5；② 工具栏高度变量不再变化。
   * 只读 `--mp-toolbar-h`（一次样式读），不加观察者。
   * 严格有界：最多 READING_MAX_FRAMES 帧，无定时器、无常驻。 */
  const raf = typeof requestAnimationFrame === 'function'
    ? (fn) => requestAnimationFrame(fn)
    : (fn) => setTimeout(fn, 16);
  let frames = 0;
  let prevCharY = null;      // 上一帧同一字符的 TOP
  let prevToolbarVar = null; // 上一帧的 --mp-toolbar-h
  let sinceWrite = 0;        // 写完后又过了几帧（写后至少再确认一帧）
  const nextFrame = () => raf(() => step());
  const readToolbarVar = () => {
    try { return document.documentElement.style.getPropertyValue('--mp-toolbar-h').trim() || null; }
    catch { return null; }
  };
  /* 【页首物理边界】目标 scrollTop 会 < 0（已在顶端）时，滚动补偿物理上做不到。
   * 改用**阅读视图专有的顶部留白**补不足，把 `--mp-reading-top-pad` 设成尚缺的留白，
   * 内容整体下移同样距离 ⇒ 同一字符回到原屏幕 Y。
   *
   * ⚠️【单位】该变量是 `.cm-content` 的 padding-top，而 `.cm-editor{zoom:var(--mp-zoom)}`
   * 是它**祖先**上的 CSS zoom ⇒ padding 用的是**未缩放的局部 CSS px**；
   * 而 readingCharRect / getBoundingClientRect 量到的 delta 是**已缩放**的屏幕 px。
   * 因此赋值必须 `delta / zoom`（V5 直接写 delta ⇒ 只补上 1/zoom，实测 80% 差 20%：
   *  −4.484 / −3.406 恰是 −22.42 / −17.03 的 20%；125% 则过量 —— 与现象逐位吻合）。
   * 纪律：只在 `ticket.on === true`（阅读态）时启用；只在本票生命周期内有效；
   * 退出时清零。不监听按键、不改用户配置、不用负 scrollTop 或遮罩。 */
  const TOP_PAD_VAR = '--mp-reading-top-pad';
  /* 局部 px ↔ 屏幕 px 的换算系数：就是 .cm-content 实际所处的 CSS zoom。
   * 复用全仓唯一的 zoom 判定路径 mpZoomOf（别在这里另写第二套）。 */
  const readLocalZoom = () => {
    try {
      const z = mpZoomOf(target.contentDOM);
      return Number.isFinite(z) && z > 0 && z <= 3 ? z : 1;
    } catch { return 1; }
  };
  /* 变量存的是**未缩放局部 px**（与它作用的 padding 同一坐标系）。 */
  const readTopPad = () => {
    try {
      const v = parseFloat(document.documentElement.style.getPropertyValue(TOP_PAD_VAR));
      return Number.isFinite(v) && v > 0 ? v : 0;
    } catch { return 0; }
  };
  const writeTopPad = (localPx) => {
    try {
      if (Number.isFinite(localPx) && localPx > 0.5) {
        document.documentElement.style.setProperty(TOP_PAD_VAR, localPx.toFixed(2) + 'px');
      } else document.documentElement.style.removeProperty(TOP_PAD_VAR);
    } catch { /* 样式写入失败不影响滚动路径 */ }
  };
  /* 【页末】编辑态尾部补偿：**行内样式、只针对主编辑器 contentDOM**。
   * 基底 = 该元素在应用补偿之前的实际计算 paddingBottom（即 tailSpacePlugin
   * 用行内 style 写下的 48px 或视口高），补偿**叠加**在它之上而非替换。
   * 基底保存在本票闭包里（不挂 DOM 属性），收尾时按原字符串还原；
   * 基底本不是行内值时清空行内属性，让原声明自然生效。 */
  const bottomBaseInline = (() => {
    try { return target.contentDOM.style.paddingBottom || ''; } catch { return ''; }
  })();
  const readBottomBase = () => {
    try {
      const v = parseFloat(getComputedStyle(target.contentDOM).paddingBottom);
      return Number.isFinite(v) && v > 0 ? v : 0;
    } catch { return 0; }
  };
  const writeBottomPad = (extra) => {
    const el = target.contentDOM;
    if (!el) return;
    try {
      if (extra > 0.5) {
        const basePx = parseFloat(bottomBaseInline);
        const base = Number.isFinite(basePx) && basePx > 0 ? basePx : readBottomBase();
        el.style.paddingBottom = (base + extra).toFixed(2) + 'px';
      } else if (bottomBaseInline) {
        el.style.paddingBottom = bottomBaseInline;
      } else {
        el.style.removeProperty('padding-bottom');
      }
    } catch { /* 样式失败不影响滚动路径 */ }
  };
  /* 还需要再追加多少：delta 是"当前字符 TOP 比目标低了多少"，补同样多即可。 */
  const needExtraBottom = (delta) => Math.max(0, bottomExtra + delta);
  /* 恢复编辑态时先还原上一轮尾部补偿（同顶部纪律：捕获之后、重测之前）。 */
  if (!ticket.on && bottomExtra !== 0) { writeBottomPad(0); bottomExtra = 0; }
  /* 旧留白已在 captureParagraphAnchor 捕获旧锚点之后清掉，这里不再重复清
   *（重复清会把本次将要写入的留白也抹掉）。 */

  /* 阶段一：CSS + readonly 变更已同步完成，先做一次**立即**的对齐。
   * 目的：不让转换后的首帧出现明显重排跳动（远端实测首帧 -339.5px）。
   * 这次只读一次几何、写一次 scrollTop；随后才进入有界跨帧确认。 */
  /* ── 阶段一：单次字符坐标校正（只在微任务里调用一次）─────────────────────
   * V6 用 coordsAtPos(pos) + 另取一次 DOM Range：
   *   coordsAtPos 内部走 bidi 再测光标（昂贵），随后又要 readingCharRect 再测一遍同一个字。
   * V7 换成 vendor 已确认的**公开** target.coordsForChar(pos)：它一次完成
   *   pending readMeasured + 真实源字符 glyph box（CJK / 普通文本都适用），
   *   正是 V6 那两步重复测量的合体。API 不可用 / 返回 null / 零宽高时
   *   回退原有 readingCharRect，行为与 V6 一致（不加特例、不加额外 rAF）。
   * 顺序也按"先测字符、后读 scale"：位移近零时直接返回，连 scroller 几何都不用读。 */
  const charScreenBox = (pos, lineFrom, ch) => {
    /* ① 首选：公开 coordsForChar —— 一次拿到字符在屏幕上的 box。 */
    if (typeof target.coordsForChar === 'function') {
      try {
        const c = target.coordsForChar(pos);
        if (c && Number.isFinite(c.left) && Number.isFinite(c.top) &&
            Number.isFinite(c.right) && Number.isFinite(c.bottom) &&
            c.right - c.left > 0.5 && c.bottom - c.top > 0.5) {
          return { top: c.top, left: c.left, height: c.bottom - c.top, source: 'coordsForChar' };
        }
      } catch { /* 落到下面回退 */ }
    }
    /* ② 回退：原有 DOM Range（与 V6 同一实现）。 */
    const box = readingCharRect(target, lineFrom, ch);
    if (!box) return null;
    return { top: box.top, left: box.left, height: box.height, source: 'readingCharRect' };
  };
  const syncCorrect = () => {
    const sc = target.scrollDOM;
    /* ① 先测字符（这一次调用同时完成 pending readMeasured）。 */
    const glyph = charScreenBox(ticket.pos, ticket.lineFrom, ticket.ch);
    if (!glyph) return false;
    const delta = glyph.top - ticket.screenTop;
    /* ② 位移近零：提前退出，不去读 scroller 几何。 */
    if (!Number.isFinite(delta) || Math.abs(delta) < 0.5) return false;
    /* ③ 再读 scale / scrollHeight（此时才需要）。 */
    const rect = sc.getBoundingClientRect();
    const scale = rect.height / sc.offsetHeight;
    if (!(Number.isFinite(scale) && scale > 0)) return false;
    const max = Math.max(0, sc.scrollHeight - sc.clientHeight);
    const targetTop = sc.scrollTop + delta / scale;
    /* 顶部边界：滚不动了（目标 < 0 或已在 0），用阅读态专有留白补。
     * delta<0 = 字符在目标之上 ⇒ 需要把内容往下推。
     * 换算：delta 是屏幕 px，留白变量是**未缩放局部 px** ⇒ 除以 zoom；
     * 且**累加**在已有留白之上（部分可滚时前面已滚了一段，这里只补尚缺的局部量）。
     * zoom 只在真的要走留白这条支路时读一次，并在两个用量上复用。 */
    if (ticket.on && delta < -0.5 && targetTop < 0.5) {
      const zoom = readLocalZoom();
      const localNeed = Math.max(0, -delta) / zoom;
      const curLocal = readTopPad();
      const nextLocal = curLocal + localNeed;
      /* 局部量的有效上限：可滚高度换算到局部坐标，避免超出视口无意义地推。 */
      const capLocal = sc.clientHeight / zoom;
      const clamped = Math.min(nextLocal, capLocal);
      if (clamped - curLocal > 0.5) {
        writeTopPad(clamped);
        return true;
      }
      return false;
    }
    const top = Math.max(0, Math.min(max, targetTop));
    if (Math.abs(top - sc.scrollTop) < 0.5) return false;
    try { sc.scrollTop = top; } catch { return false; }
    return true;
  };
  /* ── 后续跨帧确认：原有有界 step（READING_MAX_FRAMES 上限，无定时器）──────
   * 首轮由下方微任务在**一次校正之后**安装；step 自身逻辑不变，
   * 只在顶部边界补差那一处按同一套 zoom 换算（与 syncCorrect 同口径）。 */

  const step = () => {
    if (!valid()) { finish(); return; }
    if (frames++ >= READING_MAX_FRAMES) { finish(); return; }
    target.requestMeasure({ key: readingAnchorMeasureKey,
      read() {
        if (!valid()) return null;
        const sc = target.scrollDOM, rect = sc.getBoundingClientRect();
        const scale = rect.height / sc.offsetHeight;
        if (!(Number.isFinite(scale) && scale > 0)) return null;
        const box = readingCharRect(target, ticket.lineFrom, ticket.ch);
        /* 跨帧拿不到 glyph（虚拟化没渲染该行）：不放弃、也不猜。
         * 改为只定位到**源行**（scrollIntoView 的等价：用 CM 自己的
         * lineBlockAt 高度图把该行滚进视口），不改 selection、可被用户取消。
         * 下一帧再尝试精确对齐。 */
        if (!box) {
          try {
            const blk = target.lineBlockAt(ticket.lineFrom);
            if (blk && Number.isFinite(blk.top) && Number.isFinite(target.documentTop)) {
              const cur = sc.scrollTop;
              const want = cur + (target.documentTop + blk.top - rect.top) / scale;
              const maxR = Math.max(0, sc.scrollHeight - sc.clientHeight);
              const clampTop = Math.max(0, Math.min(maxR, want));
              if (Math.abs(clampTop - cur) >= 1) return { top: clampTop, lineOnly: true };
            }
          } catch { /* 高度图不可用时退回重试 */ }
          return { retry: true };
        }
        /* 用 Range 的 TOP 与捕获时的 TOP 比：两态字号不同也不会引入半字高差。 */
        const nowTop = box.top;
        const delta = nowTop - ticket.screenTop;
        if (!Number.isFinite(delta)) return null;
        const toolbarVar = readToolbarVar();
        /* 相邻帧稳定性：字符 TOP 没动 且 工具栏高度变量没变。 */
        const charStable = prevCharY !== null && Math.abs(nowTop - prevCharY) < 0.5;
        const toolbarStable = prevToolbarVar !== null && toolbarVar === prevToolbarVar;
        prevCharY = nowTop;
        prevToolbarVar = toolbarVar;
        const max = Math.max(0, sc.scrollHeight - sc.clientHeight);
        const targetTop = sc.scrollTop + delta / scale;
        /* 顶端且仍需下移 ⇒ 用顶部留白补（滚动已到 0，物理上无法再上滚）。
         * 换算同首轮：delta 是屏幕 px，留白变量是**未缩放局部 px** ⇒ /zoom，
         * 并在**已有留白**之上累加尚缺量（部分可滚时前面已滚掉一段，只补剩下的）。 */
        if (ticket.on && targetTop < 0.5 && delta < -0.5) {
          const zoom = readLocalZoom();
          const curLocal = readTopPad();
          const localNeed = Math.max(0, -delta) / zoom;
          const capLocal = sc.clientHeight / zoom;
          const needPad = Math.min(curLocal + localNeed, capLocal);
          if (needPad - curLocal > 0.5) {
            return { topPad: needPad };
          }
          /* 留白已给足仍不对齐：说明不是这条边界能解决的，如实收尾。 */
          return { done: true, pinned: true };
        }
        const top = Math.max(0, Math.min(max, targetTop));
        /* 底端且仍需下移（delta > 0）⇒ 滚不动了，用尾部补偿。
         * 只作用于退出方向（!ticket.on）：阅读态本来就有 40vh 尾空。
         * extra 是**累计**的补偿量（叠加在 tailSpacePlugin 的基底之上）。 */
        if (!ticket.on && sc.scrollTop >= max - 0.5 && delta > 0.5) {
          const extra = needExtraBottom(delta);
          if (extra > 0) return { bottomPad: Math.min(extra, sc.clientHeight * 2) };
          return { done: true, pinned: true };
        }
        /* 到达自然边界仍对不齐：如实记录，不再徒劳重试。
         * 符号：delta = now - target。
         *   · 顶端（scrollTop 已 0）：缺的是向上量 ⇒ delta < 0 才说明还没对齐；
         *   · 底端（scrollTop 已 max）：缺的是向下量 ⇒ delta > 0 才说明还没对齐。 */
        const pinned = (sc.scrollTop <= 0.5 && delta < -0.5) ||
          (sc.scrollTop >= max - 0.5 && delta > 0.5);
        const needWrite = Math.abs(delta) >= 0.5 && Math.abs(top - sc.scrollTop) >= 0.5 && !pinned;
        if (!needWrite && charStable && toolbarStable && sinceWrite >= 1) {
          return { done: true, pinned: !!pinned };
        }
        if (!needWrite) return { wait: true };   // 看着对齐但还没稳：再等一帧
        return { top };
      },
      write(value) {
        if (!value || !valid()) { finish(); return; }
        if (value.done) {
          if (value.pinned) ticket.pinnedAtBoundary = true;
          finish(); return;
        }
        if (value.retry || value.wait) { sinceWrite += 1; nextFrame(); return; }
        if (typeof value.topPad === 'number') {
          /* 顶部留白：写变量后必须再测一帧，让排版跟上。 */
          writeTopPad(value.topPad);
          prevCharY = null;
          prevToolbarVar = null;
          sinceWrite = 0;
          if (frames < READING_MAX_FRAMES) nextFrame(); else finish();
          return;
        }
        if (typeof value.bottomPad === 'number') {
          /* 尾部补偿：写**增量**（累计值），写完再测一帧。 */
          bottomExtra = value.bottomPad;
          writeBottomPad(value.bottomPad);
          prevCharY = null;
          prevToolbarVar = null;
          sinceWrite = 0;
          if (frames < READING_MAX_FRAMES) nextFrame(); else finish();
          return;
        }
        /* 同 alignNow：写入延到 measure 循环之后的微任务，避免被 CM 的底部重锚推翻。 */
        const wanted = value.top;
        queueMicrotask(() => {
          if (!valid()) { finish(); return; }
          try { target.scrollDOM.scrollTop = wanted; } catch { finish(); return; }
          prevCharY = null;
          prevToolbarVar = null;
          sinceWrite = 0;
          if (frames < READING_MAX_FRAMES) nextFrame(); else finish();
        });
      },
    });
  };
  /* ── 唯一一次校正：同任务微任务（第一批可见帧之前）─────────────────────────
   * 顺序关键：**先校正、后安装 step**。
   *   · 校正要用「此刻」的字符 box 与 scrollTop，此时布局才是切换后的；
   *   · 若先把 step 的 requestMeasure 排进去，它可能先于校正跑，
   *     读到切换前几何算出的过期绝对值，之后还得用相对补正去抵消。
   * 顶部边界（页首滚不动）由 syncCorrect 内部按 zoom 换算后写留白，无需额外参数。
   * 有界性：本处只调用一次；之后仍是原有 READING_MAX_FRAMES 跨帧确认。 */
  queueMicrotask(() => {
    if (!valid()) { finish(); return; }
    try { syncCorrect(); } catch { /* 单次校正失败不阻断后续有界 step */ }
    prevCharY = null;
    prevToolbarVar = null;
    sinceWrite = 0;
    /* 校正之后才安装首轮 step（见上面的顺序说明）。 */
    step();
  });
}

const checkpointViewportMeasureKey = {};
// Restore the checkpoint viewport after CM's whole measure tail (scroll-anchor
// compensation runs after requestMeasure.write). One microtask, no dispatch/timer/align.
function restoreViewportTail(target, ownedState, top, left) {
  const revision = sourceRevision;
  const serial = commands.serial();
  const viewportSerial = viewportIntent.serial(target);
  const valid = () => view === target && target.state === ownedState && sourceRevision === revision && commands.serial() === serial && viewportIntent.serial(target) === viewportSerial && target.dom.isConnected;
  target.requestMeasure({
    key: checkpointViewportMeasureKey,
    read: valid,
    write(ok) {
      if (!ok || !valid()) return;
      queueMicrotask(() => {
        if (!valid()) return;
        target.scrollDOM.scrollTop = top;
        target.scrollDOM.scrollLeft = left;
      });
    },
  });
}
function checkpointDocument() {
  const target = view, ticket = commands.capture();
  if (!target || !ticket) return null;
  const state = target.state, revision = sourceRevision, pendingComposition = composingDirty;
  const top = target.scrollDOM.scrollTop, left = target.scrollDOM.scrollLeft;
  let active = true;
  queueMicrotask(() => { active = false; });
  return {
    commit() { if (!active || view !== target) return false; active = false; return true; },
    rollback() {
      if (!active || view !== target) return false;
      active = false; commands.invalidate(); deactivateCellOverlay();
      const suppressed = suppressChange; suppressChange = true;
      let rebuilt = false;
      try { if (target.state !== state) { target.setState(state); rebuilt = true; } }
      finally { sourceRevision = revision; composingDirty = pendingComposition; suppressChange = suppressed; }
      target.scrollDOM.scrollTop = top; target.scrollDOM.scrollLeft = left;
      // Auxiliary view failures cannot prevent restoration of the source state.
      try { window.mpSplit?.mirror(state); } catch (error) { console.error('[document] mirror restore', error); }
      try { scheduleTableChrome(); positionTableBar(); } catch (error) { console.error('[document] chrome restore', error); }
      commands.resume(ticket, { intent: false });
      if (rebuilt) restoreViewportTail(target, target.state, top, left);
      return true;
    },
  };
}

/* ══ β2 表格工具栏（光标入表浮出）══
 *  形态照 Typora 实测（4 槽：▦ 表格菜单 / ≡左 ≡中 ≡右 / ⋮ 更多 / 🗑 删除表格）；
 *  实现纪律（`BETA-UI.md` §2 + `REVIEW-BETA.md` §5 的更正）：
 *   · 装在 `boot()` 里（**不做成 ViewPlugin**）：分屏从视图用最小 state 现场建视图，
 *     做成扩展会让从视图也多一条（B7 的正确红侧是"挪进共享扩展数组"）；
 *   · 按钮一律 `pointerdown + mousedown` 双绑 + `preventDefault`（**不用 click**）：
 *     用 click ⇒ 覆盖层先 blur ⇒ 活动格被清 ⇒ 命令报"光标不在表格内"；
 *     触屏上兼容 mousedown 来得太晚（blur 已经发生）⇒ 必须补 pointerdown，且处理体幂等；
 *   · `tabindex="-1"`：不让正文按 Tab 把焦点甩进悬浮条；
 *   · 定位三规则（贴表头上沿外侧 → 上方不够翻到表格下方 → 表头出视口则隐藏）；
 *     `topLimit` 取**顶部工具岛的真实底沿**（`getBoundingClientRect().bottom`），
 *     不是 token + 4（岛是 `top: 6px`，token 只有高度 ⇒ 少 6px 会盖住岛的下沿）；
 *   · 双开/大纲停靠都不产生事务与滚动 ⇒ 靠 `ResizeObserver(view.dom)` 跟随（两者的几何都变）；
 *   · z-index 48（> 覆盖层 30、< .mp-pop 60 / .mp-complete 50）；阅读模式必须藏。
 *  每键成本：状态键只在既有 updateListener 里算（只读两个 field + 二分），无 DOM 读写；
 *  只有状态键变化时才动 DOM（display / 4 个 class）。 */
let tableBar = null;
let tableBarKey = "";
let tableBarVisible = false;
/* 【C10】仅 source 活跃期间的几何失效缓存：保存 state.doc 的 Text 引用（不可变对象，
   任何 docChanged 必换引用 ⇒ 同长替换/换行改高也能失效），不存整串 source、不存
   hash/docLen/长度替代。source 结束（→null / 目标表消失 / 阅读态）即清回 null；
   无 source 的普通热路径零比较、零扫描。 */
let tableBarSourceText = null;
/** 当前表 + 当前列对齐（只读；活动格优先 —— 点格不落 CM 选区）。 */
function tableBarTarget() {
  if (!view) return null;
  const state = view.state;
  const tables = tableTablesOf(state);
  if (!tables.length) return null;
  const active = state.field(activeCellField, false);
  const rowFrom = active ? active.rowFrom : state.selection.main.head;
  const tb = tables.find((t) => rowFrom >= t.from && rowFrom <= t.to);
  if (!tb) return null;
  let col = active ? active.col : 0;
  if (!active) {
    const line = state.doc.lineAt(state.selection.main.head);
    const ranges = cellRangesOf(line);
    for (let i = 0; i < ranges.length; i++) if (state.selection.main.head >= ranges[i][0]) col = i;
  }
  return { table: tb, col, align: (tb.aligns && tb.aligns[col]) || null, rowFrom: active ? active.rowFrom : tb.headerBlock.from };
}
/** 【editing-3616·B 被当表头】浮动条表格菜单的命令锚点：把"同一张表里当前真实选中的那一格"
 *  换算成格内一个真实文档位置（与右键菜单 anchorPosInCell 同一口径；表格是 block widget，
 *  点格不落 CM 选区，所以必须**活动格优先**——按 rowFrom/col 的归属与坐标定位，绝不按文本
 *  内容定位：重复内容行/列（B 行第 2 列与 A 行相同）在文本上无法区分，坐标上永远是唯一格）。
 *  activeCell 来自 activeCellField（其 update 已在 doc 变化时 mapPos、行消失时收场 ⇒ 归属始终当前）。
 *  无活动格时退 CM 光标所在行（commit 后 resume 会把选区放回刚提交的那一格 ⇒ 仍是真实目标；
 *  分隔行没有自己的格，与 tableTargetOf 同口径归并到表头行）。光标也不在该表内 ⇒ 返回 null，
 *  调用方退回 table.from 兜底——这只对纯表级操作（复制表格/删除表格）合法：它们对表内位置不敏感。
 *  返回值恒落在选中格区间 [cr[0], cr[1]] 内：非空格＝内容首字符处，空格＝区间起点。 */
function tableMenuAnchorPos(state, table, activeCell) {
  if (!state || !table) return null;
  const inTable = (pos) => pos >= table.from && pos <= table.to;
  let rowFrom = null, col = 0;
  if (activeCell && Number.isFinite(activeCell.rowFrom) && inTable(activeCell.rowFrom)) {
    rowFrom = activeCell.rowFrom; col = activeCell.col;
  } else {
    const head = state.selection.main.head;
    if (!inTable(head)) return null;
    let line = state.doc.lineAt(head);
    if (isSeparatorBody(line.text.slice(tableLead(line.text).off)) && line.number > 1) line = state.doc.line(line.number - 1);
    rowFrom = line.from;
    const ranges = cellRangesOf(line);
    for (let i = 0; i < ranges.length; i++) if (head >= ranges[i][0]) col = i;
  }
  const line = state.doc.lineAt(rowFrom);
  if (line.from !== rowFrom) return null;
  const ranges = cellRangesOf(line);
  if (!ranges.length) return null;
  const cr = ranges[Math.max(0, Math.min(col, ranges.length - 1))];
  if (!cr) return null;
  return Math.max(cr[0], Math.min(cr[0] + 1, cr[1]));
}
/** 表格浮动条的列对齐图标：原生内联 SVG，三条横线＝长-短-长（上下等长 16，中间约 2/3＝10.67），
 *  短线分别齐左 / 居中 / 齐右；线色走 currentColor（跟随主题明暗与激活态），不引图标字体。
 *  按钮只放图标 —— 文字语义留在 title 与 aria-label 上（图标本身 aria-hidden）。 */
function tableAlignIcon(align) {
  const shortX = align === "center" ? 6.6667 : align === "right" ? 9.3333 : 4;
  return '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">'
    + '<path d="M4 6h16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'
    + '<path d="M' + shortX + ' 12h10.6667" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'
    + '<path d="M4 18h16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'
    + '</svg>';
}
function ensureTableBar() {
  if (tableBar && tableBar.isConnected) return tableBar;
  const bar = document.createElement("div");
  bar.className = "mp-table-bar";
  bar.style.display = "none";
  const mkBtn = (label, title, fn) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "mp-tb-item mp-table-bar-item";
    b.tabIndex = -1;
    b.textContent = label;
    b.title = title;
    b.dataset.mpBar = title;
    let lastFire = 0;
    /* ⚠️ 触屏上**只绑 mousedown 不够**：浏览器在 touchend 之后才补发兼容鼠标事件，而"点空白/按钮"
       引发的焦点转移与 blur 在这之前就发生了 —— 覆盖层 blur ⇒ 活动格被清 ⇒ 命令报"光标不在表格内"。
       所以三条都绑（touchstart 要 passive:false 才能真正 preventDefault），并用 350ms 去重保证幂等
       （pointerdown/mousedown 会跟着 touchstart 一起到；🗑 这类命令绝不能被跑两次）。 */
    const fire = (e) => {
      e.preventDefault(); e.stopPropagation();
      const now = Date.now();
      if (now - lastFire < 350) return;
      lastFire = now;
      captureBarAnchor();     // ⚠️ 必须**先捕获目标**（触屏上 blur 可能紧接着就来）
      fn(b, e);
    };
    b.addEventListener("touchstart", fire, { passive: false });
    b.addEventListener("pointerdown", fire);
    b.addEventListener("mousedown", fire);
    return b;
  };
  /* 【2026-10-10】开表格菜单的唯一入口：把**浮动条当前那张表**的锚点位置一起传过去。
     为什么必须传：表格是 block widget —— 点它**不会**移动 CM 光标，菜单项里 tableAt(光标) 因此必空、
     直接静默 return（哨兵实测：点完「复制表格（可粘 Excel）」剪贴板里还是哨兵值），
     用户粘出来就是"上一个内容"（他剪贴板里恰好是截图时，Excel 里就出现一张整窗图）。
     传了锚点，菜单项就能定位到正确的表。
     【editing-3616·B 被当表头】改前一律传 table.from（＝表头行首、第 1 列）⇒ tableOperation 用
     lineAt(pos) 反推 rowIdx/colIdx 恒得 (表头行, 0)：B 行「上方插入行」被拒"表头行上方插不了行"
     （table-ime-before-a/b，两臂候选都正确提交在 B 仍插不了行）；第 2 列上「删除本列」删掉的是
     第 1 列 ID/A/B 且已落盘（column-before 真实破坏性反例）；移动/删除行同样会指向表头行。
     现在锚到 tableMenuAnchorPos 换算出的"当前真实选中格"的格内位置（活动格优先，坐标定位）；
     取不到（无活动格且光标不在表内）才退 table.from——纯表级操作（复制/删表）对表内位置不敏感，
     保持原行为。菜单侧既有 ticket 冻结校验（doc/epoch 同一性）与右键路径原样保留。 */
  const openTableMenu = (b) => {
    // Resolve the toolbar table only after committing its active cell.
    if (!commands.capture()) return;
    const r = b.getBoundingClientRect();
    let tf = null;
    try {
      const t = tableBarTarget();
      if (t && t.table) {
        tf = t.table.from;
        const anchored = tableMenuAnchorPos(view.state, t.table, view.state.field(activeCellField, false));
        if (anchored != null) tf = anchored;
      }
    } catch { /* 取不到就退化为原行为 */ }
    try { window.mpExtras?.tableMenuAt?.({ clientX: r.left, clientY: r.bottom + 2 }, tf); } catch (e) { console.error("[mp] 表格菜单失败：", e); }
  };
  const left = document.createElement("div"); left.className = "mp-table-bar-l";
  const right = document.createElement("div"); right.className = "mp-table-bar-r";
  left.appendChild(mkBtn("▦", "表格操作", (b) => {
    openTableMenu(b);
  }));
  /* 三档列对齐：图标-only（16px，三条长度互不相同的横线）；命中区仍是 .mp-tb-item 既有的 26×24，
     文字语义放 title / aria-label，aria-pressed 随当前列对齐同步（见 positionTableBar）。 */
  const alignBtn = (title, align) => {
    const b = mkBtn("", title, () => withTableBarTarget(() => window.mpExtras?.setAlign?.(align)));
    b.classList.add("mp-table-align");
    b.innerHTML = tableAlignIcon(align);
    b.setAttribute("aria-label", title);
    b.setAttribute("aria-pressed", "false");
    return b;
  };
  left.appendChild(alignBtn("本列左对齐", "left"));
  left.appendChild(alignBtn("本列居中", "center"));
  left.appendChild(alignBtn("本列右对齐", "right"));
  right.appendChild(mkBtn("⋮", "更多表格操作", (b) => {
    openTableMenu(b);
  }));
  right.appendChild(mkBtn("🗑", "删除表格", () => withTableBarTarget(() => window.mpExtras?.tableOp?.('table-delete'))));
  bar.appendChild(left); bar.appendChild(right);
  (view ? view.dom : document.body).appendChild(bar);
  tableBar = bar;
  return bar;
}
/** 【陈旧选区 / 触屏】按下时把目标格**捕获成状态**（与右键菜单的 menuAnchor 同款形状）：
 *  触屏上"点空白/按钮"引发的焦点转移与 blur 可能先于兼容 mousedown 到达 ⇒ 命令执行时活动格已经没了。
 *  捕获之后命令锚的是"被按的那一格"，与覆盖层是否还活着解耦（B4 的红侧因此改成"注掉目标捕获"）。 */
let barAnchor = null;
function captureBarAnchor() {
  barAnchor = null;
  if (!view) return;
  const active = view.state.field(activeCellField, false);
  if (active) {
    const line = view.state.doc.lineAt(active.rowFrom);
    const ranges = cellRangesOf(line);
    const r = ranges[Math.max(0, Math.min(active.col, ranges.length - 1))];
    if (r) { barAnchor = { rowFrom: active.rowFrom, col: active.col, from: r[0], to: r[1] }; return; }
  }
  const head = view.state.selection.main.head;
  const line = view.state.doc.lineAt(head);
  const ranges = cellRangesOf(line);
  let col = 0;
  for (let i = 0; i < ranges.length; i++) if (head >= ranges[i][0]) col = i;
  const r = ranges[col];
  if (r && tableTablesOf(view.state).some((t) => line.from >= t.from && line.to <= t.to)) barAnchor = { rowFrom: line.from, col, from: r[0], to: r[1] };
}
/** 命令前把 CM 选区落进**捕获到的**那一格（而不是"当前活动格"）。 */
function withTableBarTarget(fn) {
  if (!view) return;
  try {
    const anchor = barAnchor;
    if (anchor) {
      const cur = view.state.selection.main;
      if (!(cur.head >= anchor.from && cur.head <= anchor.to)) view.dispatch({ selection: EditorSelection.cursor(anchor.from) });
    } else {
      captureBarAnchor();
      if (barAnchor) {
        const cur = view.state.selection.main;
        if (!(cur.head >= barAnchor.from && cur.head <= barAnchor.to)) view.dispatch({ selection: EditorSelection.cursor(barAnchor.from) });
      }
    }
    fn();
  } catch (e) { console.error("[mp] 工具栏命令失败：", e); }
  barAnchor = null;
  positionTableBar();
}
function positionTableBar(ctx) {
  if (!view) return;
  /* 【C10】内部上下文严判：仅当绑定当前 view、state 一致且确带 target 与**已读**
     source 时复用（schedule 传入，避免第二次 field 读）。window resize 传进来的
     Event 不满足 view/state 严判 ⇒ 整体走旧解析；绝不把 Event.target 当表格目标。 */
  let t = null, source = null;
  if (ctx && typeof ctx === "object" && ctx.view === view && ctx.state === view.state &&
      Object.prototype.hasOwnProperty.call(ctx, "target") &&
      Object.prototype.hasOwnProperty.call(ctx, "source") &&
      ctx.target && ctx.target.table && ctx.source !== undefined) {
    t = ctx.target; source = ctx.source;
  } else {
    t = tableBarTarget();
    source = tableBarReadSource(t);
  }
  if (!t || document.documentElement.dataset.mpReading === "1") { hideTableBar(); return; }
  const bar = ensureTableBar();
  const headFrom = t.table.headerBlock.from;
  const th = view.contentDOM.querySelector(`.mp-row th[data-mp-row="${headFrom}"], .mp-row td[data-mp-row="${headFrom}"]`);
  if (!th) { hideTableBar(); return; }
  const wrap = th.closest(".mp-table-wrap") || th;
  const hr = wrap.getBoundingClientRect();
  const vh = window.innerHeight || 800;
  /* 规则 3：表头与视口不相交 ⇒ 隐藏（状态不变，滚回来就回来） */
  if (hr.bottom <= 0 || hr.top >= vh) { hideTableBar(); return; }
  bar.style.display = "flex";
  tableBarVisible = true;
  const barH = bar.getBoundingClientRect().height || 34;
  const tokenH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--mp-toolbar-h")) || 32;
  const island = document.querySelector(".mp-toolbar");
  const topLimit = (island && island.getBoundingClientRect().bottom ? island.getBoundingClientRect().bottom : tokenH) + 4;
  /* 【整表 rect·task-10】一张表在 DOM 里是**多个** .mp-table-wrap（实测 2 个：表头段 + 表体段），
     而 th.closest(...) 只拿到表头段 ⇒ 必须聚合。判"属于本表"用**源码区间**：data-mp-row 存的是
     源码 offset（上面 th 的查询用的就是 headerBlock.from），本表区间 = t.table.from .. t.table.to。 */
  const segs = [];
  let tr = { top: hr.top, bottom: hr.bottom, left: hr.left, right: hr.right };
  let haveSeg = false;
  for (const el of view.contentDOM.querySelectorAll(".mp-table-wrap")) {
    const cell = el.querySelector("[data-mp-row]");
    if (!cell) continue;
    const rf = Number(cell.getAttribute("data-mp-row"));
    if (!Number.isFinite(rf) || rf < t.table.from || rf > t.table.to) continue;
    const r = el.getBoundingClientRect();
    segs.push(el);
    if (!haveSeg) { tr = { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; haveSeg = true; }
    else {
      tr.top = Math.min(tr.top, r.top); tr.bottom = Math.max(tr.bottom, r.bottom);
      tr.left = Math.min(tr.left, r.left); tr.right = Math.max(tr.right, r.right);
    }
  }
  if (!haveSeg) segs.push(wrap);
  /* 【C10·源码行并入几何】仅当 source 与当前表闭端点相交才启用。只枚举当前
     view.contentDOM 的 .cm-line；posAtDOM 捕获失败/位置不在“当前表 ∩ source 范围”
     的不收；排除含/位于 .mp-table-wrap 的行（表 widget 自身），但不禁合法 inline
     widget；只认有限正高的真实 rect。raw 行**只并 top/bottom**——绝不改 left/right
     （超长 raw 行不得把工具条拉宽）。raw 节点并入 segs 后去重、按真实 DOM 顺序排序，
     首末端点交给下方原 findLine（避免 widget-only 端点撞 60 guard）。生产循环不设
     诊断的 8 行上限，覆盖当前表全部实际挂载的合格源码行。 */
  if (source && source.from <= t.table.to && source.to >= t.table.from) {
    const lo = Math.max(source.from, t.table.from), hi = Math.min(source.to, t.table.to);
    const insideWrap = (el) => { if (el.querySelector(".mp-table-wrap")) return true; for (let a = el; a && a !== view.contentDOM; a = a.parentElement) if (a.classList && a.classList.contains("mp-table-wrap")) return true; return false; };
    const rawNodes = [];
    for (const el of view.contentDOM.querySelectorAll(".cm-line")) {
      if (insideWrap(el)) continue;
      let p = null;
      try { p = view.posAtDOM(el, 0); } catch { continue; }
      if (p == null || p < lo || p > hi) continue;
      const r = el.getBoundingClientRect();
      if (!Number.isFinite(r.top) || !Number.isFinite(r.bottom) || !(r.height > 0)) continue;
      rawNodes.push(el);
      tr.top = Math.min(tr.top, r.top);
      tr.bottom = Math.max(tr.bottom, r.bottom);
    }
    if (rawNodes.length) {
      const merged = Array.from(new Set(segs.concat(rawNodes)));
      merged.sort((a, b) => (a === b ? 0 : (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1));
      segs.length = 0; segs.push(...merged);
    }
  }
  /* 取"**表外**的正文行"：height > 0 且 posAtDOM 落在本表源码区间之外。
     不这么筛会取到**本表自己的行**（CM6 里表格源码行仍是 .cm-line、被 widget 折成零高且紧贴表格）
     ⇒ 间距恒 0 ⇒ 分支判断全废。只"跳过非 .cm-line"不够，实测反例已记。 */
  const findLine = (start, dir) => {
    let n = start, guard = 0;
    while (n && guard++ < 60) {
      n = dir > 0 ? n.nextElementSibling : n.previousElementSibling;
      if (!n) return null;
      if (!n.classList || !n.classList.contains("cm-line")) continue;
      if (n.getBoundingClientRect().height <= 0) continue;
      let p = null;
      try { p = view.posAtDOM(n, 0); } catch { }
      if (p != null && p >= t.table.from && p <= t.table.to) continue;
      return n;
    }
    return null;
  };
  const srect = view.scrollDOM.getBoundingClientRect();
  const prevLine = findLine(segs[0], -1);
  const nextLine = findLine(segs[segs.length - 1], +1);
  /* 【上方可用·2026-10-09 二次修】= 表顶 − **上文行.bottom**（就是判据要求的那段"行与表之间"的空隙）。
     改前写的是 表顶 − 行.top（= gap + 行高），**比判据松了一个行高** ⇒ 只要
     gap ∈ [barH+6−行高, barH+6)（本机约 14.8–40px）就会走"上方"而压住那一行：
     对抗复核实测夹具 I（块公式行紧贴表格上方、gap=25.84）⇒ 条 ∩ 该行 = 815×14.16 px²（150% 更大）。
     为什么不能"放到那一行之上"：紧贴布局里该行的 top 就是上一块的 bottom，放上去只会压住更上面一行。
     无上文行 ⇒ 表顶 − 内容区顶（文首实测 50）。空行一律按"被占用"处理（保守取严）。 */
  const gapAbove = prevLine ? (tr.top - prevLine.getBoundingClientRect().bottom) : (tr.top - srect.top);
  const spaceBelow = nextLine ? (nextLine.getBoundingClientRect().top - tr.bottom) : (srect.bottom - tr.bottom);
  /* 双上限：既要放得下，也**不许钻进工具岛**（topLimit = 工具岛下沿 + 4，恒保留）。 */
  const spaceAboveIsland = tr.top - topLimit;
  let top;
  /* 【表格浮动条·2026-10-09 用户要求】改前分支 3 会**压在表头文字上**（用户报"还是遮挡"）。
     现在三条分支都优先"表头上方"：放得下就留 4px 间距；放不下就贴着表头（允许压住上一行空白），
     只有"表格上方连 topLimit 都不够"时才退到表格下方。barH 也变小了（22px），遮挡面进一步缩小。 */
  if (Math.min(gapAbove, spaceAboveIsland) >= barH + 4) {
    top = tr.top - barH - 4;                    /* 分支 1：表头上方，留 4px */
  } else if (spaceAboveIsland >= 2) {
    top = Math.min(tr.top - 2, tr.top - barH);  /* 分支 2：紧贴表头（宁可压上一行，不压表头） */
    if (top < topLimit) top = topLimit;
  } else if (spaceBelow >= barH + 4) {
    top = tr.bottom + 4;                        /* 分支 3：上方实在没位置 ⇒ 表格下方 */
  } else {
    top = Math.max(Math.min(tr.top - 2, vh - barH - 4), topLimit);   /* 兜底：仍尽量贴表头上沿 */
  }
  if (top < topLimit) top = topLimit;
  /* 【浮条不遮表头·2026-10-10（zoom-extremes 族）】上面三条分支都优先"表头上方"✓，但**表格顶已滚到
     钳制线之上**时，分支 2 与兜底都会把 top 抬回 topLimit ⇒ 浮条**正好压在表头文字上** ✗
     （实测 200% 遮挡 1122px²、300% 3328px² ✗）。这里按最终 top 复算浮条矩形：与表头相交 ⇒
     **不隐藏、而是退到表格下方**（复用分支 3 的口径 `tr.bottom + 4` ✓）—— 表顶贴视口顶时恰恰是
     用户最可能要操作表格的时候，隐藏等于丢功能 ✗；只有下方也放不下时才隐藏 ✓。 */
  if (top + barH > hr.top + 0.5 && top < hr.bottom - 0.5) {
    const belowTop = tr.bottom + 4;
    if (belowTop + barH <= vh && belowTop >= topLimit) top = belowTop;
    else { hideTableBar(); return; }
  }
  /* 【zoom 轴·task-10】bar 的 offsetParent 就是被 --mp-zoom 缩放的 .cm-editor（实测）
     ⇒ left/top/width 都要 ÷ z 才落进它的局部坐标系；zoom=100% 时是空操作。
     width 不换算的后果实测过：150% 下 style 写 790.5 ⇒ 视觉 1185.75，比表宽出 395.25px。 */
  const z = mpZoomOf(view.dom);
  const hostRect = view.dom.getBoundingClientRect();
  bar.style.left = ((tr.left - hostRect.left) / z) + "px";
  bar.style.width = (Math.max(180, tr.right - tr.left) / z) + "px";
  bar.style.top = ((top - hostRect.top) / z) + "px";
  /* 高亮：与本列对齐一致的那个槽位（class 给 CSS；aria-pressed 给读屏/键盘用户）。
     只同步带 aria-pressed 的按钮（三个对齐按钮）；▦ / ⋮ / 🗑 原样不动。 */
  const map = { left: "本列左对齐", center: "本列居中", right: "本列右对齐" };
  const want = map[t.align] || null;
  bar.querySelectorAll(".mp-table-bar-item").forEach((b) => {
    const active = !!want && b.dataset.mpBar === want;
    b.classList.toggle("is-active", active);
    if (b.hasAttribute("aria-pressed")) b.setAttribute("aria-pressed", String(active));
  });
}
function hideTableBar() {
  if (tableBar && tableBar.style.display !== "none") tableBar.style.display = "none";
  tableBarVisible = false;
}
/** 安全读 C8 source 范围：目标缺失/阅读态不读；仅当 C8 的 tableSourceRangeField
 * 真实存在（typeof 守卫，C8-off 时该 const 已随其 hunk 逆撤而消失）才读，且用
 * field(..., false)——未注册不抛错。读不到一律 null，绝不回退猜读 separator 字段。
 * 与当前表按闭端点相交才由调用方启用；正常 cell/table owner 下 source=null 保持原行为。 */
function tableBarReadSource(t) {
  if (!t || !view || document.documentElement.dataset.mpReading === "1") return null;
  try {
    if (typeof tableSourceRangeField !== "undefined") {
      const value = tableEffectiveSource(view.state);
      if (value && Number.isFinite(value.from) && Number.isFinite(value.to) &&
          value.from <= t.table.to && value.to >= t.table.from) return { from: value.from, to: value.to };
    }
  } catch { /* 读不到就按无 source 处理 */ }
  return null;
}
/** 状态键（不含文档长度/内容哈希/时间）—— 变了才动 DOM，键不变时一个字节都不碰。
 * 【C10】键尾追加 active-source 的 from/to；仅 source 活跃时做 O(1) 的 state.doc
 * Text 引用比较——同长替换/换行改变几何也必须失效（docLen/hash/from-to 都不够）。
 * source→null / 目标表消失 / 阅读态退出活跃 source 时：清 Text 引用，且**不得**
 * 清完缓存又因旧 base 键相同提前 return —— 显式清 tableBarKey 强制走一次原定位/隐藏。
 * 已读 source 经内部上下文传给 positionTableBar，避免第二读；目标表存在时至多一次
 * 安全可选 field 读；t=null 普通热路径零 field 读、零扫描。 */
function scheduleTableChrome() {
  if (!view) return;
  if (view.state.field(tablePointerFreezeField, false)?.cellDrag) {
    if (tableBarVisible) { hideTableBar(); tableBarKey = ""; }
    return;
  }
  const t = tableBarTarget();
  const reading = document.documentElement.dataset.mpReading === "1";
  const source = reading ? null : tableBarReadSource(t);
  const key = t ? [t.table.headerBlock.from, t.col, t.align || "", reading ? "r" : "",
    source ? "s" + source.from + "-" + source.to : ""].join(":") : "none";
  if (source) {
    if (tableBarSourceText !== view.state.doc) tableBarKey = "";
    tableBarSourceText = view.state.doc;
  } else {
    if (tableBarSourceText !== null) tableBarKey = "";
    tableBarSourceText = null;
  }
  if (key === tableBarKey) return;
  tableBarKey = key;
  positionTableBar(t ? { target: t, source, view, state: view.state } : undefined);
}
function installTableBar(v) {
  ensureTableBar();
  // The master scroll listener installed in boot handles both surfaces once.
  /* 双开/大纲停靠/toggle 都不产生事务与滚动 ⇒ 用 ResizeObserver 盯编辑面几何跟随 */
  try { if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => positionTableBar()).observe(v.dom); } catch { /* 兜底：window resize */ }
  window.addEventListener("resize", positionTableBar);
  scheduleTableChrome();
  return { position: positionTableBar, schedule: scheduleTableChrome, visible: () => tableBarVisible,
    geometry: () => {
      const owner = tableGeometryObservers.get(v);
      return { targets: owner?.nodes.size || 0, deliveries: owner?.deliveries || 0, placements: owner?.placements || 0,
        cachedRows: owner?.recent.size || 0, epoch: owner?.epoch ?? null };
    } };
}

/* 【行内代码胶囊·独立 viewport ViewPlugin·2026-11-14】
   读 syntaxTree 的 InlineCode，取首尾两个 CodeMark 之间的内容，用一条复用的 mark
   从 outerDecorations 提供（优先级垫底）⇒ 胶囊包住语法高亮的 token span，保持整段，
   不会在 span 接缝处叠加内边距。只在文档/视口/树变化时重建，纯选区移动不重算；
   visibleRanges 已排序，用上一个 InlineCode 起点去重，跨可见区间不重复收。 */
const inlineCodePill = Decoration.mark({ class: "mp-inline-code-capsule" });
const inlineCodeCapsuleDeco = (view) => {
  const tree = syntaxTree(view.state);
  if (!tree) return Decoration.none;
  const ranges = [];
  let lastFrom = -1;
  for (const { from, to } of view.visibleRanges) {
    tree.iterate({ from, to, enter(node) {
      if (node.name !== "InlineCode") return;
      if (node.from <= lastFrom) return false;
      lastFrom = node.from;
      const open = node.node.firstChild, close = node.node.lastChild;
      if (!open || open === close || open.name !== "CodeMark" || close.name !== "CodeMark") return false;
      if (close.from > open.to) ranges.push(inlineCodePill.range(open.to, close.from));
      return false;
    } });
  }
  return ranges.length ? Decoration.set(ranges, true) : Decoration.none;
};
const inlineCodeCapsule = ViewPlugin.fromClass(class {
  constructor(view) {
    this.tree = syntaxTree(view.state);
    this.decorations = inlineCodeCapsuleDeco(view);
  }
  update(update) {
    const tree = syntaxTree(update.state);
    if (!update.docChanged && !update.viewportChanged && tree === this.tree) return;
    this.tree = tree;
    this.decorations = inlineCodeCapsuleDeco(update.view);
  }
}, {
  provide: plugin => EditorView.outerDecorations.of(view =>
    view.plugin(plugin)?.decorations || Decoration.none),
});

function initialDocument(text) {
  if (!/^\uFEFF?---(?:[ \t]*\r?\n)/.test(text)) return {doc:text};
  const doc = Text.of(text.split(/\r\n?|\n/));
  const header = frontMatterOf(doc);
  // An unopened document starts in its body. Restored selections and later
  // remote edits use their own positions, including positions inside YAML.
  return header && header.to < doc.length ? {doc, selection:{anchor:header.to + 1}} : {doc};
}
function boot(content) {
  if (view) return;
  installZoomWrap();     // 【缩放解耦】先给 #editor 套一层缩放外壳（工具栏/状态栏在 body 上，不在里面）
  applyEnginePrefs();    // 缩放/岛尺寸/版心/状态栏四件套：装编辑器之前先把 token 写好（首帧即正确）
  if (!document.querySelector(".mp-statusbar")) buildStatusBar();
  const asyncSyntax = createAsyncMarkdown(new Language(markdownLanguage.data,
    markdownLanguage.parser.configure(frontMatterSyntax), [], markdownLanguage.name));
  /* Copied text followed immediately by a Ctrl/Cmd+click is overwhelmingly
     an attempt to place the caret at the paste target, not an intentional
     multi-cursor add: users often keep Ctrl down after Ctrl+C and click the
     destination. CM6's default Ctrl+click then adds a second selection; the
     next paste fills both ranges and one keystroke edits two lines.
     Treat the first click while the same modifier is still held from a copy
     as a normal click. A deliberate multi-cursor (Ctrl+click without copying,
     or after releasing/re-pressing the modifier) is untouched. */
  let modHeld = false, copyHeldMod = false;
  const isMacPlatform = /Mac|iPhone|iPad/.test(navigator.platform || '');
  const modifierKey = event => event.key === 'Control' || event.key === 'Meta';
  document.addEventListener('keydown', event => {
    if (modifierKey(event)) modHeld = true;
  }, true);
  document.addEventListener('keyup', event => {
    if (!modifierKey(event)) return;
    modHeld = false;
    copyHeldMod = false;
  }, true);
  document.addEventListener('copy', () => { copyHeldMod = modHeld; }, true);
  document.addEventListener('mouseup', event => {
    if (event.button === 0) copyHeldMod = false;
  }, true);
  let imeTableRelocate = null;
  /* Composition that starts on/inside an inline or block math region. The
     region session holds editing state through compose transactions; this
     context is only for the post-composition projection refresh, because the
     caret has moved past the formula boundary by commit time and therefore no
     longer appears in the normal selection candidate set. */
  let mathComposition = null;
  view = new EditorView({
    state: EditorState.create({
      ...initialDocument(content),
      extensions: documentExtensions = [
        markdownContext,
        frontMatterView,
        documentLinkGestures(href => post('openLink', href), () => copyHeldMod),
        editPlan,
        mathCompletion(), // Open candidates have priority over structural Enter/Tab.
        asyncSyntax.extension, // Prepare native tree queries before basicSetup; math candidates stay first.
        basicSetup,
        compositionPointerSelection(state => state.field(regionIndexField, false)?.epoch),
        EditorState.transactionExtender.of(tr => {
          const ctx = imeTableRelocate;
          if (!ctx || !tr.docChanged || !tr.isUserEvent('input.type.compose') ||
              !ownsTableComposition(ctx) || tableCompositionText(ctx, tr.newDoc) === null) return null;
          return { annotations: Transaction.addToHistory.of(false) };
        }),
        readingCompartment.of([]),          // 阅读模式：真只读（D-01）
        asyncSyntax.withMixedSupport(markdown({
          addKeymap: false,
          base: asyncSyntax.language,
          // 代码围栏语法着色（2.3.3 hljs 对齐）。【复判实锤】lang-markdown 的
          // getCodeParser 走 found.support（LanguageSupport）——load 返回裸
          // StreamLanguage 首解析无 token、二解析抛 TypeError 截断语法树。
          // 一律用 support 静态挂载。
          codeLanguages: [
            LanguageDescription.of({ name: "python", alias: ["py"], support: new LanguageSupport(StreamLanguage.define(python)) }),
            LanguageDescription.of({ name: "javascript", alias: ["js", "jsx"], support: new LanguageSupport(StreamLanguage.define(javascript)) }),
            LanguageDescription.of({ name: "json", support: new LanguageSupport(StreamLanguage.define(json)) }),
            LanguageDescription.of({ name: "css", support: new LanguageSupport(StreamLanguage.define(css)) }),
            LanguageDescription.of({ name: "shell", alias: ["bash", "sh"], support: new LanguageSupport(StreamLanguage.define(shell)) }),
            LanguageDescription.of({ name: "xml", alias: ["html"], support: new LanguageSupport(StreamLanguage.define(xml)) }),
          ],
        }), true, { staticCodeHTML: true }),
        syntaxHighlighting(mdHighlight),
        mathDecorations, // 派生层（行内）：selection+预计算 spans → 投影/源码切换＋编辑浮动预览
        mathSpansField, // 数据层：仅文档变化时重扫（选区变化零重扫）
        blockMathField, // 块级投影：StateField 直供（须排在 mathSpansField 之后——update 读其 spans）
        mathFencePointerSelection,
        headingDecorations, // 标题井号投影：光标入行显源码、离行隐藏（编辑态）
        readingHeadingDecorations, // 阅读态：井号恒隐藏，不随选区翻转（只此一条，与上面同源数据）
        lineStylesField, // 行级样式数据层（标题/围栏/引用，仅文档变化重扫）
        tableDataField, // 表数据层（窄字段；非结构不触表时身份稳定 ⇒ 跳过整条 compute）
        lineClassDecorations, // 行类派生（mp-h1..h6/mp-code/mp-quote → telari 版式）
        mermaidBlocksField, // 【mermaid·2026-10-11】图表块数据层（仅文档变化且含结构字符时重扫）
        mermaidDecorations, // 【mermaid】块级投影：光标入块显源码、离块渲染图表
        markdownFenceBlocksField, // 【Markdown 围栏】仅显式 md/markdown 的已闭合块
        publicAnnotationsField, // 【3.6.21】公开文法注释/代码区间（state field 必须注册；须在 mathSpansField 后）
        inlineMarksField, // 行内标记数据层（**/`/~~/链接，仅文档变化重扫；须在 mathSpansField 后）
        regionIndexField,
        regionSessionField,
        markdownFenceDecorations, // 【Markdown 围栏】region + selectionTouchesRegion → 整块原位预览
        protectImagePayloads(regionIndexField, transaction => imageRemoval.filter(transaction), () => suppressChange),
        imageSessionField,
        liveHistoryGuard.historyGuard(), // 外部/远端字节台账（撤销保护；见装配处注释）
        rendererLifecycle.extension,
        viewportIntent.extension,
        imageReadingPoint,
        regionKeys,
        /* 【CM Live×history-guard·native undo】@codemirror/commands 的 history() 自带
           EditorView.domEventHandlers.beforeinput(historyUndo/historyRedo) → 直接 undo(view)，
           会绕过 historyCommand 唯一收口（实测：Ctrl+Z 单笔插入 'A'、effects=[]，未走守卫截断；
           菜单 role:undo / webContents.undo() 也走这条 beforeinput）。这里以更高优先级接管：
           源编辑器内的原生撤销/重做一律改走 historyCommand → guardedSourceHistory。
           原生文本域/单元格覆盖层的事件不进编辑器 handler（各自原生撤销保留）；
           无历史时返回 false 保持原行为；IME 输入类型不匹配、不受影响。 */
        Prec.highest(EditorView.domEventHandlers({
          beforeinput(event, view) {
            const kind = event.inputType === 'historyRedo' ? redo : event.inputType === 'historyUndo' ? undo : null;
            if (!kind || !view.contentDOM.contains(event.target)) return false;
            if (!(kind === undo ? undoDepth(view.state) : redoDepth(view.state))) return false;
            event.preventDefault();
            historyCommand(kind);
            return true;
          },
        })),
        Prec.highest(keymap.of([
          { key: 'Mod-z', run: () => historyCommand(undo) },
          { key: 'Mod-Shift-z', run: () => historyCommand(redo) },
          { key: 'Mod-y', run: () => historyCommand(redo) },
        ])),
        imageInsertions,
        inlineMarkDecorations, // 行内标记投影：光标入段显源码、离段隐藏
        inlineCodeCapsule, // 行内代码胶囊：syntaxTree InlineCode 的两个 CodeMark 之间 → outerDecorations 单条 mark
        createFootnotesExtension({ tableDataField, inlineMarksField }), // 脚注：上标投影 + 定义徽标/回链
        imgBaseField,          // 【图片】文档目录变化时踢一脚，让图片 widget 用新的 base 重建
        imgPreviewField,       // 【图片】资源代次变化时让 retained/inline 图片重建
        imageAtomicRanges, // 【图片】长 data URI 的图当原子区间（方向键整块跳过）
        mathPointerSelectionSnap, // 【公式】指针/键盘选区跨公式边界时整块吸附（Shift+点击豁免）
        renderedTableSelection, tableWidgetSource, cellDragTint,
        EditorView.widgetDrawsSelection.compute([tablePointerFreezeField, "selection"], state => {
          if (!state.field(tablePointerFreezeField)?.cellDrag || state.selection.main.empty) return false;
          const range = state.selection.main, table = tableContaining(state, range.from);
          return !!table && range.to <= table.to;
        }),
        tableDecorations, // 表格投影：Excel 式格内编辑；无格归属的 separator 原生选区显示源码
        cellBackgroundClick,
        editorContentDragDisabled,
        tableCellClick,
        tableReorderPlugin,
        tablePointerFreezeLifecycle, // 手势解冻：mouseup 微任务 + 失焦/取消/组字兜底
        searchCellFocus,
        /* 【文章版式】配方字段 + 研报章节编号行装饰（编号在装饰属性上，源码零改动）。 */
        ...articleEditionExtension(lineStylesField),
        extrasCompartment.of([]),
        keyCompartment.of(keymap.of([])),
        activeCellField, // 活动格状态（effect 驱动）
        tableImeTailField,
        tableSelectionField, // 【β1】选择层级（格/行/列/整表）—— 与活动格**解耦**（见 tableSelectionField 注释）
        tableSourceRangeField, // 同一 separator 行的原生选区；null/相同块坐标保持身份
        tablePointerFreezeField, // 手势期冻结值：effective = frozen?.range ?? desired
        tableSelectionTextInput,
        tableSelInputGuard, // 【β1】行/列/整表层级下打字：先收场再放行（不许一个看不见的按键改表结构）
        listSemantics,
        tableKeys,
        autoBreakMath, // 行中段 $$…$$ 收笔即换行（三道闸；零文档改动优先，闸门内才动结构）
        blockVerticalKeys, // ↑/↓ 跨块边界时进块公式或**图表块**（否则 CM6 会整块跳过）
        quoteSoftBreakKeys, // 引用内 Shift+Enter：显式 `>` 软换行（普通行/表/围栏让位）
        verticalInputIntent,
        nativeVerticalIntent,
        docSourceClipboard, // 选区含公式时按文档源码写剪贴板（D8 配套）
        mathPointerGesture,
        tablePointerFreezeStyle, // 冻结入口必须排在 floatingSelectionStyle 之前
        floatingSelectionStyle, mathGlyphDragStyle,
        clickToSource,
        imageRightBlankClick, // 【图片右侧·2026-10-31】右侧空白 ⇒ 下一行行首（近/远两个入口；不展开源码、不失焦）
        kpTypesetPlugin,    // 【排版美化·2026-10-09】阅读模式 + 小文档 + 用户显式开启时，按 Knuth–Plass 整段最优断行
        imgPrefetchPlugin,  // 【图片】选区/视口变化后预取 Blob（copy 里不能 await）
        sbField,            // 状态栏数据源（文档长度 + 选区主位置；只在这两个数变化时才动 DOM）
        statusBarPlugin,    // 底部状态栏（零每键 DOM 操作，见 ViewPlugin 注释）
        zoomKeys,           // Ctrl+= / Ctrl+- / Ctrl+0 → 只缩放内容区（工具岛大小独立）
        EditorView.updateListener.of((u) => {
          /* 【一次性源坐标映射】真实 IME 跨格时，等 A 的提交事务**已应用**之后再交付
             累积 changes（u.changes）给在等的那一次映射。没有等待者时这里是空操作。 */
          if (u.docChanged) noteCompositionTargetUpdate(u);
          const beforeSession=u.docChanged&&window.__dshBridge?.publishUpdate
            ? {epoch:u.startState.field(regionIndexField).epoch,sourceRevision}:null;
          if (u.docChanged) sourceRevision++;
          commands.changed(u);
          liveClient.observe(u);
          if (u.selectionSet && u.transactions.some(tr => tr.isUserEvent('select.pointer') || tr.isUserEvent('select.search')))
            readingPosition.noteNavigation();
          /* Reading source intent: identity staleness first, then intent-serial
           * staleness on explicit selection transactions, then the projection
           * rule — a read-only DOM readback (exact userEvent 'select', same
           * serial, no doc change, read-only throughout) only updates the
           * projection; any other selection movement clears the intent. */
          if (readingSourceIntent) {
            const snap = readingSourceIntent;
            const identityOk = snap.view === u.view && u.state.doc === snap.doc &&
              u.state.field(regionIndexField, false)?.epoch === snap.epoch;
            if (!identityOk) readingSourceIntent = null;
            else {
              const explicitSelection = u.transactions.some(tr => tr.selection != null);
              if (explicitSelection && commands.serial() !== snap.intentSerial) readingSourceIntent = null;
              else if (!u.state.selection.eq(snap.projectedSelection)) {
                const readOnlyProjection = commands.serial() === snap.intentSerial &&
                  !!u.startState.readOnly && !!u.state.readOnly &&
                  u.transactions.every(tr => !tr.docChanged && !!tr.startState.readOnly && !!tr.state.readOnly &&
                    (tr.selection == null || tr.annotation(Transaction.userEvent) === 'select'));
                if (readOnlyProjection) snap.projectedSelection = u.state.selection;
                else readingSourceIntent = null;
              }
            }
          }
          for (const tr of u.transactions) if (tr.isUserEvent('select.vertical')) verticalIntentDiag.custom++;
          if (u.transactions.some(tr => tr.docChanged || (tr.selection &&
            !tr.isUserEvent('select.vertical') && !tr.annotation(verticalSelection)))) {
            mathPass = null; blockPassDir = 0;
            verticalIntentDiag.resets++;
          }
          // DSH mirrors actual change ranges, including IME transactions. The
          // desktop and legacy host keep lightweight dirty notifications.
          if (u.docChanged || u.selectionSet) {
            if (u.docChanged && !suppressChange) {
              const mirrored=window.__dshBridge?.publishUpdate?.(u,beforeSession,cellComposing||!!view?.composing,
                u.transactions.find(tr => tr.annotation(liveGroup))?.annotation(liveGroup) || null)===true;
              if(!mirrored){
                if (view && view.composing) { composingDirty = true; }
                else post("change", { len: u.state.doc.length, ...window.mpEngine?.documentSession() });
              }
            }
          }
          // activeCellField already maps the row in the current state. Derive the
          // cell boundaries from that row once: mapping the old start with +1
          // would move it into text inserted at the beginning of this cell.
          // Keep the mirrored text unchanged so external edits still trigger
          // syncCellEdit's stale-content guard before any write back.
          if (u.geometryChanged) scheduleCellOverlay();
          if (u.docChanged && cellEdit) {
            const active = u.state.field(activeCellField, false);
            if (active) {
              const line = u.state.doc.lineAt(active.rowFrom);
              const ranges = line.from === active.rowFrom ? cellRangesOf(line) : [];
              const range = ranges[active.col];
              if (range) Object.assign(cellEdit, { from: range[0], to: range[1],
                rowFrom: active.rowFrom, col: active.col, cols: ranges.length });
            }
          }
          // 双开（形态 B）状态转发：从视图只读镜像主视图文档。分屏关闭时 mirror() 第一行返回
          //（零成本）；开着时按 Text 对象同一性判脏，纯选区/几何更新不做任何工作。
          /* 【β2】表格工具栏状态键：**必须挂在 if 之外** —— 点格只 dispatch setActiveCell（不落选区、
             不改文档），那种事务的 selectionSet/docChanged 都是 false，挂在 if 里就等于"点格不出工具栏"。 */
          scheduleTableChrome();
          /* 【C16·公开增量】仅在正常（非 suppressChange 的 setValue 窗口之外）且分屏打开时，
             把本次 ViewUpdate 实际组合出的 startState.doc+u.changes 增量交给 mirror；
             关闭时零对象分配；setValue/rollback/replaceDocument 仍走无 delta 全量路径。 */
          window.mpSplit && window.mpSplit.mirror(u.state, (suppressChange || !window.mpSplit.isOpen()) ? null : { from: u.startState.doc, changes: u.changes });
        }),
        themeVars,
        EditorView.lineWrapping,
        EditorView.clickAddsSelectionRange.of(event => {
          const mod = isMacPlatform ? event.metaKey : event.ctrlKey;
          if (!mod) return false;
          if (copyHeldMod) { copyHeldMod = false; return false; }
          return true;
        }),
        // Rich documents create expensive formula DOM outside the screen.
        // Keep a smaller buffer while preserving the visible and selected blocks.
        EditorView.viewportMargin.compute(["doc", mathSpansField, tableDataField], state =>
          state.doc.length > 50000 && (state.field(mathSpansField).spans.length > 128 ||
            state.field(tableDataField).length > 16) ? 300 : 1000),
        scrollFontPreparation(ViewPlugin, { regionIndexField, markdownContext, cellComposing: () => cellComposing }),
        tailSpace,
      ],
    }),
    parent: document.getElementById("editor"),
    dispatchTransactions: (transactions, target) => imageRemoval.dispatch(transactions, target),
  });
  readingPosition.attach(view);
  /* 【#51·2026-10-18 实测缺陷 N6】行/列/整表选择下开始 IME 组字：表行是 block widget，没有可承载
     IME 焦点的文本 DOM；守卫把第一笔组字事务搬进格首后收掉表级状态，而 CM6 的组字观察器仍以
     widget 边界为锚 ⇒ 第二笔组字起被插到表格下方的新行（实测 ni 进格、nihao/你好 跑到表外）。
     方案：组字**开始**时把 CM/DOM 选区临时落到表格块之后的真实文本行（同时收掉表级选择），让 IME
     在正常文本位置完成组字；compositionend 时把这段组字文本整体搬进目标格内容起点，并打开格覆盖层，
     后续键入回到正常格内路径。 */
  // A composition owns only an insertion at its original safe position. A change
  // elsewhere invalidates that ownership, even when the document epoch is unchanged.
  function tableCompositionText(ctx, doc) {
    const size = doc.length - ctx.baselineDoc.length, from = ctx.safeFrom;
    if (size < 0 || !ctx.baselineDoc.slice(0, from).eq(doc.slice(0, from)) ||
        !ctx.baselineDoc.slice(from).eq(doc.slice(from + size))) return null;
    return doc.sliceString(from, from + size);
  }
  function ownsTableComposition(ctx) {
    return view === ctx.view && view.dom.isConnected &&
      view.state.field(regionIndexField).epoch === ctx.epoch && !view.state.readOnly &&
      (!ctx.tail || view.state.field(tableImeTailField) === ctx.tail);
  }
  function releaseTableComposition(ctx) {
    if (ctx?.tail && view === ctx.view && view.dom.isConnected &&
        view.state.field(tableImeTailField) === ctx.tail) {
      view.dispatch({ effects: setTableImeTail.of(null), annotations: Transaction.addToHistory.of(false) });
    }
  }
  function tableSafeTextPos(st, rowLine) {
    /* 【C12·EDGE-A5-A2】表行判据改为**缓存表成员**：旧 `^\s*\|`（#58 后剥前缀版）仍把
       无前导管道的真实表行（如 b1 行）当"非表行"，组字临时位落进表内 ⇒ 实测 destructively
       劈表（f9c95e2f…：nolead-first 'nib1 | b2'，commit 'a1 | a2\n2'）。改用已有
       tableTablesOf(st)（读一次缓存 tableDataField，不重扫不重解析）判 line.from ∈ 某表
       [from,to]：头/分隔行/全部行、无前导管道行、引用前缀行一律是表行；相邻其他表的行
       同样跳过。表缓存不可用/空 ⇒ 如实返回 null 放弃搬迁（无环境钩子、无新正则回退、
       缓存分类不再需要 tableLead）。搜索顺序保持原样：向后从下一行取第一条**表外**真实
       源码行的 line.from（**空行也算**）；向前取第一条表外行的 line.to（Math.max）；
       都没有则 null。PURE_NO_NL 表外无行 ⇒ 继续 null，不造追加行。 */
    try {
      const tables = tableTablesOf(st);
      if (!tables.length) return null;
      const inAnyTable = (pos) => tables.some((t) => pos >= t.from && pos <= t.to);
      if (!inAnyTable(rowLine.from)) return null;
      let n = rowLine.number + 1;
      while (n <= st.doc.lines) {
        const line = st.doc.line(n);
        if (inAnyTable(line.from)) { n++; continue; }
        return line.from;
      }
      n = rowLine.number - 1;
      while (n >= 1) {
        const line = st.doc.line(n);
        if (inAnyTable(line.from)) { n--; continue; }
        return Math.max(line.from, line.to);
      }
      if (tables[tables.length - 1].to === st.doc.length) return st.doc.length;
    } catch { /* 落在异常上就放弃搬迁 */ }
    return null;
  }
  /* 【#52·2026-10-18 实测缺陷 N6 变体】整表选择（四周 block widget）下，CM6 自己的 compositionstart
     处理器会先把跨行 DOM 选区收成 caret（观测：document capture 时 kind=table/sel 4..53，到
     view.dom 的组字处理器时已变成 kind=null/sel 32..32）⇒ #51 的搬迁判据拿不到表级状态。
     因此改挂 **document capture**：在 CM6/浏览器处理组字之前先做搬迁。 */
  document.addEventListener("compositionstart", (event) => {
    if (!view) return;
    const target = event.composedPath?.()[0] || event.target;
    if (!view.contentDOM.contains(target)) return;
    const cur = view.state.field(tableSelectionField, false);
    if (!cur || cur.kind === 'cell' || imeTableRelocate) return;
    try {
      const st = view.state, rowLine = st.doc.lineAt(cur.rowFrom);
      const ranges = cellRangesOf(rowLine);
      const r = ranges[Math.max(0, Math.min(cur.col, ranges.length - 1))];
      if (!r) return;
      const safeFrom = tableSafeTextPos(st, rowLine);
      if (safeFrom == null) return;
      const seg = rowLine.text.slice(r[0] - rowLine.from, r[1] - rowLine.from);
      const sel = st.selection.main;
      const safeLine = st.doc.lineAt(safeFrom);
      imeTableRelocate = { view, baselineDoc: st.doc, epoch: st.field(regionIndexField).epoch, rowFrom: cur.rowFrom, col: cur.col, kind: cur.kind, cellAt: r[0] + (seg.length - seg.trimStart().length), safeFrom, selFrom: sel.from, selTo: sel.to, safeText: safeLine.text, safeRel: safeFrom - safeLine.from };
      /* 先收表级状态、再把选区落到真实文本位置：CM6 的组字锚点因此不再是 widget 边界。 */
      const tail = safeFrom === st.doc.length && tableTablesOf(st).at(-1)?.to === safeFrom
        ? { from: safeFrom, tables: tableTablesOf(st), regions: st.field(regionIndexField) } : null;
      imeTableRelocate.tail = tail;
      view.dispatch({ selection: EditorSelection.cursor(safeFrom), effects: [setTableSel.of(null), setActiveCell.of(null), setTableImeTail.of(tail)], annotations: Transaction.addToHistory.of(false), userEvent: 'select.pointer' });
    } catch { const ctx = imeTableRelocate; imeTableRelocate = null; releaseTableComposition(ctx); }
  }, true);
  /* #56：组字收尾也必须 document capture —— 实测取消/失焦时 compositionend 的 target 可能不在
     contentDOM 内（Esc 取消形态 target 落到 body），挂在 view.dom 上会漏掉 ⇒ 残留与恢复都做不了。 */
  document.addEventListener("compositionend", (event) => {
    const ctx = imeTableRelocate;
    if (!ctx || !view) return;
    imeTableRelocate = null;
    try {
      if (!ownsTableComposition(ctx)) return;
      const text = tableCompositionText(ctx, view.state.doc), ending = event.data || '';
      if (text === null || (ending && (!text || !text.endsWith(ending)))) return;
      const cancelled = !ending;
      const cleanup = view.state.update({
        changes: text ? { from: ctx.safeFrom, to: ctx.safeFrom + text.length } : undefined,
        selection: cancelled ? EditorSelection.range(ctx.selFrom, ctx.selTo) : EditorSelection.cursor(ctx.cellAt),
        effects: [setTableImeTail.of(null), setActiveCell.of(null),
          setTableSel.of(cancelled ? { kind: ctx.kind, rowFrom: ctx.rowFrom, col: ctx.col } : null)],
        annotations: Transaction.addToHistory.of(false),
      });
      if (cancelled) { view.dispatch(cleanup); return; }
      // The temporary input has no history. One normal insertion owns the final
      // edit, so cancellation adds no empty Undo step and preserves a Redo branch.
      const tr = cleanup.state.update({ changes: { from: ctx.cellAt, insert: text },
        selection: EditorSelection.cursor(ctx.cellAt + text.length),
        annotations: isolateHistory.of('before'), userEvent: 'input.type' });
      view.dispatch([cleanup, tr]);
      if (view.state.doc !== tr.state.doc) return;
      const rowFrom = tr.changes.mapPos(ctx.rowFrom, 1), line = tr.state.doc.lineAt(rowFrom);
      const ranges = cellRangesOf(line), r = ranges[Math.max(0, Math.min(ctx.col, ranges.length - 1))];
      if (!r) return;
      const caret = ctx.cellAt + text.length;
      const committedSelection = view.state.selection, committedSerial = commands.serial();
      setTimeout(() => {
        try {
          if (view !== ctx.view || !view.dom.isConnected || view.state.readOnly ||
              view.state.field(regionIndexField).epoch !== ctx.epoch || view.state.doc !== tr.state.doc ||
              !view.state.selection.eq(committedSelection) || commands.serial() !== committedSerial) return;
          view.dispatch({ effects: setActiveCell.of({ rowFrom, col: ctx.col }) });
          activateCellOverlay(rowFrom, ctx.col, ranges.length, r[0], r[1], Math.max(0, caret - r[0]));
        } catch (error) { console.warn('[mp] ime cell activation failed:', error); }
      }, 0);
    } finally { releaseTableComposition(ctx); }
  });
  /* Math composition runs in the normal content DOM. Record every editing
     math region touched by the selection before CM6/Chromium change it
     (a shared `$A$$B$` boundary belongs to both); after composition end
     (including cancel) ask the projection to rebuild those regions once the
     composition is fully over. The refresh is selection-only, no doc change
     and no history entry. */
  document.addEventListener("compositionstart", (event) => {
    if (!view || imeTableRelocate) return;
    const target = event.composedPath?.()[0] || event.target;
    if (!view.contentDOM.contains(target)) return;
    const index = view.state.field(regionIndexField, false);
    const presentation = view.state.field(regionSessionField, false)?.presentation;
    if (!index || !presentation) return;
    const ids = new Set();
    for (const range of view.state.selection.ranges) {
      for (const region of regionsBetween(index, range.from, range.to, 'math')) {
        if (presentation.get(region.id)?.editing) ids.add(region.id);
      }
    }
    if (!ids.size) return;
    mathComposition = { view, ids: [...ids], token: {}, at: Date.now() };
  }, true);
  function refreshComposedMath(ctx) {
    if (!ctx || mathComposition?.token !== ctx.token) return;
    mathComposition = null;
    let attempts = 0;
    const run = () => {
      if (!view || view !== ctx.view || !view.dom.isConnected) return;
      if (view.composing || view.compositionStarted) {
        if (++attempts < 120) setTimeout(run, 16);
        return;
      }
      const effects = [];
      for (const id of ctx.ids) {
        const region = view.state.field(regionIndexField, false)?.byId.get(id);
        if (region?.kind === 'math') effects.push(refreshMathAt.of(id));
      }
      if (!effects.length) return;
      view.dispatch({
        selection: view.state.selection,
        effects,
        annotations: Transaction.addToHistory.of(false),
        userEvent: 'select',
      });
    };
    setTimeout(run, 0);
  }
  document.addEventListener("compositionend", () => {
    const ctx = mathComposition;
    if (ctx) refreshComposedMath(ctx);
  }, true);
  // IME 组字收尾：组字期间挂起的 change 脏标在此一笔补发（丢一笔＝保存调度失联）。
  view.dom.addEventListener("compositionend", () => {
    if(window.__dshBridge?.composition)setTimeout(()=>window.__dshBridge?.composition?.(cellComposing||!!view?.composing),0);
    if (!composingDirty || !view) return;
    composingDirty = false;
    post("change", { len: view.state.doc.length, ...window.mpEngine?.documentSession() });
  });
  view.dom.addEventListener('compositionstart',()=>window.__dshBridge?.composition?.(true));
  // A pending paste can be canceled even when the native history is empty.
  view.dom.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && /^(?:z|y)$/i.test(event.key)) cancelPendingImageInsertions(view);
  }, true);
  // 表格格编辑覆盖层随滚动重定位
  /* 【β2】滚动钩子合并：先覆盖层、再表格工具栏（监听器数量不变，rAF 数量不增）。
     活动格公式卡片挂在覆盖层盒子里，跟着盒子一起滚；这里只做"滚出编辑带就隐藏、滚回来重新落位"，
     而且**只在有卡片时**排一帧（无公式格零成本，长表格滚动路径一个字节都不加）。 */
  view.scrollDOM.addEventListener("scroll", () => { positionTableBar(); followCellMathPreview(); }, { passive: true });
  // 窗口尺寸/缩放变化：卡片宽度与可用列宽都变了，重落位一次（同样只在有卡片时）。
  window.addEventListener("resize", () => { invalidateCellAtomMetrics(); followCellMathPreview(); }, { passive: true });
  /* Ctrl+滚轮 ＝ 内容缩放（Typora/v2.3.3 同款手感）：只在指针位于**编辑面**内时接管，
     按 10% 一档、与快捷键共用同一个 setter；`passive:false` 才能 preventDefault 掉页面缩放。
     注意方向：deltaY < 0（向上滚）＝放大。 */
  view.dom.addEventListener("wheel", (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    if (e.target && e.target.closest && e.target.closest(".mp-toolbar")) return;   // 岛上滚轮不缩放
    e.preventDefault();
    if (!Number.isFinite(e.deltaY) || e.deltaY === 0) return;
    mpZoomBy(e.deltaY < 0 ? MP_ZOOM_STEP : -MP_ZOOM_STEP);
    scheduleCellOverlay();
  }, { passive: false, capture: true });
  // 版心/缩放随窗口尺寸变化重算（rAF 合并，无每键成本）
  try {
    if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => { schedulePageWidth(); followCellMathPreview(); }).observe(document.getElementById("editor"));
  } catch { /* 已有 window.resize 兜底 */ }
  schedulePageWidth();
  mpApplyHostDocDir();   // 首帧就用壳层给的文档目录设好 base（相对路径图首屏即正确）
  window.mpEngine = {
    getValue: () => (view ? view.state.doc.toString() : ""),
    commands,
    prepareSavedTableFonts,
    history: kind => historyCommand(kind === 'redo' ? redo : undo),
    documentSession: () => ({ epoch: view.state.field(regionIndexField).epoch, sourceRevision }),
    isComposing: () => cellComposing || !!view?.composing,
    /* 共享编辑 facade：bind(initialText,{join,exchange,leave,onError,onStatus})/unbind/flush/status/refresh */
    liveDocument: liveClient,
    menuHistory: (cmd) => {
      if (!view || !document.hasFocus() || (cmd !== "undo" && cmd !== "redo")) return false;
      const active = document.activeElement, edit = cellOverlay?.querySelector(".mp-cell-overlay-text");
      const inCell = !!cellEdit && active === edit;
      if (!inCell && (!view.hasFocus || !view.contentDOM.contains(active))) return false;
      if (cellComposing || view.composing) {
        try { window.mpExtras?.toast?.("请先完成输入，再撤销或重做"); } catch { /* Keep the composing history request handled. */ }
        return true;
      }
      cancelPendingImageInsertions(view);
      const command = cmd === "undo" ? undo : redo;
      historyCommand(command);
      return true;
    },
    _syntax: (detailed = false) => asyncSyntax.inspect(view.state, detailed),
    __recognition: (fresh = false) => {
      const state = view.state, context = fresh ? scanStructuralContext(state.doc) : state.field(markdownContext), blocks = context.blocks;
      const math = fresh ? scanMathSpans(state.doc,blocks,context) : state.field(mathSpansField).spans;
      const inline = fresh ? scanInlineMarks(state.doc,math,blocks, analyzePublicAnnotations(state.doc, math, null)) : state.field(inlineMarksField);
      const styles = fresh ? { ...scanLineStyles(state.doc,blocks,context), tables: scanTables(state.doc,blocks) } : { ...state.field(lineStylesField), tables: state.field(tableDataField) };
      return { blocks, math, inline, styles,
        mermaid: fresh ? scanMermaidBlocks(state.doc,blocks) : state.field(mermaidBlocksField),
        markdownFences: fresh ? scanMarkdownFenceBlocks(state.doc, blocks) : state.field(markdownFenceBlocksField) };
    },
    _view: () => view, // 调试/取证通道
    /* 【脚注·只读/受控入口】索引、导航落点、扫描计数与同一套插入/跳转命令。
       探针只读这里判“回到的是不是本次那一处”；它也方便用户从命令面板调用。 */
    footnotes: {
      index: () => footnoteIndex(view),
      nav: () => footnoteNav(view),
      stats: () => footnoteStats(),
      insert: () => footnoteInsert(view, tableDataField),
      move: () => footnoteMove(view, tableDataField),
      jump: () => footnoteJumpAt(view),
      goTo: labelOrId => footnoteGoTo(view, labelOrId),
    },
    __tableWidths: () => ({ geometryVersion: mathGeometryVersion, groups: inspectTableWidths(view) }),
    __tableProjection: () => ({ desired: view.state.field(tableSourceRangeField, false), effective: tableEffectiveSource(view.state), frozen: view.state.field(tablePointerFreezeField, false) }),
    __cellLayout: () => ({ active: view.state.field(activeCellField),
      owner: cellEdit && { rowFrom: cellEdit.rowFrom, col: cellEdit.col, epoch: cellEdit.epoch },
      nativeDragDiagnostic: null,
      matched: !!activeCellDOM(), sizer: !!activeCellDOM()?.querySelector('.mp-cell-source-size') }),
    __regions: () => {
      const index = view.state.field(regionIndexField);
      return { epoch: index.epoch, version: index.version, session: view.state.field(regionSessionField),
        lifecycle: rendererLifecycle.inspect(view), viewportSerial: viewportIntent.serial(view), imageGesture: view.__mpRegionGesture,
        computation: { math: view.state.field(mathSpansField)._incr, projection: { ...mathProjectionStats } },
        regions: index.regions.map(r => ({ id: r.id, kind: r.kind, from: r.from, to: r.to,
          payload: r.payload, editFrom: r.editFrom, revision: r.revision, contextVersion: r.contextVersion, context: r.context })) };
    },
    __renderMathHTML: renderMathHTML, // 取证通道：导出公式排版复用同一个渲染器（A/B 注入实测用）
    /* 【活动格公式预览·只读取证口】卡片挂的是哪条公式、可不可见、落位与溢出状态、交互性，
       以及它是否与正文共用同一份 tex→HTML 缓存（键命中即"没重解析"）。 */
    __cellMathPreview: () => ({
      key: cellMathState.key,
      tex: cellMathState.tex,
      display: cellMathState.display,
      rendered: cellMathState.rendered,
      visible: cellMathState.visible,
      natural: cellMathState.natural && { zoom: cellMathState.natural.zoom, width: cellMathState.natural.width, height: cellMathState.natural.height },
      interactive: !!cellMathState.dom?.classList.contains('is-interactive'),
      placement: cellMathState.dom && {
        left: cellMathState.dom.style.left, top: cellMathState.dom.style.top,
        width: cellMathState.dom.style.width, maxHeight: cellMathState.dom.style.maxHeight,
        overflowX: cellMathState.dom.style.overflowX, overflowY: cellMathState.dom.style.overflowY,
        visibility: cellMathState.dom.style.visibility,
      },
      cached: !!cellMathState.key && htmlCache.has(cellMathState.key),
      katexNodes: cellMathState.dom ? cellMathState.dom.querySelectorAll('.katex').length : 0,
    }),
    /* 外观偏好读写（设置面板 / 状态栏 / 取证共用同一条通道；值域见 MP_PREFS） */
    prefs: () => mpPrefsAll(),
    setPref: (id, v) => { mpSetPref(id, v); return mpPrefsAll(); },
    applyPrefs: () => { applyEnginePrefs(); return mpPrefsAll(); },
    /* 取证通道：图片 Blob 预取缓存（判据与排障用；只读快照，不给写入口） */
    imageBlobCache: () => [...imgBlobs.entries()].map(([src, rec]) => ({ src: src.slice(0, 48), state: rec === 'pending' ? 'pending' : rec === null ? 'null' : 'ready', bytes: rec && rec.bytes || 0, rasterBytes: rec && rec.raster && rec.raster.data ? rec.raster.data.byteLength : 0, retainedBytes: rec ? imgBlobCost(rec) : 0, mime: rec && rec.mime || null })),
    /* 取证通道：当前选区里"被完整包含"的图片（排障"复制没带上图"用） */
    imgCopyDiag: () => ({ ...imgCopyDiag }),
    /* 取证通道：覆盖层 Ctrl+C 的次数与分支（N1：格内复制到底写没写剪贴板） */
    cellCopyDiag: () => ({ ...cellCopyDiag }),
    /* 取证通道：行内标记清单（排障"某类标记没投影"用） */
    __inlineMarks: () => (view ? (view.state.field(inlineMarksField, false) || []).map((m) => ({
      from: m.from, to: m.to,
      kind: m.qmark ? "qmark" : m.bullet ? "bullet" : m.image ? "image" : m.comment ? "comment" : "wrap",
      text: view.state.doc.sliceString(m.from, m.to).slice(0, 14),
      /* 【<u> 取证·2026-10-11】下划线走"标签隐掉 + 内文加类"两步 ✓ ⇒
         必须能看见"这条标记有没有被识别成 uOnly、内文区间是多少、hides 是哪几段" ✓
         （排障"有时灵有时不灵"这类间歇现象时，光看 DOM 不足以定位 ✗）。 */
      uOnly: !!m.uOnly,
      uInner: m.uInner || null,
      hides: (m.hides || []).map(([a, b]) => [a - m.from, b - m.from]),
    })) : []),
    /* 【mermaid 取证通道·2026-10-11】块清单 ＋ 三层缓存的规模与命中情况
       （排障"图表没渲染/改了源码还显示旧图/每键变慢"三件事都靠它） */
    __mermaid: () => ({
      块数: view ? (view.state.field(mermaidBlocksField, false) || []).length : -1,
      块: view ? (view.state.field(mermaidBlocksField, false) || []).map((b) => ({ from: b.from, to: b.to, srcLen: b.src.length, srcHead: b.src.slice(0, 24) })) : [],
      svg缓存条数: svgCache.size,
      svg缓存键: [...svgCache.keys()].map((k) => k.slice(0, 40)),
      widget缓存条数: mermaidWidgetCache.size,
      高度缓存条数: mermaidHeights.size,
      脚本已加载: !!window.mermaid,
      脚本URL: MERMAID_URL,
      队列中: mermaidQueue.length,
      累计渲染完成: mermaidDone,
      字段update次数: mmUpdateCount,
      字段重扫次数: mmScanCount,
      /* 【列纪律取证·2026-10-11】纵向移动记着的"本轮块 + 目标列 + 上次落点" ✓
         （排障"穿过图表块后列被内容末列污染"靠它 —— 只读 ✓） */
      纵向状态: mathPass ? { spanFrom: mathPass.spanFrom, goalCol: mathPass.goalCol, lastPos: mathPass.lastPos } : null,
      纵向方向: blockPassDir,
      纵向意图: { ...verticalIntentDiag },
      纵向轨迹: (window.__navTrace || []).slice(-12),
    }),
    /* 【Markdown 围栏取证通道】只读：块清单、当前挂载的预览、异步回填/丢弃计数。
       真实宿主验收用它判断“预览有没有挂上、Mermaid 有没有回填、进入源码后旧结果有没有被丢掉”。 */
    __mdFence: () => {
      const blocks = view ? (view.state.field(markdownFenceBlocksField, false) || []) : [];
      const nodes = view ? [...view.dom.querySelectorAll('.mp-md-fence[data-mp-region]')] : [];
      return {
        块数: view ? blocks.length : -1,
        块: blocks.map((b) => ({ from: b.from, to: b.to, lang: b.lang, srcLen: b.src.length, srcHead: b.src.slice(0, 32) })),
        预览数: nodes.length,
        预览: nodes.map((node) => {
          let height = 0;
          try { height = Math.round(node.getBoundingClientRect().height); } catch { }
          return {
            region: node.dataset.mpRegion || null,
            from: Number(node.dataset.mpFrom),
            to: Number(node.dataset.mpTo),
            state: node.dataset.mpMdFenceState || '',
            height,
            mermaid: node.querySelectorAll('.mp-mermaid svg').length,
            pending: node.__mpMdFenceLive?.pending ?? 0,
            theme: node.__mpMdFenceLive?.theme ?? null,
            mermaidSources: node.__mpMdFenceLive?.sources?.length ?? 0,
          };
        }),
        高度缓存条数: mdFenceHeights.size,
        累计重绘: mdFenceRendered,
        旧结果丢弃: mdFenceStaleDrops,
        渲染错误: mdFenceErrors,
        主题刷新: mdFenceThemeRefreshes,
        字段update次数: mdFenceUpdateCount,
        字段重扫次数: mdFenceScanCount,
        主题: mermaidTheme(),
      };
    },
    imagesInSelection: () => (view ? imagesInSelection(view.state) : []).map((im) => {
      const rec = imgBlobs.get(mpImgSrc(im.src));
      return { srcLen: im.src.length, mime: rec && rec !== 'pending' && rec !== null ? rec.mime : (rec === 'pending' ? 'pending' : 'none') };
    }),
    getCursor: () => {
      if (!view) return null;
      const head = view.state.selection.main.head;
      const line = view.state.doc.lineAt(head);
      return { head, lineNumber: line.number, col: head - line.from, lineText: line.text };
    },
    getSelection: () => {
      if (!view) return null;
      const r = view.state.selection.main;
      return { anchor: r.anchor, head: r.head, selected: view.state.doc.sliceString(Math.min(r.anchor, r.head), Math.max(r.anchor, r.head)) };
    },
    /* 阅读模式：真只读（readOnly + 不可编辑），选区与复制仍可用。 */
    captureReadingAnchor,
    restoreReadingAnchor,
    setReadingMode: (on, anchor = null) => {
      if (!view || ((cellComposing || view.compositionStarted) && !!on !== view.state.readOnly)) return false;
      /* 【#26】进阅读态先收场活动格覆盖层：它是 body 级 contenteditable，不会跟着 readOnly 失效。 */
      if (on) { try { deactivateCellOverlay(); } catch { /* 覆盖层可能还没建 */ } }
      try {
        if (on) {
          /* Every real entry re-binds the intent to the current state (or null);
           * theme/palette re-entry cannot keep a stale value alive. */
          if (!view.state.readOnly) {
            const source = view.state.field(tableSourceRangeField, false);
            readingSourceIntent = source ? { view, doc: view.state.doc,
              epoch: view.state.field(regionIndexField).epoch, selection: view.state.selection,
              projectedSelection: view.state.selection, intentSerial: commands.serial() } : null;
          }
          /* Entering reading clears the table selection in the same reconfigure
           * transaction; activeCellField owns the active-cell clear. */
          view.dispatch({ effects: [readingCompartment.reconfigure([EditorState.readOnly.of(true), EditorView.editable.of(false)]), setTableSel.of(null)] });
        } else {
          /* Only a real read-only exit consumes the intent; an equal selection is
           * carried in the same transaction when the recorded world still matches,
           * otherwise a pure reconfigure with no selection change. */
          const realExit = view.state.readOnly;
          const snap = realExit ? readingSourceIntent : null;
          if (realExit) readingSourceIntent = null;
          const carry = snap && snap.view === view && view.state.doc === snap.doc &&
            view.state.field(regionIndexField, false)?.epoch === snap.epoch &&
            view.state.selection.eq(snap.projectedSelection);
          view.dispatch(carry
            ? { effects: [readingCompartment.reconfigure([])], selection: snap.selection }
            : { effects: [readingCompartment.reconfigure([])] });
        }
        if (anchor) restoreReadingAnchor(anchor);
        return true;
      } catch { return false; }
    },
    /* Native Edit→Select All intent hook (Windows fixed menu id): records intent
     * only — invalidates the command serial and drops the reading source intent
     * when focus belongs to the editor surface (main editor, active cell, or the
     * page body with no external input focused); keeps the intent while an
     * external input (search/settings) holds focus so selecting there never loses
     * the editor's source position on reading exit. No dispatch, no focus grab,
     * no text/history change — Chromium still performs the native action. */
    beforeNativeSelectAll: () => {
      if (!view) return false;
      commands.invalidate();
      if (readingSourceIntent) {
        const ae = document.activeElement;
        const editorFocus = !ae || ae === document.body || ae === document.documentElement ||
          view.contentDOM.contains(ae) || (cellOverlay && cellOverlay.contains(ae));
        if (editorFocus) readingSourceIntent = null;
      }
      return true;
    },
    checkpointDocument,
    replaceDocument: (text) => {
      if (!view || cellComposing || view.composing) return false;
      imageRemoval.cancel();
      const checkpoint = checkpointDocument();
      if (!checkpoint) return false;
      try {
      const old = view.state;
      const state = EditorState.create({ ...initialDocument(typeof text === 'string' ? text : ''), extensions: documentExtensions });
      /* 【CAND-2·2026-10-17】改前只搬 extras/key 两个 compartment，阅读位落回默认 [] ⇒ 阅读态下
         打开另一个文档后 readOnly 归零、而 dataset.mpReading 仍是阅读态（CSS 继续藏光标）⇒ 键入静默改稿。
         阅读位是**状态**，换文档必须原样搬过去。 */
      const fresh = state.update({ effects: [
        extrasCompartment.reconfigure(extrasCompartment.get(old) ?? []),
        keyCompartment.reconfigure(keyCompartment.get(old) ?? []),
        readingCompartment.reconfigure(readingCompartment.get(old) ?? []),
      ] }).state;
      deactivateCellOverlay();
      inlineMathMetrics.clear();
      cellComposing = composingDirty = false;
      mathPass = null; blockPassDir = 0; lastLiveHeight = -1;
      overlayStyledFor = tableBarKey = '';
      view.__mpMathClick = null;
      view.__mpImageClick = null; view.__mpRegionGesture = null;
      view.__mpMathGesture = null; view.__mpVerticalInput = false;
      readingPosition.reset();
      suppressChange = true;
      try { view.setState(fresh); }
      finally { suppressChange = false; }
      /* A replaced document invalidates any source intent (setState skips the
       * updateListener). */
      readingSourceIntent = null;
      /* 【#47·2026-10-18 实测缺陷 NX2】setState 是整状态替换，不会触发 updateListener ⇒ 换文档后
         大纲仍是旧文档的条目（改短文档时点陈旧条目直接抛 Selection points outside of document）。
         这里显式让扩展重建已打开的大纲。 */
      try { window.mpExtras?.refreshOutline?.(); } catch { }
      commands.invalidate(); sourceRevision = 0;
      view.scrollDOM.scrollTop = view.scrollDOM.scrollLeft = 0;
      window.mpSplit && window.mpSplit.mirror(fresh);
      scheduleTableChrome(); positionTableBar();
      const active = document.activeElement;
      if (!active || active === document.body || active === document.documentElement ||
          view.contentDOM.contains(active) || cellOverlay?.contains(active)) view.focus();
      checkpoint.commit();
      imgBlobInvalidate('replaceDocument', view);
      return true;
      } catch (error) {
        try { checkpoint.rollback(); } finally { imgBlobInvalidate('replaceDocument-failed', view); }
        throw error;
      }
    },
    setValue: (text, ticket = null) => {
      if (!view || cellComposing || view.composing) return false;
      if (ticket && !commands.valid(ticket, { intent: false })) return false;
      view.dispatch({ effects: cancelImageInsertions.of(null), annotations: Transaction.addToHistory.of(false) });
      if (typeof text !== "string") text = "";
      suppressChange = true; // 最小 diff 事务也是 docChanged：挡住回声 change{len}（假脏标＋冗余保存周期）
      // 【T2 红1·最小 diff 形态】外部重载只替换公共前/后缀夹住的中段：
      // ① 旧撤销分支经最小 ChangeSet 映射存活（全量替换会塌缩成零长 no-op——
      //    addToHistory:false 只挡新增历史项，挡不住旧分支被冲，复核 B 臂实锤）；
      // ② 外改非历史项＝Ctrl+Z 永远动不了外部改动（盘上外改守恒）；
      // ③ 光标交给 CM6 原生位置映射（上方插 9 字 → col 精确保持，优于手动钳位）。
      // 【U-093 教训】suppressChange 必在 finally 复位——dispatch 构造期抛错不得
      // 卡死 true（否则全部 change 上行死亡＝不落盘）。
      let scrollTop = 0;
      try {
        const doc = view.state.doc;
        const cur = doc.toString();
        const minLen = Math.min(cur.length, text.length);
        let start = 0;
        while (start < minLen && cur.charCodeAt(start) === text.charCodeAt(start)) start++;
        let endCur = cur.length, endNew = text.length;
        while (endCur > start && endNew > start && cur.charCodeAt(endCur - 1) === text.charCodeAt(endNew - 1)) { endCur--; endNew--; }
        const insert = text.slice(start, endNew);
        if (start === endCur && insert === "") { imgBlobInvalidate('setValue', view); return true; }
        const sc0 = view.dom.closest(".cm-scroller") || view.scrollDOM;
        scrollTop = sc0 ? sc0.scrollTop : 0;
        /* 【★ 2026-10-09 修·数据丢失级】改前这笔 dispatch **不带 selection**，靠 CM6 原生位置映射。
           同文档外改（上方插几个字）时没问题；但**整篇替换**（打开另一个文件 / 外部整体重载）时：
           旧文档里既有的**非空选区**两端都落在被替换区间内、association 相反 ⇒ 选区被拉成
           `[start, start + insert.length]` ≈ **整篇** ⇒ **用户敲的第一个字就把整篇替换掉**。
           实测残留件形状印证：`#` + 118×「测」+ `\n`（首 `#` 与尾 `\n` 正是选区外的残留）。
           现在显式映射，规则只有一条：**端点落在被替换区间内的，塌缩到替换起点**（绝不让选区跨过新插入的内容）；
           区间外的端点按长度差平移（与原生映射等价，保住"上方插 9 字 col 精确保持"那条既有行为）。 */
        const sel = ticket?.selection || view.state.selection;
        const dLen = insert.length - (endCur - start);
        const mapP = (p) => (p <= start ? p : (p >= endCur ? p + dLen : start));
        // 同文档 reload 的远端最小 diff：与实时回放走同一条标记通道 marksForChanges
        //（含替换右边界 zone 与纯删除点）；原 selection 映射与 addToHistory sleeve 原样保留。
        const reloadChanges = view.state.changes({ from: start, to: endCur, insert });
        const committed = dispatchExternalCellChange({
          changes: reloadChanges,
          selection: EditorSelection.create(sel.ranges.map(r => EditorSelection.range(mapP(r.anchor), mapP(r.head))), sel.mainIndex),
          effects: liveHistoryGuard.marksForChanges(reloadChanges),
          annotations: Transaction.addToHistory.of(false),
          scrollIntoView: false,
        });
        if (!committed) return false;
        // 视口还原（下一拍，等新高度就绪；最小 diff 高度扰动极小，纯稳态保险）
        viewportIntent.preserveScroll(view, ticket?.scrollTop ?? scrollTop);
        imgBlobInvalidate('setValue', view);
        return true;
      } finally {
        suppressChange = false;
      }
    },
    /* Reading position: anchor arithmetic lives in the engine, persistence in
       the host. None of these entries moves the selection or changes the doc. */
    captureReadingPosition: () => readingPosition.capture(),
    applyReadingPosition: anchor => readingPosition.apply(anchor),
    armReadingPosition: () => readingPosition.arm(),
    resetReadingPosition: () => readingPosition.reset(),
    onReadingPositionChange: fn => readingPosition.subscribe(fn),
    flushReadingPosition: () => readingPosition.flush(),
    readingPositionState: () => readingPosition.inspect(),
    focus: () => view && view.focus(),
    /** 主题切换（工具栏用）：写偏好并立即应用（同文档内 storage 事件不会触发）。 */
    setTheme: (id) => {
      // 【单一写者】有登记表就委托给它（它负责写变量＋持久化＋dataset 回显），引擎不再自己写
      // editor-theme——否则又变成两个写者抢同一个键；返回契约不变（归一化 id 字符串）。
      if (window.mpTheme && window.mpTheme.has(id)) { window.mpTheme.apply(id); return id; }
      try { localStorage.setItem("editor-theme", String(id)); } catch { /* 无存储 */ }
      applyEditorTheme();
      return preferredEditorTheme();
    },
  };
  /* 启动时按持久化偏好恢复阅读态（applyReading 在引擎就绪前调用时拿不到 view，故这里补一次）。 */
  try { window.mpEngine.setReadingMode(localStorage.getItem('mp-reading') === '1'); } catch { /* 忽略 */ }
  commands.install();
  // 双开（形态 B）：主视图＝现在的即时渲染编辑面；从视图＝同一份文档的只读源码。  // 【扩展数组纪律】installSplit 不向主视图的扩展数组注入任何东西（它返回 {toggle,open,close,mirror,…}，
  // 从视图在 open() 时用**自己的最小 state**现场创建）——故这里不需要 Compartment，扩展数组结构零改动；
  // 引擎侧唯一的钩子就是上面 updateListener 里的那一行 mirror(u.state)。
  window.mpSplit = installSplit({ EditorView, EditorState, getView: () => view,
    mathControlHit: event => blockMathFit?.controlHit(event),
    imagePayloads: () => embeddedImages(view.state, regionIndexField),
    selectSource: pos => commands.run(() => {
      pos = safeImagePayloadPosition(embeddedImages(view.state, regionIndexField), pos);
      view.dispatch({ selection: { anchor: pos }, scrollIntoView: true, userEvent: 'select.pointer' });
      if (!activateSourceCellSelection(view)) view.focus();
      /* Explicit split source navigation re-binds the intent after its dispatch;
       * ordinary read-only clicks never reach this. */
      if (view.state.readOnly) readingSourceIntent = { view, doc: view.state.doc,
        epoch: view.state.field(regionIndexField).epoch, selection: view.state.selection,
        projectedSelection: view.state.selection, intentSerial: commands.serial() };
    }, { focus: 'control' }),
    intentSerial: commands.serial,
    focusSelection: activateSourceCellSelection });
  installToolbar(view); // 工具栏（对齐 v2.3.3 可见集合；未实现的置灰＋标注）
  /* 【β2】表格工具栏：装在 boot() 里（**不是 ViewPlugin**）——分屏从视图用最小 state 建视图，
     做成扩展会让从视图也多一条（B7 的正确红侧就是"把它挪进共享扩展数组"）。 */
  const tableBarApi = installTableBar(view);
  window.mpTableBar = tableBarApi;
  // 扩展包：更多菜单（快捷键设置/主题/表情/导出/关于/帮助）、大纲、表格行列与复制
  const extras = installExtras({
    EditorView, keymap, keyCompartment, Prec,
    /* 【行内格式唯一实现·2026-10-10】快捷键表（extras 的 ACTIONS）与工具栏按钮共用 toolbar.js 的
       同一个 `wrap`。改前 extras 自带一份 wrapSelection：落点在定界符**之后**、且不做取消包裹，
       与工具栏按钮行为不同（AGENTS 错-4 的活体标本）。 */
    wrapInline,
    applyImageConversion: spec => imageRemoval.dispatchWithResult(spec),
    getView: () => view,
    imageSource: mpImgSrc,
    imageClipboardTicket: (v, ranges, token) => sourceImageTicket(v.state, v.state.field(regionIndexField), ranges, token),
    getImageAt: (pos) => {
      const images = (view?.state.field(inlineMarksField, false) || []).filter(m => m.image);
      return images.find(m => m.from === pos) || images.find(m => m.from < pos && pos <= m.to) || null;
    },
    /* 【β1】表内 Ctrl+A 递进 / Ctrl+E 选格：实现只有一份（在 main.js，因为它持有活动格/覆盖层/装饰），
       extras.js 的 tableKeys 只是把键**分派**过来；表外返回 false ⇒ 原生全选 / 用户的"行内代码"照旧。 */
    /* 【TBL-5】行列命令要能取"用户点过的那一格"：键盘路径不带 target，而行级选区下 head 天然落在
       行尾（列号＝列数、越界），只有表级选择状态记着原来的列。只读口，不改任何状态。 */
    tableSelect: { cycle: () => cycleTableSelection(), selectCell: () => selectCellText(), sel: () => (view ? view.state.field(tableSelectionField, false) : null) },
    lineStylesField, mathSpansField,
    footnoteAction: () => footnoteMove(view, tableDataField), // 更多菜单/快捷键共用同一实现
    renderMathHTML, // 导出里的公式排版复用引擎这一份（不重写渲染器）
    exportTypoCss,  // 导出件作者层样式＝排版唯一真源生成（与编辑面同表；见 typography.js）
    scrollOffset: () => {
      try {
        const v = getComputedStyle(document.documentElement).getPropertyValue('--mp-toolbar-h');
        const h = parseFloat(v);
        return (Number.isFinite(h) && h > 0 ? h : 42) + 14; // 工具栏高度 + 呼吸位（v2.3.3 的教训：别把目标顶到视口最上方被工具栏挡住）
      } catch { return 56; }
    },
  });
  window.mpExtras = extras;
  try { view.dispatch({ effects: extrasCompartment.reconfigure(extras.extension) }); } catch (e) { console.error('[extras] reconfigure failed', e); }
  try { extras.rebindKeys(); } catch (e) { console.error('[extras] rebindKeys failed', e); }
  /* 【文章版式】样式注入一次 + 按持久设置写根属性 + 把配方灌进编辑器状态。
    顺序：先注入 CSS（首帧就有正确规则）、再写属性、最后 dispatch 字段 ⇒ 首帧即正确版式。
    未选择（plain）时 applyArticleEdition 会摘掉全部属性，与旧行为逐字节一致。 */
  try {
    installArticleEditionStyles(document);
    const storedEdition = readStoredEdition();
    window.mpArticleEdition = {
      current: () => readStoredEdition(),
      set(edition, opts = {}) {
        const next = normalizeEdition(edition);
        try { localStorage.setItem(EDITION_STORAGE_KEY, JSON.stringify(next)); } catch { /* 无存储 */ }
        const snapshot = applyArticleEdition(next, opts);
        try { view.dispatch({ effects: setArticleEdition.of(next) }); } catch { /* 视图未就绪 */ }
        /* 版式换了，表格列宽/公式几何要重测（与主题切换同一口径）。 */
        try { mathGeometryVersion++; window.mpEngine?.commands.geometryIntent(); } catch { /* 忽略 */ }
        try { document.dispatchEvent(new CustomEvent('mp-article-edition-changed', { detail: snapshot })); } catch { /* 忽略 */ }
        return snapshot;
      },
      snapshot: (isDark) => ({ ...normalizeEdition(readStoredEdition()), tone: resolveEditionTone(readStoredEdition(), typeof isDark === 'boolean' ? isDark : interfaceIsDark(document)) }),
      isDark: () => interfaceIsDark(document),
    };
    applyArticleEdition(storedEdition, { isDark: interfaceIsDark(document) });
    view.dispatch({ effects: setArticleEdition.of(storedEdition) });
    /* 主题（明暗/配色）变化 ⇒ follow 档要跟着重解析一次属性值；显式档不变（但重写一次无害且幂等）。 */
    try {
      const root = document.documentElement;
      new MutationObserver(() => {
        const cur = readStoredEdition();
        if (cur.kind === 'plain') return;
        applyArticleEdition(cur, { isDark: interfaceIsDark(document) });
      }).observe(root, { attributes: true, attributeFilter: ['data-mode', 'data-editor-theme', 'data-mp-dark'] });
    } catch { /* 无 MutationObserver */ }
  } catch (e) { console.error('[edition] 版式初始化失败（按未选择处理）', e); }
  /* 【AI 选区润色】安装内核并把 open() 交给菜单/快捷键（extras.js 读 window.mpSelectionRewrite）。
     契约：installSelectionRewrite({getView, toast}) —— toast 用同一个提示通道。 */
  try {
    const rewrite = installSelectionRewrite({
      getView: () => view,
      toast: extras.toast,
      scopeOf: v => v.state.field(regionIndexField).epoch,
      canSeparateAt(v, pos) {
        const index = v.state.field(regionIndexField);
        if (pos <= (frontMatterOf(v.state.doc)?.to ?? -1)) return false;
        return !['math', 'table', 'code', 'markdown', 'mermaid', 'image']
          .some(kind => regionAt(index, pos, kind, false));
      },
    });
    window.mpSelectionRewrite = rewrite;
  } catch (e) { console.error('[selection-rewrite] 安装失败', e); }
  // 【首帧】登记表刚就位，立刻按用户所选配色重绘一次。这一段与上面的 boot 同属一个同步任务，
  // 中间不发生布局/绘制 ⇒ 首帧就是正确配色，不存在"先 TELARI 默认、再跳变"的闪烁。
  applyEditorTheme();
}

window.handler
  .on("open", ({ content }) => { boot(typeof content === "string" ? content : ""); })
  .on("replaceDocument", (val) => { window.mpEngine && window.mpEngine.replaceDocument(typeof val === "string" ? val : ""); })
  .on("setValue", (val) => { window.mpEngine && window.mpEngine.setValue(typeof val === "string" ? val : ""); })
  .on("requestText", () => { post("text", view ? view.state.doc.toString() : ""); });

// init 走 handler.emit：桥的握手看门狗靠截获 emit('init') 武装（双引擎同一自愈路径）。
window.handler.emit("init", {});
// 调试位：原生 keydown 日志（环形 60 条——事件层取证，防长会话无界增长）
try {
  window.__keyLog = [];
  document.addEventListener("keydown", (e) => {
    window.__keyLog.push(e.key + (e.shiftKey ? "+shift" : "") + (e.defaultPrevented ? "(prevented)" : ""));
    if (window.__keyLog.length > 60) window.__keyLog.shift();
  }, true);
} catch { /* 调试位 */ }

/* 【公众号草稿·3.7.1】渲染侧入口：宿主（桌面壳）发出 "wechatDraft" 命令时调用本入口。
 * 渲染器自己**不联网、不碰凭据**（CSP connect-src 'none'）；对话框只把可上传表示交给 window.mpHost。
 * 采用**同步**回调而不是异步抓文档：命令到达这一刻的正文就是要发的那一份，不给"晚一拍"留窗口。
 *
 * 【单一实现·2026-11-25】本条入口、发布面板的「微信预览/复制」与面板里的「发送到草稿箱」按钮
 * 全部委托给 `extras.buildWechatArticle()`（正文投影只有那一份）。原生菜单兼容名 `window.mpWechat.open`
 * 保持不变；它不再自己调 mdToHtml —— 否则会绕过文章版式（书页/研报）、外链文末编号与去重，
 * 也会与面板预览产生"预览一份、发出去另一份"的平行实现。 */
window.mpWechat = {
  open: async (options = {}) => {
    const api = window.mpExtras;
    if (!api || typeof api.openWechatDraft !== 'function') {
      return { ok: false, error: '编辑器还没就绪，暂时不能发送到公众号' };
    }
    try { return await api.openWechatDraft(options); }
    catch (error) { return { ok: false, error: String((error && error.message) || error) }; }
  },
  /* 只读投影（面板/探针用）：与上面同一条链，不打开对话框。 */
  article: async (options = {}) => {
    const api = window.mpExtras;
    if (!api || typeof api.buildWechatArticle !== 'function') return { ok: false, error: 'not-ready' };
    try { return await api.buildWechatArticle(options); }
    catch (error) { return { ok: false, error: String((error && error.message) || error) }; }
  },
  __ready: true,
};

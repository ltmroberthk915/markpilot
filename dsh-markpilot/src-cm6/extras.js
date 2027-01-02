/* CM6 引擎扩展包：更多菜单（文档操作 / 编辑器设置 / 帮助 / 关于）、大纲、导出、表格行列与复制。
 * 持续性偏好只在「编辑器设置」里：主题与字体、页面、界面与大纲、阅读、图片、快捷键。
 * 设计纪律：
 *  · 引擎核心（main.js）不动数据层：本模块只读 mathSpansField/lineStylesField，写文档一律用一次 dispatch（一次 Ctrl+Z 可退）。
 *  · 主题与颜色走 CSS 变量（--mp-*），不写死色值；面板/弹层用 absolute 挂在编辑面上，不占排版流。
 *  · 导出与复制：不把整篇+全部图片一次性塞进内存（v2.3.3 卡死的教训），分块拼接 + 体积闸门 + 进度提示。
 */

/* 【引用区表格·2026-10-08】表块前缀判据必须与渲染层/tables.js **同源**（同一函数，不是抄一份）：
   三处（渲染层 scanTables / 源码键位 tableBlockOf / 本模块的行列命令与复制）不同源，
   就会出现"渲染成表了、命令说不在表内"。 */
import { tableLead, withTableLead, isFenceAt, isSeparatorBody, tableSpanOf } from "./tables.js";
import { blockMathOutputCss, createOutputMeasure } from './block-math-output.js';
import { codeBlockAt, quoteLead, scanFenceLines, codeBody, inFrontMatter, listMarkerOf } from './markdown-context.js';
import { pastedMermaidBlock } from './markdown-fence.js';
import { EditorSelection } from '@codemirror/state';
import { sourceFrontMatter } from './frontmatter.js';
import { SearchQuery, getSearchQuery, setSearchQuery } from '@codemirror/search';
import { reserveImageInsertion, reserveImageInsertionAt, captureImageDocument } from './image-insertion.js';
import { inspectDrop, imageDropSurface, imageDropPlacement, droppedImageMarkdown } from './image-file-drop.js';
import { syntaxTree } from '@codemirror/language';
import { mathSourcePosition } from './math-source-map.js';
import { collectImageRefs, decodeImageAttribute, scanSourceImageRefs } from './resource-images.js';
import { renderInline, renderInlineSegment, codeSpanMarkers, inlineCodeSpans, hasUnescapedDollar, singleLineDisplayTex } from './inline-format.js';
import { FONT_ROLES, normalizeFontPreferences, fontPreferenceCss } from './font-preferences.cjs';
import { planDataImages, planAssetDataImages, imageExtension } from './data-images.cjs';
import { selectedLines } from './selection-lines.js';
import { clipboardFormula, clipboardStyle, serializeClipboardRuns } from './rich-clipboard.js';
import { embedImageRefs } from './image-export.js';
import { localImagePath } from './image-path.js';
import { applyImageTransfer, finishNativeImageTransfer, imageTransferFlavor, readImageTransfer, reconcilePastedDefinitions } from './image-transfer.js';
import { deleteGrapheme } from './grapheme-delete.js';
/* 【脚注·单一解析器】`[^label]` 的定义/引用识别归 notes 任务维护的纯模块。
   导出侧只消费它给出的 UTF-16 [from,to) 与稳定 ASCII DOM id，**不在这里另写第二套
   Markdown 脚注解析器**；未解析引用（resolved:false）保持原文，导出侧不会凭空造活链接。
   契约见 `.mp-verify/math-notes/pdf/README.md` 的「共享接口」一节。 */
import { footnoteExportPlan } from './footnote-export.js';
/* 【文章版式·书页/研报】配方只从 article-recipes.js 取（契约见该文件头）；本条只消费。
   来源：当前持久设置（article-edition 的 readStoredEdition）+ 导出那一刻的界面明暗。 */
import { readStoredEdition, normalizeEdition, resolveEditionTone, EDITION_STORAGE_KEY,
  EDITION_KINDS, EDITION_VARIANTS, EDITION_LABELS, EDITION_VARIANT_LABELS, EDITION_DESCRIPTIONS,
  editionNumbering, exportEditionCss } from './article-edition.js';
import { getArticleRecipe, articleDocumentCss } from './article-recipes.js';
import { buildArticleOutput, publishPreviewDocument } from './article-publish.js';
import { selfContainMedia, rasterizeSvgToPng } from './edition-math.js';
import { interfaceIsDark } from './edition-view.js';
/* 【Typora 社区主题·2026-10-09】用户想直接用 Typora 的主题 CSS。
   改写逻辑**不在这里另写一份**：2.x 线早有一份纯函数实现（`user-theme.mjs` 的 adaptTyporaTheme）
   ——`#write` → 我们的写作区、`:root` 变量挂到作用域属性上、带相对 url() 的 @font-face 丢掉、
   @media/@supports 照留。这里只传 `surface: '.cm-content'`，两条线的改写行为因此永远一致（AGENTS 错-4）。 */
import { adaptTyporaTheme } from "../../Typora-Editor-App/app/renderer/js/user-theme.mjs";
/* 【正文右键菜单复用·2026-10-10】编辑动作与工具栏共用同一张表（见 toolbar.js 的导出注释）。 */
import { TOOLBAR_ACTIONS } from "./toolbar.js";
/* 【公开快照·3.6.21·主控定稿】对外产物（单文件/文件夹 HTML、插件打印与 PDF、copyRich、表格
 *  TSV/HTML、mdToHtml/mdBodyChunks 直接调用）一律不携带编辑注释。
 *  文法真源是与编辑端共用的共享模块（主控已选 plan/public-markdown.js）：
 *   · publicMarkdown(source) 返回**变长新文档**：真注释被删除（block 注释保留换行），
 *     代码/数学/转义/链接目标逐字保留；结果**不是**源文偏移空间，下游必须当新文档处理；
 *   · commentRanges(source) 给**源文** UTF-16 区间（编辑端 Decoration / 表格按原坐标裁剪用）。
 *  · 无 "<!--" 的文档零解析、原样返回。
 *  本模块只消费，不解析；publicMarkdown 失败按导出失败处理（不回退源文，绝不把注释送进公开产物）。 */
import { publicMarkdown, commentRanges } from './public-markdown.js';

/** 面板样式（岛、弹层、面板、吐司） */
const CSS = `
/* ① 工具栏岛：**样式不在这里定义**——唯一来源是 main.js 里 .mp-toolbar 那段。
   本文件早先另写了一份 width:fit-content + margin:auto，在引擎的 position:fixed;left:0;right:0
   之下不生效、却又能盖掉引擎新写的半透明底（后注入同权重胜出），是"岛做好了"假绿的成因之一。 */
.mp-toolbar .mp-tb-sep { margin: 0 6px; }
/* 【键盘焦点·2026-11-16】图标按钮没有文字，焦点必须看得见；颜色由主题 token 派生，明暗自适应。 */
.mp-toolbar .mp-tb-item:focus-visible { outline: 2px solid var(--mp-primary); outline-offset: 1px; border-radius: 6px; }
/* ② 弹层/面板：统一观感
 * 【zoom 安全·2026-10-06】弹层挂 cm-editor（host() 返回的 view.dom）之内，而内容缩放是
 * .cm-editor 上的 CSS zoom。position:absolute 的 left/top 是**文档坐标**，会被 zoom 再乘一遍：
 * 实测 zoom=160% 时「更多」菜单落到 x=1464（视口只有 1400）⇒ 整块菜单在屏幕外，
 * 用户点不到「设置」等任何一项（这条同时是"设置面板打不开/滑杆假"的路径之一）。
 * 改 position:fixed：left/top 用**视口坐标**，不受 zoom 缩放；坐标来源 getBoundingClientRect
 * 本来也是视口坐标 ⇒ 两边同一坐标系。 */
.mp-pop { position: fixed; z-index: 60; min-width: 190px; /* 【普查实测·2026-10-10】60vh 太矮：更多菜单内容 625px / 可视 442px，底部项要滚动才够得到。 */ max-height: min(72vh, calc(100vh - 96px)); overflow: auto; overscroll-behavior: contain;
  background: var(--mp-bg); border: 1px solid var(--mp-border); border-radius: 10px;
  box-shadow: 0 8px 28px rgba(0,0,0,.22); padding: 6px; font: 13px/1.7 var(--mp-font-body); color: var(--mp-fg); }
.mp-pop-item { display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 5px 10px; border-radius: 6px; cursor: pointer; white-space: nowrap; }
.mp-pop-item:hover { background: color-mix(in srgb, var(--mp-bg) 78%, var(--mp-fg)); }
/* 【防拉伸·2026-11-16】状态栏开启时 main.js 给 .mp-pop 写了 bottom:24px；弹层全部是 top 定位，
   top+bottom 同时存在会把面板拉满（实测「更多」5 项从 y=105 铺到 y=968）。同权重覆盖为 auto；
   openPop 再按落点计算 max-height，只有视口不足时才滚动。本段是模板字符串，注释里不许出现反引号。 */
html[data-mp-statusbar="1"] .mp-pop { bottom: auto; }
/* 【菜单键盘焦点·2026-11-16】菜单项是 div + tabindex，方向键走位后必须看得见当前项。 */
.mp-pop-item:focus-visible { outline: 2px solid var(--mp-primary); outline-offset: -2px; background: color-mix(in srgb, var(--mp-bg) 78%, var(--mp-fg)); }
.mp-pop-item .k { color: var(--mp-muted); font-size: 12px; }
/* 【右键菜单透明度·2026-10-10 用户要求】菜单底色单独可调（设置 → 界面透明度 → 右键菜单）。
   双类名选择器 .mp-pop.mp-pop-menu 优先级高于 .mp-pop，覆盖不会失效；
   半透明时配一点毛玻璃，字才不至于跟下面的正文糊在一起。
   【写作纪律】本段在模板字符串里，注释不许出现反引号。 */
.mp-pop.mp-pop-menu { background: color-mix(in srgb, var(--mp-bg) var(--mp-context-menu-alpha, 100%), transparent);
  backdrop-filter: blur(6px); }
.mp-pop-title { padding: 4px 10px 6px; color: var(--mp-muted); font-size: 12px; }
/* 【弹层关闭按钮·2026-10-09 用户要求】所有弹层右上角常住 ✕（在 openPop 里统一插入，见那里的说明）。
   标题与首项右侧留出避让位，免得 ✕ 压住文字。 */
.mp-pop-close { position: sticky; top: 0; float: right; margin: -2px -2px 0 8px; width: 22px; height: 22px;
  display: inline-flex; align-items: center; justify-content: center; border-radius: 6px; cursor: pointer;
  color: var(--mp-muted); font-size: 13px; line-height: 1; z-index: 1; }
.mp-pop-close:hover { background: color-mix(in srgb, var(--mp-bg) 74%, var(--mp-fg)); color: var(--mp-fg); }
.mp-pop-title, .mp-pop > .mp-pop-item:first-of-type { padding-right: 30px; }
/* 【全应用面板关闭键·2026-10-09】.mp-dlg 一族的关闭键也必须**钉住**：.mp-dlg 是 overflow:auto 的滚动容器，
   改前 position:absolute 会随内容滚走（设置面板很长，等于没有关闭键）。
   注意：这一条与上面 .mp-pop-close 是同一手法——sticky + float，滚到哪儿都在。
   【写作纪律】本段是模板字符串，注释里不许出现反引号。 */
.mp-dlg .close { position: sticky; top: 0; float: right; z-index: 3; width: 24px; height: 24px; margin: -6px -8px 0 0;
  display: inline-flex; align-items: center; justify-content: center; border-radius: 6px; cursor: pointer;
  color: var(--mp-muted); background: color-mix(in srgb, var(--mp-bg) 92%, transparent); }
.mp-dlg .close:hover { background: color-mix(in srgb, var(--mp-bg) 74%, var(--mp-fg)); color: var(--mp-fg); }
.mp-dlg h3 { padding-right: 32px; }
.mp-pop-sep { height: 1px; background: var(--mp-border); margin: 5px 4px; }
/* 【更多面板密度·2026-11-16】「更多」只有一行小标题、五项和两条分隔线，套通用 .mp-pop 的
   1.7 行距与 6px 尾部内边距会显得空（实测整高 227px、末项盒底到边框 7px）。
   这里只收「更多」自己——面板由 openMore 挂上 mp-pop-more 类名，其余弹层一个字都不动：
   · 项行高 1.7 改为 1.45（行盒 22.1 降到 18.9，加 10px 内边距 = 28.9px 点击行，焦点环仍在盒内）；
   · 标题上下内边距 4/6 改为 2/4，行高 1.4（12px 字 = 16.8 行盒）；只改上下，右侧 30px 避让关闭键保持；
   · 分隔线上下外边距 5 改为 3（含 1px 线共 7px）；
   · 尾部内边距 6 改为 2（加 1px 边框 = 末项盒底到边框 3px）；顶部仍留 6px 给关闭键。
   五项合计约 191px；高度依旧由内容决定，不写死数值。
   本段在模板字符串里，注释不许出现反引号。 */
.mp-pop.mp-pop-more { padding-bottom: 2px; }
.mp-pop.mp-pop-more .mp-pop-title { padding-top: 2px; padding-bottom: 4px; line-height: 1.4; }
.mp-pop.mp-pop-more .mp-pop-item { line-height: 1.45; }
.mp-pop.mp-pop-more .mp-pop-sep { margin: 3px 4px; }
.mp-emoji-grid { display: grid; grid-template-columns: repeat(10, 1fr); gap: 2px; }
.mp-emoji-grid button { font-size: 17px; line-height: 1.4; background: transparent; border: 0; border-radius: 6px; cursor: pointer; padding: 2px 0; }
.mp-emoji-grid button:hover { background: color-mix(in srgb, var(--mp-bg) 76%, var(--mp-fg)); }
/* ③ 大纲面板 */
.mp-outline { position: fixed; z-index: 58; top: 44px; left: 12px; width: 260px; max-height: 62vh; overflow: auto;
  /* 表面语言与工具岛/停靠列统一：半透明底（--mp-outline-alpha）＋毛玻璃（--mp-outline-blur），
     两个值由「设置 → 界面透明度 → 大纲面板」逐项调；投影也改成从 --mp-fg 派生（原来写死了 rgba 黑）。 */
  background: color-mix(in srgb, var(--mp-bg) var(--mp-outline-alpha, 78%), transparent);
  -webkit-backdrop-filter: blur(var(--mp-outline-blur, 10px)) saturate(1.15); backdrop-filter: blur(var(--mp-outline-blur, 10px)) saturate(1.15);
  border: 1px solid var(--mp-border); border-radius: 10px;
  box-shadow: 0 8px 28px color-mix(in srgb, var(--mp-fg) 22%, transparent); padding: 8px 6px; font: 13px/1.6 var(--mp-font-body); }
.mp-outline-item { padding: 3px 8px; border-radius: 6px; cursor: pointer; color: var(--mp-fg);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mp-outline-item:hover { background: color-mix(in srgb, var(--mp-bg) 76%, var(--mp-fg)); }
.mp-outline-item.active { color: var(--mp-primary); background: color-mix(in srgb, var(--mp-bg) 84%, var(--mp-primary)); }
.mp-outline-item.h2 { padding-left: 20px; } .mp-outline-item.h3 { padding-left: 34px; }
.mp-outline-item.h4 { padding-left: 48px; } .mp-outline-item.h5 { padding-left: 62px; } .mp-outline-item.h6 { padding-left: 76px; }
/* ④ 吐司与对话框 */
.mp-toast { position: fixed; z-index: 70; left: 50%; transform: translateX(-50%); bottom: 18px;
  background: color-mix(in srgb, var(--mp-bg) 90%, var(--mp-fg)); color: var(--mp-fg);
  border: 1px solid var(--mp-border); border-radius: 8px; padding: 7px 14px; font: 13px/1.6 var(--mp-font-body);
  box-shadow: 0 6px 20px rgba(0,0,0,.20); }
.mp-dlg { position: fixed; z-index: 72; left: 50%; top: 50%; transform: translate(-50%,-50%); width: min(560px, 88%);
  max-height: 76vh; overflow: auto; background: var(--mp-bg); border: 1px solid var(--mp-border); border-radius: 12px;
  box-shadow: 0 16px 48px rgba(0,0,0,.30); padding: 16px 18px; font: 13px/1.75 var(--mp-font-body); color: var(--mp-fg); }
.mp-dlg h3 { margin: 0 0 8px; font-size: 15px; } .mp-dlg p { margin: 6px 0; color: var(--mp-fg); }
.mp-dlg .k { color: var(--mp-muted); }
.mp-dlg table { width: 100%; border-collapse: collapse; } .mp-dlg td { padding: 3px 6px; border-bottom: 1px solid var(--mp-border); }
/* （.mp-dlg .close 的常驻样式统一写在文件上方那一处，避免同一条规则两处定义、改一处漏一处。） */
.mp-key { display: inline-block; min-width: 58px; padding: 1px 7px; border: 1px solid var(--mp-border); border-radius: 5px;
  background: color-mix(in srgb, var(--mp-bg) 86%, var(--mp-fg)); font: 12px/1.6 var(--mp-font-mono); cursor: pointer; }
.mp-key.editing { border-color: var(--mp-primary); color: var(--mp-primary); }
/* 【发布面板·2026-11-25】只影响 .mp-pub 自己（版式/目标/宽度/预览舞台）。
   预览是沙箱 iframe（srcdoc＝与导出同一份文档），所以这里只管外壳：
   舞台固定高度、可滚；手机档把 iframe 压到 390px 居中。
   【两条实测缺陷】
    ① .mp-pub-row 的 display:flex 压过了 HTML 的 [hidden]{display:none} ⇒ 深色宿主下
       仍显示微信专属的「外链文末编号/同址去重」，且切目标时开关不跟着消失。
       这里显式 [hidden]{display:none !important}；
    ② 按钮/下拉当时继承 UA 默认黑字，在深色面板底色上几乎看不见。
       面板控件一律用宿主的 fg/bg/border 令牌（正文颜色不归这里管——那是发布件的事）。 */
.mp-pub { display:flex; flex-direction:column; gap:6px; color:var(--mp-fg); }
.mp-pub [hidden] { display:none !important; }
.mp-pub-row { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.mp-pub-row label { display:inline-flex; align-items:center; gap:6px; font-size:12px; color:var(--mp-fg); }
.mp-pub-row select { padding:3px 6px; border:1px solid var(--mp-border); border-radius:5px;
  background:var(--mp-bg); color:var(--mp-fg); font:12px var(--mp-font-body); }
.mp-pub-row .mp-key { min-width:auto; color:var(--mp-fg); background:color-mix(in srgb, var(--mp-bg) 86%, var(--mp-fg)); }
.mp-pub-row .mp-key[aria-selected="true"] { color:var(--mp-fg); border-color:var(--mp-primary); }
.mp-pub-row .mp-key[disabled] { opacity:.55; cursor:not-allowed; }
.mp-pub .k { color:color-mix(in srgb, var(--mp-fg) 78%, var(--mp-bg)); }
.mp-pub-stage { min-height:150px; }
.mp-pub-empty { padding:24px 8px; text-align:center; border:1px dashed var(--mp-border); border-radius:8px; }
.mp-pub-frame { transition:none; }
/* 【编辑器设置·2026-11-16】小窗也能用：面板自身可滚、左右两列各自滚；
   高度按视口收（不写死 540px 的旧上限），极矮时外层滚动而不是把内容裁掉。 */
.mp-settings { width:min(760px,calc(100vw - 48px)); box-sizing:border-box; overflow:auto; max-height:calc(100vh - 16px); }
.mp-settings-body { display:grid; grid-template-columns:130px minmax(0,1fr); height:min(540px,calc(100vh - 132px)); min-height:180px; }
.mp-settings-nav { display:flex; flex-direction:column; gap:4px; padding:4px 12px 4px 0; border-right:1px solid var(--mp-border); overflow:auto; min-height:0;
  overscroll-behavior:contain; scrollbar-width:thin; scrollbar-color:var(--mp-border) transparent; }
.mp-settings-nav button { text-align:left; padding:7px 10px; border:0; border-radius:6px; background:transparent; color:var(--mp-fg); font:inherit; cursor:pointer; }
.mp-settings-nav button[aria-selected="true"] { background:var(--mp-codeBg); color:var(--mp-primary); }
.mp-settings-nav button:focus-visible, .mp-settings .mp-key:focus-visible { outline:2px solid var(--mp-primary); outline-offset:1px; }
.mp-settings-content { overflow:auto; min-width:0; min-height:0; padding:0 12px;
  overscroll-behavior:contain; scrollbar-width:thin; scrollbar-color:var(--mp-border) transparent; }
.mp-settings-content [hidden] { display:none !important; }
.mp-settings-content h4 { margin:2px 0 8px; }
.mp-settings .k { color:color-mix(in srgb,var(--mp-fg) 80%,var(--mp-bg)); }
.mp-settings-content input[data-font-role] { box-sizing:border-box; width:100%; padding:5px 7px; border:1px solid var(--mp-border); border-radius:5px; background:var(--mp-bg); color:var(--mp-fg); font:13px system-ui,sans-serif; }
.mp-settings-content :disabled { cursor:not-allowed; opacity:.6; }
.mp-settings-content td:first-child { min-width:90px; }
.mp-settings-content .mp-key { color:var(--mp-fg); }
.mp-settings-nav::-webkit-scrollbar, .mp-settings-content::-webkit-scrollbar { width:8px; height:8px; background:transparent; }
.mp-settings-nav::-webkit-scrollbar-thumb, .mp-settings-content::-webkit-scrollbar-thumb { background:var(--mp-border); border-radius:99px; }
.mp-settings-nav::-webkit-scrollbar-track, .mp-settings-content::-webkit-scrollbar-track { background:transparent; }
@media(max-width:540px) { .mp-settings-body { grid-template-columns:100px minmax(0,1fr); } .mp-settings-content { padding:0 6px; } .mp-settings-content td { display:block; } }
@media(max-height:520px) { .mp-settings-body { height:calc(100vh - 118px); min-height:150px; } .mp-settings-nav { padding-right:6px; } .mp-settings-nav button { padding:5px 7px; } }
/* 【导出后可点链接·2026-10-09】提示条里的"打开所在文件夹"：跟主题色走，可点区域够大。 */
.mp-toast-link { color: var(--mp-primary); text-decoration: underline; cursor: pointer; margin-left: 4px; }
.mp-toast-link:hover { text-decoration: none; }
/* ⑤ 双开（形态 B）：主视图与从视图各占一半。分栏只用 flex（**不用 absolute**：主视图仍在排版流里，
   "面板不占排版流"这条不破）；两个 pane 各自独立滚动。分屏关闭时 host 上没有 .mp-split-on，
   这一组规则全部不命中 ⇒ 关闭态零成本（不是"开销小一点"）。色值一律由 --mp-* 派生，无硬编码色。 */
.mp-split-on { display: flex; align-items: stretch; }
.mp-split-on > .cm-editor { flex: 1 1 50%; min-width: 0; }
.mp-split-pane { flex: 1 1 50%; min-width: 0; height: 100%; overflow: hidden;
  border-left: 1px solid var(--mp-border);
  background: color-mix(in srgb, var(--mp-bg) 90%, var(--mp-fg)); }
/* 从视图观感：稍暗底 + 等宽 + 字号小一档（相对单位 ⇒ 编辑器字号整体放大时跟着走）；
   底/字色全部来自主题变量。顶部 padding 沿用全局 .cm-content 规则（工具栏是 fixed，会盖住首行）。 */
.mp-split-source { height: 100%; background: transparent; color: var(--mp-muted); }
.mp-split-source .cm-scroller { overflow: auto; padding: 0 0 40vh 0; background: transparent;
  font-family: var(--mp-font-mono); font-size: 0.86em; line-height: 1.65; }
.mp-split-source .cm-line { font-family: var(--mp-font-mono); }
/* 对侧当前块高亮：底色＝当前主题 bg↔primary 混色（禁硬编码色） */
.mp-split-source .cm-line[data-mp-hl] { background: color-mix(in srgb, var(--mp-bg) 78%, var(--mp-primary));
  border-radius: 3px; color: var(--mp-fg); }
.mp-tb-item.is-active { background: color-mix(in srgb, var(--mp-primary) 22%, transparent); opacity: 1; }
`;

const PALETTES = [
  // 【显示名】用户可见名＝宋韵（id 保持 telari-* 不动：它是 localStorage['editor-theme'] 的键，
  // 也是引擎 preferredEditorTheme() 的匹配依据，改 id 会让老用户的选择失效并牵动引擎映射）
  { id: 'telari-dark', name: '宋韵 深色', dark: true, vars: { '--mp-bg': '#1f2126', '--mp-fg': '#d7dae0', '--mp-heading': '#dee1e6', '--mp-muted': '#8b90a0', '--mp-faint': '#5d6272', '--mp-primary': '#4c9aff', '--mp-border': '#33363f', '--mp-codeBg': '#262a31', '--mp-capsule': '#2a2c31', '--mp-quoteBg': '#303237', '--mp-quoteBar': '#525661', '--mp-sel': 'rgba(76,154,255,0.26)', '--mp-kw': '#c58af9', '--mp-str': '#7ee787', '--mp-com': '#7d8590', '--mp-num': '#f0a35e', '--mp-typ': '#79c0ff' } },
  { id: 'telari-light', name: '宋韵 浅色', dark: false, vars: { '--mp-bg': '#ffffff', '--mp-fg': '#24292f', '--mp-heading': '#1e2227', '--mp-muted': '#6e7781', '--mp-faint': '#9aa2ad', '--mp-primary': '#0969da', '--mp-border': '#d8dee4', '--mp-codeBg': '#f2f4f7', '--mp-capsule': '#f2f2f3', '--mp-quoteBg': '#ebecec', '--mp-quoteBar': '#b3bac1', '--mp-sel': 'rgba(9,105,218,0.26)', '--mp-kw': '#8250df', '--mp-str': '#0a7d33', '--mp-com': '#6e7781', '--mp-num': '#b35900', '--mp-typ': '#0550ae' } },
  /* 【宋韵 深蓝·2026-11-04 用户要求】MarkPilot V2 最后版本的「宋体-暗」原色板
     （纸面 #2E3440 深蓝、正文 #C3C7CF、引用 #353C4A/#53607A、六级语法梯子）。
     V3 的 telari-dark 后来改用中性暗色 #1f2126，V2 的深蓝只留在 TELARI 首帧/导出兜底；
     这里把它作为第 10 套内置主题恢复，不改变现有「宋韵 深色」。 */
  { id: 'telari-blue-dark', name: '宋韵 深蓝', dark: true, vars: { '--mp-bg': '#2E3440', '--mp-fg': '#C3C7CF', '--mp-heading': '#EAEDF3', '--mp-muted': '#A4A8AE', '--mp-faint': '#76797F', '--mp-primary': '#28AAF1', '--mp-border': '#4B505B', '--mp-codeBg': '#232935', '--mp-capsule': '#232935', '--mp-quoteBg': '#353C4A', '--mp-quoteBar': '#53607A', '--mp-sel': 'rgba(40,170,241,0.28)', '--mp-kw': '#E4E7FF', '--mp-str': '#5EB597', '--mp-com': '#757E84', '--mp-num': '#C97F3D', '--mp-typ': '#96DCFF' } },
  /* 【宋韵 深蓝 浅色·同族补齐】深蓝家族的浅色面：同一套冷灰蓝纸面（#ECEEF2 底、
     #3B4252 正文、#88C0D0 主色）的镜像，六级语法梯子按同一亮度族重排，
     与深色不是"反相"而是各自独立调过的可读值（与 notion/solarized 两族的既有做法一致）。 */
  { id: 'telari-blue-light', name: '宋韵 深蓝 浅色', dark: false, vars: { '--mp-bg': '#ECEEF2', '--mp-fg': '#3B4252', '--mp-heading': '#2E3440', '--mp-muted': '#5E6B7F', '--mp-faint': '#8C97A6', '--mp-primary': '#2B6C8F', '--mp-border': '#D3D8E0', '--mp-codeBg': '#E3E7ED', '--mp-capsule': '#E6EAF0', '--mp-quoteBg': '#E0E5EC', '--mp-quoteBar': '#A9B3C1', '--mp-sel': 'rgba(43,108,143,0.24)', '--mp-kw': '#5E4B8B', '--mp-str': '#2F6B4F', '--mp-com': '#6C7787', '--mp-num': '#A05A28', '--mp-typ': '#1F5E7A' } },
  { id: 'notion-dark', name: 'Notion 深色', dark: true, vars: { '--mp-bg': '#191919', '--mp-fg': '#d4d4d4', '--mp-heading': '#dcdcdc', '--mp-muted': '#9b9b9b', '--mp-faint': '#6f6f6f', '--mp-primary': '#529cca', '--mp-border': '#2f2f2f', '--mp-codeBg': '#242424', '--mp-capsule': '#242424', '--mp-quoteBg': '#2a2a2a', '--mp-quoteBar': '#555555', '--mp-sel': 'rgba(82,156,202,0.26)', '--mp-kw': '#c191ff', '--mp-str': '#6fbf73', '--mp-com': '#808080', '--mp-num': '#e0a76a', '--mp-typ': '#6fb2d2' } },
  { id: 'notion-light', name: 'Notion 浅色', dark: false, vars: { '--mp-bg': '#ffffff', '--mp-fg': '#37352f', '--mp-heading': '#2d2b27', '--mp-muted': '#787774', '--mp-faint': '#a5a29c', '--mp-primary': '#2383e2', '--mp-border': '#e9e9e7', '--mp-codeBg': '#f7f6f3', '--mp-capsule': '#f3f3f3', '--mp-quoteBg': '#ededec', '--mp-quoteBar': '#c1c1bf', '--mp-sel': 'rgba(35,131,226,0.26)', '--mp-kw': '#9065b0', '--mp-str': '#448361', '--mp-com': '#787774', '--mp-num': '#d9730d', '--mp-typ': '#0b6e99' } },
  { id: 'solarized-dark', name: 'Solarized 深', dark: true, vars: { '--mp-bg': '#002b36', '--mp-fg': '#93a1a1', '--mp-heading': '#a6b2b2', '--mp-muted': '#657b83', '--mp-faint': '#586e75', '--mp-primary': '#268bd2', '--mp-border': '#0b3f4a', '--mp-codeBg': '#073642', '--mp-capsule': '#09323c', '--mp-quoteBg': '#0d3640', '--mp-quoteBar': '#2b545e', '--mp-sel': 'rgba(38,139,210,0.26)', '--mp-kw': '#859900', '--mp-str': '#2aa198', '--mp-com': '#586e75', '--mp-num': '#d33682', '--mp-typ': '#b58900' } },
  { id: 'solarized-light', name: 'Solarized 浅', dark: false, vars: { '--mp-bg': '#fdf6e3', '--mp-fg': '#657b83', '--mp-heading': '#53656b', '--mp-muted': '#93a1a1', '--mp-faint': '#b3a68a', '--mp-primary': '#268bd2', '--mp-border': '#eee8d5', '--mp-codeBg': '#f4eeda', '--mp-capsule': '#f4efdd', '--mp-quoteBg': '#efebda', '--mp-quoteBar': '#cecfc3', '--mp-sel': 'rgba(38,139,210,0.26)', '--mp-kw': '#859900', '--mp-str': '#2aa198', '--mp-com': '#93a1a1', '--mp-num': '#d33682', '--mp-typ': '#b58900' } },
  { id: 'github-dark', name: 'GitHub 深色', dark: true, vars: { '--mp-bg': '#0d1117', '--mp-fg': '#c9d1d9', '--mp-heading': '#d3d9e0', '--mp-muted': '#8b949e', '--mp-faint': '#6e7681', '--mp-primary': '#58a6ff', '--mp-border': '#21262d', '--mp-codeBg': '#161b22', '--mp-capsule': '#181d23', '--mp-quoteBg': '#1e2228', '--mp-quoteBar': '#464d55', '--mp-sel': 'rgba(88,166,255,0.26)', '--mp-kw': '#ff7b72', '--mp-str': '#a5d6ff', '--mp-com': '#8b949e', '--mp-num': '#79c0ff', '--mp-typ': '#ffa657' } },
  /* 【GitHub 浅色·同族补齐】GitHub 官方 Primer 浅色：底 #ffffff、正文 #24292f、主色 #0969da，
     六级语法取 primer 的 coral/blue/gray/orange 一套，与深色各自独立而非反相。 */
  { id: 'github-light', name: 'GitHub 浅色', dark: false, vars: { '--mp-bg': '#ffffff', '--mp-fg': '#24292f', '--mp-heading': '#1f2328', '--mp-muted': '#57606a', '--mp-faint': '#8c959f', '--mp-primary': '#0969da', '--mp-border': '#d0d7de', '--mp-codeBg': '#f6f8fa', '--mp-capsule': '#f6f8fa', '--mp-quoteBg': '#eef1f4', '--mp-quoteBar': '#afb8c1', '--mp-sel': 'rgba(9,105,218,0.22)', '--mp-kw': '#cf222e', '--mp-str': '#0a3069', '--mp-com': '#6e7781', '--mp-num': '#0550ae', '--mp-typ': '#953800' } },
  { id: 'sepia-light', name: '护眼米黄', dark: false, vars: { '--mp-bg': '#f7f1e3', '--mp-fg': '#3f3a33', '--mp-heading': '#34302a', '--mp-muted': '#7d7466', '--mp-faint': '#a89e8f', '--mp-primary': '#b5651d', '--mp-border': '#e3d9c6', '--mp-codeBg': '#efe6d4', '--mp-capsule': '#ece6d8', '--mp-quoteBg': '#e6e1d3', '--mp-quoteBar': '#bfb6a4', '--mp-sel': 'rgba(181,101,29,0.26)', '--mp-kw': '#8c5a2b', '--mp-str': '#4f7942', '--mp-com': '#8a8172', '--mp-num': '#a8562b', '--mp-typ': '#2f6f8f' } },
  /* 【护眼米黄 深色·同族补齐】纸黄家族的夜间面：暖褐底 #26221c、米白正文 #ded6c6，
     主色沿用家族赭石 #d9a05b 的提亮版；六级语法按暖色族重排，不回落宋韵。 */
  { id: 'sepia-dark', name: '护眼米黄 深色', dark: true, vars: { '--mp-bg': '#26221c', '--mp-fg': '#ded6c6', '--mp-heading': '#efe8da', '--mp-muted': '#a99e8b', '--mp-faint': '#7e7565', '--mp-primary': '#d9a05b', '--mp-border': '#3a342b', '--mp-codeBg': '#2e2921', '--mp-capsule': '#302b23', '--mp-quoteBg': '#332e26', '--mp-quoteBar': '#5b5347', '--mp-sel': 'rgba(217,160,91,0.26)', '--mp-kw': '#d9a05b', '--mp-str': '#9fb86a', '--mp-com': '#877d6d', '--mp-num': '#e08c5a', '--mp-typ': '#7fbfd0' } },
    /* 【柔和淡绿进主题列表·2026-10-09 用户要求】它本来只是「更多 → 配色」里的**阅读配色**；
       现在同样作为**主题配色**可选（同一套底色，补全浅色主题需要的语法色 token）。 */
    { id: 'green-light', name: '柔和淡绿', dark: false, vars: { '--mp-bg': '#e5eee2', '--mp-fg': '#2e4032', '--mp-heading': '#243026', '--mp-muted': '#516655', '--mp-faint': '#7c8f7e', '--mp-primary': '#245c68', '--mp-border': '#a7bca4', '--mp-codeBg': '#d5e2d2', '--mp-capsule': '#d5e2d2', '--mp-quoteBg': '#dde8da', '--mp-quoteBar': '#a7bca4', '--mp-sel': 'rgba(36,92,104,0.22)', '--mp-kw': '#31605c', '--mp-str': '#3f6b45', '--mp-com': '#6f8574', '--mp-num': '#8a5a2b', '--mp-typ': '#2f6070' } },
    /* 【柔和淡绿 深色·同族补齐】绿家族的夜间面：深墨绿底 #1b241d、浅苔白正文 #cfdccc，
       主色沿用家族青绿 #4f9aa6 的提亮版；六级语法按绿族重排，不回落宋韵。 */
    { id: 'green-dark', name: '柔和淡绿 深色', dark: true, vars: { '--mp-bg': '#1b241d', '--mp-fg': '#cfdccc', '--mp-heading': '#e2ecdf', '--mp-muted': '#93a795', '--mp-faint': '#6b7d6d', '--mp-primary': '#4f9aa6', '--mp-border': '#2c3a2f', '--mp-codeBg': '#212c23', '--mp-capsule': '#232f26', '--mp-quoteBg': '#253128', '--mp-quoteBar': '#455849', '--mp-sel': 'rgba(79,154,166,0.26)', '--mp-kw': '#6fd0c4', '--mp-str': '#8fce8a', '--mp-com': '#71856f', '--mp-num': '#d8a75f', '--mp-typ': '#7fc4c9' } },
];
const EMOJI = ['😀','😄','😁','😅','😂','🙂','😉','😊','😍','🤔','😐','😴','😭','😡','👍','👎','👏','🙏','💪','🎉','✨','🔥','💡','✅','❌','⚠️','❓','❗','⭐','📌','📎','📝','📖','📊','📈','📉','🔍','🔧','⚙️','🚀','🐛','🌱','🌸','☕','🍵','🎯','⏰','🧠','💬','📅','🔒','🔑'];

// Textus 1.4.9 document tokens, in light/dark pairs. Keep MarkPilot's
// syntax-highlighting roles for tokens without a document-theme counterpart.
for (const [family, label, dark, bg, fg, muted, border, accent, quoteBg, quoteBar] of [
  ['default', '默认', false, '#ffffff', '#1d1d1f', '#6e6e73', '#d2d2d7', '#007aff', '#f5f5f7', '#d2d2d7'],
  ['default', '默认', true, '#1c1c1e', '#f5f5f7', '#98989d', '#38383a', '#0a84ff', '#2c2c2e', '#48484a'],
  ['paper', '纸张', false, '#faf6ee', '#2b2620', '#706758', '#e4dcc8', '#9a5628', '#f1e9d8', '#b5652f'],
  ['paper', '纸张', true, '#1f1b16', '#e8ddc9', '#9c8f77', '#3a3226', '#d98b52', '#2b241c', '#d98b52'],
  ['slate', '石板', false, '#f7f8fa', '#1c2128', '#656d77', '#d8dee4', '#3467d2', '#eef1f5', '#3568d4'],
  ['slate', '石板', true, '#0d1117', '#e6edf3', '#8b949e', '#30363d', '#6ea8fe', '#161b22', '#6ea8fe'],
  ['forest', '森林', false, '#f5f7f2', '#22301f', '#616d5a', '#dbe3d3', '#487448', '#e9efe3', '#4c7a4c'],
  ['forest', '森林', true, '#141a12', '#dce8d6', '#8ea184', '#2a3526', '#79b579', '#1c2419', '#79b579'],
  ['prism', '棱镜', false, '#ffffff', '#1d1d1f', '#6e6e73', '#d2d2d7', '#0b7fa3', '#f5f5f7', '#d2d2d7'],
  ['prism', '棱镜', true, '#1c1c1e', '#f5f5f7', '#98989d', '#38383a', '#5fd0ec', '#2c2c2e', '#48484a'],
]) {
  const mode = dark ? 'dark' : 'light';
  const base = PALETTES.find(p => p.id === 'telari-' + mode);
  PALETTES.push({ id: 'textus-' + family + '-' + mode, name: 'Textus ' + label + (dark ? ' 深色' : ' 浅色'), dark, vars: {
    ...base.vars, '--mp-bg': bg, '--mp-fg': fg, '--mp-heading': fg, '--mp-muted': muted,
    '--mp-primary': accent, '--mp-border': border, '--mp-codeBg': quoteBg, '--mp-capsule': quoteBg,
    '--mp-quoteBg': quoteBg, '--mp-quoteBar': quoteBar, '--mp-sel': 'color-mix(in srgb, ' + accent + ' 26%, transparent)',
  } });
}

export function installExtras(deps) {
  // The stock panel commits on keyup/change. Text input and IME commits must
  // update the same query before the next Enter, without touching source/history.
  function syncSearchInput(event) {
    const input = event.target;
    if (input?.tagName !== 'INPUT' || (input.name !== 'search' && input.name !== 'replace') || event.isComposing) return;
    const panel = input.closest('.cm-search'), v = deps.getView();
    if (!panel || !v?.dom.contains(panel)) return;
    const current = getSearchQuery(v.state);
    const query = new SearchQuery({ ...current,
      search: panel.querySelector('input[name="search"]').value,
      replace: panel.querySelector('input[name="replace"]').value,
    });
    if (!query.eq(current)) v.dispatch({ effects: setSearchQuery.of(query) });
  }
  document.addEventListener('input', syncSearchInput, true);
  document.addEventListener('compositionend', syncSearchInput, true);
  const { EditorView, getView, getImageAt, imageSource, lineStylesField, mathSpansField, scrollOffset, exportTypoCss, footnoteAction } = deps;
  /* 【贴底/贴边翻转·2026-10-10（zoom-extremes 族 M6/M7）】三套右键菜单（图片 1567／表格 1643／表格行列 1734）
     都是**先定位、后加条目** ⇒ 定位那一刻菜单高度≈0，"下方放不下"根本判不出来 ⇒ 贴近视口底部右键时
     菜单伸出视口，只剩 36px／13px 的细条、**0 个可点项** ✗（实测 100/50/200/300 四档同签名）。
     逐处补钳制既繁琐又容易漏，这里用一个观察器在**菜单插入 DOM 之后**用 rAF 校一次：
     下方放不下就整体上移、右侧放不下就整体左移（照 1722 那条既有范式 ✓）。只依赖 document.body ✓。 */
  const fitMenuIntoViewport = (el) => {
    try {
      const pr = el.getBoundingClientRect();
      /* 【坐标系·2026-10-10】边界必须用**引擎自己的可视化区域**（host() 的矩形 ✓），不能用
         window.innerHeight —— 引擎跑在自己的文档里，"窗口高度"与用户看到的可见区未必相同
         （第一版就是这么没生效的 ✗）。pr 与 hr 同为视口坐标，相减得到的位移量才正确 ✓。 */
      const hs = (typeof host === "function") ? host() : null;
      const hr = (hs && hs.getBoundingClientRect) ? hs.getBoundingClientRect() : document.documentElement.getBoundingClientRect();
      const vBottom = (hr && hr.height) ? hr.bottom : (window.innerHeight || 800);
      const vRight = (hr && hr.width) ? hr.right : (window.innerWidth || 1200);
      /* 【拉伸根因与修复·2026-10-10（zoom-extremes M6/M7）】根因已用算术定死：
         `html[data-mp-statusbar="1"] .mp-pop { bottom: 24px; }`（main.js:3982 ✓ 原意是"别被状态栏盖住"）
         与菜单的**内联 top** 并存 ⇒ `position:fixed` 元素被**拉伸**：高度 = 视口底 − top − 24 − 边距
         ⇒ 越靠视口底越矮（实测 456 / 219 / 13，三档算术全对 ✓）⇒ 贴底右键时可视区里没有条目、
         **0 个可点项** ✗。菜单是 **top 锚定**的，必须显式清掉 bottom ⇒ 高度回到内容高度
         （仍受 .mp-pop 的 max-height 515 约束 ✓，超出时 overflow:auto 正常滚动 ✓）。 */
      el.style.bottom = "auto";
      const before = { top: el.style.top, left: el.style.left, prBottom: Math.round(pr.bottom), prRight: Math.round(pr.right), vBottom: Math.round(vBottom), vRight: Math.round(vRight) };
      /* 【空间自适应·2026-10-10（第二轮）】`bottom:auto` 已让菜单回到**内容高度** ✓（实测 529px、
         firstUsable:true ✓），但 200% 缩放下可用高度不足 ⇒ clipped:5、inViewport:false ✗。
         这里按"上下哪边空间大"处理：① 下方放不下、上方更宽裕 ⇒ **上翻**；② 一律把 max-height
         钳到可用空间（至少留 160px，超出走 overflow:auto 滚动 ✓）。 */
      /* 【选边 + 钳到该侧 + 除缩放位移·2026-10-10】上一版取"两侧较大者"✗ ⇒ 菜单待在**下方**却按
         **上方**空间给高度 ⇒ 实测 t=699/b=1227（溢出 511px ✗）。现在三步：
         ① 判断放上方还是下方（谁宽裕且下方确实放不下）；② maxHeight 钳到**所选那一侧**；
         ③ 上翻的位移量必须**除以缩放**（局部坐标 ≠ 视口 px ✗ —— 上上版就是栽在这里，菜单被推到 t=1377 ✗）。
         缩放比从元素自身的 rect/style 比值推出（position:fixed ⇒ 不受祖先偏移干扰 ✓，不新增依赖 ✓）。 */
      const rect = el.getBoundingClientRect();
      const localTop0 = parseFloat(el.style.top || "0");
      /* 【已回退"真源缩放"·2026-10-10】上一版改用 `--mp-zoom` 作分母 ✗ ⇒ 200% 档把 maxHeight 压得过小
         ⇒ M6/M7@200% 反而翻红（失败 4 → **6** ✗）。实测**启发式（rect.top/style.top）更优** ✓
         ⇒ 回退到那一版（失败 4、M6/M7 四档全绿 ✓）。M4@200% 的剩余问题下一轮换思路：
         用**高度比**（rect.height / styleHeight）推缩放 —— 高度随缩放线性变化 ✓，而 top 含偏移 ✗。 */
      /* 【实测缩放比·2026-10-10】前两版都在"猜比值"（top 比值 ✗ 会退化成 1；换 --mp-zoom 真源 ✗ 实测更差，
         失败 4→6 已回退）。现在**直接量**：放一个 `height:100px` 的 fixed 探针，读回它的 rect 高度
         ⇒ 比值就是该上下文里真实的缩放/变换系数 ✓（不管成因是 zoom 还是 transform ✓ 都能量到 ✓）。 */
      const zGuess = (() => {
        try {
          const p = document.createElement('div');
          p.style.cssText = 'position:fixed;left:-9999px;top:0;width:10px;height:100px;pointer-events:none';
          document.body.appendChild(p);
          const h = p.getBoundingClientRect().height;
          p.remove();
          if (h > 10 && h < 1000) return Math.max(0.2, Math.min(5, h / 100));
        } catch { /* 忽略 */ }
        return (localTop0 > 1 && rect.top > 1) ? Math.max(0.2, Math.min(5, rect.top / localTop0)) : 1;
      })();
      const vpTop = rect.top, h0 = rect.height;
      const below = Math.max(0, (vBottom - 8) - vpTop);
      const above = Math.max(0, vpTop - 8 - hr.top);
      const useAbove = below < Math.min(h0, 515) && above > below;
      const avail = Math.max(160, useAbove ? above : below);
      /* 【单位统一·2026-10-10】`avail` 来自 rect/vBottom（**视口 px** ✓），而 maxHeight 写的是**CSS px** ✗
         ⇒ 200% 档钳制量整整松一倍 ⇒ M4@200% 仍 clipped:9 ✗。除以缩放比即对齐（zGuess 已在上文 ✓）。 */
      /* 【扣自身盒余量·2026-10-10】M4@200% 的完整读数把它定死了：maxH 钳到 361 ✓ 而元素总高 374 ✗
         （374 − 361 = **13** = padding 12 + border 2 ✓）⇒ 底沿 721 > 视口 716 ⇒ 只差 5px 就判 ✗。
         `max-height` 钳的是**内容盒**高度 ⇒ 必须先扣掉自身盒余量，总高才装得下 ✓。 */
      /* 【余量取值修正·2026-10-10】原来用 `rect.height − el.clientHeight` ✗ —— 那是**钳制之后**测的 ✓，
         此时内容已被 max-height 压扁 ⇒ 余量只剩 **1px** ✗（真值 padding 12 + border 2 = **13px** ✓）
         ⇒ 钳制少扣 12px ⇒ 元素底沿 720 > 视口 716 ⇒ M4@200% 就差这 **5px** ✗。
         改用**计算样式**里的 padding+border ⇒ 与测量时机无关 ✓。 */
      const csBox = getComputedStyle(el);
      const boxExtra = ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth']
        .reduce((n, k) => n + (parseFloat(csBox[k]) || 0), 0);
      el.style.maxHeight = Math.min(515, Math.round(Math.max(80, avail - boxExtra) / (zGuess || 1))) + "px";
      /* 【条件修正·2026-10-10】原来写 `h0 > avail` ✗ ⇒ 上翻场景里 h0(528) > avail(691) 恒假 ⇒ 永不位移 ✗
         （实测 t=699/b=1227 一字未变 ✗）。正确条件是"**菜单向下溢出**"：top + 目标高度 > 视口底 − 8 ✓。 */
      if (useAbove && vpTop + Math.min(h0, 515) > vBottom - 8) {
        const shiftVp = Math.min(h0, (vpTop + avail) - (vBottom - 8));
        if (shiftVp > 0) el.style.top = Math.max(4, localTop0 - shiftVp / zGuess) + "px";
      }
      /* 【已回退"上翻"·2026-10-10】上一版在这里做 `style.top -= (pr.height - spaceAbove)` ✗ ——
         `pr` 是**视口坐标**、`style.top` 是**缩放后的局部坐标**（--mp-zoom 在 .cm-editor 上 ✓），
         两者相减 ⇒ 位移量被放大 ⇒ 实测菜单被推到 **t=1377**（完全出屏 ✗✗）。
         正确做法要像 positionTableBar 那样先 `mpZoomOf(view.dom)` 再换算 ✗ ⇒ 本轮先回退，
         只保留已验证有效的两半：`bottom:auto`（高度回到内容 ✓）与 `maxHeight` 钳制（三档 M4 转 ✓）。 */
      if (pr.right > vRight - 4) el.style.left = Math.max(4, parseFloat(el.style.left || "0") - (pr.right - (vRight - 4))) + "px";
      /* 自证：钩子触发没触发、算出来什么 ⇒ 下次复跑直接读 window.__menuFit（避免再出现
         "什么都没发生却被当成没效果 / 没触发却当成不生效" ✗ —— 错-24 的同族）。 */
      try { (window.__menuFit = window.__menuFit || []).push({ ...before, afterTop: el.style.top, afterLeft: el.style.left }); } catch { /* 忽略 */ }
    } catch { /* 忽略 */ }
  };
  try {
    const mo = new MutationObserver((muts) => {
      for (const m of muts) for (const n of m.addedNodes) {
        if (n && n.classList && n.classList.contains('mp-pop-menu')) requestAnimationFrame(() => fitMenuIntoViewport(n));
      }
    });
    mo.observe(document.body, { childList: true, subtree: true });
  } catch { /* 观察器装不上时保持原行为 */ }
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);

  /** 浮层的挂载点。
   *  【zoom 安全·2026-10-06 · 关键】必须是 **document.body**，不能是 `view.dom`（.cm-editor）：
   *  内容缩放是 `.cm-editor` 上的 CSS `zoom`，而**祖先的 zoom 会把 `position:fixed` 子元素一起缩放**
   *  （fixed 只免疫"祖先有 transform"，不免疫 zoom）。实测 zoom=160% 时「更多」菜单
   *  rect.x=1464（视口 1400）⇒ 菜单整块在屏幕外，用户点不到「设置」——这也是"设置面板打不开、
   *  看着像滑杆坏了"的路径之一。挂到 body 后浮层永远在缩放盒之外，left/top 就是纯视口坐标。
   *  副作用检查：这些浮层的位置**全部**来自 getBoundingClientRect（视口坐标），
   *  且样式是全局类名（不依赖 .cm-editor 祖先）⇒ 换挂点不影响既有观感。 */
  const host = () => (document.body || (getView() ? getView().dom : null));
  let pop = null, outlineEl = null, toastEl = null, dlgEl = null, currentPalette = null, unsubPrefs = null;

  const panelLifecycles = new WeakMap();
  function armPanel(el, onClose = null) {
    if (!panelLifecycles.has(el)) panelLifecycles.set(el, {
      focus: document.activeElement, ticket: window.mpEngine?.commands.capture(),
      onClose, cleanup: new Set(), recording: null,
    });
    return panelLifecycles.get(el);
  }
  function closePanel(el, restoreFocus = false) {
    if (!el) return;
    const lifecycle = panelLifecycles.get(el);
    const active = document.activeElement;
    // Closing a panel is a new explicit focus intent. Keep a newer editor or
    // external native-input owner when the panel did not own the current focus.
    const returnFocus = restoreFocus && (el.contains(active) || active === document.body || (active === lifecycle?.focus && !getView()?.hasFocus));
    panelLifecycles.delete(el);
    if (pop === el) pop = null;
    if (dlgEl === el) dlgEl = null;
    el.remove();
    if (lifecycle) {
      for (const cleanup of lifecycle.cleanup) cleanup();
      lifecycle.onClose?.();
      if (returnFocus) {
        const previous = lifecycle.focus;
        const commands = window.mpEngine?.commands;
        const sameDocument = lifecycle.ticket && commands?.valid(lifecycle.ticket, { source: false, intent: false });
        if (sameDocument && previous?.isConnected && previous.matches('input, textarea, [contenteditable="true"]') &&
            !previous.closest('.cm-editor') && previous.getClientRects().length) {
          previous.focus({ preventScroll: true });
          if (previous.contains(document.activeElement)) return;
        }
        if (lifecycle.ticket && commands?.resume(lifecycle.ticket, { intent: false })) return;
        // A different document invalidates the old owner. Explicit panel close
        // may return to the current editor, without reviving an old selection.
        if (document.hasFocus() && document.activeElement === document.body) window.mpEngine?.focus();
      }
    }
  }
  const closePop = () => closePanel(pop);
  const closeDlg = () => closePanel(dlgEl);
  /** 提示条。第三参 action = { label, onClick } 时渲染成"文字 + 可点链接"，停留时间拉到 ≥6s（够点）。 */
  function toast(text, ms = 1800, action = null) {
    const h = host(); if (!h) return;
    if (!toastEl) { toastEl = document.createElement('div'); toastEl.className = 'mp-toast'; h.appendChild(toastEl); }
    if (action && action.label) {
      toastEl.textContent = '';
      toastEl.appendChild(document.createTextNode(String(text) + ' '));
      const a = document.createElement('a');
      a.className = 'mp-toast-link'; a.href = '#'; a.textContent = action.label;
      a.onclick = (e) => { e.preventDefault(); try { action.onClick && action.onClick(); } catch { /* 忽略 */ } };
      toastEl.appendChild(a);
      ms = Math.max(ms, 6000);
    } else toastEl.textContent = text;
    toastEl.style.display = 'block';
    clearTimeout(toast._t); toast._t = setTimeout(() => { if (toastEl) toastEl.style.display = 'none'; }, ms);
  }
  /** 【导出后可点链接·2026-10-09 用户要求】导出收尾统一走这里：一条带「打开所在文件夹」的提示。
   *  壳层用 showItemInFolder（打开资源管理器并**选中刚导出的文件**）；文件被移走则退而打开其目录。 */
  /** 【导出后可点链接】统一的"打开所在文件夹"动作对象（toastExported 与 say 共用一份实现）。 */
  function openFolderAction(target) {
    return {
      label: '打开所在文件夹',
      onClick: () => {
        const h = window.mpHost;
        if (!h || typeof h.showItem !== 'function') { toast('当前宿主不支持打开文件夹'); return; }
        Promise.resolve(h.showItem(String(target || ''))).then((r) => { if (r && r.ok === false) toast('打开失败：' + (r.error || '未知')); }).catch(() => { });
      },
    };
  }
  /** 【剪贴板写入·2026-10-10】三级：壳层 clipboard.write → navigator.clipboard → textarea+execCommand。
      为什么要壳层那一级：渲染进程的 navigator.clipboard 需要手势/权限，实测"点菜单项"这条路会失败，
      而失败是**静默**的（剪贴板留着旧内容，用户粘出来是上一个东西）。 */
  function sourceTextPayload(text, transfer = null) {
    // Host menu commands use the existing plain/HTML clipboard transport.
    // Only ambiguous tabular source needs the additional literal HTML flavor.
    if (!transfer && (!/[\r\n]/.test(text) || (!text.includes('\t') && !/^\s*\|/m.test(text)))) return { text };
    const receipt = transfer ? ' data-markpilot-image-transfer="' + transfer + '"' : '';
    return { text, html: '<pre data-markpilot-source="markdown"' + receipt + '>' + esc(text) + '</pre>' };
  }
  async function writeClip(payload, token) {
    const text = String((payload && payload.text) || "");
    const html = (payload && payload.html) ? String(payload.html) : "";
    const h = window.mpHost;
    if (h && typeof h.beginClipboardIntent === "function") {
      if (typeof h.writeClipboard !== "function") return false;
      try { const r = await h.writeClipboard({ text, html }, token); return !!(r && r.ok === true); }
      catch { return false; }
    }
    if (h && typeof h.writeClipboard === "function") {
      try { const r = await h.writeClipboard({ text, html }); if (r && r.ok) return true; } catch { /* legacy browser compatibility */ }
    }
    try {
      const item = html
        ? new ClipboardItem({ "text/plain": new Blob([text], { type: "text/plain" }), "text/html": new Blob([html], { type: "text/html" }) })
        : new ClipboardItem({ "text/plain": new Blob([text], { type: "text/plain" }) });
      await navigator.clipboard.write([item]);
      return true;
    } catch { /* 落到兜底 */ }
    if (html.includes('data-markpilot-image-transfer=')) return false; // A text-only fallback would discard the image's source receipt.
    try {
      const ta = document.createElement("textarea");
      ta.value = text; document.body.appendChild(ta); ta.select();
      const ok = document.execCommand("copy"); ta.remove();
      return !!ok;
    } catch { return false; }
  }
  function toastExported(text, targetPath) {
    const target = String(targetPath || '');
    if (!target) { toast(text, 4000); return; }
    toast(text, 6000, openFolderAction(target));
  }

  /* ── 主题调色盘（单一渲染事务） ────────────────────────────────────────────
   * 原先 --mp-* 上坐着**四个互不认识的写者**：引擎 applyEditorTheme、本函数、明暗切换（现居设置）、
   * EXE 壳 host.js applyTheme，靠"谁后写"定胜负。实测病象：github-dark 后点一次工具栏「切换明暗」
   * → 整页翻成 telari-light，而 localStorage 写成 editor-theme=telari-light 且 dark=true 自相矛盾，
   * 菜单却仍显示「GitHub 深色 · 当前」。
   * 现在 window.mpTheme 是**唯一写者**：本函数、工具栏、引擎 setTheme、EXE 壳全部委托 themeApply()，
   * "换主题"从两次写收成**一个事务**；dataset.editorTheme 成为登记 id 的回显（判据与渲染同源）。 */
  function themeApply(id) {
    const p = PALETTES.find((x) => x.id === id) || PALETTES[0];
    currentPalette = p.id;
    const root = document.documentElement;
    root.dataset.editorTheme = p.id;
    root.dataset.mode = p.dark ? 'dark' : 'light';
    for (const [k, v] of Object.entries(p.vars)) root.style.setProperty(k, v);   // 键本身带 --mp- 前缀
    // Keep the imported theme as the final appearance layer at every entry.
    // The element guard also keeps the initial palette call outside its TDZ.
    if (document.getElementById('mp-user-theme')) applyUserTheme();
    if (root.dataset.mpReading === '1') {
      const reading = READING_PALETTES.find(x => x.id === readingPalette());
      if (reading?.vars) for (const [key,value] of Object.entries(reading.vars)) root.style.setProperty(key,value);
    }
    try { localStorage.setItem('editor-theme', p.id); localStorage.setItem('dark', p.dark ? 'true' : 'false'); } catch { }
    return p;
  }
  function applyPalette(id) { toast(`主题：${themeApply(id).name}`); }
  window.mpTheme = {
    list: () => PALETTES.map((p) => ({ id: p.id, name: p.name, dark: !!p.dark })),
    has: (id) => PALETTES.some((p) => p.id === id),
    byId: (id) => PALETTES.find((x) => x.id === id) || null,
    current: () => currentPalette,
    apply: (id) => themeApply(id),
    /* 同族明暗邻居。补齐后每个家族都有 dark/light 两边 ⇒ 不再回落宋韵；
     * 兜底分支只在登记表本身缺项时生效（例如用户导入的 CSS 主题被选中）。 */
    sibling: (id) => {
      const p = PALETTES.find((x) => x.id === id);
      if (p) { const fam = p.id.replace(/-(dark|light)$/, ''); const s = PALETTES.find((x) => x.id === fam + (p.dark ? '-light' : '-dark')); if (s) return s.id; }
      return (p && p.dark) ? 'telari-light' : 'telari-dark';
    },
  };
  // 「当前」判据与持久真源对齐（原先 currentPalette 只在点过一次之后才有值 ⇒ 菜单与画面漂移）
  try { currentPalette = localStorage.getItem('editor-theme') || 'telari-dark'; } catch { currentPalette = 'telari-dark'; }

  /* ── 通用弹层 ── */
  function openPop(anchor, build) {
    const h = host(); if (!h) return;
    closePop();
    pop = document.createElement('div');
    pop.className = 'mp-pop';
    armPanel(pop);
    /* 【定位·2026-10-08】锚点必须**可见**才按它定位：阅读模式下工具栏 `display:none`，
       锚点的 rect 全是 0，照着算会把菜单顶到 (6,6) 甚至负坐标（用户报障形态：菜单"跑到屏幕外"）。
       锚点不可见（或被隐藏）时退回**视口右上角**（阅读态唯一合理的落点）。 */
    const ar = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
    const anchorVisible = !!ar && ar.width > 0 && ar.height > 0 && ar.bottom > 0;
    const hr = h.getBoundingClientRect();
    let left, top;
    if (anchorVisible) { left = Math.max(6, Math.min(ar.left - hr.left, hr.width - 220)); top = ar.bottom - hr.top + 6; }
    else { left = Math.max(6, hr.width - 240); top = 8; }
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
    /* 【按内容定高·2026-11-16】main.js 在状态栏开启时给 .mp-pop 写了 bottom:24px。
       固定定位同时有 top 与 bottom ⇒ 面板被拉满（实测 5 项「更多」从 y=105 铺到 y=968）。
       这里显式 bottom:auto，高度只由内容决定；max-height 量完再按“落点以下还剩多少”设，
       只在视口不足时出现滚动，长面板行为不变。 */
    pop.style.bottom = 'auto';
    pop.style.height = 'auto';
    pop.style.maxHeight = '';
    build(pop);
    /* 【关闭按钮·2026-10-09 用户要求】**凡是弹出面板，右上角常住一个 ✕**。
       为什么必须在这里做：弹层有十几个入口（更多/表格/主题配色/表情/大纲…），
       在每处各自加必然漏；这里是**唯一**的构造点（`openPop`）。
       顺手解决"点了别处才关"的旧问题：以前只能点空白处关闭，鼠标离得远时不方便。 */
    if (!pop.querySelector('.mp-pop-close')) {
      const panel = pop;
      const x = document.createElement('span');
      x.className = 'mp-pop-close';
      x.textContent = '✕';
      x.title = '关闭（Esc）';
      x.setAttribute('role', 'button');
      x.setAttribute('aria-label', '关闭');
      x.tabIndex = 0;
      x.onclick = (e) => { e.stopPropagation(); closePanel(panel, true); };
      x.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); x.click(); } };
      pop.insertBefore(x, pop.firstChild);
    }
    h.appendChild(pop);
    /* 建完再夹一次：先在当前落点量内容高度；放不下就整体上移，再按最终落点设 max-height。
       内容比视口矮时 max-height 不生效（height:auto）⇒ 不会产生空白拉伸。
       底边留出状态栏高度（main.js 的 statusbar 规则是 24px）：面板可以接近底边，但不压状态栏；
       这个值只参与“可用高度”计算，不再用 CSS bottom 去拉伸面板。 */
    try {
      const pr = pop.getBoundingClientRect();
      const gap = 4;
      const statusbarInset = (() => { try { return document.documentElement.dataset.mpStatusbar === '1' ? 24 : 0; } catch { return 0; } })();
      const bottomLimit = hr.bottom - Math.max(gap, statusbarInset);
      let topPx = top;
      const roomBelow = bottomLimit - topPx;
      if (pr.height > roomBelow) topPx = Math.max(hr.top + gap, Math.min(topPx, bottomLimit - pr.height));
      pop.style.top = topPx + 'px';
      pop.style.maxHeight = Math.max(140, Math.floor(bottomLimit - topPx)) + 'px';
      if (pr.right > hr.right - gap) pop.style.left = Math.max(gap, (hr.right - gap - pr.width) - hr.left) + 'px';
    } catch { /* 量不到就保持初值 */ }
    const panel = pop, lifecycle = panelLifecycles.get(panel);
    const away = e => { if (panel.isConnected && !panel.contains(e.target) && e.target !== anchor) closePanel(panel); };
    const awayTimer = setTimeout(() => { if (panel.isConnected) document.addEventListener('mousedown', away, true); }, 0);
    lifecycle.cleanup.add(() => { clearTimeout(awayTimer); document.removeEventListener('mousedown', away, true); });
  }

  /* ── 快捷键设置（Compartment 重配 keymap；白名单动作） ── */
  /* 【Typora 口径·2026-10-10 用户报障补齐】默认表对齐 Typora 的常用格式键：
   *   Ctrl+B 加粗 / Ctrl+I 斜体 / Ctrl+U 下划线（存 `<u>…</u>`）/ Alt+Shift+5 删除线。
   *  Ctrl+Shift+X 仍可用（用户可在「编辑器设置 → 快捷键」里改成它）——原值写死成默认值。
   *  ⚠️ `Mod-i` 撞车记录：@codemirror/commands 的 **defaultKeymap**（由 basicSetup 装上）
   *  把 `Mod-i` 绑给 `selectParentSyntax`（选中语法父节点），且它带 `preventDefault`。
   *  本表的 compartment 原先是裸 `keymap.of(...)`（默认优先级）⇒ **被它抢先**，于是 Ctrl+I
   *  在真实按键下"没有斜体、光标却跑到整篇末尾"（实测 sel=0/16、文档零改动）。
   *  对策见 rebindKeys：本表改用 `Prec.high`，与 tableKeys / zoomKeys 同级。 */
  /* 【脚注入口】一个动作覆盖三种上下文：光标在引用上 → 跳到定义；在定义里 → 回到
     本次触发的那一处引用；在普通正文 → 在光标处插入引用并把定义追加到文末。
     与正文上标/定义回链共用 footnotes-view.js 的同一套导航，不另造第二套落点逻辑。 */
  /* 【AI 润色】唯一实现：正文右键的 explicit 动作与宿主 action 共用。
     为什么不复用 toolbarClick：它用 `commands.run(..., {focus:'control'})`，会把焦点交给
     "控制面"，而润色内核按 live selection 取目标、并要求编辑器仍持有焦点 ⇒ 焦点被抢走时
     选区虽然还在，面板却会立在错误的所有者上。这里直接调 open()，焦点留在正文。
     未选中时内核自己 toast「请先选中要润色的文字」，这里不重复第二次。 */
  function openAiRewrite() {
    const api = window.mpSelectionRewrite;
    if (!api || typeof api.open !== 'function') {
      toast('AI 润色内核未就绪（请更新到含该模块的版本）', 3000);
      return 'unsupported';
    }
    try { return api.open(); }
    catch (error) { toast('AI 润色失败：' + String((error && error.message) || error)); return 'error'; }
  }

  function runFootnote() {
    const view = getView();
    const result = footnoteAction ? footnoteAction(view) : null;
    if (result && result.ok === false) {
      if (result.reason === 'ref-hidden') toast('光标在代码、公式或注释里（或与相邻链接/脚注语法相连），不能插入脚注；已取消，原文未改动');
      else if (result.reason === 'def-hidden') toast('文档末尾有未闭合的注释/代码块/公式或容器，脚注定义会被隐藏；已取消，原文未改动');
      else if (result.reason === 'verify-failed') toast('无法校验脚注落点，已取消（原文未改动）');
      else if (result.reason === 'table') toast('表格内不能插入脚注——请先把光标移到表外');
      else if (result.reason === 'readonly') toast('阅读模式下不能插入脚注');
      else if (result.reason === 'target-gone') toast('原来的引用已被删除，未跳转；再执行一次可回到第一条引用');
      else if (result.reason === 'no-refs') toast('这条脚注没有引用可返回');
      return false;
    }
    return !!(result && result.ok !== false);
  }

  const DEFAULT_KEYS = {
    bold: 'Mod-b', italic: 'Mod-i', underline: 'Mod-u', strike: 'Alt-Shift-5',
    code: 'Mod-e', inlineMath: 'Mod-Shift-e', blockMath: 'Mod-Shift-m', codeBlock: 'Mod-Shift-k',
    quote: 'Mod-Shift-q', list: 'Mod-l', save: 'Mod-s', outline: 'Mod-Shift-o', export: '',
    footnote: 'Mod-Alt-n',
  };
  /* 【AI 润色快捷键已移除·2026-11-27】原本 `Mod-Alt-r` 由 aiRewriteKeys 挂进 keymap。
     现按要求删除该 CM keymap、常量 AI_REWRITE_KEY 与 helper aiRewriteFromKeyboard：
     AI 润色只保留**真实选区右键**的 explicit 动作与宿主 action（openAiRewrite 仍在）。 */
  const ACTIONS = {
    /* 行内格式全部走 toolbar.js 的同一个 wrap（唯一实现；落点规则与工具栏按钮逐字节一致）。 */
    bold: (v) => deps.wrapInline(v, '**'), italic: (v) => deps.wrapInline(v, '*'),
    underline: (v) => deps.wrapInline(v, '<u>', '</u>'), strike: (v) => deps.wrapInline(v, '~~'),
    code: (v) => deps.wrapInline(v, '`'),
    inlineMath: (v) => deps.wrapInline(v, '$'),
    blockMath: (v) => TOOLBAR_ACTIONS['block-math'](v), codeBlock: (v) => TOOLBAR_ACTIONS.code(v),
    quote: (v) => toggleLinePrefix(v, '> '), list: (v) => toggleLinePrefix(v, '- '),
    /* 【Ctrl+S·2026-10-10 普查实测】改前调 window.mpHost.__save —— 这个函数**全仓从未定义**，
       于是页面内 Ctrl+S 是空转（真正落盘的是 500ms 自动保存）。现在走壳层已有的 file:save 通道
       （与自动保存同一条）：有路径就直接写；没有路径就退到「另存为」。失败给提示，不静默。 */
    save: () => {
      const h = window.mpHost;
      if (!h) return;
      if (typeof h.__save === 'function') { h.__save(); return; }
      try {
        const v = getView(); if (!v) return;
        const text = v.state.doc.toString();
        Promise.resolve(typeof h.docInfo === 'function' ? h.docInfo() : null).then((d) => {
          const p = d && (d.filePath || d.path || d.file);
          if (p && typeof h.save === 'function') {
            Promise.resolve(h.save(p, text)).then((r) => { if (r && r.ok === false) toast('保存失败：' + (r.error || '未知')); else toast('已保存'); }).catch(() => toast('保存失败'));
          } else if (typeof h.saveAs === 'function') {
            Promise.resolve(h.saveAs()).then((r) => { if (r && r.ok) toast('已保存'); }).catch(() => { });
          } else toast('当前宿主不支持保存');
        }).catch(() => { });
      } catch (e) { console.error('[mp] Ctrl+S 失败：', e); }
    },
    outline: () => toggleOutline(), export: () => exportHtml(),
    footnote: () => runFootnote(),
  };
  function keyConfig(persistMigration = true) {
    try {
      const saved = JSON.parse(localStorage.getItem('mp-keys') || '{}');
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return { ...DEFAULT_KEYS };
      const cfg = { ...DEFAULT_KEYS, ...saved };
      if (!localStorage.getItem('mp-key-defaults-352')) {
        const next = { inlineMath: 'Mod-Shift-e', blockMath: 'Mod-Shift-m', quote: 'Mod-Shift-q', codeBlock: 'Mod-Shift-k' };
        // Compare only the four new combinations; leave unrelated spellings intact.
        const claimed = (combo) => {
          const parts = String(combo || '').toLowerCase().split('-'), key = parts.pop();
          return /^[emqk]$/.test(key) && parts.some(p => /^(s|shift)$/.test(p))
            && parts.some(p => /^(mod|c|ctrl|control)$/.test(p))
            && parts.every(p => /^(mod|c|ctrl|control|s|shift)$/.test(p));
        };
        for (const [action, combo] of Object.entries(cfg)) if (!(action in next) && claimed(combo)) cfg[action] = '';
        Object.assign(cfg, next);
        // A failed write must never leave a completed migration marker.
        if (persistMigration) { try { localStorage.setItem('mp-keys', JSON.stringify(cfg)); localStorage.setItem('mp-key-defaults-352', '1'); } catch { } }
      }
      return cfg;
    } catch { return { ...DEFAULT_KEYS }; }
  }
  function setKey(action, combo) { const c = keyConfig(); c[action] = combo; try { localStorage.setItem('mp-keys', JSON.stringify(c)); } catch { } rebindKeys(); }
  const comboOf = (e) => {
    const parts = []; if (e.ctrlKey || e.metaKey) parts.push('Mod'); if (e.shiftKey) parts.push('Shift'); if (e.altKey) parts.push('Alt');
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (!['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) parts.push(k);
    return parts.join('-');
  };
  /** 键位显示：`Mod` → `Ctrl`（Windows 口径）。Alt/Shift 组合原样显示。 */
  const showCombo = (c) => String(c || '').replace('Mod', 'Ctrl');
  function rebindKeys(persistMigration = true) {
    // These product actions use document/context data directly. If a future
    // high-priority action queries CM6 syntax, prepare the pending tree through
    // the shared asyncMarkdown guard before executing that action.
    const v = getView(); if (!v || !deps.keyCompartment) return;
    const cfg = keyConfig(persistMigration);
    /* 【#46·2026-10-18 实测缺陷 M5】拒收无修饰键的组合（除 F1-F24）：高优先级 keymap 带
       preventDefault，录成单字母后该字母在正文被全局吞掉；同时中和旧版已落盘脏键位（升级自愈）。 */
    const usableCombo = (c) => /(^|-)Mod(-|$)|(^|-)Alt(-|$)/.test(c) || /^F([1-9]|1[0-9]|2[0-4])$/.test(c);
    const bindings = Object.entries(cfg).filter(([a, c]) => Object.hasOwn(ACTIONS, a) && typeof c === 'string' && c && usableCombo(c)).map(([action, key]) => ({
      key, scope: action === 'save' ? 'editor mp-cell-document' : 'editor',
      run: view => window.mpEngine.commands.run(() => ACTIONS[action](view)) !== false,
      preventDefault: true,
    }));
    /* 【必须 Prec.high·2026-10-10 实测】默认优先级的 keymap 会被 basicSetup 的 defaultKeymap
       （`Mod-i` = selectParentSyntax）与语言 keymap 抢先；用 high 之后本表排在最前，
       与 tableKeys / zoomKeys 同级且**注册更早** ⇒ 只有它们的显式键位能覆盖这里，逐字节可控。 */
    v.dispatch({ effects: deps.keyCompartment.reconfigure(deps.Prec.high(deps.keymap.of(bindings))) });
  }

  // Existing windows consume the current key table without becoming migration writers.
  window.addEventListener('storage', event => {
    if (event.storageArea === localStorage && (event.key === 'mp-keys' || event.key === null)) rebindKeys(false);
  });

  /* ── 单元格/行操作小工具 ── */
  /* 【唯一实现】行内格式的包裹/取消包裹在 toolbar.js 的 `wrap` 里（deps.wrapInline 注入）。
     这里**故意不再保留第二份**：两份实现一旦分叉，快捷键与工具栏按钮的落点/观感就会不一致
     （AGENTS 错-4；本文件原有一份 wrapSelection 与它行为不同，已删除）。 */
  function toggleLinePrefix(view, prefix) {
    const r = view.state.selection.main;
    const { first: a, last: b } = selectedLines(view.state.doc, r);
    /* 【#38·2026-10-18 实测缺陷 N3】块级前缀（Ctrl+/ 引用、Ctrl+L 列表）不许写进表行：
       光标停在表行边界时会得到 "> | a1 | a2 |" 或 "- | a1 | a2 |"，把表行顶出表格。
       与工具栏 blockInTable、粘贴守卫同一口径：拒绝并提示。
       【#41·2026-10-18 NX1】同一族守卫补齐围栏与 front-matter（代码行会得到 "- const a = 1;"，
       围栏行被加 "> " 前缀后整块塌掉；YAML 序言区同样不许写块级前缀）。 */
    {
      const docText = view.state.doc.toString();
      for (let n = a; n <= b; n++) {
        const line = view.state.doc.line(n);
        if (tableSpanOf(view.state, n)) {
          toast('表格内不支持块级格式——请先把光标移到表格外');
          return true;
        }
        if (codeBlockAt(view.state, line.from)) {
          toast('代码块内不支持块级格式——请先把光标移到代码块外');
          return true;
        }
        if (inFrontMatter(docText, line.from)) {
          toast('文档头部信息区不支持块级格式——请移到正文再操作');
          return true;
        }
      }
    }
    const changes = [];
    let allInsert = true;
    for (let n = a; n <= b; n++) {
      const line = view.state.doc.line(n);
      /* 【#45·2026-10-18 实测缺陷 M2+M3】与工具栏 linePrefix 同源：引用前缀按整行判 toggle，
         列表前缀落在 "> " 与缩进之后，并先剥掉已有的列表标记（引用行 / 引用+列表行 / 缩进项）。 */
      if (prefix === '> ') {
        if (line.text.startsWith('> ')) { allInsert = false; changes.push({ from: line.from, to: line.from + 2, insert: '' }); }
        else changes.push({ from: line.from, insert: '> ' });
        continue;
      }
      const lead = quoteLead(line.text);
      const indent = /^[ \t]*/.exec(line.text.slice(lead.off))[0].length;
      const at = line.from + lead.off + indent;
      const body = line.text.slice(lead.off + indent);
      const existing = listMarkerOf(body);
      if (body.startsWith(prefix)) { allInsert = false; changes.push({ from: at, to: at + prefix.length, insert: '' }); }
      else if (existing) { allInsert = false; changes.push({ from: at, to: at + existing.len, insert: prefix }); }
      else changes.push({ from: at, insert: prefix });
    }
    /* 【对齐工具栏 `linePrefix`·2026-10-17 实测缺陷】改前这条 Ctrl+/（引用）与 Ctrl+L（列表）
       是**第二套**行前缀实现：① 事务没有 userEvent ⇒ 与紧随其后的键入并入同一撤销组
       （实测"键入 xyz → Ctrl+/ → 一次 Ctrl+Z"把 xyz 一起撤掉，应只撤前缀）；
       ② 折叠光标插入前缀后光标不动 ⇒ 落点停在前缀**之前**（再打字得到 `引用> `，文字落到
       引用容器外面，屏幕上看着像没进引用）。工具栏那条两处都对 ⇒ 这里按同口径补齐。 */
    const anchor = (allInsert && r.empty) ? r.head + prefix.length : undefined;
    view.dispatch({ changes, ...(anchor == null ? {} : { selection: { anchor } }), userEvent: 'input.format', scrollIntoView: true });
    view.focus();
    return true;
  }

  /* ── 大纲条目公式显示（浮层/左右停靠同一条路径）──────────────────────────
   * 只在 pane 构建时渲染（打开瞬间 / 既有 150ms 去抖重建），正文按键零新增扫描。
   * 复用 renderInlineSegment：非公式文本一律走它的 escapeText；不传 link/image 选项
   * ⇒ 链接/图片按字面源码显示，不生成 <a>/<img>、不发出任何请求；公式经
   * deps.renderMathHTML(tex,false)（**运行时读取**：初始 applyOutlineMode 早于下方
   * mathApi const 的任何路径都不引用下方 const，规避 TDZ；engine 自带 LRU，输出与
   * 编辑面同一份 KaTeX HTML/CSS，不新增 KaTeX 依赖）。
   * 返回 null ⇒ 整条退回 textContent 原文本；任一公式失败（非法 TeX/引擎未就绪）⇒
   * 该式按源码字面回退且**不缓存**，下次重建自然重试。缓存上限 64 条 / 256KiB
   * （单条 >64KiB 只显示不缓存），超长标题在 headings() 处已退回 80 截断原文本。 */
  const OUTLINE_MATH_MAX_CHARS = 2048;
  const OUTLINE_MATH_CACHE_ITEMS = 64, OUTLINE_MATH_CACHE_BYTES = 256 * 1024, OUTLINE_MATH_ENTRY_BYTES = 64 * 1024;
  const outlineMathCache = new Map();
  let outlineMathBytes = 0, outlineMathHits = 0, outlineMathMisses = 0;
  function outlineItemHtml(text) {
    const hit = outlineMathCache.get(text);
    if (hit != null) { outlineMathCache.delete(text); outlineMathCache.set(text, hit); outlineMathHits++; return hit; }
    outlineMathMisses++;
    const render = typeof deps.renderMathHTML === 'function' ? deps.renderMathHTML : null;
    if (!render) return null;                                    // 引擎未就绪：退原文本，不缓存
    let mathFailed = false, html;
    try {
      html = renderInlineSegment(text, {
        math: (tex) => {
          const out = render(String(tex), false);                 // 单/双 $ 一律行内口径（条目是单行）
          if (out == null || out.includes('class="katex-error"')) { mathFailed = true; return null; }    // renderInlineSegment 自身回退为转义源码
          return '<span class="mp-outline-math">' + out.replace(/ data-typora-source-(?:start|end)="[^"]*"/g, '') + '</span>';
        },
      });
    } catch { return null; }
    if (!mathFailed && html != null && 2 * (text.length + html.length) <= OUTLINE_MATH_ENTRY_BYTES) {
      outlineMathCache.set(text, html); outlineMathBytes += 2 * (text.length + html.length);
      for (const k of outlineMathCache.keys()) {                  // Map 迭代序＝插入序＝最旧先出
        if (outlineMathBytes <= OUTLINE_MATH_CACHE_BYTES && outlineMathCache.size <= OUTLINE_MATH_CACHE_ITEMS) break;
        outlineMathBytes -= 2 * (k.length + outlineMathCache.get(k).length); outlineMathCache.delete(k);
      }
    }
    return html;
  }
  /* ── 大纲：点条目滚到该标题，**顶部留出工具栏高度**（v2.3.3 的教训：别把目标顶到视口最上方被工具栏挡住） ── */
  function headings() {
    const v = getView(); if (!v) return [];
    const f = v.state.field(lineStylesField, false);
    /* 【大纲公式显示】无 $ 标题维持原 80 字符口径不变；含 $ 标题取整行源码（≤ OUTLINE_MATH_MAX_CHARS），
       超限按无公式处理退回 80 截断——避免把 $…$ 从中间截断成裸 $ 文本。 */
    return (f && f.headings ? f.headings : []).map((h) => {
      const raw = v.state.doc.lineAt(h.from).text.replace(/^#{1,6}\s*/, '');
      const math = raw.length <= OUTLINE_MATH_MAX_CHARS && raw.includes('$');
      return { from: h.from, level: h.level, math, text: math ? raw : raw.slice(0, 80) };
    });
  }
  const headingMeasureKey = {};
  function gotoHeading(from) {
    const v = getView(), commands = window.mpEngine?.commands, ticket = commands?.capture();
    if (!v || commands && !ticket) return;
    /* 【#47·2026-10-18 实测缺陷 NX2】大纲是打开瞬间的快照：换到更短文档后旧条目的 from 越界，
       直接 dispatch 会抛 RangeError（Selection points outside of document）⇒ 点击无反应、焦点留在大纲。
       落点一律钳进文档范围（文档变更后的条目刷新见 refreshOutline，正常不会走到钳制分支）。 */
    const pos = Math.max(0, Math.min(Number(from) || 0, v.state.doc.length));
    v.dispatch({ selection: { anchor: pos }, scrollIntoView: false, userEvent: 'select.pointer' });
    v.focus();
    const target = v.state.selection, current = () => (!commands || commands.valid(ticket)) && v.state.selection.eq(target);
    const off = typeof scrollOffset === 'function' ? scrollOffset() : 48;
    v.requestMeasure({ key: headingMeasureKey,
      read: () => current() ? Math.max(0,(v.lineBlockAt(pos).top-off)/v.scaleY) : null,
      write: top => { if (top !== null && current()) v.scrollDOM.scrollTop = top; },
    });
  }
  /* ── 大纲展示形式：浮层 / 靠左停靠 / 靠右停靠（「设置」里选） ────────────────
   * 两种外壳共用同一份数据与同一套跳转：停靠＝在编辑容器里插一列（flex，编辑器让位），
   * 浮层＝现有的挂左上角浮板。**偏移规则（目标行别被工具栏遮）两边共用**，所以停靠态不会退化。
   * 能效：切换只是一次 flex 布局变更（CM6 自己重测一次），列表仍是"打开才构建"，无每键开销。 */
  const outlineMode = () => { try { return localStorage.getItem('mp-outline-mode') || 'float'; } catch { return 'float'; } };
  let dockEl = null;
  function applyOutlineMode() {
    const v = getView(); const box = v && v.dom.parentElement;
    const mode = outlineMode();
    document.documentElement.dataset.mpDock = mode === 'float' ? '' : mode;
    if (!box) return;
    if (mode === 'float') {
      box.classList.remove('mp-dock-host');
      if (dockEl) { dockEl.remove(); dockEl = null; }
    } else {
      if (outlineEl) { outlineEl.remove(); outlineEl = null; }                       // 换壳：先收浮层
      if (dockEl && dockEl.dataset.side !== mode) { dockEl.remove(); dockEl = null; box.classList.remove('mp-dock-host'); }
    }
  }
  function toggleOutlineDock(anchor) {
    const v = getView(); if (!v) return;
    const box = v.dom.parentElement; if (!box) return;
    const mode = outlineMode() === 'left' ? 'left' : 'right';
    if (dockEl) { dockEl.remove(); dockEl = null; box.classList.remove('mp-dock-host'); return; }   // 再点＝收起
    const hs = headings();
    box.classList.add('mp-dock-host');
    dockEl = document.createElement('aside');
    dockEl.className = 'mp-outline-dock';
    dockEl.dataset.side = mode;
    if (!hs.length) dockEl.innerHTML = '<div class="mp-pop-title">（本篇没有标题）</div>';
    else for (const x of hs) {
      const d = document.createElement('div');
      d.className = 'mp-outline-item h' + x.level;
      const mh = x.math ? outlineItemHtml(x.text) : null;
      if (mh != null) d.innerHTML = mh; else d.textContent = x.text || '(空标题)';   // 失败/待引擎 ⇒ 退原文本
      d.onclick = () => { gotoHeading(x.from); markActiveDock(); };
      dockEl.appendChild(d);
    }
    if (mode === 'left') box.insertBefore(dockEl, v.dom); else box.appendChild(dockEl);
    markActiveDock();
    function markActiveDock() {
      if (!dockEl) return;
      const pos = getView().state.selection.main.head;
      const items = [...dockEl.querySelectorAll('.mp-outline-item')];
      let idx = -1; hs.forEach((x, i) => { if (x.from <= pos) idx = i; });
      items.forEach((el, i) => el.classList.toggle('active', i === idx));
      const act = items[idx]; if (act && act.scrollIntoView) act.scrollIntoView({ block: 'nearest' });   // 长文档时当前项自动进视野
    }
  }

  function toggleOutline(anchor) {
    if (outlineMode() !== 'float') return toggleOutlineDock(anchor);
    const h = host(); if (!h) return;
    if (outlineEl) { outlineEl.remove(); outlineEl = null; return; }
    const hs = headings();
    outlineEl = document.createElement('div');
    outlineEl.className = 'mp-outline';
    if (!hs.length) outlineEl.innerHTML = '<div class="mp-pop-title">（本篇没有标题）</div>';
    for (const x of hs) {
      const d = document.createElement('div');
      d.className = 'mp-outline-item h' + x.level;
      const mh = x.math ? outlineItemHtml(x.text) : null;
      if (mh != null) d.innerHTML = mh; else d.textContent = x.text || '(空标题)';   // 失败/待引擎 ⇒ 退原文本
      d.onclick = () => { gotoHeading(x.from); markActive(); };
      outlineEl.appendChild(d);
    }
    h.appendChild(outlineEl);
    if (anchor) { const ar = anchor.getBoundingClientRect(), hr = h.getBoundingClientRect(); outlineEl.style.left = Math.max(6, ar.left - hr.left) + 'px'; }
    markActive();
    function markActive() {
      if (!outlineEl) return;
      const v = getView(); const pos = v.state.selection.main.head;
      const items = [...outlineEl.querySelectorAll('.mp-outline-item')];
      let idx = -1;
      hs.forEach((x, i) => { if (x.from <= pos) idx = i; });
      items.forEach((el, i) => el.classList.toggle('active', i === idx));
    }
  }

  /* 【#47·2026-10-18 实测缺陷 NX2】大纲打开期间文档一变（改名/增删标题/换文档）就重建条目：
     改前只在打开瞬间取一次 headings()，陈旧条目按旧 from 跳转 ⇒ 改名后点它落到别的行，
     换到更短文档后越界 dispatch 直接抛 RangeError。浮层/停靠两种外壳都重建。 */
  let outlineRefreshTimer = 0;
  function refreshOutline() {
    if (!outlineEl && !dockEl) return;
    try {
      if (outlineEl) { outlineEl.remove(); outlineEl = null; toggleOutline(); }
      else if (dockEl) {
        const v = getView(); const box = v && v.dom.parentElement;
        dockEl.remove(); dockEl = null;
        if (box) box.classList.remove('mp-dock-host');
        toggleOutlineDock();
      }
    } catch { /* 重建失败保持旧面板：宁可陈旧也不把面板弄丢 */ }
  }

  /* ── 导出：HTML（下载）与「导出为文件夹（图片外链）」 ─────────────────────
   * 口径（对着 Typora 的胜负手）：**图片不内联**。
   *  · 文件夹导出：本地图片逐张复制进 <目标>/assets/，HTML 里写相对路径；外链/失败的原样保留；
   *  · HTML 分块生成、逐块经 IPC 流式落盘 —— 渲染进程一次只持有一块（v2.3.3 的教训：一次性整篇
   *    md2html + 全图 base64，会让同一份图片在内存里出现 5–6 份副本 → 696KB 源就让 worker 冲到 2.6GB）；
   *  · 单文件 HTML 在宿主支持读取时内联本地图片；外链与失败项如实提示。
   */
  const CHUNK_CHARS = 256 * 1024;   // 每块 HTML 字符上限
  const IMG_CONCURRENCY = 4;        // 图片复制并发（主进程 fs 逐张：读进来就写出去，不进渲染进程内存）
  let progressBound = false;
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const decodeSafe = (s) => { try { return decodeURI(s); } catch { return s; } };
  /* 【颜色 token 运行时快照·承重】导出件是**静态页**，`var(--mp-*)` 在那边全部 invalid ⇒
     底纹/边框/链接色会**静默消失**（不报错，最难查的一类）。所以导出时把当前 root 上的颜色 token
     逐条取出来写进导出页的 `:root`。顺带绕开一个既有分裂：TELARI 与 PALETTES 对同一 id 有两套值
     （两个写者都写 :root），快照取到的永远是"用户当时看见的那一份"。 */
  const SNAPSHOT_TOKENS = ['bg', 'fg', 'heading', 'muted', 'faint', 'primary', 'border', 'codeBg', 'capsule',
    'quoteBg', 'quoteBar', 'sel', 'sel-tint', 'kw', 'str', 'com', 'num', 'typ', 'surface-alpha', 'surface-blur'];
  function colorTokenSnapshot() {
    const root = document.documentElement;
    const cs = getComputedStyle(root);
    const out = [];
    for (const k of SNAPSHOT_TOKENS) {
      const v = (root.style.getPropertyValue('--mp-' + k) || cs.getPropertyValue('--mp-' + k) || '').trim();
      if (v) out.push(`--mp-${k}:${v}`);
    }
    return out.length ? `:root{${out.join(';')}}` : '';
  }
  /* 【作者层样式·同源】由 typography.js 唯一真源生成（与编辑面同一张值表），本文件不再手抄一套。
     导出页专属的少量适配追加在后面（公式块独占一行等）。 */
  const exportCssText = () => exportTypoCss() + '\n' + (fontsLocked() ? '' : fontPreferenceCss(fontPreferences, true)) + '\n'
    + '.mp-math-block{margin:14px 0;text-align:center;overflow-x:auto;overflow-y:hidden}\n'
    + '.mp-math-block .katex-display{margin:0}\n'
    + blockMathOutputCss
    + '.mp-mermaid{text-align:center;margin:1em 0;break-inside:avoid}.mp-mermaid>svg{max-width:100%;height:auto;vertical-align:middle}\n'
    + '@media print{.mp-mermaid>svg{max-height:250mm}.mp-mermaid>svg[data-mp-theme="dark"]{background:#1c1e23;print-color-adjust:exact}}\n'
    + '.mp-math{white-space:nowrap}\n'
    + 'pre.mp-math{font:13px/1.65 ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--mp-com);white-space:pre-wrap;margin:10px 0}\n'
    /* 脚注：只新增类名，不带任何全局选择器；没有脚注的文档渲染结果不受影响。 */
    + '.mp-fn-ref{font-size:.72em;vertical-align:super;line-height:0}\n'
    + '.mp-fn-ref-link{color:var(--mp-primary);text-decoration:none}\n'
    + '.mp-footnotes{margin:18px 0 8px;font-size:.86em;color:var(--mp-muted)}\n'
    + '.mp-footnotes-sep{border:0;border-top:1px solid var(--mp-border);margin:0 0 8px}\n'
    + '.mp-footnotes-list{padding-left:22px;margin:0}\n'
    + '.mp-footnotes-list li{margin:0 0 6px}\n'
    + '.mp-fn-text{color:var(--mp-fg)}\n'
    + '.mp-fn-back{margin-left:6px;text-decoration:none;color:var(--mp-primary)}\n';
  /** 导出页 head：颜色 token 快照 ＋ 同源作者层样式 ＋ 引擎自己那份 KaTeX CSS（字体已内联为 data URL ⇒ 离线可排版）。
   *  mathCss 为空（宿主取不到样式表）时退化为只有前两者，公式会缺排版——由调用方提示。 */
  // HTML RAWTEXT ends at a literal closing style tag even inside a CSS string.
  // CSS escapes retain the original value without exposing an HTML delimiter.
  const cssRawText = css => String(css).replace(/</g, '\\3c ');
  /* ── 文章版式（书页 / 研报）· 唯一读取点 ───────────────────────────────────
     设置存在 article-edition 的键里；导出/复制/草稿**同一时刻**各取一次，
     因此"预览是什么、粘出去就是什么"。plain ⇒ 所有旧路径逐字节不变。 */
  const currentEdition = () => readStoredEdition();
  const editionTone = () => resolveEditionTone(currentEdition(), interfaceIsDark(document));
  /** 研报的章节编号计数器：**只在入口建一次**，随 opts 传进纯生成器（见 mdBodyChunks 的注释）。
   *  其他版式返回 null ⇒ 生成器逐字节等于旧输出。 */
  const exportHeadingNumbers = () => (currentEdition().kind === 'report' ? editionNumbering('report') : null);
  /** 导出页/预览页的全部样式：配色 token 快照 + 基础作者层 + （有版式时）配方文档样式 + 纸面规则。 */
  const editionCssText = () => {
    const e = currentEdition();
    if (e.kind === 'plain') return '';
    const recipe = getArticleRecipe(e.kind, editionTone());
    return articleDocumentCss(recipe) + '\n'
      + exportEditionCss(e.kind, e.variant === 'follow' ? null : editionTone());
  };
  /** htmlHead 的可选第二样式块：有版式时把配方 CSS 追加进去（与旧规则合并、不替换）。 */
  const editionHtmlHeadExtra = () => (currentEdition().kind === 'plain' ? '' : `<style>${cssRawText(editionCssText())}</style>\n`);
  /* 版式根包裹：`.mp-article` 是配方选择器的根；plain 直接返回正文（导出件结构逐字节不变）。 */
  const articleWrapOpen = () => {
    const e = currentEdition();
    if (e.kind === 'plain') return '';
    return `<div class="mp-article" data-mp-article-recipe="${e.kind}" data-mp-article-variant="${editionTone()}">\n`;
  };
  const articleWrapClose = () => (currentEdition().kind === 'plain' ? '' : '\n</div>');
  /** 研报章节编号：给 `<hN>` 前插入真实文本（导出/复制/草稿三处同一实现；编辑面是行属性）。 */
  const numberHeadings = (html) => {
    const e = currentEdition();
    if (e.kind !== 'report') return html;
    const numbering = editionNumbering('report');
    return String(html).replace(/<h([1-6])([^>]*)>([\s\S]*?)<\/h\1>/gi, (whole, lvl, attrs, inner) => {
      const text = numbering.next(Number(lvl));
      if (!text) return whole;
      return '<h' + lvl + attrs + '><span class="mp-edition-num">' + esc(text) + '</span>' + inner + '</h' + lvl + '>';
    });
  };
  const htmlHead = (title, mathCss = '') => '<!DOCTYPE html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n'
    + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'none\'; style-src \'unsafe-inline\'; img-src data: blob: file: https: http:; font-src data: file:; base-uri \'none\'; form-action \'none\'">\n'
    + `<title>${esc(String(title || 'MarkPilot 导出'))}</title>\n<style>${cssRawText(colorTokenSnapshot())}</style>\n<style>${cssRawText(exportCssText())}</style>\n`
    + editionHtmlHeadExtra()
    + (mathCss ? `<style>${cssRawText(mathCss)}</style>\n` : '')
    + '</head>\n<body>\n' + articleWrapOpen();
  /* 导出尾：有版式时先闭合 `.mp-article` 包裹，再闭合文档（plain 时逐字节等于旧 literal）。 */
  const HTML_TAIL = '\n</body>\n</html>\n';
  const htmlTail = () => articleWrapClose() + HTML_TAIL;
  const mdTitle = (md) => ((md.split('\n').find((l) => /^#\s+/.test(l)) || '# MarkPilot 导出').replace(/^#\s+/, '').trim() || 'MarkPilot 导出');
  const safeFileName = (s) => String(s).replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 60) || 'markpilot';

  /** 图片地址映射：命中映射的换成相对路径（assets/x.png），其余原样（外链、data:、复制失败） */
  function mapSrc(raw, srcMap) {
    const text = String(raw == null ? '' : raw).trim();
    const s = text.startsWith('<') && text.endsWith('>') ? text.slice(1, -1) : text;
    if (!srcMap || !srcMap.size) return s;
    return srcMap.get(s) || s;
  }
  /* 【导出件卫生·白名单】正文里**原样穿过** esc 的 HTML 只有 <img>（其余标签在 inlineMd 里被 esc 成字面
     文本）。照抄的话，源文档里的 style / on* 会跟着进导出件、也进 PDF 的打印窗口：
       · style 是注入面（position:fixed 盖住整页、background:url(...) 外联）；
       · on* 是脚本面（打印窗口 loadFile 这份 HTML 时会执行）。
     口径与 v2.3.3 的 export-render.js:14-23 同源：属性白名单 + style 子声明白名单。
     但**白名单只加在源文档侧的载体上**，不做整页 DOM sanitize——引擎自己的 KaTeX 输出带 20+ 种内联
     样式（height / vertical-align / top / margin-right / margin-left / border-bottom-width / color），
     Typora 那条 `zoom|width|height` 白名单会把它们整片剥掉，公式直接塌成一堆错位字形
     （反例读数见 .mp-verify/exportfix/out/judge.json 的 naive 臂）。KaTeX 由 mdBodyChunks 的占位符
     回填（inlineMd 末尾），根本不经过这里。 */
  const IMG_ATTRS = new Set(['src', 'alt', 'title', 'width', 'height', 'data-typora-align', 'data-typora-scale']);
  /* style 只留缩放/尺寸三件套，值限「数字 + 可选单位」——素材实测作者写的正是 zoom:N%（5/5 张）；
     定位/叠层/脚本类声明（position/display/background/behavior/expression/z-index/transform…）一律剥掉。 */
  const STYLE_KEEP = /^(?:zoom|width|height)\s*:\s*\d+(?:\.\d+)?(?:%|px|em|rem|vw|vh)?$/i;
  const cleanStyle = (v) => {
    const kept = String(v).split(';').map((s) => s.trim()).filter((s) => STYLE_KEEP.test(s));
    return kept.length ? kept.join('; ') : null;
  };
  const attrEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  /** 行内语法；srcMap 只影响 <img> 的地址；其余属性按白名单收拾（内联样式限三件套、事件处理器不带出） */
  const rewriteImgTag = (tag, srcMap) => String(tag)
    .replace(/^<img\b([^>]*?)\s*\/?>$/i, (_m, attrs) => {
      const keep = [];
      for (const a of String(attrs).matchAll(/([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
        const name = a[1].toLowerCase();
        const raw = a[2] != null ? a[2] : (a[3] != null ? a[3] : (a[4] || ''));
        const value = decodeImageAttribute(raw);
        if (name === 'style') { const s = cleanStyle(value); if (s) keep.push('style="' + s + '"'); continue; }
        if (!IMG_ATTRS.has(name)) continue;
        keep.push(name + '="' + attrEsc(name === 'src' ? mapSrc(value, srcMap) : value) + '"');
      }
      return '<img' + (keep.length ? ' ' + keep.join(' ') : '') + '>';
    });
  /* ── 公式排版（导出）──────────────────────────────────────────────────
   * 口径：**复用引擎已有的 renderMathHTML(tex, display)**——不重写渲染器；行内用 inline、
   * 块级用 display，与编辑面同一份 KaTeX HTML、同一套 KaTeX CSS。
   * 排版只做"摘出来再放回去"：先把 $…$ / $$…$$ 换成不含 markdown 元字符的占位符，
   * 走完原有的 esc＋行内标记链后回填渲染结果——非公式文本的导出路径逐字节不变。
   * 解析失败（renderMathHTML 返回 null）退回原来的 `<code>tex</code>`，不假装成功。 */
  const mathApi = typeof deps.renderMathHTML === "function" ? deps.renderMathHTML : null;
  const PH = (i) => `\u0000M${i}\u0000`;
  /** 导出页里**剥掉编辑器专用**的 sourceMap 标（data-typora-source-*）：那是给编辑面"点字形回源码"
   *  用的，静态导出页毫无用处，却让每处公式的 HTML 近乎翻倍（实测 1,649 → 3,448 B/式；
   *  本篇 5,643 式 ⇒ 白扛 ~5MB）。只做字符串剥离，不重渲染、不影响编辑面 DOM。 */
  const stripSrcMap = (html) => String(html).replace(/ data-typora-source-(?:start|end)="[^"]*"/g, "");
  /* 【TeX 来源·唯一真源】公式的原始表达式就在**这里**（内核刚解析出的 token）：
     发布件（知乎 ztext-math / 图片 alt）与编辑面都靠它，**绝不从 KaTeX 最终 HTML 反推**
     （那只能拿到字形，拿不回 `r^{2}` 的源码；实测反例：data-tex 全为空）。
     attrEsc 负责引号/尖括号转义 ⇒ 属性值逐字节等于用户写的 TeX。 */
  const texAttr = (tex) => ` data-mp-tex="${attrEsc(String(tex))}"`;
  function mathInlineHtml(tex) {
    const html = mathApi ? mathApi(String(tex), false) : null;
    return html == null ? `<code>${esc(String(tex))}</code>` : `<span class="mp-math"${texAttr(tex)}>${stripSrcMap(html)}</span>`;
  }
  function mathBlockHtml(tex, attrs = '', measureMath) {
    const t = String(tex == null ? "" : tex);
    if (!t.trim()) return `<div class="mp-math-block"${attrs}></div>`;
    const html = mathApi ? mathApi(t, true) : null;
    if (html && measureMath) attrs += measureMath(html);
    return html == null ? `<pre class="mp-math"${attrs}>${esc(t)}</pre>` : `<div class="mp-math-block"${attrs}${texAttr(t)}>${stripSrcMap(html)}</div>`;
  }
  /* ── 导出页的 KaTeX 样式与字体（离线可排版）──────────────────────────────
   * 取的是**引擎自己正在用的那份** KaTeX CSS（渲染面 <link> 的 app.css），不另抄一份：
   *  · CSS 里每个 @font-face 的 woff2 拉成 data URL 内联 ⇒ 导出的 HTML 脱离本机也能排版；
   *  · 只保留 woff2 一路（woff/ttf 是给老浏览器的，内联三份会让导出体积×3）；
   *  · 拉不到字体时保留原 url() 相对路径，并在返回值里记账（failed>0 ⇒ 调用方提示）。
   * 成本：一次性 ~250KB 字体 → ~340KB base64 字符串，建一次即缓存；正文仍走 mdBodyChunks 分块。 */
  let mathCssCache = null, mathCssInflight = null, mathCssStat = null;
  const mathCssStatVia = { host: 0, fetch: 0, liveSheet: 0, hostErr: null };
  const b64 = (buf) => {
    const bytes = new Uint8Array(buf); let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };
  const katexCssHref = () => {
    try { const l = document.querySelector('link[rel="stylesheet"]'); if (l && l.href) return l.href; } catch { }
    return null;
  };
  /* 【导出公式排版·资源通道】Chromium 禁 fetch(file://)：桌面壳里 katexCssHref() 拿到的是
     file:// 的 app.css，fetch 直接抛错 ⇒ 导出件只有 .katex 标记、没有 CSS，公式印成 "dPdQ"。
     修法是**按协议分流**，两条腿拿到的东西逐字节等价：
       · file:   ⇒ 宿主 fs 通道（mpHost.readFileBase64；壳层 fs 读，asar 感知）——零网络；
       · http(s) ⇒ fetch（插件/开发面本来就通）；
       · 兜底    ⇒ 序列化页面里那份已注入样式表的 cssRules（同源可读时最省事）。
     与图片导出同一条设计：**本地资源走宿主通道，不走 URL 请求**；成本全在导出时刻，启动零开销。 */
  const isFileUrl = (u) => /^file:/i.test(String(u || ''));
  const fileUrlToPath = (u) => {
    try {
      const url = new URL(u);
      let p = decodeURIComponent(url.pathname || '');
      if (url.hostname) return '//' + url.hostname + p;
      if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);        // /E:/x → E:/x（Windows 盘符）
      return p || null;
    } catch { return null; }
  };
  const hostReadable = () => !!(window.mpHost && typeof window.mpHost.readFileBase64 === 'function');
  const b64ToBytes = (s) => { const bin = atob(s); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; };
  async function readAssetBytes(absUrl) {
    if (isFileUrl(absUrl) && hostReadable()) {
      const p = fileUrlToPath(absUrl);
      if (!p) throw new Error('bad-file-url');
      const r = await window.mpHost.readFileBase64(p);
      if (!r || !r.ok) throw new Error('host-read: ' + ((r && r.error) || 'unknown'));
      mathCssStatVia.host++;
      return b64ToBytes(r.base64);
    }
    const resp = await fetch(absUrl);
    if (!resp.ok) throw new Error('http ' + resp.status);
    mathCssStatVia.fetch++;
    return new Uint8Array(await resp.arrayBuffer());
  }
  function serializeLiveCss() {
    try {
      for (const sheet of Array.from(document.styleSheets)) {
        let rules = null;
        try { rules = sheet.cssRules; } catch { continue; }   // 跨源 / file:// 可能抛 SecurityError
        if (!rules || !rules.length) continue;
        const txt = Array.from(rules).map((r) => r.cssText).join('\n');
        if (txt.indexOf('KaTeX_Main') >= 0 && txt.indexOf('@font-face') >= 0) return { css: txt, base: sheet.href || document.baseURI };
      }
    } catch { }
    return null;
  }
  async function readKatexCss() {
    const href = katexCssHref() || document.baseURI;
    if (isFileUrl(href) && hostReadable()) {
      const p = fileUrlToPath(href);
      if (p) {
        try {
          const r = await window.mpHost.readFileBase64(p);
          if (r && r.ok) { mathCssStatVia.host++; return { css: new TextDecoder().decode(b64ToBytes(r.base64)), base: href }; }
          mathCssStatVia.hostErr = (r && r.error) || 'unknown';
        } catch (e) { mathCssStatVia.hostErr = String((e && e.message) || e); }
      }
    }
    const live = serializeLiveCss();
    if (live) { mathCssStatVia.liveSheet++; return live; }
    try {
      const resp = await fetch(href);
      if (!resp.ok) throw new Error('http ' + resp.status);
      mathCssStatVia.fetch++;
      return { css: await resp.text(), base: href };
    } catch (e) { return { error: 'css: ' + String((e && e.message) || e) }; }
  }
  function buildMathCss() {
    if (mathCssCache != null) return Promise.resolve(mathCssCache);
    if (mathCssInflight) return mathCssInflight;
    mathCssInflight = (async () => {
      const got = await readKatexCss();
      if (got.error) { mathCssStat = { error: got.error, via: { ...mathCssStatVia } }; return ''; }
      const css = got.css, base = got.base;
      const faces = [];
      const rest = css.replace(/@font-face\s*\{[^}]*\}/g, (b) => { faces.push(b); return ''; });
      const seen = new Map();
      let embedded = 0, failed = 0, fontBytes = 0;
      const outFaces = [];
      for (const f of faces) {
        const m = /url\(\s*(["']?)([^)"']+\.woff2)\1\s*\)/.exec(f);
        if (!m) { outFaces.push(f); continue; }
        const rel = m[2];
        let uri = seen.get(rel);
        if (uri === undefined) {
          try {
            const bytes = await readAssetBytes(new URL(rel, base).href);
            fontBytes += bytes.byteLength; embedded++;
            uri = 'data:font/woff2;base64,' + b64(bytes);
          } catch { uri = null; failed++; }
          seen.set(rel, uri);
        }
        outFaces.push(uri ? f.replace(/src\s*:[^;}]*/, `src:url(${uri}) format("woff2")`) : f);
      }
      mathCssStat = { cssBytes: css.length, faces: faces.length, embedded, failed, fontBytes, via: { ...mathCssStatVia }, outBytes: rest.length + outFaces.join('\n').length };
      return rest + '\n' + outFaces.join('\n');
    })();
    return mathCssInflight.then((v) => { mathCssCache = v; mathCssInflight = null; return v; });
  }
  /* 【脚注投影局部化·3.6.21】旧实现把 current plan 挂在 installExtras 级全局 activeFootnotes 上：
     mdBodyChunks 是惰性生成器，chunk 之间会 await 写盘/IPC；A 文档挂起期间 B 文档（另一次导出/
     copyRich）会覆盖它 ⇒ A 恢复后用 B 的编号/id 展开，或 plan 已被清空、占位符裸漏。
     改为沿调用链显式传参（第 4 参 foot）；嵌套生成器经 opts.footPlan 继承父层 plan。 */
  function inlineMd(line, srcMap, math = false, foot = null) {
    const html = renderInline(String(line).replace(/\\\|/g, '|'), {
      math: tex => math && mathApi ? mathInlineHtml(tex) : '<code>' + esc(tex) + '</code>',
      image: image => image.src == null ? rewriteImgTag(image.raw, srcMap)
        : '<img alt="' + attrEsc(image.alt) + '" src="' + attrEsc(mapSrc(image.src, srcMap)) + '">',
      link: href => '<a href="' + attrEsc(href) + '">',
    });
    return foot ? foot.expand(html) : html;
  }
  /** 正文分块生成器：边扫边吐块，调用方拿到一块就能写走（不攒整篇）
   *  【公式排版】opts.math=true 时块级公式走 KaTeX display（复用引擎 renderMathHTML）：
   *   · 单行 `$$…$$`、整行 `$$` 围栏对、`$$content…content$$` 跨行、`$\begin{…}` 跨行单 `$`（#55）都排；
   *   · 闭合判据与引擎 scanMathSpans 对齐（围栏形态认整行 `$$`，带内容形态认行尾 `$$`；不再有 40 行窗口）；
   *   · 兜底纪律不变：只有**看得到闭合行**才进块模式（否则一个孤立 $$ 会把后面整段吞进 <pre>）；
   *   · 单个公式的 TeX 源码最多攒 MATH_TEX_MAX 字符（超限退回 <pre> 文本），块级缓存与整篇无关。 */
  const MATH_TEX_MAX = 32 * 1024;
  function* mdBodyChunks(md, opts = {}) {
    const { srcMap = null, chunkChars = CHUNK_CHARS, math = false, mermaidSvgs = null, nested = false, footnotes = false, footPlan = null, publicized = false } = opts;
    /* 【研报章节编号】计数器由**入口**传进来（opts.headingNumbers）：mdBodyChunks 本身不读宿主设置 ——
       它是纯生成器，被导出/打印/发布/单测直接调用，自己去看 localStorage 会让这些调用互相影响。
       研报入口传 editionNumbering('report')；其余（含 plain/书页）传 null ⇒ 逐字节等于旧输出。
       嵌套层经 {...opts} 自动沿用同一个计数器 ⇒ 引用块/列表里的标题也按文档顺序编号。 */
    const headingNumbers = opts.headingNumbers || null;
    /* 【公开快照·只做一次】非嵌套调用先取一次变长公开快照（新文档）：
       · 入口层（exportHtml/exportFolder/打印页/copyRich）已经取过快照，传 publicized:true
         ⇒ 这里**不再解析**（消除"公开 md 二次解析"；快照不是源文偏移空间，重复处理只会白跑）；
       · mdToHtml/mdBodyChunks 的**直接调用方**没有入口层，publicized 缺省 false ⇒ 在这里取一次；
       · nested 调用收到的是父层已处理/切出的子块，**永不**再解析（片段上下文不完整，
         对片段重判注释开闭会误删/误留）。 */
    const publicMd = (nested || publicized) ? String(md) : publicMarkdown(String(md));
    /* 【#54】导出正文剥离文档开头的 YAML front-matter（与编辑面同口径；Typora/常规导出链都不把元数据
       当正文）。判据与 markdown-context.inFrontMatter 同一正则；不匹配则原样输出。 */
    const frontMatter = nested ? null : sourceFrontMatter.exec(publicMd);
    const sourceBody = frontMatter ? publicMd.slice(frontMatter[0].length) : publicMd;
    /* 脚注只由共享解析器定位；这里把引用换成行内占位符、把定义区间抹成空白（保留换行），
       块解析与行内 Markdown 仍是原来那一条链。nested 调用只消费占位符，不重复收集。
       【局部化】ownFoot 只在**顶层**收集；嵌套层经 opts.footPlan 继承父层 plan 供 inlineMd 展开，
       endnote 区块仍只由拥有 plan 的那一层输出（嵌套块不重复生成脚注区）。 */
    const ownFoot = (!nested && footnotes) ? footnoteExportPlan(sourceBody) : null;
    const foot = ownFoot || footPlan;
    const bodyMd = ownFoot ? ownFoot.body : sourceBody;
    const lines = bodyMd.split('\n'), structure = {};
    const codeStarts = new Map(scanFenceLines(lines, structure).map(b => [b.startLine - 1, b]));
    /* Optional absolute line anchors for the in-editor Markdown fence preview.
       Nested list/quote fragments receive the parent line base, so a quoted
       heading/paragraph/table/formula still points at its own source line.
       Export callers never pass this option, so their bytes are unchanged. */
    const lineBase = Number.isInteger(opts.lineBase) ? opts.lineBase : 0;
    const lineAnchors = opts.lineAnchors === true;
    const lineAttr = lineAnchors ? (n) => ` data-mp-src-line="${lineBase + n}"` : () => '';
    let buf = [], size = 0;
    const take = () => { if (!buf.length) return null; const s = buf.join('\n') + '\n'; buf = []; size = 0; return s; };
    const push = s => { buf.push(s); size += s.length + 1; };
    /* 【嵌套列表·导出】CommonMark 内容列口径的容器栈（局部改动；inlineMd/math/图片/转义链一律不动）：
       · 父项内容列 C = marker 缩进列 I + marker 宽 W + marker 后 1..4 空格列 N（10. ⇒ W=3、C 至少 4）；
       · 子项 marker 缩进 >= C 才嵌进父 LI；不足则同层（同 bullet / 同 ordered 定界符）或开新表；
       · 退出当前层看**父容器当前项的内容列** stack[-2].contentCol，而不是 top 首次 marker 的绝对 indent
         （否则 `- a /     - b /    - c` 会把 b、c 拆成两个 childUL；首 root marker 缩进 1 再写 0 也会拆 root）；
       · 缩进按真实 tabstop（每 4 列）计；marker 后 gap 的 tabstop 从 I+W 起算，不回到列 0；
       · <li> 延迟闭合（closeItem），让子列表留在父 LI 内部；closeTop 先关当前 LI，再 pop、再关 tag。 */
    const listStack = [];
    const colOf = (s, start = 0) => { let c = start; for (const ch of s) { if (ch === '\t') c += 4 - (c % 4); else c += 1; } return c; };
    const closeItem = () => { const top = listStack[listStack.length - 1]; if (top && top.liOpen) { push('</li>'); top.liOpen = false; } };
    const closeTop = () => { const top = listStack[listStack.length - 1]; if (!top) return; closeItem(); listStack.pop(); push(`</${top.tag}>`); };
    const closeList = () => { while (listStack.length) closeTop(); };
    const openContainer = (tag, kind, indent, contentCol, start) => {
      push(tag === 'ol' ? `<ol start="${start}">` : '<ul>');
      listStack.push({ tag, kind, indent, contentCol, liOpen: false });
    };
    const openLi = (head) => { push(head); listStack[listStack.length - 1].liOpen = true; };
    const openItem = (ordered, marker, indentText, gapText, head) => {
      const tag = ordered ? 'ol' : 'ul', kind = ordered ? marker.slice(-1) : marker;
      const I = colOf(indentText), W = marker.length;
      const gap = gapText ? colOf(gapText, I + W) - (I + W) : 0; // empty marker: default content col
      const N = gap >= 1 && gap <= 4 ? gap : 1;                  // empty marker -> N=1; >4 ->1
      const C = I + W + N, start = parseInt(marker, 10);
      while (listStack.length > 1 && I < listStack[listStack.length - 2].contentCol) closeTop();
      if (!listStack.length) { openContainer(tag, kind, I, C, start); openLi(head); return; }
      const top = listStack[listStack.length - 1];
      if (I >= top.contentCol) { openContainer(tag, kind, I, C, start); openLi(head); return; }  // 子容器：父 LI 不闭合
      closeItem();
      const at = listStack[listStack.length - 1];
      if (at.kind === kind && at.tag === tag) { at.contentCol = C; openLi(head); }
      else { closeTop(); openContainer(tag, kind, I, C, start); openLi(head); }
    };
    const itemRe = /^([ \t]*)([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*)|[ \t]*)$/;
    const isHrLine = (s) => /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(s);
    const itemOf = (s) => isHrLine(s) ? null : itemRe.exec(s);
    const stripIndentCols = (s, cols) => {
      let i = 0, col = 0;
      while (i < s.length && col < cols) {
        const ch = s[i];
        if (ch === ' ') { if (col < cols) { col++; i++; continue; } break; }
        if (ch === '\t') {
          const adv = 4 - (col % 4);
          if (col + adv <= cols) { col += adv; i++; continue; }
          const residual = adv - (cols - col);
          return ' '.repeat(residual) + s.slice(i + 1);
        }
        break;
      }
      return s.slice(i);
    };
    const collectIndentedLeaf = (start, contentCol) => {
      const block = []; let end = start;
      while (end < lines.length) {
        const s = lines[end];
        if (!s.trim()) { block.push(stripIndentCols(s, contentCol)); end++; continue; }
        const ind = colOf(/^[ \t]*/.exec(s)[0]);
        if (ind < contentCol) break;
        block.push(stripIndentCols(s, contentCol));
        end++;
      }
      return { block, end };
    };
    const blockHtml = (tex, line = -1) => math
      ? mathBlockHtml(tex, line >= 0 ? lineAttr(line) : '', opts.measureMath)
      : `<pre class="mp-math"${line >= 0 ? lineAttr(line) : ''}>${esc(tex)}</pre>`;
    const isMathClose = s => /^\s*\$\$\s*$/.test(s);
    const cellsOf = line => line.slice(tableLead(line).off).trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(c => c.trim());
    /* 【#53】表格行判据补齐单列表（TBL-7 合法形态）：旧 rowText 要求剥掉首尾管道后**中间还有管道**，
       `| a |` 恒为 false ⇒ 单列表被导出成裸管道文本。现在只要求该行含管道，列数交给 cellsOf。 */
    const tableRowCells = (t) => {
      const lead = tableLead(t), body = t.slice(lead.off);
      if (!body.includes('|')) return null;
      const cells = cellsOf(t);
      return cells.length ? cells : null;
    };
    /* 【#55】块公式闭合行预计算：旧实现只向后看 40 行 ⇒ >40 行块整块退化；逐开后扫到文末在最坏
       文档上是 O(n²)。这里倒序一遍算出"每个位置之后最近的闭合行"（围栏形态与带内容形态各一份），
       并把围栏代码块当作屏障（跨代码块的公式不许合并）。O(n) 一次，与文档大小线性。 */
    const nLines = lines.length;
    const nextFenceClose = new Int32Array(nLines), nextTailClose = new Int32Array(nLines), nextSingleClose = new Int32Array(nLines);
    {
      let fence = -1, tail = -1, single = -1, nextOwner = null;
      let end = bodyMd.length, recordIndex = structure.records.length - 1;
      for (let k = nLines - 1; k >= 0; k--) {
        const from = end - lines[k].length;
        const record = structure.records[recordIndex];
        const owner = record && record.from === from ? structure.records[recordIndex--].path.at(-1) : null;
        if (owner !== nextOwner) fence = tail = single = -1;
        nextFenceClose[k] = fence; nextTailClose[k] = tail; nextSingleClose[k] = single;
        if (codeStarts.has(k)) fence = tail = single = -1;
        else {
          if (isMathClose(lines[k])) fence = k;
          if (/\$\$\s*$/.test(lines[k])) tail = k;
          if (!lines[k].trim()) single = -1;
          else if (/[$][ \t]*$/.test(lines[k])) single = k;
        }
        nextOwner = owner; end = from - 1;
      }
    }
    /* 【#65】引用容器内层渲染：列表/标题/嵌套引用/任务列表按块结构输出（旧实现把每条引用行
       一律当 `<blockquote>行内文本</blockquote>`，`> - 甲`、`> ## 标题`、`> > 内层` 全退化成字面文本）。 */
    const renderQuoteInner = (innerLines) => {
      const closeInner = () => closeList();
      for (let qi = 0; qi < innerLines.length; qi++) {
        const raw = innerLines[qi];
        const nested = /^>\s?(.*)$/.exec(raw);
        if (nested) {
          closeInner();
          const group = [nested[1]];
          while (qi + 1 < innerLines.length && /^>/.test(innerLines[qi + 1])) group.push(innerLines[++qi].replace(/^>\s?/, ''));
          push('<blockquote>'); renderQuoteInner(group); push('</blockquote>');
          continue;
        }
        const h = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/.exec(raw);
        const item = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)(.*)$/.exec(raw);
        if (item) {
          const ordered = /^\d/.test(item[2]);
          const task = /^\[([ xX])\]\s+(.*)$/.exec(item[4]);
          if (task) {
            const checked = task[1].toLowerCase() === 'x';
            openItem(ordered, item[2], item[1], item[3], `<li class="mp-task-item"><input type="checkbox" disabled${checked ? ' checked' : ''}> `);
            push(inlineMd(task[2], srcMap, math, foot));
          } else {
            openItem(ordered, item[2], item[1], item[3], '<li>');
            push(inlineMd(item[4], srcMap, math, foot));
          }
        } else if (h) {
          closeInner();
          push(`<h${h[1].length}>${inlineMd(h[2] || '', srcMap, math, foot)}</h${h[1].length}>`);
        } else if (!raw.trim()) {
          closeInner();
        } else {
          closeInner();
          push(`<p>${inlineMd(raw, srcMap, math, foot)}</p>`);
        }
      }
      closeInner();
    };
    let pendingBlank = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i], code = codeStarts.get(i);
      const item = itemOf(line);
      const leadWhite = /^[ \t]*/.exec(line)[0];
      if (!line.trim()) {
        if (listStack.length) { pendingBlank.push(''); continue; }
        push(''); continue;
      }
      if (pendingBlank.length) {
        const top = listStack[listStack.length - 1];
        const stays = !!top && (!!item || colOf(leadWhite) >= top.contentCol);
        if (!stays) { closeList(); for (const b of pendingBlank) push(b); pendingBlank = []; }
        else if (item) pendingBlank = [];
      }
      const top = listStack[listStack.length - 1];
      if (top && !item && colOf(leadWhite) >= top.contentCol) {
        const leaf = collectIndentedLeaf(i, top.contentCol);
        const blankCount = pendingBlank.length;
        const block = pendingBlank.concat(leaf.block); pendingBlank = [];
        const outer = take(); if (outer) yield outer;
        yield* mdBodyChunks(block.join('\n'), { ...opts, nested: true, headingNumbers, footPlan: foot, lineBase: lineBase + i - blankCount });
        i = leaf.end - 1;
        continue;
      }
      if (item && code && code.prefix && code.prefix.some((p) => p.kind === 'list')) {
        const ordered = /^\d/.test(item[2]);
        openItem(ordered, item[2], item[1], item[3] || '', '<li>');
        const contentCol = listStack[listStack.length - 1].contentCol;
        const contentStart = (item[1] || '').length + item[2].length + (item[3] || '').length;
        const childLines = [line.slice(contentStart)];
        let k = i + 1;
        while (k < lines.length) {
          const s = lines[k];
          if (!s.trim()) { childLines.push(stripIndentCols(s, contentCol)); k++; continue; }
          if (colOf(/^[ \t]*/.exec(s)[0]) < contentCol) break;
          childLines.push(stripIndentCols(s, contentCol));
          k++;
        }
        const outer = take(); if (outer) yield outer;
        yield* mdBodyChunks(childLines.join('\n'), { ...opts, nested: true, headingNumbers, footPlan: foot, lineBase: lineBase + i });
        i = k - 1;
        continue;
      }
      const q = quoteLead(line, 1);
      if (q.depth) {
        closeList();
        const group = [];
        let k = i;
        while (k < lines.length) {
          const qk = quoteLead(lines[k], 1);
          if (!qk.depth) break;
          group.push(lines[k].slice(qk.off));
          k++;
        }
        const outer = take(); if (outer) yield outer;
        push(`<blockquote${lineAttr(i)}>`);
        const open = take(); if (open) yield open;
        yield* mdBodyChunks(group.join('\n'), { ...opts, nested: true, headingNumbers, footPlan: foot, lineBase: lineBase + i });
        push('</blockquote>');
        i = k - 1;
        continue;
      }
      if (code) {
        closeList();
        const last = code.closeFrom == null ? code.endLine : code.endLine - 1;
        const parts = lines.slice(i + 1, last).map(t => codeBody(t, code).text);
        const src = parts.join('\n');
        const api = typeof window !== 'undefined' ? window.mpMermaid : null;
        const svg = /^mermaid$/i.test(code.info) ? (mermaidSvgs ? mermaidSvgs.get(src) : api?.getSvg?.(src)) : null;
        for (let n = 0; n < code.depth; n++) push('<blockquote>');
        if (svg) push(`<div class="mp-mermaid"${lineAttr(i)}>${svg}</div>`);
        else {
          push(`<pre${lineAttr(i)}><code>`);
          for (const part of parts) {
            push(esc(part));
            if (size >= chunkChars) { const chunk = take(); if (chunk) yield chunk; }
          }
          push('</code></pre>');
        }
        for (let n = 0; n < code.depth; n++) push('</blockquote>');
        i = code.endLine - 1;
      } else {
        const lead = tableLead(line), next = lines[i + 1];
        const header = tableRowCells(line);
        const isTable = !!header && next != null && !codeStarts.has(i + 1) &&
          tableLead(next).q === lead.q && isSeparatorBody(next.slice(tableLead(next).off));
        if (isTable) {
          closeList();
          const sep = cellsOf(next);
          const aligns = sep.map(c => c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : null);
          const rowHtml = (cells, tag, line) => `<tr${lineAttr(line)}>` + cells.slice(0, header.length).map((c, k) =>
            `<${tag}${aligns[k] ? ` style="text-align:${aligns[k]}"` : ''}>${inlineMd(c, srcMap, math, foot)}</${tag}>`).join('') + '</tr>';
          if (lead.q) push(`<blockquote${lineAttr(i)}>`);
          push(`<table${lineAttr(i)}><thead>` + rowHtml(header, 'th', i) + '</thead><tbody>');
          i += 1;
          while (i + 1 < lines.length && !codeStarts.has(i + 1) && tableRowCells(lines[i + 1]) && tableLead(lines[i + 1]).q === lead.q) {
            const rowLine = i + 1;
            push(rowHtml(cellsOf(lines[++i]), 'td', rowLine));
            if (size >= chunkChars) { const chunk = take(); if (chunk) yield chunk; }
          }
          push('</tbody></table>');
          if (lead.q) push('</blockquote>');
        } else if (/^\s*\$\$/.test(line)) {
          closeList();
          const single = singleLineDisplayTex(line.trimStart());
          if (single) push(blockHtml(single.trim(), i));
          else {
            const rest = line.slice(/^\s*\$\$/.exec(line)[0].length), tail = !!rest.trim();
            const close = tail && hasUnescapedDollar(rest) ? -1 : tail ? nextTailClose[i] : nextFenceClose[i];
            if (close < 0) push(`<p${lineAttr(i)}>${inlineMd(line, srcMap, math, foot)}</p>`);
            else {
              const parts = [rest, ...lines.slice(i + 1, close)];
              if (tail) parts.push(lines[close].replace(/\$\$\s*$/, ''));
              const tex = parts.join('\n');
              push(tex.length > MATH_TEX_MAX ? `<pre class="mp-math"${lineAttr(i)}>${esc(tex)}</pre>` : blockHtml(tex, i));
              i = close;
            }
          }
        } else if (/^[ \t]*\$\\begin\{/.test(line)) {
          /* 【#55 臂 2】单 `$` 跨行块：引擎已支持（`$\begin{…}` 开、以 `$` 结尾的行合），导出侧补齐。 */
          closeList();
          const open = line.slice(line.indexOf('$'));
          const sameLine = open.lastIndexOf('$');
          if (sameLine > 0 && /^\s*$/.test(open.slice(sameLine + 1))) {
            push(blockHtml(open.slice(1, sameLine).trim(), i));
          } else {
            const close = nextSingleClose[i];
            if (close < 0) push(`<p${lineAttr(i)}>${inlineMd(line, srcMap, math, foot)}</p>`);
            else {
              const parts = [open.slice(1)];
              for (let k = i + 1; k < close; k++) parts.push(lines[k]);
              parts.push(lines[close].replace(/\$[ \t]*$/, ''));
              const tex = parts.join('\n');
              push(tex.length > MATH_TEX_MAX ? `<pre class="mp-math"${lineAttr(i)}>${esc(tex)}</pre>` : blockHtml(tex, i));
              i = close;
            }
          }
        } else {
          const h = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/.exec(line);
          const content = item && item[4] != null ? item[4] : '';
          if (item) {
            const ordered = /^\d/.test(item[2]);
            /* 【#63】任务列表：`- [ ]` / `- [x]` 导出为禁用的复选框（Typora/常规导出链语义），
               不能把 `[ ]` 当字面文本留给读者。 */
            const task = /^\[([ xX])\]\s+(.*)$/.exec(content);
            if (task) {
              const checked = task[1].toLowerCase() === 'x';
              openItem(ordered, item[2], item[1], item[3] || '', `<li class="mp-task-item"><input type="checkbox" disabled${checked ? ' checked' : ''}> `);
              push(inlineMd(task[2], srcMap, math, foot));
            } else {
              openItem(ordered, item[2], item[1], item[3] || '', '<li>');
              push(inlineMd(content, srcMap, math, foot));
            }
          } else {
            closeList();
            if (h) {
              /* 【研报章节编号·真实输出】编号是正文里的一层 `<span class="mp-edition-num">`，
                 与导出/复制/草稿同一实现；plain/书页不产生它（旧字节不变）。
                 编号只在**本文档渲染这一趟**里递增，与挂起/并发导出互不影响（见 footnote 局部化同款纪律）。 */
              const numText = headingNumbers ? headingNumbers.next(h[1].length) : '';
              push(`<h${h[1].length}${lineAttr(i)}>${numText ? `<span class="mp-edition-num">${esc(numText)}</span>` : ''}${inlineMd(h[2] || '', srcMap, math, foot)}</h${h[1].length}>`);
            }
            else {
              if (isHrLine(line)) push(`<hr${lineAttr(i)}>`);
              else if (!line.trim()) push('');
              else push(`<p${lineAttr(i)}>${inlineMd(line, srcMap, math, foot)}</p>`);
            }
          }
        }
      }
      if (size >= chunkChars) { const chunk = take(); if (chunk) yield chunk; }
    }
    closeList();
    for (const b of pendingBlank) push(b);
    if (ownFoot) {
      push(ownFoot.endnote((text) => inlineMd(text, srcMap, math, ownFoot)));
      if (size >= chunkChars) { const chunk = take(); if (chunk) yield chunk; }
    }
    const chunk = take(); if (chunk) yield chunk;
  }
  function mdToHtml(md, opts) { let out = ''; for (const c of mdBodyChunks(md, opts)) out += c; return out; }

  /* 【先选位置】桌面版：先弹目录选择框 → 流式写盘（渲染进程一次只持一块）；用户取消 ⇒ 什么都不做。
     插件（iframe）没有这套 IPC，才退回浏览器下载（并在提示里说明）。 */
  const canDiskExport = () => {
    const h = window.mpHost;
    return !!(h && typeof h.exportPickFolder === 'function' && typeof h.exportBeginHtml === 'function'
      && typeof h.exportAppendHtml === 'function' && typeof h.exportFinishHtml === 'function');
  };
  /* 【EX-5】pickFolder 响应按固定顺序分类：
     ① 显式 canceled===true → 静默取消（优先，即使同时带 error）；
     ② 空字符串 → 取消（唯一例外：沿用旧实现 (p && …) || null 对 '' 返回 null 的取消语义；
        这不是“只有显式 canceled 才静默”的规则，必须在此写明）；
     ③ ok===false 或真实 error → 失败（不再看 dir/path，避免 {ok:false,error:'denied',dir:'C:/stale'} 被当成功）；
     ④ dir/path 必须是非空 string 才算成功（{dir:{}} 这类非字符串一律失败）；
     ⑤ 其余 → 失败（no-response / no-dir / pick-folder-failed）。
     旧成功形态 string / {dir} / {path}（无 ok）继续成功。 */
  const pickDir = async (defaultPath) => {
    let p;
    try { p = await window.mpHost.exportPickFolder({ defaultPath: defaultPath || undefined }); }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
    if (p === '') return { ok: false, canceled: true };
    if (typeof p === 'string') return { ok: true, dir: p };
    if (!p) return { ok: false, error: 'pick-folder-no-response' };
    if (p.canceled === true) return { ok: false, canceled: true };
    if (p.ok === false || p.error) return { ok: false, error: typeof p.error === 'string' && p.error ? p.error : 'pick-folder-failed' };
    const dir = typeof p.dir === 'string' && p.dir ? p.dir : (typeof p.path === 'string' && p.path ? p.path : null);
    if (dir) return { ok: true, dir };
    return { ok: false, error: 'pick-folder-no-dir' };
  };

  async function exportHtml() {
    const v = getView(); if (!v) return { ok: false };
    const md = v.state.doc.toString(), directory = window.__mpDocDir || null;
    /* 【公开快照】先取一次（变长新文档）：标题/文件名、图片预扫描、图表预渲染、正文分块
       全部消费这一份；真注释里的标题/图片/图表因此不进入公开产物。 */
    const pub = publicMarkdown(md);
    let dir = null;
    if (canDiskExport()) {   // 让用户选存哪儿
      const pick = await pickDir();
      if (!pick.ok) {
        if (pick.canceled) return { ok: false, canceled: true };
        toast(`导出失败：${pick.error || '无法选择文件夹'}`);
        return { ok: false, error: pick.error || 'pick-folder-failed' };
      }
      dir = pick.dir;
    }
    toast('正在导出…');
    const title = mdTitle(pub);
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const images = await embedImageRefs(collectImageRefs(pub), directory, async (url, maxBytes) => {
      if (!hostReadable()) return { ok: false, error: '当前宿主不支持读取本地图片' };
      return window.mpHost.readFileBase64(fileUrlToPath(url), { maxBytes });
    });
    // 公式排版：先把 KaTeX 样式＋字体（data URL）准备好，再分块吐正文——正文不进一次性大字符串，
    // 写盘/Blob 都直接吃块数组（旧写法先 concat 全文，等于同一份内容在内存里躺两份）。
    const mathCss = mathApi ? await buildMathCss() : '';
    /* 【mermaid 预渲染·2026-10-11】与公式同一个范式：**先 await 一次**把全部图表渲进缓存，
       下面的同步生成器才能直接查缓存吐 `<div class="mp-mermaid">` ✓（一个钩子覆盖 HTML/PDF/复制 ✓）。 */
    let mermaidStat = null;
    try { if (window.mpMermaid?.prerender) mermaidStat = await window.mpMermaid.prerender(pub, { screen: true }); }
    catch (e) { toast('导出失败：' + (e?.message || e)); return { ok: false, error: String(e?.message || e) }; }
    try {
    const msMathCss = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0;
    const head = htmlHead(title, mathCss);
    const measureMath = await createOutputMeasure(pub);
    function* chunks() { yield head; yield* mdBodyChunks(pub, { publicized: true, math: true, measureMath, footnotes: true, headingNumbers: exportHeadingNumbers(), srcMap: images.map, mermaidSvgs: mermaidStat?.svgs }); yield htmlTail(); }
    const msBuild = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0;
    if (dir) {                                   // ① 桌面版：写到用户选的位置
      const beg = await window.mpHost.exportBeginHtml({ dir, name: safeFileName(title) });
      if (!beg || !beg.ok) { toast(`写入失败：${(beg && beg.error) || '未知错误'}`); return { ok: false, error: (beg && beg.error) || 'begin-failed' }; }
      let fin;
      try {
        for (const c of chunks()) {
          const r = await window.mpHost.exportAppendHtml({ id: beg.id, text: c });
          if (!r?.ok) throw new Error(r?.error || '写入失败');
        }
        fin = await window.mpHost.exportFinishHtml({ id: beg.id });
        if (!fin?.ok) throw new Error(fin?.error || '写入失败');
      } catch (e) {
        try { await window.mpHost.exportAbortHtml({ id: beg.id }); } catch { }
        toast(`写入失败：${e.message}`); return { ok: false, error: e.message };
      }
      const summary = { ok: true, mode: 'single-file', dir, file: fin.file, bytes: fin.bytes, ms: msBuild, msMathCss, images: images.summary, selfContained: !images.summary.failed && !images.summary.remote, mathCss: mathCssStat, math: !!mathApi };
      lastExport = summary;
      toastExported(`已导出：${fin.file || (safeFileName(title) + '.html')}${images.summary.failed ? `；${images.summary.failed} 张本地图片未能内联，仍依赖源路径` : ''}${images.summary.remote ? `；${images.summary.remote} 张外链图片仍需联网` : ''}`, fin.path || fin.dir || fin.file);
      return summary;
    }
    const parts = [...chunks()];
    const blob = new Blob(parts, { type: 'text/html;charset=utf-8' });   // ② 插件：退回浏览器下载
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = safeFileName(title) + '.html';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    const summary = { ok: true, mode: 'download', bytes: blob.size, ms: msBuild, msMathCss, images: images.summary, selfContained: !images.summary.failed && !images.summary.remote, mathCss: mathCssStat, math: !!mathApi };
    lastExport = summary;
    toast(mathCssStat && mathCssStat.failed
      ? `导出完成（${(blob.size / 1024).toFixed(0)} KB）；${mathCssStat.failed} 个公式字体未能内联，离线打开可能缺字形`
      : `导出完成（${(blob.size / 1024).toFixed(0)} KB）；已用浏览器下载${images.summary.failed ? `；${images.summary.failed} 张本地图片未内联` : ''}${images.summary.remote ? `；${images.summary.remote} 张外链图片仍需联网` : ''}`);
    return summary;
    } finally { mermaidStat?.svgs?.clear(); }
  }

  /* ── PDF：两条真实入口 ─────────────────────────────────────────────────────
   * ① 桌面壳有 `window.mpHost.exportPdf` ⇒ 走冻结的壳层接口（选目标 → staging → printToPDF → 分片落盘）。
   * ② 插件（DSH 侧栏 iframe）没有这个原生接口 ⇒ **不假装成功、也不要求装 EXE**：在用户这次点击的
   *    手势里先试独立打印页；DSH 的 setWindowOpenHandler 若拒绝 window.open，则回退到**同源、隔离、
   *    只含排版内容的隐藏 iframe** 打印（离屏保留布局，等字体/图片，afterprint 清理）。
   *    两条路都用**同一条导出渲染链**（htmlHead + mdBodyChunks）把当前 Markdown 快照写成静态 HTML，
   *    再交给浏览器/系统打印对话框（目标可选「另存为 PDF」），不依赖用户另开 HTML 文件。
   *    安全边界：打印页 CSP `script-src 'none'`、没有脚本、没有 raw HTML 直通、图片仍按既有白名单；
   *    不调整 iframe sandbox（活动插件已有 allow-popups allow-modals，见
   *    dsh-markdown-editor-typora/lib/client.js:9731）；不接远程服务、不写任意本地文件。
   *    若宿主连 modals 都拦：把隔离 iframe 版面露出来，用户按 Ctrl+P 仍可另存为 PDF。 */
  const PLUGIN_PRINT_MAX = 24 * 1024 * 1024;
  const pluginPrintAvailable = () => typeof window !== 'undefined'
    && typeof window.open === 'function' && typeof window.print === 'function';
  const PLUGIN_PRINT_CSS = `
@page { size: A4; margin: 15mm; }
.mp-print-hint { margin: 0; padding: 8px 12px; background: #fff6d8; color: #6b4b00;
  border-bottom: 1px solid #e2c46b; font: 13px/1.55 system-ui, sans-serif; }
@media print {
  html, body { background: #fff !important; }
  body { margin: 0 !important; padding: 0 !important; max-width: none !important; }
  .mp-print-hint { display: none !important; }
  pre { overflow: visible !important; white-space: pre-wrap !important; overflow-wrap: anywhere; }
  table { max-width: 100% !important; }
  img { max-width: 100% !important; height: auto !important; break-inside: avoid; }
  tr, blockquote { break-inside: avoid; }
  h1, h2, h3, h4, h5, h6 { break-after: avoid-page; }
  a { color: var(--mp-primary) !important; text-decoration: none; }
}`;
  function writePopupPlaceholder(win) {
    try {
      const d = win.document;
      d.open();
      d.write('<!DOCTYPE html><html><head><meta charset="utf-8"><title>MarkPilot 打印</title></head>'
        + '<body style="font:14px system-ui,sans-serif;padding:24px;color:#333">正在准备打印页…</body></html>');
      d.close();
    } catch { /* 弹窗可能已被用户关掉 */ }
  }
  async function buildPluginPrintHtml(options = {}) {
    const forPdf = options && options.forPdf === true;
    const v = getView();
    if (!v) throw new Error('没有打开的文档');
    const md = v.state.doc.toString();
    if (md.length > PLUGIN_PRINT_MAX) throw new Error('文档过大：请改用「单文件 HTML」导出后打印');
    /* 【公开快照】插件打印页 / 「另存为 PDF」同样是公开产物：注释不进打印 HTML。 */
    const pub = publicMarkdown(md);
    /* 【图片内联·与 exportHtml 同一条受支持读图链】打印 HTML 写到临时目录后，
       相对的 `![](chart.png)` 会以临时目录为基准而丢图。这里先按当前文档目录
       解析引用，再走宿主的 `readFileBase64`（DSH 桥接的是既有 /img/ 路由），
       把本地图片变成 data URL；不把 file: 交给任意 HTML 去读机器文件。
       PDF 差一张图就失败（不静默输出缺图 PDF）；独立打印页保留原有降级。 */
    const directory = window.__mpDocDir || null;
    let images = { map: null, summary: { images: 0, embedded: 0, existing: 0, remote: 0, failed: 0, bytes: 0, failures: [] } };
    try {
      images = await embedImageRefs(collectImageRefs(pub), directory, async (url, maxBytes) => {
        if (!hostReadable()) return { ok: false, error: '当前宿主不支持读取本地图片' };
        return window.mpHost.readFileBase64(fileUrlToPath(url), { maxBytes });
      });
    } catch (error) {
      images = { map: null, summary: { images: 0, embedded: 0, existing: 0, remote: 0, failed: 1, bytes: 0, failures: [{ reason: String((error && error.message) || error) }] } };
    }
    /* 【与 EXE 同口径】远程图不等、也不阻断导出：EXE 的打印层只等本地
       file:/data:/blob: 图片，外链图单独计数后照常打印（export-pdf.js
       waitForImages 的 includeRemote=false 分支）。这里同样只内联能读到的
       本地图，外链/离线不可用的图保留原 src 并在结果里报告；绝不能因为
       一篇带 GitHub 远程截图的 README 就取消整篇 PDF。
       临时打印页仍由宿主 CSP 限制为 img-src data:，所以外链不会从打印
       窗口偷偷联网，也不会出现“打印页加载了未内联资源”。 */
    let mathCss = '';
    try { if (mathApi) mathCss = await buildMathCss(); } catch { /* 公式样式失败不阻断打印 */ }
    let mermaidStat = null;
    try { if (window.mpMermaid?.prerender) mermaidStat = await window.mpMermaid.prerender(pub); } catch { /* 图表失败保留源码 */ }
    const title = mdTitle(pub);
    let head = htmlHead(title, mathCss);
    head = head.replace('</head>', `<style>${cssRawText(PLUGIN_PRINT_CSS)}</style>\n</head>`);
    const body = mdToHtml(pub, { publicized: true, math: true, measureMath: await createOutputMeasure(pub), footnotes: true, headingNumbers: exportHeadingNumbers(), srcMap: images.map, mermaidSvgs: mermaidStat?.svgs });
    const hint = forPdf ? '' : '<div class="mp-print-hint">正在打开系统打印对话框。若没有弹出，请按 Ctrl+P'
      + '（或浏览器菜单 → 打印），目标选择“另存为 PDF”。</div>\n';
    return { html: head + hint + body + htmlTail(), title, mermaidStat, forPdf, images: images.summary };
  }
  async function waitPopupReady(win) {
    try {
      const fonts = win.document && win.document.fonts && win.document.fonts.ready;
      if (fonts) await Promise.race([fonts, new Promise((r) => setTimeout(r, 1500))]);
    } catch { /* 字体接口不可用 */ }
    try {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        win.addEventListener('load', finish, { once: true });
        if (typeof win.requestAnimationFrame === 'function') {
          win.requestAnimationFrame(() => win.requestAnimationFrame(finish));
        } else setTimeout(finish, 50);
        setTimeout(finish, 1500);
      });
    } catch { /* 关掉的弹窗不再等 */ }
  }
  async function printAndConfirm(win) {
    let seen = false;
    const on = () => { seen = true; };
    try { win.addEventListener('beforeprint', on, { once: true }); } catch { /* 老内核 */ }
    let threw = false;
    try { win.focus(); win.print(); } catch { threw = true; }
    // print() 在部分内核同步返回；给 beforeprint 一个微任务窗口，避免把“静默拦截”当成功。
    await new Promise((r) => setTimeout(r, 300));
    try { win.removeEventListener('beforeprint', on); } catch { /* 已触发 */ }
    return !threw && seen;
  }
  async function printHtmlInWindow(win, html, title) {
    const d = win.document;
    d.open();
    d.write(html);
    d.close();
    await waitPopupReady(win);
    const printed = await printAndConfirm(win);
    return { ok: true, mode: 'plugin-print-popup', file: null, printed, title };
  }
  /** 同源、隔离、只含排版内容的隐藏 iframe：DSH 的 setWindowOpenHandler 拒绝 window.open 时的回退。
   *  不能用 display:none（没有布局，打印空白）；用离屏固定尺寸并保留布局。
   *  print() 期间 iframe 仍挂载；afterprint 或兜底超时后移除，避免常驻。 */
  function createPrintFrame() {
    const frame = document.createElement('iframe');
    frame.setAttribute('data-mp-print', '1');
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('tabindex', '-1');
    frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:794px;height:1123px;border:0;background:#fff;';
    (document.body || document.documentElement).appendChild(frame);
    return frame;
  }
  function revealPrintFrame(frame, cleanup) {
    frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;background:#fff;z-index:2147483647;';
    frame.removeAttribute('aria-hidden');
    const bar = document.createElement('div');
    bar.setAttribute('data-mp-print-bar', '1');
    bar.style.cssText = 'position:fixed;top:8px;right:12px;z-index:2147483648;';
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '关闭打印页';
    close.style.cssText = 'font:12px/1.6 system-ui,sans-serif;padding:4px 10px;border:1px solid #bbb;border-radius:6px;background:#fff;cursor:pointer;';
    close.addEventListener('click', cleanup, { once: true });
    bar.appendChild(close);
    (document.body || document.documentElement).appendChild(bar);
    return bar;
  }
  async function printHtmlInHiddenFrame(html, title) {
    const frame = createPrintFrame();
    const win = frame.contentWindow;
    if (!win) { try { frame.remove(); } catch { /* 已移除 */ } throw new Error('打印框架初始化失败'); }
    let bar = null, cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      try { bar?.remove(); } catch { /* 已移除 */ }
      try { frame.remove(); } catch { /* 已移除 */ }
    };
    try {
      const d = win.document;
      d.open();
      d.write(html);
      d.close();
      await waitPopupReady(win);
      try { win.addEventListener('afterprint', cleanup, { once: true }); } catch { /* 老内核 */ }
      const printed = await printAndConfirm(win);
      if (!printed) bar = revealPrintFrame(frame, cleanup);   // 宿主连 modals 也拦：把版面露出来供 Ctrl+P
      setTimeout(cleanup, 120000);
      return { ok: true, mode: 'plugin-print-frame', file: null, printed, title };
    } catch (e) {
      cleanup();
      throw e;
    }
  }
  async function exportPdfViaPrint() {
    if (!pluginPrintAvailable()) { toast('当前宿主不支持导出 PDF'); return { ok: false, error: 'print-unavailable' }; }
    // ① 先在用户点击的同一任务里试 window.open（DSH 可能用 setWindowOpenHandler 拒绝）。
    let popup = null;
    try { popup = window.open('', '_blank'); } catch { popup = null; }
    if (popup) {
      try { popup.opener = null; } catch { /* 部分内核只读 */ }
      writePopupPlaceholder(popup);
    }
    toast('正在准备打印页…');
    let built = null;
    try {
      built = await buildPluginPrintHtml();
      if (popup && !popup.closed) {
        try {
          const summary = await printHtmlInWindow(popup, built.html, built.title);
          if (summary.printed) {
            toast('已打开系统打印对话框：选择“另存为 PDF”即可');
            lastExport = summary;
            return summary;
          }
        } catch { /* 写入/打印失败 ⇒ 走同源隐藏框架 */ }
        try { popup.close(); } catch { /* 已关 */ }
        popup = null;
      }
      // ② 同源隔离隐藏 iframe：不依赖 window.open，也不要求用户另开 HTML。
      const summary = await printHtmlInHiddenFrame(built.html, built.title);
      if (summary.printed) toast('已打开系统打印对话框：选择“另存为 PDF”即可');
      else toast('打印页已生成：请在页面按 Ctrl+P，目标选择“另存为 PDF”');
      lastExport = summary;
      return summary;
    } catch (e) {
      try { if (popup && !popup.closed) popup.close(); } catch { /* 已关 */ }
      toast('导出 PDF 失败：' + String((e && e.message) || e));
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      try { built?.mermaidStat?.svgs?.clear?.(); } catch { /* 缓存清理失败无碍 */ }
    }
  }
  /** PDF：桌面上走壳层冻结接口；插件上走独立打印页（系统「另存为 PDF」）。 */
  async function exportPdf() {
    const h = window.mpHost;
    if (h && typeof h.exportPdf === 'function') {
      toast('正在导出 PDF…');
      try {
        const r = await h.exportPdf({});
        if (r && r.canceled) { toast('已取消导出 PDF'); lastExport = r; return r; }
        /* 外链图/离线不可用的图按 EXE 口径略过，但结果和提示要交代清楚：
           普通 README 里的 GitHub 远程截图不应再取消整篇 PDF。 */
        const skipped = [];
        if (r && r.images) {
          if (r.images.remote) skipped.push(`${r.images.remote} 张外链图片离线略过`);
          if (r.images.failed) skipped.push(`${r.images.failed} 张本地图片未能内联`);
        }
        const note = skipped.length ? `；${skipped.join('，')}` : '';
        if (r && r.ok === false) {
          /* 宿主能打印但当前没有真实 PDF 通道（例如 Web 版没有 Save-As）：
             明确退回原有的独立打印页，不把“没有文件”说成成功。 */
          if (r.fallback === 'print') return exportPdfViaPrint();
          const message = r.error && typeof r.error === 'object' ? (r.error.message || r.error.code) : r.error;
          toast(`导出 PDF 失败：${message || '未知错误'}`);
        } else if (r && r.mode === 'download') {
          toast(`已下载 PDF：${r.file || 'MarkPilot.pdf'}${note}`);
        } else if (r && (r.path || r.file)) {
          if (note) toast(`已导出 PDF：${r.path || r.file}${note}`);
          else toastExported('已导出 PDF', r.path || r.file);   // 【可点链接】打开所在文件夹
        }
        lastExport = r;
        return r;
      }
      catch (e) { toast('导出 PDF 失败：' + String((e && e.message) || e)); const failed = { ok: false }; lastExport = failed; return failed; }
    }
    return exportPdfViaPrint();
  }

  /* ── 导出：**一个入口 → 先选格式** ─────────────────────────────────────────
   * 原先格式散在工具栏 / ⋯ 菜单 / 文件菜单三处，且单文件 HTML 直接触发浏览器下载（不问存哪儿）。
   * 现在点「导出」就是拉起这个选择框：选格式 → 需要落盘的都先让你选位置。 */
  function exportDialog() {
    const disk = canDiskExport();
    const nativePdf = !!(window.mpHost && typeof window.mpHost.exportPdf === 'function');
    const printPdf = !nativePdf && pluginPrintAvailable();
    const pdf = nativePdf || printPdf;
    const pdfDesc = nativePdf
      ? '生成真实 PDF（A4 排版）；桌面版会先让你选保存位置，浏览器版直接下载。'
      : printPdf
        ? '打开独立打印页；在系统打印对话框选择「另存为 PDF」即可，无需安装额外组件。'
        : '需要桌面版或支持打印的浏览器宿主。';
    // 禁用态要**仍然读得清**：浏览器默认灰化 + opacity 在深色主题上会把字糊没（实测截图），
    // 所以显式给可用/不可用两种配色，靠 token 派生、不写死颜色。
    const row = (id, name, desc, ok) => `<tr><td style="white-space:nowrap"><button class="mp-key" data-ex="${id}"${ok ? '' : ' disabled'}`
      + ` style="${ok ? '' : 'color:var(--mp-muted);background:color-mix(in srgb, var(--mp-bg) 86%, var(--mp-fg));opacity:1;cursor:not-allowed'}">${name}</button></td><td class="k">${desc}</td></tr>`;
    dialog('导出', `<table>`
      + row('pdf', 'PDF', pdfDesc, pdf)
      + row('html', '单文件 HTML', disk ? '本地图片内联，外链图片仍需联网。会先让你选目录；较大图片建议使用图片文件夹。' : '将用浏览器下载；本地图片需要宿主支持，外链图片仍需联网。', true)
      + row('folder', 'HTML + 图片文件夹', disk ? '图片不内联、放进 assets/，适合长期归档。会先让你选目录。' : '需要桌面版（当前宿主不支持）。', disk)
      + `</table><p class="k" style="margin:12px 0 6px">或者直接复制：</p><table>`
      + row('copy-rich', '复制为知乎/微信格式', '整篇富文本进剪贴板，直接粘到公众号/知乎编辑器。', true)
      + row('copy-table', '复制表格到 Excel', '光标在表格里时可用，制表符分隔。', true)
      + `</table><p class="k" style="margin:12px 0 6px">发布：</p><table>`
      /* 【发布面板·2026-11-25】格式与目标在这里**先选再预览**：论文版式、微信（外链编号/去重）、
         知乎（保留原文链接）都有独立入口，且与「复制为…」共用同一份输出（见 buildWechatArticle）。 */
      + row('publish', '发布预览与复制…', '先选版式与目标，手机/桌面宽度预览后再复制或发草稿。', true)
      + `</table><p class="k" style="margin:12px 0 6px">图表：</p><table>`
      /* 【灰色入口·2026-10-11 用户要求】"主题暂时保留灰色入口，具体功能不做" ✓ ——
         放一个**禁用态**的入口，把当前实际行为写清楚（跟随编辑器深/浅色 ✓），
         并注明"自定义配色尚未开放" ✓。禁用态配色沿用上面的 row() 约定（不写死色值 ✓）。 */
      + row('diagram-theme', '图表主题', '当前跟随编辑器的深色/浅色；自定义图表配色尚未开放。', false)
      + `</table>`);
    const d = dlgEl; if (!d) return;
    d.querySelectorAll('[data-ex]').forEach((el) => {
      el.onclick = async () => {
        if (el.disabled) return;
        const k = el.dataset.ex; closeDlg();
        try {
          if (k === 'pdf') await exportPdf();
          else if (k === 'html') await exportHtml();
          else if (k === 'folder') await exportFolder();
          else if (k === 'copy-rich') await copyRich();
          else if (k === 'copy-table') await copyTable();
          else if (k === 'publish') openPublishPanel('wechat');
        } catch (e) { toast('操作失败：' + String((e && e.message) || e)); }
      };
    });
  }
  /** 插件（iframe）里 <a download> 可能被宿主拦掉，而 JS 无法可靠探测"是否真被拦"。
   *  所以不做自动判定：导出后给一句提示，指路「更多 → 复制为知乎/微信格式」作为兜底（一次点击）。 */
  async function exportOrCopy() { return exportHtml(); }

  /** 导出为文件夹：xxx.html + assets/（图片**复制**过去、HTML 里写相对路径，不内联 base64）。
   *  需要壳层 IPC（window.mpHost.export*）；没有就降级为下载导出并明说，不假装成功。 */
  async function exportFolder(opts = {}) {
    /* 【PDF 复用同一条流程 ⇒ 必须能静音】导出 PDF 时壳层把目标目录定成 staging 临时目录
       （MarkPilot-CM6/main.js:332-340：pdfActive 期间 export:pickFolder 不问用户、直接返回 staging），
       于是「已导出：<临时目录>\xxx.html（HTML …）」这条吐司会当着用户的面报一个他既没选、也不该看见的路径。
       opts.silent 只关**提示**：返回值 / lastExport 统计 / 分块写盘 / assets 复制一律不动，
       文件夹导出（不传 opts）逐字不变。调用侧见 MarkPilot-CM6/renderer/host.js 的 onExportMakeHtml。 */
    const say = opts.silent ? () => { } : toast;
    const v = getView(); if (!v) return { ok: false, error: 'no-view' };
    const host = window.mpHost;
    const can = host && typeof host.exportPickFolder === 'function' && typeof host.exportPrepareAssets === 'function'
      && typeof host.exportBeginHtml === 'function' && typeof host.exportAppendHtml === 'function' && typeof host.exportFinishHtml === 'function';
    if (!can) {
      say('当前宿主不支持「导出为文件夹」，已改用下载导出 HTML');
      return exportHtml();
    }
    const md = v.state.doc.toString();
    /* 【公开快照】文件夹 HTML 与桌面 PDF（host.js 的 export:make-html 静默复用本流程 → staging
       → 打印窗口）共用这一份：标题/文件名、图片预扫描（注释里的图不复制、不内联）、正文分块。 */
    const pub = publicMarkdown(md);
    const title = mdTitle(pub);
    const name = safeFileName(title);
    const docPath = window.__mpDocPath || (window.__mpDocDir ? window.__mpDocDir.replace(/[\\/]+$/, '') + '/__export__.md' : null);

    const pick = await host.exportPickFolder({ defaultPath: opts.dir || undefined, ...(opts.pdfSessionId !== undefined ? { pdfSessionId: opts.pdfSessionId } : {}) });
    if (!pick || !pick.ok) {
      if (pick && pick.canceled) return { ok: false, canceled: true };
      say(`导出失败：${(pick && pick.error) || '无法选择文件夹'}`);
      return { ok: false, error: (pick && pick.error) || 'pick-folder-failed' };
    }
    const dir = pick.dir;
    if (host.onExportProgress && !progressBound) {
      progressBound = true;
      try { host.onExportProgress((p) => { if (p && p.total) say(`正在复制图片 ${p.done}/${p.total}…`, 60000); }); } catch { }
    }

    const refs = collectImageRefs(pub);
    const pdfStage = opts.pdfSessionId !== undefined;
    if (pdfStage) {
      // Reject oversized/invalid payloads before IPC copies their encoded data.
      try { planDataImages(refs); }
      catch (e) { say('导出失败：' + (e?.message || e)); return { ok: false, error: String(e?.message || e) }; }
    }
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    let prep = { entries: [], copied: 0, failed: 0, skipped: 0, bytes: 0 };
    if (refs.length) {
      say(`正在复制图片 0/${refs.length}…`, 60000);
      try { prep = await host.exportPrepareAssets({ dir, docPath, refs, concurrency: IMG_CONCURRENCY, ...(opts.pdfSessionId !== undefined ? { pdfSessionId: opts.pdfSessionId } : {}) }); }
      catch (e) { prep = { entries: [], copied: 0, failed: refs.length, skipped: 0, bytes: 0, error: String((e && e.message) || e) }; }
      if (!prep || prep.ok === false) prep = { entries: [], copied: 0, failed: refs.length, skipped: 0, bytes: 0, error: (prep && prep.error) || 'prepare-failed' };
    }
    if (pdfStage && (prep.error || prep.entries.some(e => e.kind === 'data' && !e.ok))) {
      const error = prep.error || '内联图片未能写入导出目录';
      say('导出失败：' + error); return { ok: false, error };
    }
    const srcMap = new Map();
    for (const e of (prep.entries || [])) if (e && e.ok && e.rel) srcMap.set(e.src, e.rel);

    const beg = await host.exportBeginHtml({ dir, name, ...(opts.pdfSessionId !== undefined ? { pdfSessionId: opts.pdfSessionId } : {}) });
    if (!beg || !beg.ok) { say(`写入失败：${(beg && beg.error) || '未知错误'}`); return { ok: false, error: (beg && beg.error) || 'begin-failed' }; }
    let chunks = 0, mermaidStat = null;
    try {
      const mathCss = mathApi ? await buildMathCss() : '';
      if (window.mpMermaid?.prerender) mermaidStat = await window.mpMermaid.prerender(pub, { screen: !opts.pdfSessionId });
      const append = async text => {
        const r = await host.exportAppendHtml({ id: beg.id, text });
        if (!r?.ok) throw new Error(r?.error || '写入失败');
      };
      await append(htmlHead(title, mathCss));
      for (const chunk of mdBodyChunks(pub, { publicized: true, srcMap, math: true, measureMath: await createOutputMeasure(pub), footnotes: true, headingNumbers: exportHeadingNumbers(), mermaidSvgs: mermaidStat?.svgs })) { await append(chunk); chunks++; }
      await append(htmlTail());
      const fin = await host.exportFinishHtml({ id: beg.id });
      if (!fin || !fin.ok) throw new Error((fin && fin.error) || '写入失败');
      const ms = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0;
      const summary = {
        ok: true, mode: 'folder', dir, file: fin.file, bytes: fin.bytes, chunks,
        images: refs.length, copied: prep.copied, failed: prep.failed, skipped: prep.skipped, assetBytes: prep.bytes, ms,
        mathCss: mathCssStat, math: !!mathApi,
      };
      lastExport = summary;
      say(`已导出：${fin.file}（HTML ${(fin.bytes / 1024).toFixed(0)} KB · 图片 ${prep.copied} 张外链${prep.failed ? ` · ${prep.failed} 张失败(保留原路径)` : ''}）`, 4200, openFolderAction(fin.file));   // 【可点链接】
      return summary;
    } catch (e) {
      try { await host.exportAbortHtml({ id: beg.id }); } catch { }
      say(`导出失败：${(e && e.message) || e}`);
      return { ok: false, error: String((e && e.message) || e) };
    } finally { mermaidStat?.svgs?.clear(); }
  }
  /** 最近一次导出的统计（探针/报告取证用，不参与业务逻辑） */
  let lastExport = null;
  /* ══ 发布投影（微信 / 知乎 / 预览）· 单一实现 ══════════════════════════════════
   * 三个消费者：发布面板的预览、复制按钮、以及「发送到公众号草稿箱」。
   * 它们**必须**共用 buildArticleOutput（见 article-publish.js）—— 否则会出现
   * "预览好看、粘出来难看"或"草稿少图"。这里只负责取文档、准备公式/图表、写剪贴板。
   *
   * 失败口径：任何一步失败都如实提示并返回 { ok:false }，不静默、不返回半成品。 */

  /** 当前文档的公开正文（含公式/图表/脚注），供所有发布出口共用。 */
  async function buildPublishSource() {
    const v = getView();
    if (!v) return { ok: false, error: 'no-view' };
    const md = v.state.doc.toString();
    /* 公开快照：注释不进公开产物（与导出/复制同一条链）；text 模式给纯文本回退。 */
    const pub = publicMarkdown(md);
    const pubText = publicMarkdown(md, { mode: 'text' });
    let mathCss = '';
    try { if (mathApi) mathCss = await buildMathCss(); } catch { /* 公式样式失败不阻断复制 */ }
    /* 【本地图片必须变成可搬走的图】发布件是离开本机的产品：`file:///D:/…/a.png` 与
       相对 `sample.png` 在公众号/知乎里都是裂图，而且把用户磁盘路径写进了正文。
       复用导出同一条受权读取链（embedImageRefs + 宿主 readFileBase64），把能读到的本地图
       内联成 data URL；外链保持原样（由目标站点自己取）；读不到的**如实计数**并提示，
       不静默丢图、也不假装已经可搬。 */
    const refs = collectImageRefs(pub);
    let images = { map: null, summary: { images: refs.length, embedded: 0, existing: 0, remote: 0, failed: 0, bytes: 0, failures: [] } };
    try {
      images = await embedImageRefs(refs, window.__mpDocDir || null, async (url, maxBytes) => {
        if (!hostReadable()) return { ok: false, error: '当前宿主不支持读取本地图片' };
        return window.mpHost.readFileBase64(fileUrlToPath(url), { maxBytes });
      });
    } catch (error) {
      images = { map: null, summary: { images: refs.length, embedded: 0, existing: 0, remote: 0, failed: refs.length, bytes: 0, failures: [{ reason: String((error && error.message) || error) }] } };
    }
    let mermaidStat = null;
    try { if (window.mpMermaid?.prerender) mermaidStat = await window.mpMermaid.prerender(pub); } catch { /* 图表失败保留源码块 */ }
    let html;
    try {
      html = mdToHtml(pub, { publicized: true, math: true, measureMath: await createOutputMeasure(pub), footnotes: true, headingNumbers: exportHeadingNumbers(), srcMap: images.map, mermaidSvgs: mermaidStat?.svgs });
    } finally { mermaidStat?.svgs?.clear(); }
    return { ok: true, pub, pubText, html, mathCss, title: mdTitle(pub), images: images.summary };
  }

  /** 主题 token 快照（导出/发布取色用；与导出页 colorTokenSnapshot 同一份取值口径）。 */
  function themeTokens() {
    const root = document.documentElement, cs = getComputedStyle(root), out = {};
    for (const k of SNAPSHOT_TOKENS) {
      const v = (root.style.getPropertyValue('--mp-' + k) || cs.getPropertyValue('--mp-' + k) || '').trim();
      if (v) out[k] = v;
    }
    return out;
  }

  /**
   * 公开文章地址：**只接受显式的 http(s)**。本机文件路径（磁盘、用户名）绝不外发到
   * 微信「原文：」或导出件的 canonical —— 那种泄露是不可逆的。
   */
  function publicArticleUrl(value) {
    const text = String(value == null ? '' : value).trim();
    if (!text) return '';
    try {
      const url = new URL(text);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
      if (!url.hostname) return '';
      return url.href;
    } catch { return ''; }
  }

  /**
   * 微信/知乎/预览的**唯一投影**（面板、复制、「发送到草稿箱」共用）。
   *
   * 【自包含媒体·2026-11-25 实测反例】目标编辑器不带任何外部 CSS：KaTeX 的上标靠
   * `.vlist{display:inline-table}` 那几条类规则，类名在、CSS 不在 ⇒ `$r^2$` 粘出来是“r2”。
   * 所以发布件里公式/图表**换成图片**（微信 PNG、知乎 SVG + data-tex/alt 的 TeX 来源），
   * 目标与预览取**同一份结果**。草稿因此也不需要再栅格化一次（输出里已没有 .mp-math 节点）。
   * @param {{target?:'wechat'|'zhihu'|'document',linkNotes?:boolean,dedupe?:boolean,sourceUrl?:string,media?:boolean}} opts
   */
  async function buildWechatArticle(opts = {}) {
    /* 复制意图：必须在**点击那一刻**、任何耗时预渲染之前取得（宿主按手势发 token）。
       预渲染之后才取 = 手势已过期，写剪贴板静默失败。 */
    const intent = opts.__intent !== undefined ? opts.__intent : null;
    const source = await buildPublishSource();
    if (!source.ok) return source;
    const edition = currentEdition();
    const tone = resolveEditionTone(edition, interfaceIsDark(document));
    const target = opts.target === 'zhihu' ? 'zhihu' : 'wechat';
    const out = buildArticleOutput({
      html: source.html, edition, tone,
      variant: edition.variant,
      tokens: themeTokens(), title: source.title, mathCss: source.mathCss,
      /* 默认空：只有调用方**显式**给了 http(s) 公开地址才写「原文：」与 canonical。 */
      sourceUrl: publicArticleUrl(opts.sourceUrl),
      linkNotes: opts.linkNotes !== false,
      dedupe: opts.dedupe !== false,
    });
    /* 【媒体自包含】只在要贴出去/预览的那一份上做；导出静态页仍用矢量 KaTeX 与自带 CSS。
       opts.media === false 时跳过（探针要对比"裸载荷"时用）。 */
    let media = { math: 0, diagrams: 0, rasterized: 0, failed: [] };
    let wechatHtml = out.wechatHtml, zhihuHtml = out.zhihuHtml;
    if (opts.media !== false && (out.summary.formulas || out.summary.diagrams)) {
      const mathCss = source.mathCss || '';
      const run = async (html, t) => {
        try {
          return await selfContainMedia(html, { target: t, mathCss, rasterize: rasterizeSvgToPng });
        } catch (error) {
          return { html, stats: { math: 0, diagrams: 0, rasterized: 0, failed: [{ label: '媒体', reason: String((error && error.message) || error) }] } };
        }
      };
      const wx = await run(out.wechatHtml, 'wechat');
      const zh = await run(out.zhihuHtml, 'zhihu');
      wechatHtml = wx.html; zhihuHtml = zh.html;
      media = { ...wx.stats, failed: wx.stats.failed.concat(zh.stats.failed) };
      if (media.failed.length) toast('有 ' + media.failed.length + ' 处公式/图表没能转成图片，粘贴后可能排版不准');
    }
    return {
      ok: true, ...out, wechatHtml, zhihuHtml,
      bodyHtml: source.html, text: source.pubText, title: source.title, mathCss: source.mathCss,
      intent, images: source.images, media,
      previewHtml: target === 'zhihu' ? zhihuHtml : wechatHtml,
    };
  }

  /**
   * 复制到剪贴板：text/html（内联样式）+ text/plain。
   * 契约（原复制契约）：
   *  · token 在**点击时**取得，随请求一并传入；过时/取消/文档切换 ⇒ 停止（不再写、不再重试）；
   *  · 受信宿主明示无效（ok:false 且宿主支持 token 协议）⇒ 直接如实失败，**不**退到无 token 重试；
   *  · 最后一级 textarea/execCommand **只能复制纯文本** ⇒ 明确提示"只复制了纯文本"，绝不谎报格式已复制。
   * @returns {Promise<'rich'|'text'|false>}
   */
  async function copyPublishHtml(html, text, label, options = {}) {
    const h = window.mpHost;
    const token = options.intent !== undefined && options.intent !== null ? options.intent : null;
    const usable = !!token;
    if (h && typeof h.writeClipboard === 'function') {
      let result = null;
      try { result = await h.writeClipboard({ text, html }, token); } catch { result = { ok: false, error: 'exception' }; }
      if (result && result.ok === true) { toast(label); return 'rich'; }
      /* 受信宿主给了 token 却明示失败 ⇒ 这次复制**已经作废**（意图过期/文档切换/宿主拒绝）。
         旧实现会再不带 token 试一次、再退到系统剪贴板 —— 那样会绕过宿主的意图校验，
         既不安全也会把"失败"包装成成功。这里如实报告。 */
      if (usable) {
        const reason = result && typeof result.error === 'string' && result.error ? result.error : '剪贴板不可用';
        toast('复制失败：' + reason);
        return false;
      }
      /* 没有 token（宿主不支持意图协议的老版本）：保持原来的无 token 通道一次。 */
    }
    try {
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([text], { type: 'text/plain' }),
      })]);
      toast(label);
      return 'rich';
    } catch { /* 落到纯文本 */ }
    /* 最后一级只有纯文本：明确说是纯文本，不冒充"已复制微信/知乎格式"。 */
    try {
      const ta = document.createElement('textarea');
      ta.value = text; document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy'); ta.remove();
      toast(ok ? '已复制纯文本（当前环境不支持富文本剪贴板，粘贴后没有排版）' : '复制失败：剪贴板不可用');
      return ok ? 'text' : false;
    } catch { toast('复制失败：剪贴板不可用'); return false; }
  }

  /**
   * 复制为知乎 / 微信格式。
   * 旧入口（导出面板的「复制为知乎/微信格式」）继续可用：未选版式时输出与旧行为一致；
   * 选了版式时按配方内联，并把外链编号/去重（微信）或保留原文链接（知乎）落到剪贴板里。
   * @param {'wechat'|'zhihu'} target
   */
  async function copyArticle(target = 'wechat', options = {}) {
    /* ① 点击时取意图（在任何 await 之前）。
       ② 记下此刻的文档与版本：预渲染可能要几百毫秒，期间换文档/改文本就必须停。 */
    const intent = window.mpHost && typeof window.mpHost.beginClipboardIntent === 'function'
      ? window.mpHost.beginClipboardIntent('copy') : null;
    const v = getView(), docAtClick = v ? v.state.doc : null;
    const built = await buildWechatArticle({ ...options, target, __intent: intent });
    if (!built.ok) { toast('复制失败：' + (built.error || '无法读取当前文档')); return false; }
    const now = getView();
    if (!now || !docAtClick || now.state.doc !== docAtClick) {
      if (intent && window.mpHost && typeof window.mpHost.cancelClipboardIntent === 'function') { try { window.mpHost.cancelClipboardIntent(intent, 'document-changed'); } catch { /* 忽略 */ } }
      toast('文档已经变了，这次复制已取消（请重新复制）');
      return false;
    }
    const isWechat = target !== 'zhihu';
    const html = isWechat ? built.wechatHtml : built.zhihuHtml;
    const label = isWechat ? '已复制微信格式（可直接粘到公众号编辑器）' : '已复制知乎格式（可直接粘到知乎编辑器）';
    const outcome = await copyPublishHtml(html, built.text, label, { intent });
    return outcome !== false;
  }

  /** 兼容旧签名：复制为知乎/微信格式（默认微信；输出与面板同一条链）。 */
  async function copyRich() { return copyArticle('wechat'); }

  /* ══ 发布面板（选目标 → 预览 → 复制 / 发草稿）· 2026-11-25 ══════════════════
   * 入口：工具栏「导出」→「发布预览与复制…」，以及「更多」菜单里的一条同名项。
   * 面板里能做的三件事：
   *   · 选**版式**（默认 / 书页 / 研报）与**明暗**（跟随界面 / 浅 / 深）——写的是持久设置，
   *     与编辑器首帧同一份值，所以预览、复制、草稿与编辑面永远同款；
   *   · 选**目标**（微信 / 知乎 / 静态文档），在**手机宽度 390px** 与**桌面宽度**之间切换预览
   *     （真 iframe：同一份 documentHtml，不是另画一张）；微信目标另有「文末编号」「同址去重」两个开关；
   *   · 复制 / 发送到草稿箱：直接复用 buildWechatArticle / copyArticle / openWechatDraftDialog。
   * 预览用的 iframe 是 sandbox 且不带脚本（与导出页同一份 CSP），只负责"长什么样"。 */
  const PUBLISH_WIDTHS = [
    { id: 'phone', label: '手机 390', width: 390 },
    { id: 'desktop', label: '桌面 100%', width: 0 },
  ];
  function publishPanelState() {
    const e = currentEdition();
    return {
      kind: e.kind, variant: e.variant,
      target: 'wechat', width: 'phone',
      linkNotes: true, dedupe: true,
    };
  }
  function openPublishPanel(initialTarget) {
    let state = publishPanelState();
    if (initialTarget === 'zhihu' || initialTarget === 'document') state.target = initialTarget;
    dialog('发布预览与复制', `
      <div class="mp-pub">
        <p class="k" data-pub="editionBrief" style="margin:2px 0 8px"></p>
        <div class="mp-pub-row" role="tablist" aria-label="发布目标">
          ${['wechat:微信', 'zhihu:知乎', 'document:静态文档'].map((pair) => {
            const [id, label] = pair.split(':');
            return `<button type="button" class="mp-key" data-pub-target="${id}" role="tab">${label}</button>`;
          }).join('')}
        </div>
        <div class="mp-pub-row" data-pub="wxopts" hidden>
          <label style="cursor:pointer"><input type="checkbox" data-pub="linkNotes"${state.linkNotes ? ' checked' : ''} style="accent-color:var(--mp-primary)"> 外链文末编号</label>
          <label style="cursor:pointer"><input type="checkbox" data-pub="dedupe"${state.dedupe ? ' checked' : ''} style="accent-color:var(--mp-primary)"> 同址去重</label>
        </div>
        <div class="mp-pub-row">
          <span class="k">预览宽度</span>
          ${PUBLISH_WIDTHS.map((w) => `<button type="button" class="mp-key" data-pub-width="${w.id}">${w.label}</button>`).join('')}
          <span class="k" data-pub="stat" style="margin-left:auto"></span>
        </div>
        <div class="mp-pub-stage" data-pub="stage"><div class="mp-pub-empty k">正在准备预览…</div></div>
        <div class="mp-pub-row" style="margin-top:10px">
          <button type="button" class="mp-key" data-pub-act="copy">复制</button>
          <button type="button" class="mp-key" data-pub-act="draft">发送到公众号草稿箱…</button>
          <button type="button" class="mp-key" data-pub-act="refresh">重新预览</button>
          <span class="k" data-pub="hint" style="margin-left:auto"></span>
        </div>
      </div>`);
    const d = dlgEl; if (!d) return;
    const q = (sel) => d.querySelector(sel);
    let lastBuilt = null, building = 0, iframe = null;
    const setStat = (text) => { const el = q('[data-pub="stat"]'); if (el) el.textContent = text || ''; };
    const setHint = (text) => { const el = q('[data-pub="hint"]'); if (el) el.textContent = text || ''; };
    const syncControls = () => {
      /* 【版式/明暗已迁到设置·2026-11-27】发布面板不再提供这两组控件，
         只显示当前版式与明暗的**只读简短文字**（改请去「编辑器设置 → 主题与字体」）。
         这里每次同步都重新读持久状态，因此设置里改了，面板重开即是新值。 */
      const curEdition = currentEdition();
      state.kind = curEdition.kind;
      state.variant = curEdition.variant;
      const brief = q('[data-pub="editionBrief"]');
      if (brief) {
        const kindLabel = EDITION_LABELS[curEdition.kind] || curEdition.kind;
        /* 【明暗标签·2026-11-27】只有书页/研报才投影纸面、才有"版式明暗"。
           plain（默认宋韵）不投影纸面，底色完全由主题/工具栏决定 ⇒
           **取实际界面明暗**（interfaceIsDark，与 mpArticleEdition.isDark() 同源），
           绝不借用存储里那份 article variant（否则会出现"底色浅、却宣称深色"的假话）。
           follow 仍显示实际生效的浅/深并注明跟随界面；显式档显示所选明暗。 */
        let varLabel;
        if (curEdition.kind === 'plain') {
          varLabel = (interfaceIsDark(document) ? '深色' : '浅色') + '（随界面）';
        } else if (curEdition.variant === 'follow') {
          const actual = editionTone() === 'dark' ? '深色' : '浅色';
          varLabel = actual + '（跟随界面）';
        } else {
          varLabel = EDITION_VARIANT_LABELS[curEdition.variant] || curEdition.variant;
        }
        /* 提示文案简化：不再写拗口的『设置 →「编辑器设置 › 主题与字体」』 */
        brief.textContent = kindLabel + ' · ' + varLabel + '　编辑器设置 › 主题与字体';
      }
      d.querySelectorAll('[data-pub-target]').forEach((el) => {
        const on = el.dataset.pubTarget === state.target;
        el.setAttribute('aria-selected', String(on));
        el.style.background = on ? 'color-mix(in srgb, var(--mp-primary) 22%, transparent)' : '';
      });
      d.querySelectorAll('[data-pub-width]').forEach((el) => {
        const on = el.dataset.pubWidth === state.width;
        el.style.background = on ? 'color-mix(in srgb, var(--mp-primary) 22%, transparent)' : '';
      });
      const wx = q('[data-pub="wxopts"]'); if (wx) wx.hidden = state.target !== 'wechat';
      const draftBtn = q('[data-pub-act="draft"]');
      if (draftBtn) draftBtn.disabled = state.target !== 'wechat';
    };
    const stage = q('[data-pub="stage"]');
    const renderPreview = (built) => {
      if (!stage) return;
      if (!built || !built.ok) {
        stage.innerHTML = '<div class="mp-pub-empty k">预览失败：' + esc(String((built && built.error) || '未知')) + '</div>';
        setStat('');
        setHint('预览失败');
        return;
      }
      const width = state.width === 'phone' ? 390 : 0;
      const extra = width ? `width:${width}px;max-width:100%` : 'width:100%';
      const box = document.createElement('div');
      box.className = 'mp-pub-frame';
      box.style.cssText = extra + ';margin:0 auto';
      iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', '');
      iframe.setAttribute('title', '文章预览');
      iframe.style.cssText = 'display:block;width:100%;height:440px;border:1px solid var(--mp-border);border-radius:8px;background:#fff';
      /* 【预览必须是目标的真实载荷】改前用 built.documentHtml || built.wechatHtml ⇒ 微信与知乎
         两个目标拿到**逐字节相同**的导出文档（还带着 MarkPilot 的 CSS），看起来永远是对的。
         现在：微信/知乎都预览"将被粘贴出去的那份 HTML"，外面只套一个**没有 MarkPilot CSS** 的
         空白页 —— 公式上标、外链编号、普通链接在目标里是什么样，这里就是什么样。
         静态文档目标仍预览导出文档（那才是它自己的产物）；没有版式时退回目标载荷。 */
      let previewDoc;
      if (state.target === 'document' && built.documentHtml) {
        previewDoc = built.documentHtml;
      } else {
        const targetKind = state.target === 'zhihu' ? 'zhihu' : 'wechat';
        previewDoc = publishPreviewDocument(targetKind === 'zhihu' ? built.zhihuHtml : built.wechatHtml,
          { target: targetKind, title: built.title });
      }
      iframe.srcdoc = previewDoc;
      box.appendChild(iframe);
      stage.innerHTML = '';
      stage.appendChild(box);
      const s = built.summary || {};
      setStat(`图 ${s.images || 0} · 公式 ${s.formulas || 0} · 图表 ${s.diagrams || 0} · 表 ${s.tables || 0} · 脚注 ${s.footnotes || 0} · 外链 ${s.links || 0}`);
      const media = built.media || {};
      setHint((state.target === 'wechat'
        ? '微信：外链变文末编号' + (state.dedupe ? '（同址合并）' : '（逐条编号）')
        : state.target === 'zhihu' ? '知乎：保留普通链接、公式带 TeX 来源' : '静态文档：导出/打印与复制同源')
        + (media.rasterized ? ' · 公式/图表已转图片 ' + media.rasterized : '')
        + (media.failed && media.failed.length ? ' · ' + media.failed.length + ' 处未能转图' : ''));
    };
    const rebuild = async () => {
      const ticket = ++building;
      setHint('正在准备…');
      let built;
      try {
        built = await buildWechatArticle({ target: state.target, linkNotes: state.linkNotes, dedupe: state.dedupe });
      } catch (error) {
        built = { ok: false, error: String((error && error.message) || error) };
      }
      /* 【异步过时结果】后一次点选可能先到；只允许最新一次落地（不允许旧结果覆盖新状态）。 */
      if (ticket !== building || !d.isConnected) return null;
      lastBuilt = built;
      /* 【失败必须可见地结束】任何一步抛错/返回失败都要落到"预览失败：原因"，
         绝不能停在"正在准备预览…"（实测：拼预览页时一个未定义函数就让面板永远转圈）。 */
      try {
        renderPreview(built);
      } catch (error) {
        renderPreview({ ok: false, error: '预览渲染失败：' + String((error && error.message) || error) });
      }
      setHint(built && built.ok ? '' : '见下方原因');
      return built;
    };
    syncControls();
    rebuild();
    d.querySelectorAll('[data-pub]').forEach((el) => {
      if (el.tagName !== 'SELECT' && el.type !== 'checkbox') return;
      el.addEventListener('change', () => {
        const key = el.dataset.pub;
        /* 【版式/明暗控件已移出本面板·2026-11-27】原来这里处理 kind / variant 两个 select；
           两组三选现已迁到「编辑器设置 → 主题与字体」，写入同一持久状态，本处不再有对应控件，
           故删除该分支（避免死代码与第二套写入路径）。 */
        if (key === 'linkNotes') state.linkNotes = el.checked;
        else if (key === 'dedupe') state.dedupe = el.checked;
        else return;
        rebuild();
      });
    });
    d.querySelectorAll('[data-pub-target]').forEach((el) => {
      el.addEventListener('click', () => { state.target = el.dataset.pubTarget; syncControls(); rebuild(); });
    });
    d.querySelectorAll('[data-pub-width]').forEach((el) => {
      el.addEventListener('click', () => { state.width = el.dataset.pubWidth; syncControls(); renderPreview(lastBuilt); });
    });
    d.querySelectorAll('[data-pub-act]').forEach((el) => {
      el.addEventListener('click', async () => {
        const act = el.dataset.pubAct;
        if (act === 'refresh') { rebuild(); return; }
        if (act === 'copy') {
          const target = state.target === 'zhihu' ? 'zhihu' : 'wechat';
          const ok = await copyArticle(target, { linkNotes: state.linkNotes, dedupe: state.dedupe });
          setHint(ok ? '已写入剪贴板' : '复制失败（见上方提示）');
          return;
        }
        if (act === 'draft') {
          closeDlg();
          await openWechatDraftDialog({ linkNotes: state.linkNotes, dedupe: state.dedupe });
        }
      });
    });
  }

  /**
   * 「发送到公众号草稿箱」的唯一入口。
   * 原生菜单（window.mpWechat.open）与发布面板的草稿按钮都走这里 ⇒ 同一份当前微信配方输出。
   * getArticle 每次调用都**重新取文档**；对话框在打开时调用一次。
   */
  async function openWechatDraftDialog(options = {}) {
    let mod;
    try { mod = await import('./wechat-draft-dialog.js'); }
    catch (error) { toast('发送失败：对话框模块不可用'); return { ok: false, error: String((error && error.message) || error) }; }
    if (!mod || typeof mod.openWechatDraft !== 'function') return { ok: false, error: 'no-dialog' };
    const getArticle = async () => {
      const built = await buildWechatArticle({ ...options, target: 'wechat' });
      if (!built.ok) throw new Error(built.error || '无法读取当前文档');
      /* 契约（见 wechat-draft-dialog.js 文件头）：正文 HTML 片段 + 标题；公式/图表保留
         .mp-math/.mp-math-block/.mp-mermaid 供对话框栅格化成可上传 PNG。 */
      return { title: built.title || '', html: built.wechatHtml };
    };
    try { return await mod.openWechatDraft({ getArticle, toast }); }
    catch (error) { toast('发送失败：' + ((error && error.message) || error)); return { ok: false, error: String((error && error.message) || error) }; }
  }

  /* ── 表格：行列增删（纯文本操作，一次 dispatch）+ 复制为 TSV/HTML（粘 Excel 成真表格） ── */
  /* 【引用区表格·2026-10-08】前缀感知：表格可以长在引用区里（`> | a | b |`）。
     判据与渲染层/tables.js **同一个** tableLead，三处必须同源——不同源就会出现
     "渲染成表了、命令说不在表内"（用户报障的形态）。 */
  /* 【A4c 口径统一】"哪一行算表"以**渲染层**为准（main.js 的 parseTableRow/scanTables 是用户看得见的
     事实源）：去掉可选首尾管道后，中间还有**裸** `|` 才算一行。改前这里用 `/^\s*\|/`（必须前导管）
     ⇒ 遇到无前导管的数据行会**断块** ⇒ 只看到表头+分隔行 ⇒ 插入列只重写前两行（表头多一列、数据行不变）。 */
  const rowText = (t) => {
    const m = /^\s*\|?(.*?)\|?\s*$/.exec(t.slice(tableLead(t).off));
    return !!(m && m[1].includes("|"));
  };
  function tableAt(pos) {
    const v = getView();
    const line = v.state.doc.lineAt(pos);
    const span = tableSpanOf(v.state, line.number);
    if (!span) return null;
    const a = span.headerNum, b = span.block.to;
    const rows = [];
    for (let n = a; n <= b; n++) rows.push(v.state.doc.line(n));
    return { rows, fromLine: a, toLine: b, lead: span.lead };
  }
  const splitRow = (text) => text.slice(tableLead(text).off).trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim());
  const isSepBody = text => isSeparatorBody(text.slice(tableLead(text).off));
  const isSep = isSepBody;
  /** 新行第一个格内容的源码偏移（剥引用前缀后再找第一个 `|`）：光标落回表内用。 */
  const firstCellOffset = (text) => {
    const skip = tableLead(text).off;
    const rel = /^\s*\|/.exec(text.slice(skip));
    return skip + (rel ? rel[0].length : 0) + 1;
  };
  /** 【β2】分隔行的单个格：**保留冒号的位置与两侧性**，短横按列宽补齐（下限 3）。
   *  显式对齐命令 setAlign 走另一条规则（保留用户写的短横个数），两条规则分开锚。 */
  const sepCellOut = (cell, w) => {
    const core = String(cell == null ? '' : cell).trim();
    const n = Math.max(1, (core.match(/-/g) || []).length);
    const left = core.startsWith(':');
    const right = core.length > 1 && core.endsWith(':');
    const body = '-'.repeat(Math.max(3, w, n));
    return (left ? ':' : '') + body + (right ? ':' : '');
  };
  // Pretty-print ordinary short tables, but alignment must never multiply
  // the largest URL, image payload or ragged row across every other row.
  function alignTableColumns(rows, prefix) {
    const widths = [];
    let sourceChars = 0;
    for (const row of rows) {
      sourceChars += row.length;
      if (isSepBody(row)) continue;
      splitRow(row).forEach((cell, i) => { widths[i] = Math.max(widths[i] || 3, cell.length); });
    }
    const rowWidth = prefix.length + 1 + widths.reduce((sum, width) => sum + width + 5, 0);
    const formattingBudget = Math.min(64 * 1024, Math.max(256, sourceChars));
    if (rowWidth * rows.length > sourceChars + formattingBudget) return rows;
    return rows.map(row => {
      const cells = splitRow(row);
      const formatted = isSepBody(row)
        ? widths.map((width, i) => sepCellOut(cells[i], width))
        : widths.map((width, i) => (cells[i] || '').padEnd(width, ' '));
      return withTableLead(prefix, '| ' + formatted.join(' | ') + ' |');
    });
  }
  // Preserve unchanged source in the CM change set as well as in the final
  // text. In particular, one new row has one insertion and Undo entry.
  function tableChanges(doc, startLine, rows, out) {
    if (rows.length === out.length) {
      const changes = [];
      for (let i = 0; i < rows.length; i++) {
        const old = rows[i], next = out[i];
        if (old === next) continue;
        // A moved image must remain a whole source atom for the ordinary
        // protection/confirmation filter, even if two data URLs share a prefix.
        if (/data:image\//i.test(old)) {
          const line = doc.line(startLine + i);
          changes.push({from:line.from,to:line.to,insert:next}); continue;
        }
        const shared = Math.min(old.length, next.length);
        let from = 0, suffix = 0;
        while (from < shared && old[from] === next[from]) from++;
        while (suffix < shared - from && old[old.length - suffix - 1] === next[next.length - suffix - 1]) suffix++;
        const offset = doc.line(startLine + i).from;
        changes.push({from:offset + from,to:offset + old.length - suffix,insert:next.slice(from,next.length - suffix)});
      }
      return changes;
    }
    let first = 0, suffix = 0;
    const shared = Math.min(rows.length, out.length);
    while (first < shared && rows[first] === out[first]) first++;
    while (suffix < shared - first && rows[rows.length - suffix - 1] === out[out.length - suffix - 1]) suffix++;
    const added = out.slice(first, out.length - suffix);
    // Row insertion/deletion always retains the table header and separator.
    if (first > 0) {
      const from = doc.line(startLine + first - 1).to;
      const to = doc.line(startLine + rows.length - suffix - 1).to;
      return {from,to,insert:added.length ? '\n' + added.join('\n') : ''};
    }
    const to = suffix ? doc.line(startLine + rows.length - suffix).from : doc.line(startLine + rows.length - 1).to;
    return {from:doc.line(startLine).from,to,insert:added.join('\n') + (suffix && added.length ? '\n' : '')};
  }
  function rewriteTable(view, rows, fromLine, toLine, newRows, caretRow, alignColumns) {
    // Row commands splice or permute original source rows, without reformatting them.
    const out = alignColumns ? alignTableColumns(newRows, tableLead(rows[0]).q) : newRows;
    // 【必须同事务给选区】整表被替换后，落在表内的旧光标会被映射到替换区间**边界**（= 表格外），
    // 于是"连续做第二个表格操作"会报"光标不在表格内"（实测只有第一个操作成功）。所以一次 dispatch 里
    // 就把光标放回表内（同一数据行的首格附近）。引用区表格要把 `> ` 前缀算进去，否则落点跑到格前。
    const after = view.state.doc.line(fromLine).from;
    /* 【task-2 ⑦·光标落点】改前恒落 `out[0]`（＝**表头行**首格）⇒ 实测六例全是
       "Ctrl+Enter 插完行、光标跳回表头"（对抗复核的表：A/B/C/D/E 五例实测落点 = 表头首格，
       应落新行首格）。现在按 `caretRow`（**输出行下标**）落；调用点没传就退回第 0 行（兼容旧调用）。
       注释里那句"同一数据行的首格附近"从改前就没实现过 —— 这次才真落地。 */
    const kRow = Math.max(0, Math.min(Number.isFinite(caretRow) ? caretRow : 0, out.length - 1));
    let off = 0;
    for (let i = 0; i < kRow; i++) off += (out[i] || '').length + 1;   // +1 ＝ 行间换行
    view.dispatch({ changes: tableChanges(view.state.doc, fromLine, rows, out), selection: { anchor: after + off + firstCellOffset(out[kRow] || '') }, userEvent: 'input.table' });
    return true;
  }
  function tableOp(op, target = null) {
    return window.mpEngine.commands.run(() => tableOperation(op, target));
  }
  function tableOperation(op, target) {
    const v = getView();
    /* 【TBL-5】行/列/整表层级下键盘命令不带 target ⇒ 改前用 selection.main.head 反推列号：
       行级选区是整行，head 落在行尾 ⇒ 列号＝列数（越界）⇒ splice 越界静默无效（删列/移列），
       插列落到最右，而 toast 照样报成功。表级选择状态记着用户点过的那一格 ⇒ 有它就按它取行/列。 */
    const selLevel = target == null ? ((deps.tableSelect && deps.tableSelect.sel) ? deps.tableSelect.sel() : null) : null;
    const levelPos = selLevel && Number.isFinite(selLevel.rowFrom) ? selLevel.rowFrom : null;
    // Only the invoking menu can supply a target. Keyboard commands use the
    // current selection after the command context has committed the cell owner.
    const pos = target != null ? target : (levelPos != null ? levelPos : v.state.selection.main.head);
    const cur = tableAt(pos);
    if (!cur) { toast('光标不在表格内'); return false; }
    const { fromLine, toLine, lead } = cur;
    const rows = cur.rows.map((r) => r.text);   // 【纪律】一律用**文本**：rows 里是 CM6 的 Line 对象，直接当字符串用会炸（实测 se.trim is not a function）
    const rowIdx = v.state.doc.lineAt(pos).number - fromLine;
    const cells = rows.map(splitRow);
    const colIdx = (() => {
      /* 【TBL-5】表级选择状态优先：行级选区下 head 在行尾，反推列号＝列数（越界、静默无效）。 */
      if (selLevel && Number.isFinite(selLevel.col)) {
        const width = cells[0] ? cells[0].length : 1;
        return Math.min(Math.max(0, selLevel.col), Math.max(0, width - 1));
      }
      const line = v.state.doc.lineAt(pos);
      /* 【引用区表格】先剥引用前缀：`> | a | b |` 里 `> ` 后面那根管道不是格边界，
         不剥会把列号数大一（插列插到错位置）。 */
      const rawBefore = line.text.slice(0, pos - line.from);
      const before = rawBefore.slice(tableLead(rawBefore).off);
      /* 【A4b】与渲染/切分同一口径：裸管道会把 `a\|b` 数成两格，导致 col-left 插到行尾。 */
      return Math.max(0, before.replace(/^\s*\|/, '').split(/(?<!\\)\|/).length - 1);
    })();
    const dataRow = Math.max(0, Math.min(rowIdx, rows.length - 1));
    /* 【引用区表格】改行的三个入口都必须把 `> ` 前缀**原样拼回**：widget 构造的是 `| a | b |` 这种
       无前缀正文，直接落盘就把引用层级删了（表格会被踢出引用区）。 */
    const blank = () => withTableLead(lead, '| ' + cells[0].map(() => '   ').join(' | ') + ' |');
    const joined = (cs) => withTableLead(lead, '| ' + cs.join(' | ') + ' |');
    let next = rows.slice();
    /* 【A4d·F2】表头语义：分隔行与其上那一行是表头。
       改前在**表头行**上按「下方插入行」会把新行插到表头与分隔行之间 ⇒ 分隔行落到第 3 行、
       表头被踢出表格、退化成正文源码（复核线截图确认；`Ctrl+Enter` 正好走这条路径）。
       现在：表头行的「下方」＝插到**分隔行之后**（即第一条数据行）；表头行的「上方」＝插到**表头之上**；
       表头行不能删（删了表格就散了）。 */
    const sepAt = rows.findIndex((r) => isSepBody(r));
    const headerAt = sepAt > 0 ? sepAt - 1 : -1;
    const onHeaderRow = headerAt >= 0 && dataRow <= headerAt;
    if (op === 'row-above') {
      /* 【A4e】表头行不能「上方插入」：GFM 要求表头与分隔行**相邻**，插在表头之上的任何一行都注定在表外
         （A4d 复核实测：新行成表外裸源码行、scanTables 找到的表从第 2 行开始）⇒ 拒绝 + 提示。 */
      if (onHeaderRow) { toast('表头行上方插不了行（表格从表头开始）'); return false; }
      next.splice(Math.max(0, dataRow), 0, blank());
    }
    else if (op === 'row-below') {
      if (onHeaderRow) next.splice(sepAt + 1, 0, blank());
      else next.splice(Math.min(rows.length, dataRow + 1), 0, blank());
    }
    else if (op === 'row-delete') {
      if (onHeaderRow) { toast('表头行不能删（删了表格就散了）'); return false; }
      /* 【A4e】分隔行同样不能删：删掉它整张表就不再被认出（A4d 复核实测 scanTables=0）。 */
      if (isSepBody(rows[dataRow])) { toast('分隔行不能删（删了表格就散了）'); return false; }
      if (rows.length <= 2) { toast('只剩表头，不能再删'); return false; }
      next.splice(dataRow, 1);
    }
    else if (op === 'col-left' || op === 'col-right') {
      const at = Math.max(0, colIdx);
      next = rows.map((r) => { const cs = splitRow(r); cs.splice(op === 'col-left' ? at : at + 1, 0, isSepBody(r) ? '---' : '  '); return joined(cs); });
    }
    /* 【β1·移动行列】Alt+方向（Typora 口径）。守卫与 α 的既有风格一致：一动就破表的一律拒绝 + toast，
       而且**不产生 dispatch**（零文档改动）。成功的移动走 rewriteTable ⇒ 整表重排（Q8 未决，见报告读数）。 */
    else if (op === 'row-move-up' || op === 'row-move-down') {
      if (onHeaderRow || isSepBody(rows[dataRow])) { toast('表头行/分隔行不能移动'); return false; }
      const firstData = Math.max(0, sepAt) + 1;
      const lastData = rows.length - 1;
      if (op === 'row-move-up' && dataRow <= firstData) { toast('已经是第一行'); return false; }
      if (op === 'row-move-down' && dataRow >= lastData) { toast('已经是最后一行'); return false; }
      const j = op === 'row-move-up' ? dataRow - 1 : dataRow + 1;
      if (j < firstData || j > lastData) { toast('已经是第一行'); return false; }
      const swap = next[dataRow]; next[dataRow] = next[j]; next[j] = swap;
    }
    else if (op === 'col-move-left' || op === 'col-move-right') {
      const at = Math.max(0, colIdx);
      /* 列数以**表头**为准（Q10：显示与导出按表头列数）——参差行多的表不许把列"移出去"。 */
      const width = Math.max(cells[0] ? cells[0].length : 0, 1);
      if (width <= 1) { toast('只剩一列，不能移动'); return false; }
      if (op === 'col-move-left' && at <= 0) { toast('已经是第一列'); return false; }
      if (op === 'col-move-right' && at >= width - 1) { toast('已经是最后一列'); return false; }
      const j = op === 'col-move-left' ? at - 1 : at + 1;
      next = rows.map((r) => {
        const cs = splitRow(r);
        if (cs.length <= Math.max(at, j)) return r;      // 参差行缺格 ⇒ 该行原样不动（不擅自动手，Q10）
        const swap = cs[at]; cs[at] = cs[j]; cs[j] = swap;
        return joined(cs);
      });
    } else if (op === 'table-delete') {
      /* 【β2】删除表格（工具栏 🗑 与右键菜单同一实现）：整块删掉，光标落到原位置前一行的行尾。 */
      const from = v.state.doc.line(fromLine).from, to = v.state.doc.line(toLine).to;
      v.dispatch({ changes: { from, to, insert: '' }, selection: { anchor: Math.max(0, from - 1) }, userEvent: 'input.table' });
      toast('已删除表格');
      return true;
    } else if (op === 'col-delete') {
      const at = Math.max(0, colIdx);
      if (cells[0].length <= 1) { toast('只剩一列，不能再删'); return false; }
      next = rows.map((r) => { const cs = splitRow(r); cs.splice(at, 1); return joined(cs); });
    }
    /* 【task-2 ⑦】按 op 算"操作后该行在输出里的下标"：默认＝原行号（列操作/其它都在本行上），
       插行＝新行下标，删行＝删掉后同一位置那一行（钳到末尾），上下移＝移动后的新下标。
       `onHeaderRow`/`sepAt` 在表头行上插行时决定新行落到哪 —— 与上面 splice 的口径**必须一致**。 */
    let caretRow = Number.isFinite(dataRow) ? dataRow : 0;
    if (op === 'row-above') caretRow = Math.max(0, dataRow);
    else if (op === 'row-below') caretRow = onHeaderRow ? sepAt + 1 : Math.min(rows.length, dataRow + 1);
    else if (op === 'row-delete') caretRow = Math.min(dataRow, Math.max(0, next.length - 1));
    else if (op === 'row-move-up') caretRow = Math.max(0, dataRow - 1);
    else if (op === 'row-move-down') caretRow = Math.min(next.length - 1, dataRow + 1);
    rewriteTable(v, rows, fromLine, toLine, next, caretRow, op.startsWith('col-'));
    toast({
      'row-above': '上方插入行', 'row-below': '下方插入行', 'row-delete': '删除本行',
      'col-left': '左侧插入列', 'col-right': '右侧插入列', 'col-delete': '删除本列',
      'row-move-up': '已上移该行', 'row-move-down': '已下移该行',
      'col-move-left': '已左移该列', 'col-move-right': '已右移该列',
    }[op] || '已修改');
    return true;
  }
  /** 【β2·A7/A8】显式对齐：**只动分隔行该格两侧的冒号**，保留用户写的短横个数；
   *  未标注的列点「左」＝**无操作**（不产生 dispatch、不产生撤销项 —— 用户没写冒号我们不替他写）。
   *  锚点优先级与 tableOp 一致（被点的格 > CM 选区）。 */
  function setAlign(align, target = null) {
    return window.mpEngine.commands.run(() => setColumnAlign(align, target));
  }
  function setColumnAlign(align, target) {
    const v = getView();
    const pos = target != null ? target : v.state.selection.main.head;
    const cur = tableAt(pos);
    if (!cur) { toast('光标不在表格内'); return false; }
    const sepRow = cur.rows.find((r) => isSep(r.text));
    if (!sepRow) { toast('这张表没有分隔行'); return false; }
    const t = sepRow.text;
    const skip = tableLead(t).off;
    const lead = /^\s*\|/.exec(t.slice(skip));
    let i = skip + (lead ? lead[0].length : 0);
    const ranges = [];
    let segStart = i;
    while (i < t.length) {
      if (t[i] === '\\' && t[i + 1] === '|') { i += 2; continue; }
      if (t[i] === '|') { ranges.push([segStart, i]); segStart = i + 1; }
      i++;
    }
    if (t.slice(segStart).trim()) ranges.push([segStart, t.length]);
    const rawBefore = v.state.doc.lineAt(pos).text.slice(0, pos - v.state.doc.lineAt(pos).from);
    const before = rawBefore.slice(tableLead(rawBefore).off);
    const col = Math.max(0, before.replace(/^\s*\|/, '').split(/(?<!\\)\|/).length - 1);
    const r = ranges[col];
    if (!r) { toast('这一列不在表里'); return false; }
    const raw = t.slice(r[0], r[1]);
    const core = raw.trim();
    if (!core) { toast('这一列是空的分隔格'); return false; }
    const n = Math.max(1, (core.match(/-/g) || []).length);
    const hasL = core.startsWith(':'), hasR = core.length > 1 && core.endsWith(':');
    const now = hasL && hasR ? 'center' : hasR ? 'right' : hasL ? 'left' : null;
    if (now === align || (align === 'left' && now === null)) return true;   // 已经是这个对齐（含"未标注⇒左"）⇒ 无操作
    const next = align === 'left' ? '-'.repeat(n) : align === 'center' ? ':' + '-'.repeat(n) + ':' : '-'.repeat(n) + ':';
    const at = raw.indexOf(core);
    const insert = raw.slice(0, at) + next + raw.slice(at + core.length);
    v.dispatch({ changes: { from: sepRow.from + r[0], to: sepRow.from + r[1], insert }, userEvent: 'input.table' });
    toast({ left: '本列左对齐', center: '本列居中', right: '本列右对齐' }[align] || '已设置对齐');
    return true;
  }
  /** 读某张表某列的对齐（工具栏三连高亮用；只读，不改文档）。 */
  function alignAt(pos) {
    const v = getView();
    const cur = tableAt(pos != null ? pos : v.state.selection.main.head);
    if (!cur) return { ok: false };
    const sepRow = cur.rows.find((r) => isSep(r.text));
    if (!sepRow) return { ok: false };
    const cells = splitRow(sepRow.text);
    const line = v.state.doc.lineAt(pos != null ? pos : v.state.selection.main.head);
    const rawBefore = line.text.slice(0, (pos != null ? pos : v.state.selection.main.head) - line.from);
    const before = rawBefore.slice(tableLead(rawBefore).off);
    const col = Math.max(0, before.replace(/^\s*\|/, '').split(/(?<!\\)\|/).length - 1);
    const core = String(cells[col] || '').trim();
    const hasL = core.startsWith(':'), hasR = core.length > 1 && core.endsWith(':');
    return { ok: true, col, align: hasL && hasR ? 'center' : hasR ? 'right' : hasL ? 'left' : null };
  }

  /* 【A3 命中测试】按**几何**找到被点的 td/th。（根因更正，A3 复核实测：让「格子上右键能弹菜单」的
     决定性改动是监听从 contentDOM 换到 **document 捕获**；`posAtCoords` 在表格区域内其实**恒回到表格
     源码行**的位置，并不落表外。所以几何命中的职责是「把命令锚点精确到被点的那一格」，不是「决定弹不弹」。）
     仍然保留 posAtCoords 回退路径：表格左右 1px 外侧那 12 个点靠它才弹。 */
  function cellFromPoint(x, y) {
    let els = [];
    try { els = document.elementsFromPoint(x, y) || []; } catch { return null; }
    for (const el of els) {
      if (!el || !el.dataset) continue;
      if (el.closest && el.closest('.mp-cell-overlay')) continue;   // 覆盖层正盖在活动格上：穿透它继续往下找
      if (el.dataset.mpCol != null && el.dataset.mpRow != null) {
        return { rowFrom: Number(el.dataset.mpRow), col: Number(el.dataset.mpCol) };
      }
    }
    /* 【N3 补强·2026-10-08】表格**左右边缘 1–2px** 那几像素落在 widget 盒之外，elementsFromPoint
       命中的是表格外的节点（正文 / 横线 / 空白）⇒ 几何直接落空；旧路径只能靠下面的 posAtCoords 碰运气，
       实测**同一个坐标两枪一对一空**（右键后菜单根本不弹，「复制表格」无从谈起）。
       这里按"格子矩形 + 水平容差"补一次命中，并把容差**只放在水平方向**：纵向必须仍落在格子的
       高度带内 —— 不向上/下放宽，避免把紧贴表格上下两行的正文右键抢过来（A3 的纪律：不抢正文/工具栏/外壳）。 */
    const NEAR = 2;
    let best = null, bestDx = Infinity;
    for (const el of document.querySelectorAll('.mp-row th[data-mp-row], .mp-row td[data-mp-row]')) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      if (y < r.top || y > r.bottom) continue;
      const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
      if (dx <= NEAR && dx < bestDx) { bestDx = dx; best = el; }
    }
    if (best) return { rowFrom: Number(best.dataset.mpRow), col: Number(best.dataset.mpCol) };
    return null;
  }
  /** 把「表格源码第 rowFrom 行的第 col 格」换算成一个**文档位置**（落在该格内容里）。
   *  只按**文档文本**算：DOM 的 dataset 只用来定位是哪一格，绝不当锚点（重渲染后它会陈旧）。 */
  function anchorPosInCell(rowFrom, col) {
    const v = getView(); if (!v) return null;
    if (!Number.isFinite(rowFrom) || rowFrom < 0 || rowFrom > v.state.doc.length) return null;
    let line; try { line = v.state.doc.lineAt(rowFrom); } catch { return null; }
    if (line.from !== rowFrom) return null;                       // 陈旧：该位置已不是原来那一行的起点
    if (!Number.isFinite(col) || col < 0) return null;
    /* 【引用区表格】整段都按**剥掉前缀后**的文本算：`> | a | b |` 的 `> ` 不是格内容，
       不剥会算出"落点在格前 2 个字符"（右键菜单命令作用到错位置）。 */
    const skip = tableLead(line.text).off;
    const body = line.text.slice(skip);
    if (!/^\s*\|/.test(body)) return null;
    const parts = body.split(/(?<!\\)\|/);                      // 与渲染/切分同一口径（Q9）
    const head = body.trimStart().startsWith('|') ? 1 : 0;        // 有前导管道 ⇒ parts[0] 是格前那段
    const idx = col + head;
    if (idx < 0 || idx >= parts.length) return null;
    let off = 0;
    for (let i = 0; i < idx; i++) off += parts[i].length + 1;     // +1 = 被 split 吃掉的那根管道
    const inCell = skip + off + Math.min(Math.max(parts[idx].length, 0), 1);
    return Math.min(line.from + inCell, line.to);
  }
  /* ── 右键菜单：表格操作 ──
   * 【A3】监听挂 **document** 而不是 contentDOM：① 活动格的覆盖层挂在 body 上（在 contentDOM 之外），
   * 编辑面上的处理器收不到它上面的右键；② 命中测试按**几何**做（见 cellFromPoint）。
   * 只有真的命中表格时才 preventDefault + 出菜单；其余位置一律放行（不抢正文/工具栏/外壳的右键）。 */
  function onDocContextMenu(event) {
    const v = getView();
    if (!v) return;
    /* 【#44·2026-10-18 实测缺陷 M1】阅读模式是真只读：右键菜单里的命令走**程序化 dispatch**，
       EditorState.readOnly 拦不住（#26 立论原文）；而正文/图片菜单的类名带 mp-pop-keep，
       被阅读态隐藏规则豁免 ⇒ 菜单可见，点「标题/加粗/剪切」直接改稿/删稿（focused-64 实测
       阅读态点「标题」得到 "# 正文第一段内容"，readOnly 仍为 true）。阅读态一律放行给浏览器
       原生菜单（只读/复制可用），不再弹编辑菜单。 */
    if (document.documentElement.dataset.mpReading === '1') return;
    const target = event.target, source = window.mpSplit?._slave?.();
    const cell = target?.closest?.('.mp-cell-overlay-text');
    const inCell = cell?.isConnected && cell === document.querySelector('.mp-cell-overlay-text');
    if (!v.scrollDOM.contains(target) && !source?.scrollDOM.contains(target) && !inCell) return;
    // Commit the current cell before deriving the clicked source position.
    if (!window.mpEngine.commands.capture()) return;
    const hitCell = cellFromPoint(event.clientX, event.clientY);
    if (hitCell) {
      const pos = anchorPosInCell(hitCell.rowFrom, hitCell.col);
      if (pos != null && tableAt(pos)) {
        event.preventDefault();
        tableMenu(event, pos);
        return;
      }
    }
    // The 1px border fallback supplies its clicked position through the same
    // explicit target protocol as the cell hit and floating toolbar.
    const onSource = !!source?.scrollDOM.contains(target);
    let hit = null;
    if (onSource) {
      try { hit = source.posAtCoords({ x: event.clientX, y: event.clientY }); } catch { return; }
      if (hit == null || hit < 0 || hit > v.state.doc.length) return;
    } else hit = v.posAtCoords({ x: event.clientX, y: event.clientY });
    const pos = hit == null ? v.state.selection.main.head : hit;
    const cur = tableAt(pos);
    if (cur) { event.preventDefault(); tableMenu(event, pos); return; }
    /* 【正文右键·2026-10-10 用户要求】命中表格走表格菜单；**其余位置给正文菜单**（照 Typora 分组）。
       改前这里直接 return ⇒ 正文右键什么都没有（用户报"正文右键功能没有做"）。
       动作全部复用工具栏那一批命令（toolbarClick），不另写第二份实现。 */
    /* 【图片右键·2026-10-10】命中图片（.mp-img / <img>）⇒ 弹图片菜单；正文才弹正文菜单。 */
    const imgHit = (() => {
      try {
        const t = event.target;
        const wrap = t && t.closest ? (t.closest(".mp-img") || (t.tagName === "IMG" ? t : null)) : null;
        if (!wrap) return null;
        const im = wrap.tagName === "IMG" ? wrap : wrap.querySelector("img");
        // The widget's document position identifies the image even when its
        // height makes coordinate hit-testing land on a neighbouring text line.
        const imagePos = v.posAtDOM(wrap, 0);
        const mark = getImageAt(imagePos);
        if (!mark) return null;
        return { src: mark.image.src || im?.getAttribute('src') || '', pos: mark.from };
      } catch { return null; }
    })();
    event.preventDefault();
    if (imgHit) { imageMenu(event, imgHit); return; }
    bodyMenu(event, pos);
  }
  document.addEventListener('contextmenu', onDocContextMenu, true);
  /* 【菜单随滚动关闭·2026-10-10 用户报"右键选单固定不动很诡异"】弹层是 position:fixed（坐标用视口系），
     页面一滚它就"钉"在原处 ⇒ 与内容脱节。Typora 的做法是**滚动即收起**，这里照做：
     任何滚动（编辑器、面板、弹层内部都算）都收起菜单；对话框（.mp-dlg）不受影响。 */
  const closePopOnScroll = (e) => {
    if (!pop) return;                                    // 【性能】没有菜单时零成本
    /* 【修正·2026-10-10】菜单**自己内部**滚动不算"页面滚动"：更多菜单是可滚动的，
       在里面滚一下就自我关闭，看起来又像"点了没反应"（实测：探针滚到底后菜单已消失）。 */
    try { if (e && e.target && pop.contains(e.target)) return; } catch { /* target 不可用 */ }
    closePop();
  };
  document.addEventListener('scroll', closePopOnScroll, true);
  /* 【菜单生命周期·2026-10-10 用户报】两条离谱现象：① 右键菜单开着时**点文档区域不消失**；
     ② **切换打开的文件后菜单还留着**（新文档上挂着一个属于旧文档的表菜单）。
     根因：菜单只挂了"滚动关闭"，没有"点外面关闭"，也没有跟文档切换联动。
     这里补齐四条出口（capture 阶段，保证在编辑器自己的 mousedown 之前跑）：
       · 在菜单外任意位置按下/点击 ⇒ 关；
       · 文档切换（壳层 doc 事件）⇒ 关；
       · 窗口失焦 / 页面隐藏 ⇒ 关。 */
  const closePopOutside = (e) => {
    if (!pop) return;                                    // 【性能】没有菜单时零成本早返回（每次按下都会走这里）
    let t = null;
    try { t = e.target; } catch { t = null; }
    try { if (t && pop.contains(t)) return; } catch { /* target 不是节点 */ }
    /* 【回归修复·2026-10-10 实测踩到】工具栏与表格条的按钮是在 **mousedown** 阶段开菜单的，
       同一次操作随后还会派发 pointer/click ⇒ 若在这里无差别关闭，菜单刚开就被关掉
       （症状：点「更多」"面板没弹出来"，而其它按钮看起来正常）。来自这两个容器的按下一律放行。 */
    try { if (t && t.closest && (t.closest('.mp-toolbar') || t.closest('.mp-table-bar'))) return; } catch { /* closest 不可用 */ }
    closePop();
  };
  document.addEventListener('mousedown', closePopOutside, true);
  document.addEventListener('pointerdown', closePopOutside, true);
  /* 不再挂 click：菜单在 mousedown 阶段已开好，click 到达时会把刚开的菜单关掉（上面那条回归就是这个）。 */
  try { if (window.mpHost && typeof window.mpHost.onDoc === 'function') window.mpHost.onDoc(() => { closePop(); if (dlgEl?.dataset.imageDialog === '1') closeDlg(); }); } catch { /* 宿主不支持 */ }
  window.addEventListener('blur', () => closePop());
  document.addEventListener('visibilitychange', () => { if (document.visibilityState !== 'visible') closePop(); });
  /* 【Esc 关弹层·2026-10-10 普查实测】原来 Esc 关不掉「更多」等弹层（只有点外面/滚动才关）。
     菜单开着时 Esc 优先关菜单，并且不再往下传（否则会顺手退出阅读模式）。 */
  /* 【#64】IME 组字期间按 Esc 只应取消候选/组字，**不能顺手关掉查找面板/弹层**（实测：查找框里
     组字中按 Esc ⇒ 面板被 document capture 的 Esc 处理器直接关掉，查询内容丢失）。用一个全局
     组字标志挡住这条捕获链；compositionend 之后再按 Esc 才关面板。 */
  let docImeComposing = false;
  document.addEventListener('compositionstart', () => { docImeComposing = true; }, true);
  document.addEventListener('compositionend', () => { docImeComposing = false; }, true);
  const closePopOnEsc = (e) => {
    if (e.isComposing || e.keyCode === 229 || docImeComposing) {
      /* 组字中的 Esc 归输入法：只打断后续（CM6 查找面板自己的 Escape 键位也会关面板），
         不 preventDefault（预置默认＝取消组字）。 */
      try { e.stopImmediatePropagation(); } catch { /* 合成事件 */ }
      return;
    }
    if (e.key !== 'Escape' && e.keyCode !== 27) return;
    const font = e.target;
    if (font?.matches?.('[data-font-role]') && font.value !== fontPreferences[font.dataset.fontRole]) {
      font.value = fontPreferences[font.dataset.fontRole] || ''; e.preventDefault(); e.stopImmediatePropagation(); return;
    }
    const layers = [...document.querySelectorAll('.mp-pop, .mp-dlg, .cm-panel')].filter(el => el.getClientRects().length && (el === pop || el.querySelector('.mp-pop-close, .close, button[name="close"]')));
    const el = layers.sort((a,b) => (Number(getComputedStyle(a).zIndex)||0) - (Number(getComputedStyle(b).zIndex)||0)).at(-1);
    if (!el) return;
    if (!e.repeat) {
      const lifecycle = panelLifecycles.get(el);
      if (lifecycle?.recording) lifecycle.recording();
      else if (el.classList.contains('cm-panel')) el.querySelector('button[name="close"]')?.click();
      else closePanel(el, true);
    }
    try { e.preventDefault(); e.stopImmediatePropagation(); } catch { /* 忽略 */ }
  };
  document.addEventListener('keydown', closePopOnEsc, true);
  window.addEventListener('wheel', closePopOnScroll, { passive: true, capture: true });

  /** 找出 pos 所在的图片语法范围：**裸 <img …> 或 markdown ![](…)** 都可。 */
  function imageRangeAt(pos) {
    const mark = getImageAt(pos);
    return mark ? { from: mark.from, to: mark.to, attrs: mark.image } : null;
  }
  /** 生成 <img> 标签（与 2.x 的 imageHtml 同构：属性顺序 src/alt/title/align/width）。 */
  function imageTagOf(a) {
    const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    let tag = "<img src=\"" + esc(a.src) + "\"";
    if (a.alt) tag += " alt=\"" + esc(a.alt) + "\"";
    if (a.title) tag += " title=\"" + esc(a.title) + "\"";
    if (a.align && a.align !== "left") tag += " data-typora-align=\"" + a.align + "\"";
    if (a.width) tag += " width=\"" + a.width + "\"";
    if (a.height) tag += " height=\"" + a.height + "\"";
    return tag + ">";
  }
  /** 统一改写入口：拿到范围与属性 ⇒ 一次 dispatch。 */
  function rewriteImageAt(pos, mutate) {
    const r = imageRangeAt(pos);
    if (!r) { toast("没找到图片语法（请右键图片本身）"); return false; }
    const v = getView();
    const attrs = { ...r.attrs };
    if (!attrs.src) { toast("这段图片语法读不出地址"); return false; }
    mutate(attrs);
    const next = imageTagOf(attrs);
    v.dispatch({ changes: { from: r.from, to: r.to, insert: next }, userEvent: "input.format", scrollIntoView: true });
    return true;
  }
  /** 对齐：left / center / right（left 即删除属性）。 */
  function setImageAlignAt(pos, align) {
    return rewriteImageAt(pos, (a) => { a.align = align === "left" ? "" : align; });
  }
  /** Stable presets: 100% is the original image fitted to the current text area. */
  function setImageScaleAt(pos, percent) {
    const p = Number(percent);
    if (!Number.isFinite(p) || p < 5 || p > 400) { toast("请输入 5～400 的缩放百分比"); return false; }
    const r = imageRangeAt(pos);
    if (!r) { toast("没找到图片语法（请右键图片本身）"); return false; }
    const v = getView();
    let base = 0;
    try {
      const wrap = [...v.contentDOM.querySelectorAll('.mp-img')].find(w => imageRangeAt(v.posAtDOM(w, 0))?.from === r.from);
      const img = wrap?.querySelector('img'), line = wrap?.closest('.cm-line');
      if (img?.complete && img.naturalWidth > 0 && line) {
        const style = getComputedStyle(line);
        const available = line.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
        base = Math.min(img.naturalWidth, available);
      }
    } catch { base = 0; }
    if (!base) { toast("图片尚未加载完成，稍后再试"); return false; }
    const width = Math.max(1, Math.round(base * p / 100));
    return rewriteImageAt(pos, (a) => { a.width = String(width); a.height = ''; });
  }
  function imageDialog(title, bodyHtml) {
    dialog(title, bodyHtml);
    if (dlgEl) dlgEl.dataset.imageDialog = '1';
    const v = getView(), current = v ? captureImageDocument(v) : () => false;
    return () => {
      if (getView() === v && current()) return true;
      closeDlg(); toast('文档已变化，请重新打开图片菜单'); return false;
    };
  }
  /** 图片右键菜单（Typora 风格）：复制图片 / 另存为图片 / 抽出到 assets / 删除图片。
      为什么要有这一支：全仓此前**没有任何图片右键菜单**，右键图片什么都不发生（用户报"没反应"）。 */
  function imageMenu(event, imgInfo) {
    const h = host(); if (!h) return;
    const commands = window.mpEngine?.commands, menuTicket = commands?.capture();
    closePop();
    pop = document.createElement("div");
    pop.className = "mp-pop mp-pop-keep mp-pop-menu";
    const hr = h.getBoundingClientRect();
    pop.style.left = Math.max(6, event.clientX - hr.left) + "px";
    pop.style.top = Math.max(6, event.clientY - hr.top) + "px";
    const add = (label, fn, sourceEdit = false) => {
      const it = document.createElement("div"); it.className = "mp-pop-item";
      const sp = document.createElement("span"); sp.textContent = label; it.appendChild(sp);
      it.onclick = () => {
        if (sourceEdit && commands && !commands.valid(menuTicket, { intent: false })) {
          closePop(); toast('文档已变化，请重新打开图片菜单'); return;
        }
        closePop();
        try {
          const outcome = sourceEdit && commands ? commands.run(fn) : fn();
          if (sourceEdit && outcome === false) toast('输入尚未结束，请稍后重试');
          return outcome;
        } catch (e) { console.error("[mp] 图片菜单失败：", e); }
      };
      pop.appendChild(it);
    };
    const title = (t) => { const d = document.createElement("div"); d.className = "mp-pop-title"; d.textContent = t; pop.appendChild(d); };
    const sep = () => { const d = document.createElement("div"); d.className = "mp-pop-sep"; pop.appendChild(d); };
    const src = imgInfo && imgInfo.src ? imgInfo.src : "";
    const name = (() => { const mm = /^data:image\/([a-z0-9+.-]+)/i.exec(src); return "image." + (mm ? mm[1].replace("jpeg", "jpg") : "png"); })();
    title("图片");
    add("复制图片", () => {
      const hp = window.mpHost;
      const imgToken = hp && typeof hp.beginClipboardIntent === 'function' ? hp.beginClipboardIntent('copy') : null;
      if (!hp || typeof hp.writeImage !== "function") { toast("当前宿主不支持复制图片"); return; }
      Promise.resolve(hp.writeImage(src, imgToken)).then((r) => toast(r && r.ok ? ('已复制图片（' + r.width + '×' + r.height + '）') : "复制图片失败：" + ((r && r.error) || "未知"))).catch(() => { });
    });
    add("另存为图片…", () => {
      const hp = window.mpHost;
      if (!hp || typeof hp.saveImageAs !== "function") { toast("当前宿主不支持另存为"); return; }
      Promise.resolve(hp.saveImageAs({ src, fileName: name })).then((r) => {
        if (r && r.ok) toastExported("已保存图片", r.path);
        else if (r && !r.canceled) toast("保存失败：" + (r.error || "未知"));
      }).catch(() => { });
    });
    add("抽出到 assets", () => { try { extractImagesToAssets(); } catch (e) { console.error("[mp] 抽出图片失败：", e); } });   // 直调本地实现（普查实测：window.mpExtras.extractImagesToAssets 未导出 ⇒ 死链）
    sep();
    /* 【图片对齐/大小·2026-10-10 对标 2.x】单击即生效，写回 data-typora-align / width（与 2.x 同构）。 */
    title("对齐");
    add("左对齐", () => { setImageAlignAt(imgInfo.pos, "left"); }, true);
    add("居中", () => { setImageAlignAt(imgInfo.pos, "center"); }, true);
    add("右对齐", () => { setImageAlignAt(imgInfo.pos, "right"); }, true);
    title("大小 · 100% 适配正文");
    add("25%", () => { setImageScaleAt(imgInfo.pos, 25); }, true);
    add("50%", () => { setImageScaleAt(imgInfo.pos, 50); }, true);
    add("75%", () => { setImageScaleAt(imgInfo.pos, 75); }, true);
    add("100%", () => { setImageScaleAt(imgInfo.pos, 100); }, true);
    /* 【自定义大小·2026-10-10】命令层本来就支持任意 5～400%，这里补一个输入入口（与 2.x 的缩放对话框同义）。 */
    add("自定义…", () => {
      closePop();
      const current = imageDialog("图片大小", '<p class="k">输入 5～400 的百分比。100% 为原尺寸，超宽图片适配正文；放大后仍受正文宽度限制。</p>'
        + '<p><input id="mp-scale-in" type="number" min="5" max="400" step="5" value="100" style="width:96px"> %</p>'
        + '<p><button class="mp-key" id="mp-scale-go">应用</button></p>');
      const apply = () => {
        if (!current()) return;
        const inp = document.getElementById("mp-scale-in");
        const val = Number(inp && inp.value);
        if (setImageScaleAt(imgInfo.pos, val)) closeDlg();
      };
      const go = document.getElementById("mp-scale-go"); if (go) go.onclick = apply;
      const inp0 = document.getElementById("mp-scale-in");
      if (inp0) { inp0.onkeydown = (e) => { if (e.isComposing || e.keyCode === 229) return; if (e.key === "Enter") apply(); }; inp0.focus(); inp0.select && inp0.select(); }
    });
    add('编辑图片地址…', () => {
      const current = imageRangeAt(imgInfo.pos);
      if (!current) return;
      const owner = imageDialog('图片地址', '<p><input id="mp-image-url" type="text" style="width:100%;box-sizing:border-box"></p><p><button class="mp-key" id="mp-image-url-go">应用</button></p>');
      const input = document.getElementById('mp-image-url');
      const inline = /^data:/i.test(current.attrs.src);
      input.value = inline ? '' : current.attrs.src;
      input.placeholder = inline ? '输入新的图片地址以替换内联图片' : '图片地址';
      const apply = () => { if (!owner()) return; const src = input.value.trim(); if (src && rewriteImageAt(imgInfo.pos, a => { a.src = src; })) closeDlg(); };
      document.getElementById('mp-image-url-go').onclick = apply;
      input.onkeydown = e => { if (e.isComposing || e.keyCode === 229) return; if (e.key === 'Enter') apply(); };
      input.focus(); input.select();
    });
    sep();
    add("删除图片", () => {
      try {
        const v = getView(); if (!v) return;
        const at = imgInfo && imgInfo.pos != null ? imgInfo.pos : v.state.selection.main.head;
        const range = imageRangeAt(at);
        if (!range) { toast("找不到这段图片语法"); return; }
        const before = v.state.doc;
        v.dispatch({ changes: { from: range.from, to: range.to, insert: "" }, userEvent: "delete.image" });
        if (v.state.doc !== before) toast("已删除图片");
      } catch (e) { console.error("[mp] 删除图片失败：", e); }
    }, true);
    h.appendChild(pop);
  }
  /** 正文右键菜单（照 Typora 分组：编辑 / 段落 / 格式 / 插入）。 */
  function bodyMenu(event, pos) {
    const h = host(); if (!h) return;
    closePop();
    pop = document.createElement("div");
    pop.className = "mp-pop mp-pop-keep mp-pop-menu";   // 右键菜单：不带关闭键（见 tableMenu 处的说明）
    const hr = h.getBoundingClientRect();
    pop.style.left = Math.max(6, event.clientX - hr.left) + "px";
    pop.style.top = Math.max(6, event.clientY - hr.top) + "px";
    /* 【选区保真·2026-10-10】右键的 mousedown 会把光标落到点击处、**把选区收掉** ⇒
       "选中一段 → 右键 → 加粗"会作用在空选区上（实测：文档一个字节都没变）。
       Typora 的语义是"菜单命令作用于右键那一刻的选区"，所以先把那一刻的选区存下来，命令前恢复。 */
    let savedSel = null;
    try { const v0 = getView(); if (v0) savedSel = v0.state.selection; } catch { savedSel = null; }
    const commands = window.mpEngine?.commands, menuTicket = commands?.capture();
    if (menuTicket) savedSel = menuTicket.selection;
    const tb = (id) => () => {
      const v = getView();
      /* 先把选区恢复到右键那一刻（菜单点击会把光标落到别处）。 */
      try { if (v && savedSel) v.dispatch({ selection: savedSel, userEvent: 'select' }); } catch { return; }
      /* 优先用工具栏那张动作表：格式命令（加粗/斜体/…）都在这里；
         面板类命令（更多/导出/阅读…）不在表里，自然退回 toolbarClick。 */
      const act = TOOLBAR_ACTIONS && TOOLBAR_ACTIONS[id];
      if (typeof act === "function") {
        try { act(v); return; } catch (e) { console.error("[mp] 右键动作失败：", id, e); return; }
      }
      try { toolbarClick(id); } catch (e) { console.error("[mp] 右键命令失败：", id, e); }
    };
    const add = (label, fn, accel) => {
      const it = document.createElement("div");
      it.className = "mp-pop-item";
      const t = document.createElement("span"); t.textContent = label;
      it.appendChild(t);
      if (accel) { const k = document.createElement("span"); k.className = "k"; k.textContent = accel; it.appendChild(k); }
      it.onclick = () => {
        const v = getView();
        if (commands && (!commands.valid(menuTicket,{intent:false}) || !v.state.selection.eq(menuTicket.selection))) { closePop(); return; }
        closePop();
        return commands ? commands.run(fn) : fn();
      };
      pop.appendChild(it);
      return it;
    };
    const sep = () => { const d = document.createElement("div"); d.className = "mp-pop-sep"; pop.appendChild(d); };
    const title = (t) => { const d = document.createElement("div"); d.className = "mp-pop-title"; d.textContent = t; pop.appendChild(d); };
    /* 编辑 */
    /* 【普查实测·2026-10-10】原来对 DOM 选区跑 execCommand：CM6 里 DOM 选区是折叠的 ⇒ 剪贴板一字未写。
       改成读 CM 选区 → 走壳层剪贴板（与表格复制同一条 writeClip）。 */
    const selSource = selection => { try { const v = getView(); return selection.ranges.filter(r=>!r.empty).map(r=>v.state.sliceDoc(r.from,r.to)).join(v.state.lineBreak); } catch { return ""; } };
    const cutMenuView = getView(), cutPanel = pop;
    const cutItem = add("剪切", async () => {
      const cutToken = window.mpHost && typeof window.mpHost.beginClipboardIntent === 'function' ? window.mpHost.beginClipboardIntent('cut') : null;
      const ticket = commands?.capture(), v = getView(), selection = ticket?.selection || v?.state.selection;
      const text = selection && selSource(selection);
      if (!text) { toast("没有选中内容"); return; }
      if (!(await writeClip(sourceTextPayload(text, deps.imageClipboardTicket(v, selection.ranges.filter(r => !r.empty), cutToken)), cutToken))) { toast("剪切失败：剪贴板不可用"); return; }
      if (!ticket || !commands.valid(ticket) || !v.state.selection.eq(selection)) { toast("选区已改变，已复制原选区，本次未剪切"); return; }
      v.dispatch({...v.state.replaceSelection(""),userEvent:'delete.cut'});
      commands.resume(ticket);
    }, "Ctrl+X");
    // Keep the current source owner while this asynchronous menu command starts.
    // A later failed reply must never reclaim focus from a newer input owner.
    cutItem.onmousedown = event => {
      const v = getView();
      if (!event.isTrusted || !event.cancelable || event.button !== 0 || event.buttons !== 1 ||
          event.ctrlKey || event.shiftKey || event.altKey || event.metaKey ||
          pop !== cutPanel || !cutPanel.isConnected || cutItem.parentNode !== cutPanel || !cutItem.contains(event.target) ||
          v !== cutMenuView || !v?.dom.isConnected || !document.hasFocus() || !v.hasFocus ||
          !v.contentDOM.contains(document.activeElement) || v.composing || menuTicket?.owner.kind !== 'cm' ||
          !commands?.valid(menuTicket, { intent: false }) || !v.state.selection.eq(menuTicket.selection)) return;
      event.preventDefault();
    };
    add("复制", async () => {
      const copyToken = window.mpHost && typeof window.mpHost.beginClipboardIntent === 'function' ? window.mpHost.beginClipboardIntent('copy') : null;
      const ticket = commands?.capture(), selection = ticket?.selection || getView()?.state.selection;
      const text = selection && selSource(selection);
      if (!text) { toast("没有选中内容"); return; }
      const ok = await writeClip(sourceTextPayload(text, deps.imageClipboardTicket(getView(), selection.ranges.filter(r => !r.empty), copyToken)), copyToken); toast(ok ? "已复制" : "复制失败：剪贴板不可用");
      if (ticket && ok) commands.resume(ticket);
    }, "Ctrl+C");
    const pasteFromMenu = (plain = false) => {
      const v = getView();
      if (!v) return;
      try { v.focus(); } catch { return; }
      if (!document.hasFocus() || !v.hasFocus) return;
      clearPlainMenuPaste();
      plainPasteOnce = false;
      const request = plain ? armPlainMenuPaste(v) : null;
      const failed = () => { if (request) clearPlainMenuPaste(request); };
      const hp = window.mpHost;
      if (hp && typeof hp.paste === "function") {
        try { Promise.resolve(hp.paste()).then((r) => {
          if (r && r.ok === false) { failed(); toast("粘贴失败：" + (r.error || "未知")); }
        }).catch(failed); } catch { failed(); }
      } else {
        try { if (!document.execCommand("paste")) failed(); } catch { failed(); }
      }
    };
    add("粘贴", () => pasteFromMenu(), "Ctrl+V");
    add("纯文本粘贴", () => pasteFromMenu(true), "Ctrl+Shift+V");
    add("全选", () => { try { const v = getView(); if (v) { v.focus(); v.dispatch({ selection: { anchor: 0, head: v.state.doc.length }, userEvent: 'select' }); } } catch { } }, "Ctrl+A");
    sep();
    /* 段落（与工具栏同一批命令） */
    title("段落");
    add("标题（循环 H1→H6→正文）", tb("headings"));
    add("引用", tb("quote"));
    add("无序列表", tb("list"));
    add("有序列表", tb("ordered-list"));
    add("任务列表", tb("check"));
    sep();
    /* 格式 */
    title("格式");
    add("加粗", tb("bold"), "Ctrl+B");
    add("斜体", tb("italic"), "Ctrl+I");
    add("删除线", tb("strike"));
    add("行内代码", tb("inline-code"));
    add("链接", tb("link"), "Ctrl+K");
    sep();
    /* 插入 */
    title("插入");
    add("表格", tb("table"));
    add("代码块", tb("code"));
    add("分割线", tb("line"));
    add("图片", tb("upload"));
    sep();
    /* 【AI 润色选区】右键前的真实非空选区才展示：右键的 mousedown 会把光标落到点击处、
       把选区收掉，所以先在命令里恢复 savedSel 再 open()；内核按 live selection 取目标。
       无可用选区时整块「AI」都不渲染。 */
    {
      const r = savedSel && (savedSel.main || savedSel.range || savedSel.ranges?.[0]);
      const from = r ? (r.from ?? r.anchor) : NaN;
      const to = r ? (r.to ?? r.head) : NaN;
      if (Number.isFinite(from) && Number.isFinite(to) && from !== to) {
        title("AI");
        add("AI 润色选区…", () => {
          const v = getView();
          if (!v) return;
          try { v.dispatch({ selection: savedSel, userEvent: 'select' }); } catch { return; }
          try { v.focus(); } catch { /* 焦点尽力而为 */ }
          try { openAiRewrite(); } catch (error) { toast('AI 润色失败：' + String((error && error.message) || error)); }
        });
      }
    }
    h.appendChild(pop);
    /* 落点在视口外就翻边（与其它弹层同一口径） */
    const pr = pop.getBoundingClientRect();
    if (pr.bottom > hr.bottom - 4) pop.style.top = Math.max(4, (event.clientY - hr.top - (pr.bottom - hr.bottom) - 4)) + "px";
    if (pr.right > hr.right - 4) pop.style.left = Math.max(4, (event.clientX - hr.left - (pr.right - hr.right) - 4)) + "px";
    void pos;
  }
  function tableMenu(anchorEvent, tableFrom) {
    closePop();
    const v = getView(), commands = window.mpEngine?.commands;
    const before = v?.state.doc, ticket = commands?.capture();
    if (!v || !ticket) return;
    // Internal callers commit before resolving a geometric target. Reject an
    // uncommitted external numeric target instead of guessing its new offset.
    if (tableFrom != null && before !== v.state.doc) { toast('表格内容已变化，请重新打开菜单'); return; }
    const target = tableFrom != null ? tableFrom : v.state.selection.main.head;
    const h = host(); if (!h) return;
    const panel = document.createElement('div');
    pop = panel;
    armPanel(panel);
    /* 【右键菜单不带关闭键·2026-10-10 用户报】菜单里的 ✕ 点了没反应（菜单的关闭语义是
       "选一项 / 点外面 / Esc / 滚动"，另塞一个 ✕ 只会误导）。标记类让关闭键守卫跳过它。 */
    pop.className = 'mp-pop mp-pop-menu';
    const hr = h.getBoundingClientRect();
    pop.style.left = Math.max(6, anchorEvent.clientX - hr.left) + 'px';
    pop.style.top = Math.max(6, anchorEvent.clientY - hr.top) + 'px';
    const add = (label, fn, k) => {
      const d = document.createElement('div'); d.className = 'mp-pop-item';
      d.innerHTML = `<span>${label}</span>${k ? `<span class="k">${k}</span>` : ''}`;
      d.onclick = () => {
        if (pop !== panel || !panel.isConnected) return;
        return commands.run(() => {
          // run() flushes the owner first; validate after that flush as well.
          const current = getView() === v && commands.valid(ticket, { intent: false });
          closePanel(panel);
          if (!current) { toast('表格内容已变化，请重新打开菜单'); return false; }
          return fn(target);
        });
      };
      panel.appendChild(d);
    };
    add('上方插入行', pos => tableOp('row-above', pos), 'Ctrl+Shift+Enter');
    add('下方插入行', pos => tableOp('row-below', pos), 'Ctrl+Enter');
    add('左侧插入列', pos => tableOp('col-left', pos), 'Ctrl+Alt+←');
    add('右侧插入列', pos => tableOp('col-right', pos), 'Ctrl+Alt+→');
    const sep = document.createElement('div'); sep.className = 'mp-pop-sep'; pop.appendChild(sep);
    /* 【β1·Q19】移动与插入**并列写明**（两组键形近：Alt+方向＝移动、Ctrl+Alt+左右＝插入） */
    add('上移该行', pos => tableOp('row-move-up', pos), 'Alt+↑');
    add('下移该行', pos => tableOp('row-move-down', pos), 'Alt+↓');
    add('左移该列', pos => tableOp('col-move-left', pos), 'Alt+←');
    add('右移该列', pos => tableOp('col-move-right', pos), 'Alt+→');
    const sepM = document.createElement('div'); sepM.className = 'mp-pop-sep'; pop.appendChild(sepM);
    add('删除本行', pos => tableOp('row-delete', pos), 'Ctrl+Shift+Backspace');
    add('删除本列', pos => tableOp('col-delete', pos), 'Ctrl+Alt+Delete');
    const sep2 = document.createElement('div'); sep2.className = 'mp-pop-sep'; pop.appendChild(sep2);
    add('复制表格（可粘 Excel）', pos => copyTable(pos));
    /* 【B-1·③ 折中】markdown 源码出口从 Ctrl+C 让给了 TSV/HTML（整表选区），但"要源码"的场合仍在
       —— 显式命令挂在**同一个**表格菜单里（不新造交互），紧跟「复制表格」；不含表的选区行为不变。 */
    add('复制为 Markdown 源码', pos => copyTableSource(pos));
    add('删除表格', pos => tableOp('table-delete', pos));
    h.appendChild(pop);
    // Shared panel close handlers cover Escape, outside presses, blur, scroll
    // and document changes. No per-menu delayed listener survives its panel.
  }
  /* 【表格公开化·共用手法】按**源文语义**的 commentRanges 删除注释，不重解析公开文本：
     表格的 TSV/HTML 是公开载荷（右键菜单「复制表格」与 main.js 的 N1/B-1 两个 copy 处理器
     都调 tableClipPayload）。注释是变长删除 ⇒ 绝不能"先拼格再 split"去猜位置。
       ① copyTable 有全文与行原坐标：对整篇取 commentRanges（GFM 全文语法），把与每行相交的
          区间裁到行内再删；跨格 `<!--` 在全文里本来就不是 Comment ⇒ 原样保留；
       ② 外部入口只拿到格文本：**逐格**按 inline 文法取 commentRanges（格是单行 inline 上下文，
          与源文 GFM TableCell 同口径）；跨格标记同样按字面保留。每格删除只在格内变长，
          行数/列数/对齐格/相邻有效格位置全部不变，不存在"整表拼接后丢位置"。 */
  const CUT_HTML_PUNCT = new Set(['<', '>', '/', '=', '"', "'"]);
  const isCutSpace = (ch) => ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
  /** 在 text 上删除 ranges（局部坐标，变长；两侧都是可见非标点字符时补一个空格，防粘词）。 */
  function cutCommentRanges(text, ranges) {
    if (!ranges || !ranges.length) return text;
    const list = ranges.slice().sort((a, b) => a.from - b.from || a.to - b.to);
    let out = '', pos = 0;
    for (const range of list) {
      const from = Math.max(pos, Math.min(text.length, range.from | 0));
      const to = Math.max(from, Math.min(text.length, range.to | 0));
      if (to <= pos) continue;
      out += text.slice(pos, from);
      const prev = out ? out[out.length - 1] : '';
      const next = text[to] || '';
      if (prev && next && !isCutSpace(prev) && !isCutSpace(next) &&
        !CUT_HTML_PUNCT.has(prev) && !CUT_HTML_PUNCT.has(next)) out += ' ';
      pos = to;
    }
    return out + text.slice(pos);
  }
  const alignsOfSepRow = (sepRowText) => splitRow(sepRowText).map((cell) => {
    const c = String(cell || '').trim();
    const hasL = c.startsWith(':'), hasR = c.length > 1 && c.endsWith(':');
    return hasL && hasR ? 'center' : hasR ? 'right' : hasL ? 'left' : null;
  });
  /** 外部入口（只有格文本）：逐格 inline 文法去注释。
   *  表格的格是**单行 inline 上下文**（GFM TableCell 不跨行）：跨格的 `<!--` 在源文里就是字面，
   *  编辑端 commentRanges(全文) 也不会把它当注释（实测：跨行表格里的 `<!-- … -->` 在 GFM 下
   *  不产生 Comment 节点）。因此这里禁止"把整表拼成多行片段再重判注释"——那会把用户看得见的
   *  字面当真注释删掉（误删）。逐格解析时前缀一个中性字符，让格首的 `<!--` 仍按行内处理。 */
  function publicCellRows(rowCells) {
    const rows = (rowCells || []).map((r) => (r || []).map((c) => String(c == null ? '' : c)));
    return rows.map((row) => row.map((cell) => {
      if (!cell.includes('<!--')) return cell;
      const comments = commentRanges('x' + cell);
      if (!comments.length) return cell;
      const local = [];
      for (const c of comments) {
        const from = c.from - 1, to = c.to - 1;
        if (from >= 0 && to <= cell.length && to > from) local.push({ from, to });
      }
      return cutCommentRanges(cell, local);
    }));
  }
  /** copyTable 专用：有全文与行原坐标 ⇒ 按全文 commentRanges 的源偏移裁每行（最精确的一条路）。 */
  function publicTableArgsFromSource(docText, rows) {
    const comments = commentRanges(docText);
    const rowCells = [];
    let aligns = [];
    for (const row of rows) {
      const text = docText.slice(row.from, row.to);
      const local = [];
      for (const c of comments) {
        if (c.to <= row.from || c.from >= row.to) continue;
        local.push({ from: Math.max(c.from, row.from) - row.from, to: Math.min(c.to, row.to) - row.from });
      }
      const clean = cutCommentRanges(text, local);
      if (isSep(clean)) { aligns = alignsOfSepRow(clean); continue; }
      rowCells.push(splitRow(clean));
    }
    return { rowCells, aligns };
  }
  /* 【N1/B-1 同源·唯一实现】"表格的格行" ⇒ 剪贴板载荷（TSV + `<table>` HTML）。
     三个出口**必须**都调这里（PLAN-3.1.0 §4 的 ③ 口径），否则又会分裂成
     "菜单粘出来是表、Ctrl+C 粘出来是源码"：
       · 右键菜单「复制表格（可粘 Excel）」  → copyTable()
       · 格里 Ctrl+C（覆盖层无 DOM 选区）   → main.js 覆盖层的 copy 处理器（N1）
       · 文档里选中整表 Ctrl+C              → main.js 的 docSourceClipboard（B-1）
     入参 rowCells ＝ 按行按列的**格源码**（`\|` 的还原只在这里做一次）；aligns ＝ 每列对齐词。
     opts.publicized:true 表示调用方已按源文/全文 commentRanges 去过注释（copyTable），这里不再分析。 */
  function tableClipPayload(rowCells, aligns, opts = {}) {
    // 【A4b】与导出同口径：剪贴板里的 `a\|b` 还原成 `a|b`（Excel/Word 里看到的应是字面竖线）
    let rows = opts.publicized === true
      ? (rowCells || []).map((r) => (r || []).map((c) => String(c == null ? '' : c)))
      : publicCellRows(rowCells);
    rows = rows.map((r) => r.map((c) => c.replace(/\\\|/g, '|')));
    /* 【软换行口径统一·2026-10-08】TSV（纯文本出口）里 `<br>` 还原成**真换行**：
       Excel/Word 的格内换行就是这个语义；留着字面 `<br>` 会让人以为粘贴坏了。 */
    const tsv = rows.map((r) => r.map((c) => c.replace(/<br\s*\/?>/gi, '\n')).join('\t')).join('\n');
    /* 【β2·L5】格内容必须转义（旧写法把 `<`/`&` 原样塞进 HTML 串）；顺带按列写对齐。
       【软换行口径统一·2026-10-08】换成 `inlineMd`（＝导出件**同一个**行内渲染器）：
       路径不同源是这条 bug 的根源——导出走 inlineMd、复制走这里的裸 esc，
       于是同一个 `<br>` 在导出件里是断行、在复制里是字面 `&lt;br&gt;`。
       现在两处同一个函数、同一套 `<br>` 白名单（按段处理，且不会漏进 KaTeX）。 */
    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const cellHtml = (c) => { try { return inlineMd(String(c), null, false); } catch { return esc(c); } };
    const al = Array.isArray(aligns) ? aligns : [];
    /* 【charset·2026-10-09】带上 <meta charset="utf-8">：Excel / pandas 这类消费端在没有声明时
       会按本地代码页猜编码，中文列名会变乱码（实测：同一份 HTML，pandas 猜成 latin-1 ⇒ "姓名"变"å§å"）。
       TSV 那一路不带声明，Excel 也照本地代码页解 —— 但 TSV 是纯文本路径，用户可在导入向导里选编码；
       HTML 这一路能自带声明，就带上。 */
    const html = '<meta charset="utf-8"><table>' + rows.map((r, i) => '<tr>' + r.map((c, k) => {
      const tag = i === 0 ? 'th' : 'td';
      const a = al[k];
      const sty = a === 'center' ? ' style="text-align:center"' : a === 'right' ? ' style="text-align:right"' : '';
      return `<${tag}${sty}>${cellHtml(c)}</${tag}>`;
    }).join('') + '</tr>').join('') + '</table>';
    return { tsv, html, rows: rows.length, cols: rows.length ? rows[0].length : 0 };
  }
  async function copyTable(target = null) {
    const tableToken = window.mpHost && typeof window.mpHost.beginClipboardIntent === 'function' ? window.mpHost.beginClipboardIntent('copy') : null;
    const v = getView();
    const pos = target != null ? target : v.state.selection.main.head;
    const cur = tableAt(pos);
    if (!cur) { toast('光标不在表格内'); return; }
    const args = publicTableArgsFromSource(v.state.doc.toString(), cur.rows);
    const { tsv, html } = tableClipPayload(args.rowCells, args.aligns, { publicized: true });
    if (await writeClip({ text: tsv, html }, tableToken)) toast('已复制表格（Excel/Word 可直接粘成表格）');
    else toast('复制表格失败：剪贴板不可用');
  }
  /** 【B-1 配套】显式命令：整表按**文档源码**（markdown）写剪贴板 —— ③ 折中里给"要源码"的场合留的出口。
   *  显式菜单目标或当前 CM 选区，与 copyTable/tableOp 同一套。 */
  async function copyTableSource(target = null) {
    const srcToken = window.mpHost && typeof window.mpHost.beginClipboardIntent === 'function' ? window.mpHost.beginClipboardIntent('copy') : null;
    const v = getView();
    const pos = target != null ? target : v.state.selection.main.head;
    const cur = tableAt(pos);
    if (!cur) { toast('光标不在表格内'); return false; }
    const text = cur.rows.map((r) => r.text).join('\n');
    if (await writeClip(sourceTextPayload(text, deps.imageClipboardTicket(v, [{from:cur.rows[0].from, to:cur.rows.at(-1).to}], srcToken)), srcToken)) { toast('已复制表格源码（Markdown）'); return true; }
    toast('复制失败'); return false;
  }

  /* ── 关于 / 帮助 ── */
  /* ── 界面透明度：逐项独立，**不捆绑** ────────────────────────────────────
   * 架构：**一个消费者一组 token**，设置面板由注册表驱动 ⇒ 以后要多调一个组件，只往 SURFACES
   * 里加一条，面板与持久化自动跟上；结构上不存在"一个总透明度"的捆绑。
   * 能效：写进去的只是 CSS 变量（底色/模糊全部由 var() 消费），滑杆只在拖动时写一次，
   * 没有每键开销、也没有新增任何文档扫描。 */
  const SURFACES = [
    { key: 'float', name: '公式预渲染框', hint: '光标进公式时浮出的预览框', items: [
      { id: 'alpha', k: '--mp-float-alpha', label: '不透明度', def: 65, min: 0, max: 100, fmt: (v) => v + '%' },
      { id: 'blur', k: '--mp-float-blur', label: '背景模糊', def: 7, min: 0, max: 24, fmt: (v) => v + 'px' },
    ] },
    { key: 'rewrite', name: 'AI 润色审阅框', hint: '0% 为完全透明，100% 为不透明', items: [
      { id: 'alpha', k: '--mp-rewrite-alpha', label: '背景不透明度', def: 100, min: 0, max: 100, fmt: (v) => v + '%' },
    ] },
    { key: 'outline', name: '大纲面板', hint: '浮层与侧边停靠共用同一组参数', items: [
      { id: 'alpha', k: '--mp-outline-alpha', label: '不透明度', def: 78, min: 20, max: 100, fmt: (v) => v + '%' },
      /* 【表格浮动条·2026-10-09】用户要求透明度可调；与工具岛/大纲各自独立。 */
      { id: 'tbalpha', k: '--mp-table-bar-alpha', label: '表格浮动条不透明度', def: 88, min: 20, max: 100, fmt: (v) => v + '%' },
      /* 【右键菜单透明度·2026-10-10】与其它表面各自独立；默认 100%（菜单要看清）。 */
      { id: 'ctxalpha', k: '--mp-context-menu-alpha', label: '右键菜单不透明度', def: 100, min: 20, max: 100, fmt: (v) => v + '%' },
      { id: 'blur', k: '--mp-outline-blur', label: '背景模糊', def: 10, min: 0, max: 24, fmt: (v) => v + 'px' },
    ] },
    { key: 'toolbar', name: '工具岛', hint: '顶部悬浮工具栏（含折叠后的小圆岛）', items: [
      { id: 'alpha', k: '--mp-surface-alpha', label: '不透明度', def: 76, min: 20, max: 100, fmt: (v) => (v / 100).toFixed(2) },
      { id: 'blur', k: '--mp-surface-blur', label: '背景模糊', def: 10, min: 0, max: 30, fmt: (v) => v + 'px' },
    ] },
  ];
  const surfaceStore = () => { try { return JSON.parse(localStorage.getItem('mp-surfaces') || '{}') || {}; } catch { return {}; } };
  const surfaceSaved = (key, id, def) => { const st = surfaceStore(); const v = st && st[key] ? st[key][id] : undefined; return Number.isFinite(v) ? v : def; };
  /** 把保存过的表面参数写回 :root（启动时调一次；以后加项自动覆盖）。 */
  function applySurfaces() {
    const root = document.documentElement;
    for (const s of SURFACES) for (const it of s.items) {
      /* 【读取侧钳制·2026-10-10（third-run FS-1 后半）】只防"新的越界写入"不够：已经落在
         localStorage 里的越界值（如 blur=62，它的合法区间是 0–24）会**跨重启一直在**，
         面板还会呈现"滑杆顶格、标签写 62px"的自相矛盾态（普查 FIX-B3/B4 两条红）。
         这里读取时按各 item 的 min/max 夹一次，并把夹过的值回写 ⇒ 脏值自愈（一次即可）。 */
      const raw = surfaceSaved(s.key, it.id, it.def);
      const lo = Number.isFinite(it.min) ? it.min : 0;
      const hi = Number.isFinite(it.max) ? it.max : 100;
      const n = Number(raw);
      const v = Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : it.def;
      root.style.setProperty(it.k, it.fmt(v));
      if (v !== n) {
        try {
          const st2 = surfaceStore();
          st2[s.key] = st2[s.key] || {};
          st2[s.key][it.id] = v;
          localStorage.setItem('mp-surfaces', JSON.stringify(st2));
        } catch { /* 忽略 */ }
      }
    }
  }
  /* ── 版式：页面宽度 / 内容缩放 / 工具岛尺寸 / 状态栏 ────────────────────────────────
   *  读写都走引擎同一条通道 `window.mpEngine.setPref / prefs`（单一真源＝引擎的 localStorage
   *  键 `mp-pref-*`）：这样面板滑杆、状态栏数字口、Ctrl+= 快捷键改的是**同一个值**，
   *  不会出现"面板显示 120% 而实际 100%"的第三个写者。引擎未就位时退回默认值（面板仍可用）。 */
  const LAYOUT_ITEMS = [
    { id: 'pageWidth', label: '页面宽度', min: 40, max: 100, step: 1, fmt: (v) => v + '%', hint: '正文栏占窗口宽度的百分比（居中留白；工具栏与状态栏不受影响）' },
    { id: 'zoom', label: '内容缩放', min: 50, max: 300, step: 5, fmt: (v) => v + '%', hint: '只缩放正文（字号/行高/公式/表格）；Ctrl+= / Ctrl+- / Ctrl+0 也是它' },
    { id: 'island', label: '工具岛尺寸', min: 80, max: 140, step: 5, fmt: (v) => v + '%', hint: '顶部工具栏岛的大小，与内容缩放完全独立' },
  ];
  const prefsRead = () => (window.mpEngine && window.mpEngine.prefs ? window.mpEngine.prefs() : { pageWidth: 74, zoom: 100, island: 100, statusbar: 1 });
  const prefWrite = (id, v) => { if (window.mpEngine && window.mpEngine.setPref) window.mpEngine.setPref(id, v); };
  // 中置编辑区方案已撤回（外壳未给 main 面板渲染槽位的能力）⇒ 清掉可能残留的模式键。
  try { localStorage.removeItem('mp-panel-mode'); } catch { /* 忽略 */ }
  /* 【编辑器设置·2026-11-16】持久偏好的**唯一入口**（岛上「更多 → 编辑器设置…」）。
     七个域按设置的心智模型排列：常规与保存 / 主题与字体 / 页面 / 界面与大纲 / 阅读 / 图片 / 快捷键。
     每个域只放本域控件：主题配色、阅读配色、快捷键不再各开一个弹层。
     旧调用 settingsDialog('fonts') 继续可用（别名到 theme），外部 API 与偏好键都不变。 */
  const SETTINGS_SECTION_ALIAS = { fonts: 'theme' };
  function settingsDialog(section = 'general') {
    section = SETTINGS_SECTION_ALIAS[section] || section;
    const pv = prefsRead();
    const surfaceRows = (s) => {
      const body = s.items.map((it) => {
        const cur = surfaceSaved(s.key, it.id, it.def);
        return `<tr><td style="white-space:nowrap">${it.label}</td><td style="width:100%">`
          + `<input class="mp-rng" type="range" data-s="${s.key}" data-i="${it.id}" min="${it.min}" max="${it.max}" value="${cur}" `
          + `style="width:190px;vertical-align:middle;accent-color:var(--mp-primary)" aria-label="${it.label}">`
          + `<span class="mp-num" data-n="${s.key}-${it.id}" style="margin-left:8px;color:var(--mp-muted);font:12px var(--mp-font-mono)">${it.fmt(cur)}</span>`
          + `</td></tr>`;
      }).join('');
      const avoidance = s.key === 'float' ? `<tr><td>正文避让</td><td><label style="cursor:pointer"><input id="mp-pref-float-avoidance" type="checkbox"${pv.floatAvoidance !== 0 ? ' checked' : ''} style="accent-color:var(--mp-primary)"> 就近避让正文</label></td></tr>` : '';
      return `<p class="k" style="margin:12px 0 4px" title="${s.hint}"><b style="color:var(--mp-fg)">${s.name}</b></p><table>${body}${avoidance}</table>`;
    };
    const interfaceSec = `<p class="k" style="margin:0 0 4px"><b style="color:var(--mp-fg)">大纲</b></p>`
      + `<table><tr><td style="white-space:nowrap">样式</td><td>`
      + [['float', '浮层（挂左上角）'], ['left', '靠左停靠'], ['right', '靠右停靠']].map(([v, label]) =>
        `<label style="margin-right:14px;cursor:pointer;white-space:nowrap"><input type="radio" name="mp-outline-mode" value="${v}"${outlineMode() === v ? ' checked' : ''} style="accent-color:var(--mp-primary)"> ${label}</label>`).join('')
      + `</td></tr></table>`
      + SURFACES.map(surfaceRows).join('')
      + `<p><button class="mp-key" data-act="reset">恢复版式与界面默认</button></p>`;
    const layoutSec = `<table>${LAYOUT_ITEMS.map((it) => `<tr><td style="white-space:nowrap" title="${it.hint}">${it.label}</td><td style="width:100%">`
      + `<input class="mp-rng" type="range" data-p="${it.id}" min="${it.min}" max="${it.max}" step="${it.step}" value="${pv[it.id]}" `
      + `style="width:190px;vertical-align:middle;accent-color:var(--mp-primary)" aria-label="${it.label}">`
      + `<span class="mp-num" data-pn="${it.id}" style="margin-left:8px;color:var(--mp-muted);font:12px var(--mp-font-mono)">${it.fmt(pv[it.id])}</span>`
      + `</td></tr>`).join('')}`
      + `<tr><td style="white-space:nowrap" title="右下角可直接输入缩放百分比，回车生效">底部状态栏</td><td><label style="cursor:pointer"><input type="checkbox" id="mp-pref-statusbar"${pv.statusbar ? ' checked' : ''} style="accent-color:var(--mp-primary)"> 显示</label></td></tr>`
      + `<tr><td style="white-space:nowrap">长公式</td><td><label style="cursor:pointer"><input type="checkbox" id="mp-pref-fit-math"${pv.fitMath ? ' checked' : ''} style="accent-color:var(--mp-primary)"> 始终缩放至完整显示</label>`
      + `<div style="font-size:12px;color:var(--mp-muted)">关闭时可点省略号临时查看全式。打印、导出 PDF 和 HTML 时始终完整显示。</div></td></tr>`
      + `</table>`;
    const generalSec = `<table>`
      + `<tr><td style="white-space:nowrap" title="上次的文件若已被移走，则自动往后找最近一个仍在的">启动</td><td>`
      + `<label style="cursor:pointer"><input type="checkbox" id="mp-restore-last"> 打开上次的文件</label></td></tr>`
      + `<tr><td style="white-space:nowrap" title="默认手动保存，按 Ctrl+S 写入文件；未命名文档需先另存为">保存</td><td>`
      + `<label style="cursor:pointer"><input type="checkbox" id="mp-autosave" disabled> 自动保存</label>`
      + `<label style="margin-left:14px">间隔 <input id="mp-autosave-seconds" type="number" min="1" max="3600" step="1" value="30" disabled style="width:72px" aria-label="自动保存间隔（秒）"> 秒</label></td></tr>`
      + `</table>`;
    const curTheme = PALETTES.find(p => p.id === currentPalette) || PALETTES[0];
    /* 【文章版式与明暗迁入主题·2026-11-27】原来这两组三选在「发布预览与复制」面板里，
       现在归到本页的「主题与字体」：版式（宋韵默认 / 书页 / 研报）与明暗（跟随界面 / 浅 / 深）。
       写入仍走同一个持久状态（article-edition 键 / mpArticleEdition.set 降级路径），
       所以编辑面、阅读面、导出图、复制与草稿拿到的是**同一份值**，不产生第二套真源。 */
    const editNow = currentEdition();
    /* 只两行带组标签的控件：fieldset/legend 提供可访问组名，不放当前值与解释文字。 */
    const editionSec = `<fieldset style="border:0;padding:0;margin:12px 0 0">`
      + `<legend class="k" style="padding:0"><b style="color:var(--mp-fg)">文章版式</b></legend>`
      + `<p style="margin:2px 0 10px">`
      + EDITION_KINDS.concat(['plain']).map((k) =>
        `<label style="margin-right:14px;cursor:pointer;white-space:nowrap" title="${esc(EDITION_DESCRIPTIONS[k] || '')}">`
        + `<input type="radio" name="mp-edition-kind" value="${k}"${k === editNow.kind ? ' checked' : ''} `
        + `style="accent-color:var(--mp-primary)"> ${EDITION_LABELS[k] || k}</label>`).join('')
      + `</p></fieldset>`
      /* 【明暗仅对书页/研报有意义·2026-11-27】plain（默认宋韵）根本不投影纸面，
         底色完全由主题/工具栏决定 ⇒ plain 时**隐藏**这一组（不借用存储的 variant 冒充）。
         已存的 variant 原样保留在持久状态里，下次切回书页/研报即恢复原选择。 */
      + `<fieldset data-edition-variant-fieldset style="border:0;padding:0;margin:0 0 8px${editNow.kind === 'plain' ? ';display:none' : ''}">`
      + `<legend class="k" style="padding:0"><b style="color:var(--mp-fg)">明暗</b></legend>`
      + `<p style="margin:2px 0 0">`
      + EDITION_VARIANTS.map((v) =>
        `<label style="margin-right:14px;cursor:pointer;white-space:nowrap">`
        + `<input type="radio" name="mp-edition-variant" value="${v}"${v === editNow.variant ? ' checked' : ''} `
        + `style="accent-color:var(--mp-primary)"> ${EDITION_VARIANT_LABELS[v] || v}</label>`).join('')
      + `</p></fieldset>`;
    const themeSec = `<p><label>内置配色 <select id="mp-settings-palette" title="导入的 CSS 主题会覆盖内置配色">${PALETTES.map(p => `<option value="${p.id}"${p.id === curTheme.id ? ' selected' : ''}>${p.name}</option>`).join('')}</select></label></p>`
      + `<table>`
      + `<tr><td style="white-space:nowrap">CSS 主题</td><td>`
      + `<button class="mp-key" id="mp-theme-install">导入 .css…</button>`
      + `<span class="k" style="margin-left:8px">当前：<b id="mp-theme-name">${esc(userThemeName() || '未导入')}</b><span id="mp-theme-bytes">${currentUserTheme ? `（${themeSizeLabel()}）` : ''}</span></span>`
      + `<button class="mp-key" id="mp-theme-remove" style="margin-left:10px"${userThemeCss() ? '' : ' disabled'}>移除</button>`
      + `</td></tr></table>`;
    const fontOptions = [['','默认'],['SimSun','宋体'],['Microsoft YaHei','微软雅黑'],['KaiTi','楷体'],['Arial','Arial'],['Georgia','Georgia'],['Consolas','Consolas'],['serif','系统衬线'],['sans-serif','系统无衬线'],['__custom','自定义']];
    const fontsSec = `<p class="k" style="margin:12px 0 4px"><b style="color:var(--mp-fg)">字体</b></p>`
      + `<p id="mp-font-hint" class="k"></p><table>${FONT_ROLES.map(r => `<tr><td><label for="mp-font-${r.id}">${r.label}</label></td><td><select data-font-preset="${r.id}" aria-label="${r.label}常用字体">${fontOptions.map(([v,n])=>`<option value="${v}">${n}</option>`).join('')}</select><input id="mp-font-${r.id}" data-font-role="${r.id}" placeholder="默认或自定义字体" aria-label="${r.label}字体"></td></tr>`).join('')}</table><p><button class="mp-key" id="mp-font-reset">恢复默认字体</button></p>`;
    const imageSec = `<table><tr><td style="white-space:nowrap">保存方式</td><td>`
      + [['assets', '落盘 assets/（相对路径）'], ['inline', '内联 data URI']].map(([v, label]) =>
        `<label style="margin-right:14px;cursor:pointer;white-space:nowrap" title="${v === 'assets' ? '推荐：图片单独成文件，仓库友好' : '换目录仍显示，但 GitHub/GitLab 不渲染，文档行会很长'}"><input type="radio" name="mp-image-pref" value="${v}"${imageModePref() === v ? ' checked' : ''} style="accent-color:var(--mp-primary)"> ${label}</label>`).join('')
      + `</td></tr></table>`;
    const readingPal = readingPalette();
    const readingSec = `<table>`
      + `<tr><td style="white-space:nowrap">配色</td><td>`
      + READING_PALETTES.map((p) => `<label style="margin-right:14px;cursor:pointer;white-space:nowrap" title="${p.desc}"><input type="radio" name="mp-reading-palette" value="${p.id}"${p.id === readingPal ? ' checked' : ''} style="accent-color:var(--mp-primary)"> ${p.name}</label>`).join('')
      + `</td></tr>`
      + `<tr><td style="white-space:nowrap">排版</td><td>`
      + [['css', '浏览器两端对齐'], ['kp', 'Knuth–Plass 断行']].map(([v, label]) =>
        `<label style="margin-right:14px;cursor:pointer;white-space:nowrap" title="${v === 'css' ? '默认' : '仅阅读模式 + 小文档生效；Ctrl+Alt+K 也可切换'}"><input type="radio" name="mp-typo-pref" value="${v}"${typographyMode() === v ? ' checked' : ''} style="accent-color:var(--mp-primary)"> ${label}</label>`).join('')
      + `</td></tr></table>`;
    const keysSec = `<table id="mp-keys" title="点击键位后按下新组合键；Esc 取消，退格恢复默认">${shortcutRowsHtml()}</table>`;
    const sections = [
      ['general', '常规与保存', generalSec],
      ['theme', '主题与字体', themeSec + editionSec + fontsSec],
      ['layout', '页面', layoutSec],
      ['interface', '界面与大纲', interfaceSec],
      ['reading', '阅读', readingSec],
      ['images', '图片', imageSec],
      ['keys', '快捷键', keysSec],
    ];
    dialog('编辑器设置', `<div class="mp-settings-body"><nav class="mp-settings-nav" role="tablist" aria-label="设置分类">${sections.map(([id,label]) => `<button type="button" role="tab" id="mp-settings-tab-${id}" data-settings-tab="${id}" aria-controls="mp-settings-panel-${id}">${label}</button>`).join('')}</nav><div class="mp-settings-content">`
      + sections.map(([id,label,html]) => `<section role="tabpanel" id="mp-settings-panel-${id}" data-settings-panel="${id}" aria-labelledby="mp-settings-tab-${id}"><h4>${label}</h4>${html}</section>`).join('')
      + `</div></div>`);
    const d = dlgEl; if (!d) return;
    d.classList.add('mp-settings');
    const showSection = id => {
      if (!sections.some(([key]) => key === id)) id = 'general';
      d.dataset.section = id;
      for (const el of d.querySelectorAll('[data-settings-panel]')) el.hidden = el.dataset.settingsPanel !== id;
      for (const el of d.querySelectorAll('[data-settings-tab]')) { const active = el.dataset.settingsTab === id; el.setAttribute('aria-selected',String(active)); el.tabIndex = active ? 0 : -1; }
      d.querySelector('.mp-settings-content').scrollTop = 0;
    };
    d.querySelectorAll('[data-settings-tab]').forEach(el => {
      el.onclick = () => showSection(el.dataset.settingsTab);
      el.onkeydown = event => {
        const i = sections.findIndex(([id]) => id === el.dataset.settingsTab);
        const next = event.key === 'ArrowDown' ? (i+1)%sections.length : event.key === 'ArrowUp' ? (i+sections.length-1)%sections.length : event.key === 'Home' ? 0 : event.key === 'End' ? sections.length-1 : -1;
        if (next < 0) return; event.preventDefault(); showSection(sections[next][0]); d.querySelector(`[data-settings-tab="${sections[next][0]}"]`).focus();
      };
    });
    showSection(section);
    /* 打开后焦点交给当前分类：键盘用户不用先 Tab 过整页；Esc/关闭仍回到编辑器。 */
    const activeTab = d.querySelector('[data-settings-tab][aria-selected="true"]');
    if (activeTab) { try { activeTab.focus({ preventScroll: true }); } catch { activeTab.focus(); } }
    const syncThemeControls = () => {
      const pal = PALETTES.find(p => p.id === currentPalette) || PALETTES[0];
      const sel = d.querySelector('#mp-settings-palette'); if (sel) sel.value = pal.id;
    };
    d.querySelector('#mp-settings-palette').onchange = event => { applyPalette(event.target.value); syncThemeControls(); };
    /* 【版式/明暗】两组三选，写入唯一持久状态：有 API 走 mpArticleEdition.set
       （它自己负责样式与事件）；API 真缺失时才回落到原存储键 + 变更事件。
       不再额外调 refreshAppearance —— 那会重载用户 CSS。 */
    const syncEditionRadios = () => {
      const e = currentEdition();
      d.querySelectorAll('input[name="mp-edition-kind"]').forEach((el) => { el.checked = el.value === e.kind; });
      d.querySelectorAll('input[name="mp-edition-variant"]').forEach((el) => { el.checked = el.value === e.variant; });
      /* plain 时隐藏「明暗」整组（宋韵不投影纸面，底色由主题/工具栏决定）；
         切回书页/研报立刻恢复三选并回显**已存**的 variant（不覆盖它）。 */
      const varField = d.querySelector('[data-edition-variant-fieldset]');
      if (varField) varField.style.display = e.kind === 'plain' ? 'none' : '';
    };
    const applyEdition = (patch) => {
      const cur = currentEdition();
      const next = normalizeEdition({
        kind: patch.kind !== undefined ? patch.kind : cur.kind,
        variant: patch.variant !== undefined ? patch.variant : cur.variant,
      });
      const api = window.mpArticleEdition;
      if (api && typeof api.set === 'function') {
        api.set(next);
      } else {
        /* 仅 API 真缺失时的降级：写原存储 + 广播原事件（与历史调用方一致） */
        try { localStorage.setItem(EDITION_STORAGE_KEY, JSON.stringify(next)); } catch { }
        try { document.dispatchEvent(new CustomEvent('mp-article-edition-changed', { detail: next })); } catch { }
      }
      syncEditionRadios();
      return next;
    };
    d.querySelectorAll('input[name="mp-edition-kind"]').forEach((el) => {
      el.onchange = () => { if (el.checked) applyEdition({ kind: el.value }); };
    });
    d.querySelectorAll('input[name="mp-edition-variant"]').forEach((el) => {
      el.onchange = () => { if (el.checked) applyEdition({ variant: el.value }); };
    });
    syncEditionRadios();
    /* 【阅读配色·2026-11-16】原「阅读配色与排版…」弹层的两个选择并入本页：直接改、立即可见，
       不再有第二个入口；选配色时若不在阅读模式就顺带进入（与原弹层语义一致）。 */
    d.querySelectorAll('input[name="mp-reading-palette"]').forEach((el) => {
      el.onchange = () => {
        try { localStorage.setItem('mp-reading-palette', el.value); } catch { }
        if (!readingOn()) toggleReading(true); else applyReading();
      };
    });
    /* 主题可能从壳层菜单/快捷键在别处切换：跟着单一真源回显，避免本页单选与画面不一致。 */
    try {
      const themeMo = new MutationObserver(syncThemeControls);
      themeMo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode', 'data-editor-theme'] });
      panelLifecycles.get(d).cleanup.add(() => themeMo.disconnect());
    } catch { /* 没有 MutationObserver：至少初次正确 */ }
    d.querySelectorAll('[data-font-role]').forEach(el => {
      el.onchange = () => { void setFontPreference({ [el.dataset.fontRole]:el.value }); };
      el.onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); el.blur(); } };
    });
    d.querySelectorAll('[data-font-preset]').forEach(el => { el.onchange = () => { if(el.value === '__custom') d.querySelector('#mp-font-'+el.dataset.fontPreset).focus(); else void setFontPreference({[el.dataset.fontPreset]:el.value}); }; });
    d.querySelector('#mp-font-reset').onclick = () => { void setFontPreference(Object.fromEntries(FONT_ROLES.map(r => [r.id,'']))); };
    refreshAppearanceControls();
    if (typeof window.mpUpdateSettings === 'function') {
      const table = d.querySelector('#mp-autosave').closest('table');
      panelLifecycles.get(d).cleanup.add(window.mpUpdateSettings(table.insertRow()));
    }
    {
      const hp = window.mpHost, enabled = d.querySelector('#mp-autosave'), seconds = d.querySelector('#mp-autosave-seconds');
      let current = { enabled: false, seconds: 30 }, busy = false;
      const show = () => { enabled.checked = current.enabled; seconds.value = current.seconds; enabled.disabled = busy; seconds.disabled = busy || !current.enabled; };
      const changed = event => { current = { enabled: event.detail.enabled, seconds: Math.round(event.detail.intervalMs / 1000) }; show(); };
      window.addEventListener('mp:save-policy', changed);
      panelLifecycles.get(d).cleanup.add(() => window.removeEventListener('mp:save-policy', changed));
      const read = async () => {
        const [a,b] = await Promise.all([hp.settingGet('autosaveEnabled'), hp.settingGet('autosaveIntervalMs')]);
        current = { enabled: a?.value === true, seconds: Math.round(Number(b?.value || 30000)/1000) }; show();
      };
      const write = async (key, value) => {
        busy = true; show();
        try { const r = await hp.settingSet(key, value); if (!r?.ok) throw new Error(r?.error || '未知错误'); await read(); }
        catch (error) { toast('保存设置失败：' + error.message); }
        finally { busy = false; show(); }
      };
      if (hp?.settingGet && hp?.settingSet) {
        void read().catch(error => toast('读取保存设置失败：' + error.message));
        enabled.onchange = () => { const value = enabled.checked; void write('autosaveEnabled', value); };
        seconds.onchange = () => { const value = Number(seconds.value); if (!Number.isInteger(value) || value < 1 || value > 3600) { show(); toast('保存间隔需为 1～3600 秒的整数'); return; } void write('autosaveIntervalMs', value * 1000); };
      }
    }
    /* 【双向同步·2026-10-06】面板订阅引擎的偏好广播：**别处**改了值（`Ctrl+=/-/0`、Ctrl+滚轮、
       状态栏数字口、菜单里的不透明度滑杆）时，把这里的滑杆与数字刷新到同一个值。
       改前是单向的——面板读一次初始值就再也不更新，"面板数字不动"会让用户以为滑杆是假的。 */
    const refreshFromPrefs = (snap) => {
      const s = snap || prefsRead();
      for (const it of LAYOUT_ITEMS) {
        const el = d.querySelector(`input.mp-rng[data-p="${it.id}"]`);
        const n = d.querySelector(`[data-pn="${it.id}"]`);
        if (el && document.activeElement !== el) el.value = String(s[it.id]);
        if (n) n.textContent = it.fmt(s[it.id]);
      }
      const sbx = d.querySelector('#mp-pref-statusbar');
      if (sbx) sbx.checked = !!s.statusbar;
      const fitMath = d.querySelector('#mp-pref-fit-math');
      if (fitMath) fitMath.checked = !!s.fitMath;
      const avoidance = d.querySelector('#mp-pref-float-avoidance');
      if (avoidance) avoidance.checked = s.floatAvoidance !== 0;
    };
    try {
      if (unsubPrefs) { unsubPrefs(); unsubPrefs = null; }
      unsubPrefs = window.mpPrefs && window.mpPrefs.subscribe ? window.mpPrefs.subscribe((snap) => refreshFromPrefs(snap)) : null;
      const subscription = unsubPrefs;
      if (subscription) panelLifecycles.get(d).cleanup.add(() => { subscription(); if (unsubPrefs === subscription) unsubPrefs = null; });
    } catch { /* 没有订阅口就退化为单向 */ }
    d.querySelectorAll('input.mp-rng[data-p]').forEach((el) => {
      el.oninput = () => {
        const v = Number(el.value);
        prefWrite(el.dataset.p, v);
        const n = d.querySelector(`[data-pn="${el.dataset.p}"]`);
        const it = LAYOUT_ITEMS.find((x) => x.id === el.dataset.p);
        if (n && it) n.textContent = it.fmt(v);
      };
    });
    const sb = d.querySelector('#mp-pref-statusbar');
    if (sb) sb.onchange = () => prefWrite('statusbar', sb.checked ? 1 : 0);
    const fitMath = d.querySelector('#mp-pref-fit-math');
    if (fitMath) fitMath.onchange = () => prefWrite('fitMath', fitMath.checked ? 1 : 0);
    const avoidance = d.querySelector('#mp-pref-float-avoidance');
    if (avoidance) avoidance.onchange = () => prefWrite('floatAvoidance', avoidance.checked ? 1 : 0);
    d.querySelectorAll('input[name="mp-outline-mode"]').forEach((el) => {
      el.onchange = () => { try { localStorage.setItem('mp-outline-mode', el.value); } catch { } applyOutlineMode(); };
    });
    /* 【task-17】图片策略偏好：只写偏好（文档级覆盖仍由 front-matter 决定），写完给一次可见回执 */
    d.querySelectorAll('input[name="mp-image-pref"]').forEach((el) => {
      el.onchange = () => {
        setImageModePref(el.value);
        toast('图片策略已改为：' + (el.value === 'assets' ? '落盘 assets/（相对路径）' : '内联（data URI）'));
      };
    });
    /* 【排版美化】设置面板里的两个单选：与右上角按钮、Ctrl+Alt+K 走**同一个** toggleTypography，
       保证三处语义一致（含"切到 kp 就顺带进阅读模式"与"大文档提示"）。 */
    d.querySelectorAll('input[name="mp-typo-pref"]').forEach((el) => {
      el.onchange = () => toggleTypography(el.value);
    });
    /* 【Typora 社区主题】安装/移除按钮：装完重开一次设置面板，让"当前"与字节数即时刷新。 */
    {
      const bi = d.querySelector('#mp-theme-install');
      if (bi) bi.onclick = async () => { bi.disabled = true; try { await installTyporaTheme(); } finally { if (d.isConnected) { bi.disabled = false; refreshAppearanceControls(); } } };
      /* 「打开上次的文件」：先把壳层里的当前值取回来回填，再在改动时写回。 */
      const rl = d.querySelector('#mp-restore-last');
      if (rl) {
        const hp = window.mpHost;
        if (hp && typeof hp.settingGet === 'function') { Promise.resolve(hp.settingGet('restoreLast')).then((r) => { rl.checked = !(r && r.value === false); }).catch(() => { rl.checked = true; }); }
        else rl.checked = true;
        rl.onchange = () => {
          const hp2 = window.mpHost;
          if (!hp2 || typeof hp2.settingSet !== 'function') { toast('当前宿主不支持修改该设置'); return; }
          Promise.resolve(hp2.settingSet('restoreLast', !!rl.checked)).then((r) => { if (r && r.ok === false) toast('保存设置失败：' + (r.error || '未知')); }).catch(() => { });
        };
      }
      const br = d.querySelector('#mp-theme-remove');
      if (br) br.onclick = async () => { br.disabled = true; try { await removeTyporaTheme(); } finally { if (d.isConnected) refreshAppearanceControls(); } };
    }
    /* 【只挑表面滑杆·2026-10-06 修「假滑杆」】选择器必须是 `input.mp-rng[data-s]`：
       本文件早先写的是 `querySelectorAll('input.mp-rng')`——在只有表面参数滑杆的年代无害，
       但「版式」那三根滑杆（data-p，没有 data-s）用的是同一个 class ⇒ 被这一行**整体接管**：
       `el.oninput` 被覆盖成表面参数的处理函数，而它读 `el.dataset.s` 得到 undefined、
       `SURFACES.find(...)` 找不到 ⇒ **第一句就 return**（静默）。
       现象＝用户报的"页面宽度/内容缩放/工具岛尺寸拖了没反应，数字也不动"（3.0.5 装机实测复现）。
       归属判据用**属性**而不是顺序：有 data-s 归表面参数，有 data-p 归版式，两者互不越界。 */
    d.querySelectorAll('input.mp-rng[data-s]').forEach((el) => {
      el.oninput = () => {
        const s = SURFACES.find((x) => x.key === el.dataset.s), it = s && s.items.find((x) => x.id === el.dataset.i);
        if (!it) return;
        const v = Number(el.value);
        const st = surfaceStore(); st[s.key] = st[s.key] || {}; st[s.key][it.id] = v;
        try { localStorage.setItem('mp-surfaces', JSON.stringify(st)); } catch { }
        document.documentElement.style.setProperty(it.k, it.fmt(v));
        const n = d.querySelector(`[data-n="${s.key}-${it.id}"]`); if (n) n.textContent = it.fmt(v);
      };
    });
    const rst = d.querySelector('[data-act="reset"]');
    if (rst) rst.onclick = () => {
      try { localStorage.removeItem('mp-surfaces'); } catch { }
      // 版式四项一并回默认（否则"恢复默认"只恢复一半，用户会以为没生效）
      try { for (const k of ['pageWidth', 'zoom', 'island', 'statusbar', 'floatAvoidance', 'fitMath']) localStorage.removeItem('mp-pref-' + k); } catch { }
      if (window.mpEngine && window.mpEngine.applyPrefs) window.mpEngine.applyPrefs();
      applySurfaces(); settingsDialog(d.dataset.section);
    };
    /* 快捷键在本页直接录入：完成/取消都留在本页（Esc 由 closePopOnEsc 先取消录制）。 */
    bindShortcutTable(d);
  }

  // 启动即把保存过的表面参数写回 :root。**必须放在 SURFACES / surfaceStore 这些 const 之后**：
  // 函数声明会提升，但它引用的 const 在暂时性死区里，调用早了就是 "Cannot access 'x' before initialization"。
  applySurfaces();
  /* 【C15·跨窗表面直播】远端窗口写 mp-surfaces 后，本窗经 storage 事件收到
   * 同一份值。只复用既有 applySurfaces()：其读取侧钳制/自愈与未知键保留
   * 全部保持（surfaceStore 展开回写，不重置 UI）；不新增解析器/CSS setter/
   * 缓存，不广播 reading/zoom/其它偏好，不触碰 foreign 窗口。 */
  window.addEventListener('storage', event => {
    if (event.key === 'mp-surfaces' || event.key === null) applySurfaces();
  });
  applyOutlineMode();   // 大纲展示形式（浮层/左停靠/右停靠）启动即按保存值应用

  /* ── Typora 社区主题（用户自带 CSS）·2026-10-09 ──────────────────────────────
     用户在设置里选一个 Typora 主题 .css，当场改写并注入，重启后仍在。
     四条设计要点：
      · 改写复用 2.x 线的纯函数（见文件头 import 注释），本文件不另写一份；
      · 主题的 `:root` 变量被改写到 `:root[data-mp-user-theme]` 作用域 ⇒ 关掉主题只要摘属性，页面不留残迹；
      · **变量桥接**：Typora 的 `--bg-color/--text-color/--code-bg-color/…` 映射到引擎自己的 `--mp-*`，
        这样工具栏/面板/状态栏跟着一起变（只改正文不叫"装了主题"）；
      · 选区色用 color-mix 补透明度：Typora 的 `--select-text-bg-color` 常常是不透明实色，
        直接拿来当选区会把字盖住。 */
  const UT_CSS_KEY = "mp-user-theme-css";
  const UT_NAME_KEY = "mp-user-theme-name";
  const UT_SCOPE = ":root[data-mp-user-theme]";
  const UT_BRIDGE = "\n" + UT_SCOPE + " {\n"
    + "  --mp-bg: var(--bg-color, var(--mp-bg));\n"
    + "  --mp-fg: var(--text-color, var(--mp-fg));\n"
    + "  --mp-heading: var(--text-color, var(--mp-heading));\n"
    + "  --mp-muted: var(--text-muted, var(--mp-muted));\n"
    + "  --mp-faint: var(--text-faint, var(--mp-faint));\n"
    + "  --mp-primary: var(--primary-color, var(--mp-primary));\n"
    + "  --mp-border: var(--border-color, var(--mp-border));\n"
    + "  --mp-codeBg: var(--code-bg-color, var(--mp-codeBg));\n"
    + "  --mp-capsule: var(--code-bg-color, var(--mp-capsule));\n"
    + "  --mp-quoteBg: var(--quote-bg-color, var(--mp-quoteBg));\n"
    + "  --mp-quoteBar: var(--primary-color, var(--mp-quoteBar));\n"
    + "  --mp-sel: color-mix(in srgb, var(--select-text-bg-color, var(--primary-color)) 26%, transparent);\n"
    + "}\n";
  let lastThemeReport = null;
  const UT_VARS_KEY = "mp-user-theme-vars";
  /** Typora 变量 → 引擎 token 的映射（桥接与内联覆盖共用同一张表，避免两处口径漂移） */
  const UT_VAR_MAP = {
    "--bg-color": "--mp-bg",
    "--text-color": "--mp-fg",
    "--text-muted": "--mp-muted",
    "--text-faint": "--mp-faint",
    "--primary-color": "--mp-primary",
    "--border-color": "--mp-border",
    "--code-bg-color": "--mp-codeBg",
    "--quote-bg-color": "--mp-quoteBg",
  };
  const UT_INLINE_SET = new Set();      // 我们写过的内联 token（移除时要清干净）
  /** 从主题 CSS 里解析变量：全文扫，跨规则首见胜出，块内遵循浏览器声明语义。
      为什么不只认 `:root`：实测 konayuki dark 把 `--bg-color` 写在 `:root` 之外的选择器下，
      只读 `:root` 会漏掉背景色（现象：装完字色变了、底色没变）。 */
  function extractThemeVars(css) {
    const out = {};
    // A detached sheet accepts the final declaration without a semicolon and
    // ignores comments. It is never attached, so raw imports/resources are not loaded.
    const sheet = new CSSStyleSheet(); sheet.replaceSync(String(css));
    const scan = rules => {
      for (const rule of rules) {
        if (rule.style) for (const key of rule.style) {
          const value = rule.style.getPropertyValue(key).trim();
          if (key.startsWith('--') && value && !Object.hasOwn(out,key)) out[key] = value;
        }
        if (rule.cssRules) scan(rule.cssRules);
      }
    };
    scan(sheet.cssRules);
    return out;
  }
  /* 【版式守卫·2026-10-09 实测踩到】Typora 主题是给 Typora 的**富块结构**写的（`#write` 上写着
     padding:60px 20px 120px、max-width:90ch、margin:0 auto；正文是 `<p>`、行内是 `<strong>`）；
     我们的编辑器是**逐行**结构（一个源码行一个 `.cm-line`，行内标记是行内 span）。
     直接套用会跟引擎抢版式：实测一段正文被拆成三行、行距被拉到 200px（有截图）。
     所以：**主题只负责外观**（颜色/底色/字体/字重/字形/圆角/边框/阴影），
     版面（display/position/宽高/内外边距/浮动/溢出/层叠/网格）一律归引擎 —— 这些声明在这里剥掉。 */
  const UT_LAYOUT_DECL = /^(display|position|float|clear|overflow|overflow-x|overflow-y|padding|padding-top|padding-right|padding-bottom|padding-left|margin|margin-top|margin-right|margin-bottom|margin-left|width|max-width|min-width|height|max-height|min-height|box-sizing|inset|top|right|bottom|left|z-index|transform|grid|grid-template-columns|grid-template-rows|flex|flex-basis|flex-direction|flex-wrap|align-items|justify-content|columns|column-count|column-gap)$/i;
  /* 【元素映射·2026-10-09】Typora 主题的选择器对着 Typora 的 DOM 写，我们的结构不同：
     · 标题：Typora 是 `<h1>` 元素，我们是**行类** `.cm-line.mp-h1`（所以主题的 h1 规则原本一条都不生效）；
     · 引用：Typora 是 `<blockquote>`，我们是 `.cm-line.mp-quote`；
     · 代码块：Typora 是 `.md-fences`，我们是 `.mp-code`。
     只做**整词**替换（不碰属性值与注释内容），映射表集中在这里，便于以后加。 */
  const UT_SELECTOR_MAP = [
    [/\bh([1-6])\b/g, '.cm-line.mp-h$1'],
    [/\bblockquote\b/g, '.cm-line.mp-quote'],
    [/\.md-fences\b/g, '.mp-code'],
  ];
  const mapSelectors = (sel) => {
    let out = sel;
    for (const [re, to] of UT_SELECTOR_MAP) out = out.replace(re, to);
    return out;
  };
  function sanitizeThemeCss(css) {
    let stripped = 0, mapped = 0;
    const out = String(css).replace(/([^{}]+)\{([^{}]*)\}/g, (whole, sel, body) => {
      if (/^\s*@/.test(sel)) return whole;                       // @media/@font-face 等外壳不动
      const kept = body.split(";").map((d) => d.trim()).filter(Boolean).filter((d) => {
        const i = d.indexOf(":");
        if (i < 0) return true;
        if (UT_LAYOUT_DECL.test(d.slice(0, i).trim())) { stripped++; return false; }
        return true;
      });
      if (!kept.length) return "";
      const sel2 = mapSelectors(sel);
      if (sel2 !== sel) mapped++;
      return sel2 + "{" + kept.join(";") + "}\n";
    });
    return { css: out, stripped, mapped };
  }
  /** 把主题变量以内联方式写进 documentElement（优先级压过引擎调色板的内联值） */  function applyThemeVarsInline(vars) {
    const el = document.documentElement;
    for (const k of [...UT_INLINE_SET]) { try { el.style.removeProperty(k); } catch { } UT_INLINE_SET.delete(k); }
    for (const [tk, mk] of Object.entries(UT_VAR_MAP)) {
      const v = vars && vars[tk];
      if (!v) continue;
      try { el.style.setProperty(mk, v); UT_INLINE_SET.add(mk); } catch { }
    }
    const selBg = (vars && (vars["--select-text-bg-color"] || vars["--primary-color"])) || "";
    if (selBg) { try { el.style.setProperty("--mp-sel", `color-mix(in srgb, ${selBg} 26%, transparent)`); UT_INLINE_SET.add("--mp-sel"); } catch { } }
  }
  function clearThemeVarsInline() {
    const el = document.documentElement;
    for (const k of [...UT_INLINE_SET]) { try { el.style.removeProperty(k); } catch { } }
    UT_INLINE_SET.clear();
  }
  // The managed CSS is authoritative. Browser storage is a portable fallback
  // and the one-time upgrade source for older desktop installations.
  const APPEARANCE_CACHE = 'mp-appearance-cache-v1';
  const FONT_CACHE = 'mp-font-preferences-v1';
  let appearanceRequest = 0;
  let themeRevision = 0, fontRevision = 0;
  let fontPreferences = normalizeFontPreferences({});
  let currentUserTheme = (() => {
    try {
      const cached = localStorage.getItem(APPEARANCE_CACHE);
      if (cached) return JSON.parse(cached).theme || null;
      const css = localStorage.getItem(UT_CSS_KEY);
      return css ? { css, text: css, legacyAdapted: true, name: localStorage.getItem(UT_NAME_KEY) || '自定义主题', vars: JSON.parse(localStorage.getItem(UT_VARS_KEY) || '{}'), bytes: new TextEncoder().encode(css).length } : null;
    } catch { return null; }
  })();
  try { fontPreferences = normalizeFontPreferences(JSON.parse(localStorage.getItem(FONT_CACHE) || '{}')); } catch { }
  function fixedThemeFonts(css) {
    try {
      const sheet = new CSSStyleSheet(); sheet.replaceSync(css);
      const scan = rules => Array.from(rules).some(rule => {
        if (rule.type === CSSRule.FONT_FACE_RULE) return false;
        const family = rule.style?.getPropertyValue('font-family')?.trim();
        const content = /\.cm-content\b|\.cm-scroller\b|\.cm-line\b|^:root\[data-mp-user-theme\]$/.test(rule.selectorText || '');
        return !!(content && family && !/^(inherit|initial|unset|revert|revert-layer)$/i.test(family)) || (rule.cssRules && scan(rule.cssRules));
      });
      return scan(sheet.cssRules);
    } catch { return false; }
  }
  if (currentUserTheme) currentUserTheme.fontsLocked = fixedThemeFonts(currentUserTheme.css);
  const fontsLocked = () => !!currentUserTheme?.fontsLocked;
  const userThemeName = () => currentUserTheme?.name || '';
  const userThemeCss = () => currentUserTheme?.css || '';
  const themeSizeLabel = () => { const n = currentUserTheme?.bytes || 0; return n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KB'; };
  function refreshAppearanceControls() {
    const d = dlgEl; if (!d?.classList.contains('mp-settings')) return;
    const name = d.querySelector('#mp-theme-name'); if (name) name.textContent = userThemeName() || '未导入';
    const bytes = d.querySelector('#mp-theme-bytes'); if (bytes) bytes.textContent = currentUserTheme ? '（' + themeSizeLabel() + '）' : '';
    const remove = d.querySelector('#mp-theme-remove'); if (remove) remove.disabled = !currentUserTheme;
    const locked = fontsLocked();
    const hint = d.querySelector('#mp-font-hint'); if (hint) hint.textContent = locked ? '当前 CSS 主题固定了字体，字体修改已停用' : '留空使用默认字体';
    for (const el of d.querySelectorAll('[data-font-role]')) {
      el.disabled = locked;
      if (document.activeElement !== el) el.value = fontPreferences[el.dataset.fontRole] || '';
    }
    const reset = d.querySelector('#mp-font-reset'); if (reset) reset.disabled = locked;
    for (const preset of d.querySelectorAll('[data-font-preset]')) { preset.disabled = locked; const value = fontPreferences[preset.dataset.fontPreset] || ''; preset.value = [...preset.options].some(o => o.value === value) ? value : '__custom'; }
  }
  function applyFontPreferences() {
    let el = document.getElementById('mp-font-preferences');
    if (!el) { el = document.createElement('style'); el.id = 'mp-font-preferences'; document.head.appendChild(el); }
    el.textContent = fontsLocked() ? '' : fontPreferenceCss(fontPreferences);
    const v = getView(); v?.requestMeasure(); window.mpEngine?.commands.geometryIntent();
    document.dispatchEvent(new CustomEvent('mp-typography-changed'));
    refreshAppearanceControls();
  }
  function cacheUserTheme(theme) {
    if (theme) theme.fontsLocked = fixedThemeFonts(theme.css);
    currentUserTheme = theme;
    try {
      localStorage.setItem(APPEARANCE_CACHE, JSON.stringify({ theme }));
      localStorage.removeItem(UT_CSS_KEY); localStorage.removeItem(UT_NAME_KEY); localStorage.removeItem(UT_VARS_KEY);
    } catch { /* The native copy remains authoritative even if cache is full. */ }
  }
  function prepareUserTheme(text, name) {
    const res = adaptTyporaTheme(String(text || ''), { scope: UT_SCOPE, surface: '.cm-content' });
    const guarded = sanitizeThemeCss(res?.css || '');
    if (!guarded.css.trim() || !res?.report?.rules) return { ok: false, error: '没有可用的主题规则，请选择有效的 CSS 文件' };
    const theme = { text: String(text), name: String(name || '自定义主题'), css: guarded.css, vars: extractThemeVars(text), bytes: new TextEncoder().encode(text).length, fontsLocked: fixedThemeFonts(guarded.css), legacyAdapted: false };
    return { ok: true, theme, report: res.report, stripped: guarded.stripped };
  }
  function applyUserTheme() {
    const css = userThemeCss(); let el = document.getElementById('mp-user-theme');
    if (!css) {
      if (el) el.remove(); clearThemeVarsInline(); delete document.documentElement.dataset.mpUserTheme;
      return false;
    }
    if (!el) { el = document.createElement('style'); el.id = 'mp-user-theme'; document.head.appendChild(el); }
    el.textContent = css + UT_BRIDGE;
    document.documentElement.dataset.mpUserTheme = '1';
    applyThemeVarsInline(currentUserTheme.vars || {});
    if (currentUserTheme.vars?.['--text-color']) { document.documentElement.style.setProperty('--mp-heading',currentUserTheme.vars['--text-color']); UT_INLINE_SET.add('--mp-heading'); }
    return true;
  }
  function renderAppearance() {
    clearThemeVarsInline();
    themeApply(currentPalette);
    applyUserTheme(); applyFontPreferences();
    // An explicit reading palette takes precedence while reading is active.
    if (document.documentElement.dataset.mpReading === '1') applyReading();
  }
  async function resetAppearance(dark) {
    const prefs = Object.keys(window.mpPrefs.get());
    for (const key of [...prefs.map(id => 'mp-pref-' + id), 'mp-surfaces', 'mp-reading', 'mp-reading-palette', TYPO_KEY, FONT_CACHE, APPEARANCE_CACHE]) {
      localStorage.removeItem(key);
    }
    themeApply(dark ? 'telari-dark' : 'telari-light');
    applySurfaces();
    window.mpEngine.applyPrefs();
    window.mpPrefs.notify(prefs);
    applyTypography();
    applyReading(false);
    return refreshAppearance();
  }
  async function refreshAppearance() {
    const epoch = ++appearanceRequest, h = window.mpHost;
    if (!h?.themeRead) { renderAppearance(); return { ok: true }; }
    try {
      const [theme, fonts] = await Promise.all([h.themeRead(), h.fontRead()]);
      if (epoch !== appearanceRequest) return { ok: true, stale: true };
      if (!theme.ok) throw new Error(theme.error);
      if (!fonts.ok) toast('读取字体设置失败：' + fonts.error, 6000);
      if (theme.revision < themeRevision || fonts.revision < fontRevision) return { ok: true, stale: true };
      themeRevision = theme.revision; if (fonts.ok) fontRevision = fonts.revision;
      if (!theme.exists && currentUserTheme) {
        const migrated = await h.themeSave({ ...currentUserTheme, migration:true });
        if (epoch !== appearanceRequest) return { ok: true, stale: true };
        if (!migrated.ok) throw new Error(migrated.error);
        if (migrated.revision < themeRevision) return { ok: true, stale: true };
        themeRevision = migrated.revision;
        cacheUserTheme(migrated.theme);
      } else if (theme.theme && !theme.theme.legacyAdapted) {
        const prepared = prepareUserTheme(theme.theme.text, theme.theme.name);
        if (!prepared.ok) throw new Error(prepared.error);
        cacheUserTheme({ ...theme.theme, ...prepared.theme });
      } else cacheUserTheme(theme.theme);
      if (fonts.ok) fontPreferences = normalizeFontPreferences(fonts.value);
      renderAppearance(); return { ok: true };
    } catch (error) {
      if (epoch === appearanceRequest) { currentUserTheme = null; renderAppearance(); toast('读取外观设置失败：' + error.message, 6000); }
      return { ok: false, error: error.message };
    }
  }
  async function installTyporaThemeFromText(text, name) {
    const candidate = prepareUserTheme(text, name); if (!candidate.ok) return candidate;
    ++appearanceRequest;
    try {
      const h = window.mpHost;
      if (h?.themeSave) {
        const r = await h.themeSave(candidate.theme); if (!r.ok) return r;
        themeRevision = Math.max(themeRevision, r.revision);
        await refreshAppearance();
      } else { cacheUserTheme(candidate.theme); renderAppearance(); }
      lastThemeReport = candidate.report;
      return { ok: true, name: candidate.theme.name, bytes: candidate.theme.bytes, report: candidate.report };
    } catch (e) { return { ok: false, error: e.message }; }
  }
  async function installTyporaTheme() {
    const h = window.mpHost;
    if (!h?.pickThemeCss) { toast('当前宿主不支持选择主题文件'); return { ok: false }; }
    try {
      const r = await h.pickThemeCss();
      if (!r?.ok) { if (r && !r.canceled) toast('读取主题失败：' + r.error, 6000); return r; }
      const result = await installTyporaThemeFromText(r.text, r.name);
      if (!result.ok) toast('导入主题失败：' + result.error, 6000);
      else toast('已导入主题「' + result.name + '」' + (h.themeSave ? '，副本已保存在 MarkPilot 主题目录' : '') + (result.report?.urlsNeutralized ? '；相对字体和图片引用已忽略' : ''));
      return result;
    } catch (e) { toast('导入主题失败：' + e.message, 6000); return { ok: false, error: e.message }; }
  }
  async function removeTyporaTheme() {
    ++appearanceRequest;
    try {
      const r = window.mpHost?.themeRemove ? await window.mpHost.themeRemove() : { ok: true };
      if (!r.ok) { toast('移除主题失败：' + r.error, 6000); return r; }
      if (!window.mpHost?.themeRemove || r.revision >= themeRevision) { themeRevision = r.revision || themeRevision; cacheUserTheme(null); renderAppearance(); }
      await refreshAppearance(); toast('已移除 CSS 主题'); return r;
    } catch (e) { toast('移除主题失败：' + e.message, 6000); return { ok: false, error: e.message }; }
  }
  async function setFontPreference(patch) {
    if (fontsLocked()) return { ok: false, error: '当前主题固定了字体' };
    ++appearanceRequest;
    try {
      normalizeFontPreferences(patch);
      for (const value of Object.values(patch)) if (value && !window.CSS.supports('font-family', value)) throw new Error('字体名称或字体列表无效');
      if (window.mpHost?.fontSave) {
        const r = await window.mpHost.fontSave(patch); if (!r.ok) throw new Error(r.error); fontRevision = Math.max(fontRevision, r.revision); await refreshAppearance();
      } else { fontPreferences = normalizeFontPreferences({ ...fontPreferences, ...patch }); localStorage.setItem(FONT_CACHE, JSON.stringify(fontPreferences)); applyFontPreferences(); }
      return { ok: true };
    } catch (e) { toast('保存字体失败：' + e.message, 6000); refreshAppearanceControls(); return { ok: false, error: e.message }; }
  }
  const userThemeInfo = () => ({ name: userThemeName(), bytes: currentUserTheme?.bytes || 0, fontsLocked: fontsLocked(), report: lastThemeReport });
  applyUserTheme(); applyFontPreferences();
  void refreshAppearance();
  window.mpHost?.onAppearance?.(() => { void refreshAppearance(); });
  window.addEventListener('storage', event => {
    if (event.key === APPEARANCE_CACHE || event.key === FONT_CACHE) {
      if (window.mpHost?.themeRead) { void refreshAppearance(); return; }
      try {
        if (event.key === APPEARANCE_CACHE) currentUserTheme = JSON.parse(event.newValue || '{}').theme || null;
        else fontPreferences = normalizeFontPreferences(JSON.parse(event.newValue || '{}'));
        renderAppearance();
      } catch { }
    }
  });


  /* ── 面板关闭键：全应用单点保证（2026-10-09 用户要求）─────────────────────────
     要求原话是"全应用的这种面板都可关闭常驻，大纲除外"。为什么不在每个构造点各加一个：
     面板容器不止两条路——`openPop()` 造 `.mp-pop`、`dialog()` 造 `.mp-dlg`，**表格菜单/主题配色等
     还有自己造 `.mp-pop` 的地方**；逐个补必然漏（本轮就是这么漏掉的）。
     所以改成**观察者兜底**：DOM 里一出现面板容器，若没有关闭键就补一个 sticky ✕。
     这样"以后新加的面板"也自动有——规则写在机制里，不写在记忆里。
     两处例外（用户明确排除/已有出口）：大纲浮层 `.mp-outline` 与大纲停靠 `.mp-outline-dock`。 */
  (function installPanelCloseGuard() {
    if (typeof MutationObserver !== "function") return;
    const PANELS = ".mp-pop, .mp-dlg";
    const ensure = (el) => {
      try {
        if (!el || el.nodeType !== 1) return;
        if (el.classList.contains("mp-outline") || el.classList.contains("mp-outline-dock")) return;   // 大纲除外
        /* 【右键菜单不带关闭键·2026-10-10】菜单不补 ✕；已经补过的（旧版本注入的）顺手摘掉。 */
        if (el.classList.contains("mp-pop-menu")) { const old = el.querySelector(".mp-pop-close"); if (old) old.remove(); return; }
        armPanel(el);
        if (el.querySelector(".mp-pop-close, .close")) return;                                          // 已有（dialog 自带）
        const isDlg = el.classList.contains("mp-dlg");
        const x = document.createElement("span");
        x.className = isDlg ? "close" : "mp-pop-close";
        x.textContent = "✕";
        x.title = "关闭（Esc）";
        x.onclick = (e) => { e.stopPropagation(); closePanel(el, true); };
        el.insertBefore(x, el.firstChild);
      } catch { /* 补不上也不影响面板本身 */ }
    };
    const scan = (root) => {
      if (!root || root.nodeType !== 1) return;
      if (root.matches && root.matches(PANELS)) ensure(root);
      if (root.querySelectorAll) root.querySelectorAll(PANELS).forEach(ensure);
    };
    new MutationObserver((muts) => {
      for (const m of muts) for (const n of m.addedNodes) scan(n);
    }).observe(document.body, { childList: true, subtree: true });
  })();

  /* ── 阅读模式（骨架）────────────────────────────────────────────────────
   * 定位：**同一份文档的第三种外壳**（编辑面 / 阅读面），只改呈现，不动数据与交互契约。
   *  · 去编辑感：藏工具栏岛与 H 徽标、隐光标、行距加宽、版心收窄；
   *  · 出去的路：右上角一颗退出胶囊 ＋ Esc（工具栏藏了，不能没有出口）；
   *  · 配色两档：默认「跟随主题」（只改版式），另给「米色纸张 / 柔和淡绿」专用阅读配色
   *    （色值取自 2.3.3 的 reading-palette.css，按本引擎 17 个 token 补齐）；
   *  · 专用配色用**行内 token 覆盖**（与主题同一机制），退出时用 mpTheme.apply 还原，不会残留。
   *  · KP（Knuth-Plass 断行）是**第二步**：骨架先把版式与出口立住，再上算法。 */
  const READING_PALETTES = [
    { id: 'theme', name: '跟随主题', desc: '只改版式（更宽行距、更窄版心），配色不变' },
    { id: 'beige', name: '米色纸张', desc: '暖白纸感，长时间阅读不刺眼', vars: {
      '--mp-bg': '#f4efdf', '--mp-fg': '#3e392f', '--mp-heading': '#2f2b22', '--mp-muted': '#68604e',
      '--mp-faint': '#8a8170', '--mp-border': '#c3b8a0', '--mp-primary': '#285c70', '--mp-codeBg': '#e9e2d1',
      '--mp-capsule': '#e9e2d1', '--mp-quoteBg': '#efe9d8', '--mp-quoteBar': '#c3b8a0', '--mp-sel': 'rgba(40,92,112,0.22)' } },
    { id: 'green', name: '柔和淡绿', desc: '低饱和绿底，护眼', vars: {
      '--mp-bg': '#e5eee2', '--mp-fg': '#2e4032', '--mp-heading': '#243026', '--mp-muted': '#516655',
      '--mp-faint': '#7c8f7e', '--mp-border': '#a7bca4', '--mp-primary': '#245c68', '--mp-codeBg': '#d5e2d2',
      '--mp-capsule': '#d5e2d2', '--mp-quoteBg': '#dde8da', '--mp-quoteBar': '#a7bca4', '--mp-sel': 'rgba(36,92,104,0.22)' } },
  ];
  const readingOn = () => document.documentElement.dataset.mpReading === '1';
  const readingPalette = () => { try { return localStorage.getItem('mp-reading-palette') || 'theme'; } catch { return 'theme'; } };
  /* 【排版美化·2026-10-09】段落断行方式：css（浏览器两端对齐，默认） / kp（Knuth–Plass 整段最优）。
     只在**阅读模式**下生效，且只对**小文档**（引擎侧 KP_MAX_CHARS = 30 万字符）生效 —— 三条闸门见
     main.js 的 kpTypesetPlugin 文件头（不在键入路径上 / 只接管纯文本段 / 尊重用户 CSS）。 */
  const TYPO_KEY = 'mp-typography';
  const typographyMode = () => { try { return localStorage.getItem(TYPO_KEY) === 'kp' ? 'kp' : 'css'; } catch { return 'css'; } };
  const TYPO_NAME = { css: '浏览器两端对齐', kp: 'Knuth–Plass 整段最优' };
  function applyTypography() {
    // 通知引擎重建断行（引擎侧只监听这一个事件，不轮询）
    try { document.dispatchEvent(new CustomEvent('mp-typography-changed')); } catch { }
    const btn = document.querySelector('.mp-typography-btn');
    if (btn) {
      const m = typographyMode();
      /* 【文案简化·2026-10-09 用户要求】按钮上只留「已美化 / 未美化」两个词，细节进 title（悬停可看）。 */
      btn.innerHTML = m === 'kp' ? '<b>已美化</b>' : '未美化';
      btn.title = m === 'kp'
        ? '当前：Knuth–Plass 整段最优断行（仅在阅读模式 + 小文档生效）。点击切回浏览器两端对齐'
        : '当前：浏览器两端对齐。点击切到 Knuth–Plass 整段最优断行（仅在阅读模式 + 小文档生效）';
    }
  }
  /** 切换排版美化方式；`enterReading` = 切到 kp 时若不在阅读模式就一并进入（否则看不到效果）。 */
  function toggleTypography(force) {
    const next = typeof force === 'string' ? (force === 'kp' ? 'kp' : 'css') : (typographyMode() === 'kp' ? 'css' : 'kp');
    try { localStorage.setItem(TYPO_KEY, next); } catch { }
    if (next === 'kp' && !readingOn()) { toggleReading(true); }
    applyTypography();
    if (next === 'kp') {
      const big = (() => { try { const v = window.mpEngine && window.mpEngine._view(); return v ? v.state.doc.length > 300000 : false; } catch { return false; } })();
      toast(big
        ? '排版美化：已选 Knuth–Plass，但本文档超过 30 万字符 ⇒ 仍用浏览器两端对齐（大文档不做整段重排）'
        : '排版美化：Knuth–Plass 整段最优断行（再按 Ctrl+Alt+K 或点右上角按钮切回两端对齐）');
    } else {
      toast('排版美化：浏览器两端对齐');
    }
  }
  function applyReading(on = readingOn()) {
    let anchor = null;
    try { anchor = window.mpEngine?.captureReadingAnchor?.(on) || null; } catch { /* 引擎未就绪 */ }
    if (window.mpEngine?.setReadingMode && !window.mpEngine.setReadingMode(on)) return false;
    document.documentElement.dataset.mpReading = on ? '1' : '';
    const pal = READING_PALETTES.find((p) => p.id === readingPalette()) || READING_PALETTES[0];
    // 【判据踩过的坑】必须**先判阅读态**：否则退出时会把专用配色又写回去（实测 --mp-bg 停在 #f4efdf 不还原）。
    if (on && pal.vars) for (const [k, v] of Object.entries(pal.vars)) document.documentElement.style.setProperty(k, v);
    else if (window.mpTheme) { const cur = window.mpTheme.current(); if (cur) window.mpTheme.apply(cur); }   // 其余一律还原主题配色
    const pill = document.querySelector('.mp-reading-exit');
    /* 【文案简化·2026-10-09】退出按钮只留两个词（配色名进 title，不挤在按钮上）。 */
    if (pill) pill.textContent = on ? '退出 Esc' : '';
    if (pill) pill.title = on ? `退出阅读模式（当前配色：${pal.name}）` : '';
    if (on) applyTypography();
    if (anchor) window.mpEngine?.restoreReadingAnchor?.(anchor);
    return true;
  }
  function toggleReading(force) {
    const next = typeof force === 'boolean' ? force : !readingOn();
    if (!applyReading(next)) { toast('请先完成当前输入再切换阅读模式'); return; }
    try { localStorage.setItem('mp-reading', next ? '1' : '0'); } catch { }
    if (next) toast('已进入阅读模式：Esc 或右上角胶囊退出');
    else toast('已退出阅读模式');
  }
  // 退出胶囊：工具栏在阅读态是藏起来的，所以必须留一条看得见的出口
  (function installReadingPill() {
    /* 【排版美化·2026-10-09】右上角改成**一簇**：上＝排版美化开关，下＝退出阅读模式。
       位置在视口右上角、正文列之外（"不挡阅读位置"）；容器 pointer-events:none，
       只有按钮自己可点，簇里的空隙不挡正文点击。 */
    const cluster = document.createElement('div');
    cluster.className = 'mp-read-cluster';
    const typoBtn = document.createElement('div');
    typoBtn.className = 'mp-typography-btn';
    typoBtn.onclick = () => toggleTypography();
    cluster.appendChild(typoBtn);
    const pill = document.createElement('div');
    pill.className = 'mp-reading-exit';
    pill.onclick = () => toggleReading(false);
    cluster.appendChild(pill);
    document.body.appendChild(cluster);
    applyTypography();
    document.addEventListener('keydown', (e) => {
      /* 【#35·2026-10-18 实测缺陷】Esc 出口判据必须读**本窗口**的阅读态（dataset），
         不能读跨窗口共享的 localStorage 偏好：另一窗口按 Esc 会把全局键写成 '0'，
         本窗口仍停在阅读态（dataset='1'/readOnly=true），却从此按 Esc 无反应（focused-51 实测）。
         全局键只负责"新窗口启动时继承偏好"（applyReading 在 boot 时读一次）。 */
      if (e.key === 'Escape' && document.documentElement.dataset.mpReading === '1') { toggleReading(false); e.preventDefault(); }
    }, true);
    applyReading(window.mpEngine?._view()?.state.readOnly ?? readingOn());
  })();

  function dialog(title, bodyHtml, onClose = null) {
    const h = host(); if (!h) return;
    closeDlg();
    dlgEl = document.createElement('div');
    dlgEl.className = 'mp-dlg';
    armPanel(dlgEl, onClose);
    dlgEl.innerHTML = `<span class="close">✕</span><h3>${title}</h3>${bodyHtml}`;
    const panel = dlgEl;
    const closeBtn = dlgEl.querySelector('.close');
    closeBtn.setAttribute('role', 'button');
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.tabIndex = 0;
    closeBtn.onclick = () => closePanel(panel, true);
    closeBtn.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); closeBtn.click(); } };
    h.appendChild(dlgEl);
  }
  async function about() {
    let info = { name: 'MarkPilot', version: '', platform: navigator.platform };   // 版本一律以 mpHost.info() 为准；兜底留空，不显示错版本
    try { if (window.mpHost && window.mpHost.info) info = await window.mpHost.info(); } catch { }
    const nav = navigator.userAgent.replace(/^Mozilla\/5\.0 /, '');
    dialog('关于 MarkPilot', `
      <p><b>MarkPilot</b> ${info.version || ''}</p>
      <p class="k">Typora 手感的即时渲染 Markdown 编辑器：公式点开即改、复制出去就是 Markdown 源码、中文输入法安全。</p>
      <p class="k">运行时：${nav.slice(0, 120)}</p>
      <p class="k">内核：CodeMirror 6 + KaTeX　·　渲染与源码同面，不切预览。</p>`);
  }
  async function help() {
    const cfg = keyConfig();
    const rows = Object.entries(cfg).map(([a, c]) => `<tr><td>${({ bold: '加粗', italic: '斜体', underline: '下划线', strike: '删除线', code: '行内代码', inlineMath: '行内公式', blockMath: '块公式', codeBlock: '代码块', quote: '引用', list: '无序列表', save: '保存', outline: '大纲', export: '导出 HTML', footnote: '脚注（插入/跳转）' })[a] || a}</td><td><span class="mp-key">${c.replace('Mod', 'Ctrl')}</span></td></tr>`).join('');
    dialog('帮助 · 快捷键', `
      <p class="k">快捷键可在「编辑器设置 → 快捷键」里点键位直接改。</p>
      <table>${rows}</table>
      <p class="k" style="margin-top:10px">脚注：正文上标点一下就跳到对应定义；定义左侧的 ↩ 回到**本次触发的那一处**引用（同一条脚注被引用多次也不会串位）。新增脚注定义写在文末；文中已有的定义保持原位置不动。Ctrl+Alt+Enter 在引用/定义上跳转与返回，Alt+点击上标可只改源码。</p>
      <p class="k" style="margin-top:10px">表格：在表格内右键可插入/移动/删除行列、复制表格到 Excel。键位 —— Enter（下移一格，末行补行）、Shift+Enter（格内换行）、Tab / Shift+Tab（逐格前后，跨行）、Ctrl+E（选格）、Ctrl+A（格→行→列→整表→全篇）、Ctrl+Enter（下插行）、Ctrl+Shift+Enter（上插行）、Alt+↑/↓（上移/下移该行）、Alt+←/→（左移/右移该列，**移动**）、Ctrl+Alt+←/→（插列，**新增**）、Ctrl+Shift+Backspace（删行）、Ctrl+Alt+Delete（删列）。</p>
      <p class="k">公式：光标进公式会展开源码并浮出预渲染预览；点渲染体任意位置可精确落位。行中段直接打 $$…$$，收笔会自动独占一行。</p>
      <p class="k">复制：选中含公式/表格的内容，剪贴板里是标准 Markdown 源码，粘到 Typora/Obsidian/GitHub 都能正常渲染。</p>`);
  }
  const SHORTCUT_NAMES = { bold: '加粗', italic: '斜体', underline: '下划线', strike: '删除线', code: '行内代码', inlineMath: '行内公式', blockMath: '块公式', codeBlock: '代码块', quote: '引用', list: '无序列表', save: '保存文件', outline: '大纲面板', export: '导出 HTML', footnote: '脚注（插入/跳转）' };
  /** 快捷键表：设置页与独立的快捷键弹层共用**同一份行模板**（按钮可键盘激活）。 */
  function shortcutRowsHtml(cfg = keyConfig()) {
    return Object.entries(cfg).map(([a, c]) =>
      `<tr><td>${SHORTCUT_NAMES[a] || a}</td><td><button type="button" class="mp-key" data-a="${a}" title="点击修改「${SHORTCUT_NAMES[a] || a}」的快捷键" aria-label="更改「${SHORTCUT_NAMES[a] || a}」的快捷键">${showCombo(c)}</button></td></tr>`).join('');
  }
  /** 录入器：在同一面板里把键位按钮变成录制态；Esc 取消、退格恢复默认，完成后仍留在原面板。 */
  function bindShortcutTable(root) {
    const lifecycle = panelLifecycles.get(root) || panelLifecycles.get(dlgEl);
    if (!lifecycle) return;
    root.querySelectorAll('.mp-key[data-a]').forEach((el) => {
      el.onclick = () => {
        lifecycle.recording?.();
        el.classList.add('editing'); el.textContent = '按下组合键…';
        const finish = () => {
          el.classList.remove('editing'); el.textContent = showCombo(keyConfig()[el.dataset.a]);
          document.removeEventListener('keydown', onKey, true);
          lifecycle.cleanup.delete(finish); lifecycle.recording = null;
        };
        const onKey = (e) => {
          e.preventDefault(); e.stopPropagation();
          if (e.key === 'Escape') { finish(); return; }
          /* 【普查实测·2026-10-10】改前：任何 keydown 都当场落定 ⇒ 真实按 Ctrl+Shift+Y 时，
             第一个事件是 Control，于是组合被记成单键 'Mod'（后续按键再没人接）。
             现在：**纯修饰键不落定**，继续等真正的那个键（此时修饰位仍按着，comboOf 能拿到完整组合）。 */
          const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'AltGraph', 'Meta', 'OS', 'CapsLock', 'NumLock', 'ScrollLock', 'Fn']);
          if (MODIFIER_KEYS.has(e.key)) {
            const shown = e.key === 'Control' ? 'Ctrl' : (e.key === 'Meta' ? 'Win' : e.key);
            el.textContent = '按下组合键…（已按 ' + shown + '，请继续按主键）';
            return;                                    // 不摘监听、不落定
          }
          if (e.key === 'Backspace') { setKey(el.dataset.a, DEFAULT_KEYS[el.dataset.a]); el.textContent = showCombo(DEFAULT_KEYS[el.dataset.a]); }
          else {
            const combo = comboOf(e);
            /* 【#46·2026-10-18 实测缺陷 M5】① 无 Ctrl/Alt 的纯字符键落定后会被高优先级 keymap
               全局吞掉（实测录 bold=b 后正文打 b 得到 "****"）；② 与别的动作重复的组合会静默
               压掉那个动作（同键位两条绑定，对象序靠前的一条永久生效）⇒ 两种都当场拒绝并要求重录。 */
            const hasMod = e.ctrlKey || e.metaKey || e.altKey;
            const isFn = /^F([1-9]|1[0-9]|2[0-4])$/.test(combo);
            if (!hasMod && !isFn) { toast('快捷键需要 Ctrl / Alt 等修饰键（纯字母会吞掉正文输入）'); return; }
            const dup = Object.entries(keyConfig()).find(([a, c]) => a !== el.dataset.a && c === combo);
            if (dup) { toast('该组合键已绑定「' + (SHORTCUT_NAMES[dup[0]] || dup[0]) + '」，请换一个'); return; }
            setKey(el.dataset.a, combo); el.textContent = showCombo(combo);
          }
          finish();
        };
        lifecycle.cleanup.add(finish); lifecycle.recording = finish;
        document.addEventListener('keydown', onKey, true);
      };
    });
  }
  /** 外部 API 用的独立弹层；设置页的「快捷键」域直接用同一份模板与录入器，不依赖本弹层。 */
  function shortcutDialog() {
    dialog('快捷键设置', `<p class="k">点右侧键位后按下新组合键（Esc 取消，退格恢复默认）。</p><table id="mp-keys">${shortcutRowsHtml()}</table>`);
    if (dlgEl) bindShortcutTable(dlgEl);
  }

  /* ── 表格快捷键（与 v2.3.3 的教训对齐：绝不用 Ctrl+= / Ctrl+-，那两条让给缩放） ──
   * 【A1 上下文分派】不在表格里一律 `return false`，**让给默认键位**（表外 Ctrl+Enter 仍是"插空行"），
   * 也不再弹"光标不在表格内"那句提示 —— 否则表外每次按都挨一句。
   * 【A1 优先级】用 `Prec.high`：`basicSetup` 的默认键位（`Mod-Enter`=insertBlankLine、
   * `Mod-[`=indentLess…）本来排在前面，**同优先级先到先得**，不提优先级我们的绑定永远轮不到
   * （真机实测：表里 Ctrl+Enter 插的是空行，把表劈成两张）。 */
  const inTableNow = () => {
    try { const v = getView(); return !!(v && tableAt(v.state.selection.main.head)); } catch { return false; }
  };
  const tableKey = (op) => () => (inTableNow() ? tableOp(op) : false);
  /* 【β1】表内**无条件消费**版：守卫拒绝（表头行不能移动 / 已经是第一行）时也必须吃掉这个键 ——
     否则同键的下一条命令（默认键位 moveLineUp/moveLineDown/cursorSyntaxLeft）会接手，
     用户看到的是"提示说不能移动，表格却被改了"。 */
  const moveKey = (op) => () => { if (!inTableNow()) return false; tableOp(op); return true; };
  /* 【字素簇退格·2026-10-10（第三波 weird-chars 族）】CM6 默认退格/Delete 按**码点**删 ⇒
     `e`+U+0301（组合重音）只删掉重音、`👍🏽`（emoji+肤色修饰）只删掉肤色、ZWJ 家庭表情被拆开
     ⇒ 删完留下"半个字形"（族实测：退格后仍有非空可见字形）。这里用 Intl.Segmenter 的 **grapheme**
     粒度把整个字素簇一次删掉。只在"光标贴着簇边界且簇长 > 1 码点"时接管，其余一律 return false
     ⇒ 默认语义（含行首合并行、行尾、有选区）**逐字节不变**。
     成本：只看**光标所在行**的文本（字素簇不跨行）⇒ 与文档总长无关，巨行也不额外扫描。 */
  const mpDelCluster = deleteGrapheme;
  const tableKeys = deps.Prec.high(deps.keymap.of([
    { key: 'Backspace', run: mpDelCluster(-1) },
    { key: 'Delete', run: mpDelCluster(1) },
    /* 【β1】表内 Ctrl+A＝选择递进、Ctrl+E＝选格（Typora 口径）；表外一律 return false ⇒
       原生 selectAll / 用户可改的"行内代码"（DEFAULT_KEYS.code = 'Mod-e'）继续生效，逐字节不变。
       与用户改键是**两个** compartment（本表在 extras 的 Prec.high 层，rebindKeys 改的是 keyCompartment），
       所以用户把 code 改到别的键不会牵动这里；表内固定占 Ctrl+E 是已登记的已知限制。 */
    { key: 'Mod-a', run: () => !!(deps.tableSelect && deps.tableSelect.cycle()) },
    { key: 'Mod-e', run: () => !!(deps.tableSelect && deps.tableSelect.selectCell()) },
    /* 【β1·移动行列】Alt+方向＝移动（Typora 口径），与下面的 Ctrl+Alt+左右（插列）**并存**（Q19）。
       表外一律 return false ⇒ Alt+↑/↓ 仍是 moveLineUp/Down、Alt+←/→ 仍是按语法单元移动，逐字节不变。
       ⚠️ 表内**必须无条件消费掉**（moveKey 而不是 tableKey）：守卫拒绝时若 return false，
       同一个 run 数组里的下一条命令会接手（Alt+↑ ⇒ moveLineUp 交换两条源码行 ⇒ 表头被移出表格）。
       "拒绝 + toast" 的语义是"这一次按键什么都不做"，不是"把键让给别人"。 */
    { key: 'Alt-ArrowUp', run: moveKey('row-move-up') },
    /* 【排版美化·2026-10-09】一键切换段落断行方式（浏览器两端对齐 ⇄ Knuth–Plass 整段最优）。
       不在表内语义里，无条件消费掉这次按键（preventDefault 由 CM6 keymap 默认行为处理）。 */
    { key: 'Mod-Alt-k', run: () => { toggleTypography(); return true; } },
    { key: 'Alt-ArrowDown', run: moveKey('row-move-down') },
    { key: 'Alt-ArrowLeft', run: moveKey('col-move-left') },
    { key: 'Alt-ArrowRight', run: moveKey('col-move-right') },
    { key: 'Mod-Enter', run: tableKey('row-below') },
    { key: 'Mod-Shift-Enter', run: tableKey('row-above') },
    { key: 'Mod-Alt-ArrowLeft', run: tableKey('col-left') },
    { key: 'Mod-Alt-ArrowRight', run: tableKey('col-right') },
    { key: 'Mod-Shift-Backspace', run: tableKey('row-delete') },
    { key: 'Mod-Alt-Delete', run: tableKey('col-delete') },
  ]));

  /* ── 工具栏按钮路由（toolbar.js 里所有点击先过这里；返回 true 表示已处理） ──
     【入口收敛·2026-11-16】偏好类 id 不再各开弹层：主题配色 / 明暗 / 字体 / 页面 / 界面 /
     阅读配色 / 快捷键全部落到「编辑器设置」的对应域。这些 id 保留路由，外部调用与右键菜单的
     契约不变；岛上可见槽位由 toolbar.js 的 ITEMS 决定。 */
  function toolbarClick(id, anchor, opts = {}) {
    return window.mpEngine.commands.run(() => toolbarCommand(id, anchor, opts), { focus: 'control' });
  }
  function toolbarCommand(id, anchor, opts = {}) {
    switch (id) {
      case 'outline': toggleOutline(anchor); return true;
      case 'emoji': openEmoji(anchor); return true;
      case 'theme-settings': settingsDialog('theme'); return true;
      /* 明暗切换位于工具岛，外部命令/快捷键沿用同一实现：
         直接复用工具栏动作表里的同一份实现（不另写第二套）。 */
      case 'theme-toggle': return TOOLBAR_ACTIONS['theme-toggle'] ? (TOOLBAR_ACTIONS['theme-toggle'](getView()), true) : false;
      case 'more': openMore(anchor, opts); return true;
      case 'split': {
        // 双开（形态 B）：主视图＝渲染编辑面，从视图＝同一份文档的只读源码。实例由 boot() 挂到 window.mpSplit。
        const s = window.mpSplit;
        if (!s) return true;
        s.toggle();
        if (anchor && anchor.classList) anchor.classList.toggle('is-active', s.isOpen());
        return true;
      }
      case 'document-export': exportDialog(); return true;
      /* 【发布面板】微信/知乎/静态文档的选目标 + 预览 + 复制/草稿（与导出面板同一入口族）。 */
      case 'publish-panel': openPublishPanel(opts && opts.target); return true;
      case 'publish-wechat': openPublishPanel('wechat'); return true;
      case 'publish-zhihu': openPublishPanel('zhihu'); return true;
      case 'surface-settings': settingsDialog('interface'); return true;
      case 'reading-mode': toggleReading(); return true;
      case 'reading-palette': settingsDialog('reading'); return true;
      case 'fullscreen': {
        // 桌面版：壳层切全屏；插件（iframe 未授权 allowfullscreen）如实说明，不假装成功。
        const h = window.mpHost;
        if (h && typeof h.toggleFullscreen === 'function') {
          h.toggleFullscreen().then((r) => { if (r && r.ok) toast(r.fullscreen ? '已进入全屏（再点退出）' : '已退出全屏'); else toast('全屏切换失败：' + ((r && r.error) || '未知错误')); }).catch(() => { });
        } else toast('全屏需要桌面版（当前宿主是 iframe，未授权 allowfullscreen）');
        return true;
      }
      case 'shortcut-settings': shortcutDialog(); return true;
      /* 【task-3·C2】图片按钮只有一种语义：弹原生文件选择器（低频的"从浏览器打开"在「更多」里）。
         ⚠️ 这里必须**同步 return true**：toolbarClick 一旦改成 async，两个调用点的
         `if (window.mpExtras.toolbarClick(…)) return;` 会拿到 Promise（恒真）⇒ 提前 return
         ⇒ 纯 ACTIONS 类按钮（粗体/斜体…）的兜底 `ACTIONS[item.id](view)` **永不执行** ⇒ 整条工具栏废掉。
         所以异步活在本分支内 detach，同步把 true 交回去。 */
      case 'upload': {
        pickAndInsertImages().catch((e) => toast('插入图片失败：' + ((e && e.message) || e)));
        return true;
      }
      /* 【脚注】岛上 x¹ 按钮的唯一实现：插入 / 跳到定义 / 返回引用三态由 runFootnote 判定
         （与正文上标、定义回链共用 footnotes-view.js 的导航）。 */
      case 'footnote': runFootnote(); return true;
      /* 【AI 润色选区】稳定 action id（宿主/壳层菜单用）。选区必须在到达这里之前恢复
         （见 bodyMenu 的 savedSel）；无选区时内核自己提示，这里不重复。 */
      case 'ai-rewrite': openAiRewrite(); return true;
      default: return false;
    }
  }
  /* 【菜单键盘走位·2026-11-16】菜单项是 div + tabindex：Enter/Space 激活，
     上下/Home/End 在项间移动。键盘激活会留一个来源标记，供下一步弹层决定是否接焦点。 */
  function bindMenuKeyboard(panel, el) {
    el.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        el.dataset.mpKeyActivate = '1';
        el.click();
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return;
      event.preventDefault();
      const items = [...panel.querySelectorAll('.mp-pop-item')];
      if (!items.length) return;
      const at = items.indexOf(el);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : (at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    });
  }
  function focusFirstMenuItem(panel) {
    setTimeout(() => { try { if (panel.isConnected) panel.querySelector('.mp-pop-item')?.focus({ preventScroll: true }); } catch { /* 面板已关 */ } }, 0);
  }
  function openEmoji(anchor) {
    openPop(anchor, (p) => {
      const t = document.createElement('div'); t.className = 'mp-pop-title'; t.textContent = '常用表情'; p.appendChild(t);
      const g = document.createElement('div'); g.className = 'mp-emoji-grid';
      for (const e of EMOJI) { const b = document.createElement('button'); b.textContent = e; b.onclick = () => { insertText(e); closePop(); }; g.appendChild(b); }
      p.appendChild(g);
    });
  }
  /* 【更多·2026-11-16】只留三类：尚未常驻的文档操作、唯一的「编辑器设置」、帮助/关于。
     单入口的组不再写同名小标题：用分隔线分组，避免“设置／编辑器设置”“帮助／帮助”两行重复。
     格式命令、阅读模式、导出都已在岛上；主题/字体/页面/界面/阅读配色/快捷键全部收进设置页。 */
  function openMore(anchor, opts = {}) {
    openPop(anchor, p => {
      /* 「更多」专属的稳定类名：密度收敛只认它（见样式段的 mp-pop-more 一组），
         别在别处按结构或文案去挑面板。 */
      p.classList.add('mp-pop-more');
      p.classList.add('mp-pop-keep');
      p.setAttribute('role', 'menu');
      p.setAttribute('aria-label', '更多');
      const heading = label => { const el = document.createElement('div'); el.className = 'mp-pop-title'; el.setAttribute('role', 'presentation'); el.textContent = label; p.appendChild(el); };
      const sep = () => { const el = document.createElement('div'); el.className = 'mp-pop-sep'; el.setAttribute('role', 'separator'); p.appendChild(el); };
      const add = (label, fn, hint = '', id = '') => {
        const el = document.createElement('div'); el.className = 'mp-pop-item'; el.tabIndex = 0; el.setAttribute('role','menuitem');
        /* 稳定 id：键鼠探针按 id 定位菜单项（不按文案挑，文案以后可能微调）。 */
        if (id) el.dataset.mpMenu = id;
        el.innerHTML = `<span>${label}</span><span class="k">${hint}</span>`;
        el.onclick = () => { closePop(); fn(el); };
        bindMenuKeyboard(p, el);
        p.appendChild(el);
      };
      heading('文档');
      add('重新加载', reloadDoc, '从磁盘重读', 'reload');
      add('图片操作…', el => openImageActions(anchor, { keyboard: el.dataset.mpKeyActivate === '1' }), '网址 / 批量转换', 'images');
      /* 【已移除重复项·2026-11-27】此处原有一条与正文右键菜单完全重复的
         「AI 润色选区…」入口。按本轮要求删除：AI 润色只保留**真实选区右键**的
         explicit 动作与宿主 action（见 bodyMenu 与宿主命令分发）。 */
      /* 【发布入口·2026-11-25】与工具栏「导出 → 发布预览与复制…」同一个面板：
         选目标（微信/知乎/静态文档）、预览、复制、发草稿。不新开分隔线（保持两条分隔线的定稿）。 */
      add('发布预览与复制…', () => openPublishPanel('wechat'), '微信 / 知乎 / 静态文档', 'publish');
      sep();
      add('编辑器设置…', () => settingsDialog('general'), '主题 / 页面 / 阅读 / 快捷键', 'settings');
      sep();
      add('帮助', help, '', 'help'); add('关于', about, '', 'about');
      /* 鼠标打开不抢首项焦点（否则会出现无意义的蓝色焦点框）；键盘打开才接。 */
      if (opts.keyboard) focusFirstMenuItem(p);
    });
  }
  function openImageActions(anchor, opts = {}) {
    openPop(anchor, p => {
      p.setAttribute('role', 'menu');
      p.setAttribute('aria-label', '图片操作');
      const title = document.createElement('div'); title.className = 'mp-pop-title'; title.setAttribute('role', 'presentation'); title.textContent = '图片操作'; p.appendChild(title);
      /* 只留图片**操作**；图片保存偏好已在「编辑器设置 → 图片」，不在这里重复。 */
      for (const [label, action] of [['从网址插入图片…', openImageFromUrl], ['内联全部图片', inlineAllImages], ['抽出到 assets', extractImagesToAssets]]) {
        const el = document.createElement('div'); el.className = 'mp-pop-item'; el.textContent = label; el.tabIndex = 0; el.setAttribute('role', 'menuitem');
        el.onclick = () => { closePop(); action(); };
        bindMenuKeyboard(p, el);
        p.appendChild(el);
      }
      if (opts.keyboard) focusFirstMenuItem(p);
    });
  }
  function insertText(text) {
    const v = getView(); if (!v) return;
    const r = v.state.selection.main;
    /* 【#36·2026-10-18 实测缺陷】原事务没有 userEvent ⇒ tableSelInputGuard 的门禁
       「!(isUserEvent("input") || isUserEvent("delete"))」直接放行，行级/整表级选择下
       一个表情会把**整行/整表源码**替换掉（focused-52：| a1 | a2 | → 😀，表被劈开）。
       补 input.emoji：既进守卫的 input 族（与键入同语义、落进格内容起点），
       又不匹配历史的 joinable 正则（input.type|delete）⇒ 撤销仍是单独一组（CAND-5 口径）。 */
    v.dispatch({ changes: { from: r.from, to: r.to, insert: text }, selection: { anchor: r.from + text.length }, userEvent: 'input.emoji' });
    v.focus();
  }

  /* ── 粘贴（Q2 口径）──────────────────────────────────────────────────────────
   * 今天**没有任何粘贴处理**：格内粘多行会把管道塞进一格 ⇒ 表格被切开、焦点掉 BODY、Ctrl+Z 也救不回。
   * 这里按"先看内容再决定"：格内单行 ⇒ 交回默认（行为不变）；格内多行/表格 ⇒ 拒绝 + 提示；
   * 文档里 TSV / markdown 管道表 / 剪贴板 HTML <table> ⇒ 生成 markdown 表；单行 HTML 行内格式 ⇒ 白名单转 markdown。
   * 挂 document（capture）：活动格的覆盖层挂在 body 上，CM6 的处理器（挂 contentDOM）根本收不到它的粘贴。 */
  function clipboardCodeText(node) {
    if (node.nodeType === 3) return node.nodeValue;
    if (node.nodeType !== 1) return '';
    if (node.tagName === 'BR') return '\n';
    return [...node.childNodes].map(clipboardCodeText).join('');
  }
  function htmlInlineNodesToMd(nodes, inLabel = false, inherited = '') {
    const runs = [];
    function append(text, style, probe = null) {
      if (!text) return;
      const prior = runs.at(-1);
      if (prior && prior.style === style && !prior.probe && !probe) prior.text += text;
      else runs.push({text, style, probe});
    }
    function visit(child, inherited) {
      if (child.nodeType === 3) {
        const text = child.nodeValue.replace(/\s+/g, ' ');
        append(inLabel ? text.replace(/[\\[\]]/g, '\\$&') : text, inherited);
        return;
      }
      if (child.nodeType !== 1) return;
      const tag = child.tagName, style = clipboardStyle(child, inherited);
      const formula = clipboardFormula(child);
      if (formula !== null) { append(formula, formula.startsWith('\n') ? '' : style); return; }
      if (tag === 'BR') { append('  \n', ''); return; }
      if (tag === 'IMG') {
        const src = child.getAttribute('src') || '';
        const alt = (child.getAttribute('alt') || '').replace(/[\[\]]/g, '');
        if (src) append('![' + alt + '](' + src + ')', style, /^data:image\//i.test(src) ? '![](image)' : null);
        return;
      }
      if (tag === 'CODE') {
        const text = clipboardCodeText(child).replace(/\r\n?|\n/g, ' ');
        const {open, close} = codeSpanMarkers(text);
        if (text) append(open + text + close, style);
        return;
      }
      if (tag === 'A') {
        const label = htmlInlineNodesToMd(child.childNodes, true, style);
        append('[' + label + '](' + anchorDestination(child.getAttribute('href') || '') + ')', '');
        return;
      }
      for (const node of child.childNodes) visit(node, style);
    }
    for (const node of nodes) visit(node, inherited);
    return serializeClipboardRuns(runs);
  }
  function htmlInlineNodeToMd(child) {
    return htmlInlineNodesToMd([child]);
  }
  function htmlInlineToMd(node, inLabel = false, inherited = '') {
    return htmlInlineNodesToMd(node.childNodes, inLabel, clipboardStyle(node, inherited));
  }
  const HTML_BLOCKS = 'h1,h2,h3,h4,h5,h6,p,div,section,article,main,aside,header,footer,figure,figcaption,address,ul,ol,li,blockquote,hr,pre,table,dl,dt,dd';
  function anchorDestination(href) {
    let depth = 0, underflow = false;
    for (let i = 0; i < href.length; i++) {
      const code = href.charCodeAt(i);
      if (code === 92) { i++; continue; }
      if (code === 40) depth++;
      else if (code === 41) { if (depth === 0) { underflow = true; break; } depth--; }
    }
    return (/\s/.test(href) || underflow || depth !== 0) && !/[<>\r\n]/.test(href) ? '<' + href + '>' : href;
  }
  function blockAnchorSegments(a) {
    const segments = []; let inline = [];
    const flush = () => {
      if (inline.some(n => n.nodeType === 1 || (n.nodeType === 3 && n.nodeValue.trim()))) segments.push({ nodes: inline });
      inline = [];
    };
    for (const n of a.childNodes) {
      if (n.nodeType === 8) continue;
      if (n.nodeType === 1 && (n.tagName === 'P' || n.tagName === 'DIV') && !n.querySelector(HTML_BLOCKS)) { flush(); segments.push({ block: n }); continue; }
      if (n.nodeType === 1 && (n.matches(HTML_BLOCKS) || n.querySelector(HTML_BLOCKS))) return null;
      if (n.nodeType === 1 || n.nodeType === 3) inline.push(n);
      else return null;
    }
    flush();
    return segments.length && segments.some(s => s.block) ? segments : null;
  }
  function blockAnchorMd(a, href, inherited) {
    const segments = blockAnchorSegments(a);
    if (!segments) return null;
    const dest = anchorDestination(href);
    const style = clipboardStyle(a, inherited);
    return segments.map(s => (s.block ? htmlInlineToMd(s.block, true, style) : htmlInlineNodesToMd(s.nodes, true, style)).trim())
      .filter(label => label.length > 0).map(label => '[' + label + '](' + dest + ')').join('\n\n');
  }
  /* 一个 DOM 按 childNodes 顺序转换；表格在原位置输出，包装层和裸文本也保序。 */
  function htmlRichToMd(body, inherited = '') {
    const blocks = [], inline = [], style = clipboardStyle(body, inherited);
    const flush = () => {
      const text = htmlInlineNodesToMd(inline, false, style).trim();
      if (text) blocks.push(text);
      inline.length = 0;
    };
    for (const el of body.childNodes) {
      if (el.nodeType !== 1) { inline.push(el); continue; }
      const T = el.tagName;
      const math = el.localName === 'math' || (el.classList?.contains('katex') || el.classList?.contains('katex-display')) && el.querySelector('math');
      if (math || !el.matches(HTML_BLOCKS) && !el.querySelector(HTML_BLOCKS)) {
        inline.push(el); continue;
      }
      flush();
      if (T === 'TABLE') {
        if (el.caption) blocks.push(htmlRichToMd(el.caption, clipboardStyle(el, style)));
        const complex = el.querySelector?.('table,[rowspan]:not([rowspan="1"]),[colspan]:not([colspan="1"])');
        blocks.push(complex ? structuredClipboardTable(el, style) : rowsToMdTable(tableRowsFromElement(el, style)));
      }
      else if (/^H[1-6]$/.test(T)) blocks.push('#'.repeat(Number(T[1])) + ' ' + htmlInlineToMd(el, false, style).trim());
      else if (T === 'UL' || T === 'OL') {
        const items = [...el.children].filter(c => c.tagName === 'LI');
        const startsBlock = (li) => {
          for (const node of li.childNodes) {
            if (node.nodeType === 3) { if (node.nodeValue.trim()) return false; continue; }
            if (node.nodeType === 8) continue;
            if (node.nodeType !== 1) continue;
            if (node.matches(HTML_BLOCKS) || node.querySelector(HTML_BLOCKS)) return true;
            if (!htmlInlineNodeToMd(node).trim()) continue; // empty inline wrappers contribute no prefix
            return false;
          }
          return false;
        };
        const formatItem = (li, marker, kind) => {
          const content = htmlRichToMd(li, clipboardStyle(el, style));
          if (!content) return marker.trimEnd();
          if (kind === 'native') {
            if (startsBlock(li)) {
              return marker.trimEnd() + '\n' + content.split('\n').map((line) => ' '.repeat(marker.length) + line).join('\n');
            }
            return marker + content.replace(/\n/g, '\n' + ' '.repeat(marker.length));
          }
          if (startsBlock(li) || content.includes('\n')) {
            return marker.trimEnd() + '\n\n' + content.split('\n').map((line) => '> ' + line).join('\n');
          }
          return marker + content;
        };
        if (T === 'UL') {
          blocks.push(items.map((li) => formatItem(li, '- ', 'native')).join('\n'));
        } else {
          const parseAttr = (raw) => {
            if (raw == null) return null;
            const m = /^[\t\n\f\r ]*([+-]?)([0-9]+)/.exec(String(raw));
            if (!m) return null;
            const d = m[2].replace(/^0+/, '');
            if (!d) return '0';
            return (m[1] === '-' ? '-' : '') + d;
          };
          const isNeg = (s) => s[0] === '-';
          const mag = (s) => isNeg(s) ? s.slice(1) : s;
          const inc = (d) => {
            const a = d.split(''); let i = a.length - 1;
            while (i >= 0) { if (a[i] !== '9') { a[i] = String(Number(a[i]) + 1); return a.join(''); } a[i] = '0'; i--; }
            return '1' + a.join('');
          };
          const dec = (d) => {
            const a = d.split(''); let i = a.length - 1;
            while (i >= 0) { if (a[i] !== '0') { a[i] = String(Number(a[i]) - 1); const out = a.join('').replace(/^0+/, ''); return out || '0'; } a[i] = '9'; i--; }
            return '0';
          };
          const step = (s, delta) => {
            const n = isNeg(s), d = mag(s);
            if (delta > 0) return n ? (dec(d) === '0' ? '0' : '-' + dec(d)) : inc(d);
            return n ? '-' + inc(d) : (d === '0' ? '-1' : dec(d));
          };
          const reversed = el.hasAttribute('reversed');
          const nums = [];
          let cur = parseAttr(el.getAttribute('start'));
          if (cur == null) cur = reversed ? String(items.length) : '1';
          const delta = reversed ? -1 : 1;
          for (const li of items) {
            const v = parseAttr(li.getAttribute('value'));
            if (v != null) cur = v;
            nums.push(cur);
            cur = step(cur, delta);
          }
          const native = !reversed && nums.length > 0 && nums.every((s) => !isNeg(s) && mag(s).length <= 9)
            && nums.every((s, i) => i === 0 || s === step(nums[i - 1], 1));
          if (native) {
            blocks.push(items.map((li, i) => formatItem(li, nums[i] + '. ', 'native')).join('\n'));
          } else {
            blocks.push(items.map((li, i) => formatItem(li, nums[i] + String.fromCharCode(92) + '. ', 'fallback')).join('\n\n'));
          }
        }
      } else if (T === 'BLOCKQUOTE') blocks.push(htmlRichToMd(el, style).split('\n').map(line => '> ' + line).join('\n'));
      else if (T === 'HR') blocks.push('---');
      else if (T === 'PRE') {
        const codeEl = [...el.children].find(c => c.tagName === 'CODE');
        const classes = [...(el.classList || []), ...(codeEl ? codeEl.classList : [])];
        let lang = '';
        for (const cls of classes) {
          const m = /^(?:language|lang)-([^\s`]+)$/u.exec(cls);
          if (m) { lang = m[1]; break; }
        }
        const text = clipboardCodeText(el);
        // Keep surrounding rich blocks, but don't fence a diagram twice.
        const diagram = !lang && pastedMermaidBlock(text);
        if (diagram) { blocks.push(diagram); continue; }
        let run = 0, maxRun = 0;
        for (const ch of text) { if (ch === '`') { run++; if (run > maxRun) maxRun = run; } else run = 0; }
        const fence = '`'.repeat(Math.max(3, maxRun + 1));
        const suffix = text === '' ? '' : (text.endsWith('\n') ? '' : '\n');
        blocks.push(fence + lang + '\n' + text + suffix + fence);
      }
      else if (T === 'A') {
        const href = el.getAttribute('href') || '';
        const blockMd = blockAnchorMd(el, href, style);
        blocks.push(blockMd == null ? htmlRichToMd(el, style) : blockMd);
      } else blocks.push(htmlRichToMd(el, style));
    }
    flush();
    return blocks.filter((b) => b.length).join('\n\n');
  }
  function structuredClipboardTable(table, inherited) {
    const tableStyle = clipboardStyle(table, inherited);
    const entries = Array.from(table.rows, tr => {
      const rowStyle = clipboardStyle(tr, clipboardStyle(tr.parentElement, tableStyle));
      return Array.from(tr.cells, cell => ({
        text: htmlRichToMd(cell, rowStyle).trim(), width: cell.colSpan, height: cell.rowSpan,
      }));
    });
    // A nested table is a separate logical table. Expanding huge/malformed
    // spans could invent columns or inflate one cell into megabytes. Describe
    // the authored rows and spans without discarding surrounding content.
    const outline = () => entries.map((cells, i) => {
      const values = cells.map((cell, j) => {
        const spans = [cell.height === 0 ? '跨到本组末行' : cell.height > 1 ? '跨' + cell.height + '行' : '',
          cell.width > 1 ? '跨' + cell.width + '列' : ''].filter(Boolean);
        const label = '单元格 ' + (j + 1) + (spans.length ? '（' + spans.join('、') + '）' : '');
        return '  - ' + label + '　' + cell.text.replace(/\n/g, '\n    ');
      });
      return ['- 第 ' + (i + 1) + ' 行', ...values].join('\n');
    }).join('\n');
    if (table.querySelector('table')) return outline();
    const grid = [], ranges = [], occupied = [];
    const authored = entries.reduce((n, row) => n + row.length, 0);
    const limit = Math.min(32000, Math.max(256, authored * 8));
    const rows = Array.from(table.rows);
    let slots = 0, groupEnd = 0;
    for (let r = 0; r < entries.length; r++) {
      if (r >= groupEnd) {
        groupEnd = r + 1;
        while (groupEnd < rows.length && rows[groupEnd].parentElement === rows[r].parentElement) groupEnd++;
      }
      const line = [];
      for (const cell of entries[r]) {
        while (occupied[line.length] > r) line.push('');
        const col = line.length, right = col + cell.width;
        if (slots + right > limit) return outline();
        const bottom = Math.min(groupEnd, cell.height === 0 ? groupEnd : r + cell.height);
        for (let c = col; c < right; c++) {
          if (occupied[c] > r) return outline();
          occupied[c] = bottom;
          line.push(c === col ? cell.text.replace(/\s*\n+\s*/g, '<br>') : '');
        }
        if (right > col + 1 || bottom > r + 1) ranges.push('R' + (r + 1) + 'C' + (col + 1) + ':R' + bottom + 'C' + right);
      }
      slots += line.length;
      grid.push(line.length ? line : ['']);
    }
    if (!grid.length) return '';
    const legend = ranges.length ? '\n\n合并单元格：' + ranges.join('、') : '';
    return rowsToMdTable(grid) + legend;
  }
  function tableRowsFromElement(t, inherited = '') {
    const rows = [];
    const tableStyle = clipboardStyle(t, inherited);
    for (const tr of t.querySelectorAll('tr')) {
      if (tr.closest('table') !== t) continue;
      const group = tr.parentElement === t ? null : tr.parentElement;
      const rowStyle = clipboardStyle(tr, clipboardStyle(group, tableStyle));
      const cells = [...tr.children].filter(cell => cell.tagName === 'TH' || cell.tagName === 'TD').map(cell =>
        htmlRichToMd(cell, rowStyle).trim().replace(/\s*\n+\s*/g, '<br>'));
      if (cells.length) rows.push(cells);
    }
    if (!rows.length) throw new Error('empty HTML table');
    return rows;
  }
  /** 纯文本里的结构化：全行带 Tab（Excel/TSV）或全行以 `|` 起手（markdown 表）。 */
  function tableFromPlain(plain) {
    const lines = String(plain).replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n');
    if (lines.length < 2) return null;
    if (lines.every((l) => l.indexOf('\t') >= 0)) return lines.map((l) => l.split('\t').map((c) => c.trim()));
    if (lines.every((l) => /^\s*\|/.test(l))) {
      /* 【editing-3616】markdown 格文本里已有 `\|` 转义；不还原就交给 rowsToMdTable 会**二次转义**
         （`x \| y` → `x \\| y`）。先还原成 `|`，由 emit 统一转义一次，`a\\|b`（字面反斜杠+管道）
         也逐字节往返。成形表已改走 markdownTableVerbatim 逐字保真，这条只服务
         "无分隔行的管道行 → 自动补分隔行成表"的旧路径。 */
      const rows = lines.map((l) => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|')));
      const body = rows.filter((r) => !(r.length && r.every((c) => /^:?-{2,}:?$/.test(c))));   // 丢掉原表分隔行
      return body.length >= 2 ? body : null;
    }
    return null;
  }
  /** 【editing-3616·纯 markdown 表保真】整块剪贴板文本已是**成形 markdown 表**（表头行 + 紧邻合法
   *  分隔行 + 至少一条数据行，所有行以可选空白+`|` 起手）时返回其原文（仅统一行尾为 \n），
   *  粘贴时逐字插入：`解析→再编码`会二次转义 `\|`（`P(A|B)` 重开渲染成 `P(A∥B)`、代码格多出
   *  `\`，table-plain-before 实测），还会把 `:--- | :---: | ---:` 的对齐冒号洗成无对齐 `---`。
   *  判据与 tableFromPlain / 渲染层 scanTables 同向（表头+紧邻分隔行）；引用区表（行首 `>`）、
   *  TSV、无分隔行的管道行都返回 null，保持原有路径不动。 */
  function markdownTableVerbatim(plain) {
    const lines = String(plain).replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n');
    if (lines.length < 3 || lines.some((l) => !/^\s*\|/.test(l))) return null;
    if (lines.every((l) => l.indexOf('\t') >= 0)) return null;      // TSV 形态仍走原路径
    const sepCells = lines[1].trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim());
    if (!sepCells.length || !sepCells.every((c) => /^:?-{2,}:?$/.test(c))) return null;
    return lines.join('\n');
  }
  function rowsToMdTable(rows) {
    /* IN-C7：13 万行 TSV 用展开参数会抛 Maximum call stack size exceeded，改 reduce。 */
    const cols = rows.reduce((m, r) => Math.max(m, r.length), 0);
    const cellCount = rows.reduce((count, row) => count + row.length, 0);
    const paddingCost = (cols * rows.length - cellCount) * 3;
    const padBody = paddingCost <= Math.min(64 * 1024, Math.max(256, cellCount * 3));
    const pad = (r) => { const c = r.slice(); while (c.length < cols) c.push(''); return c; };
    const line = (cs) => '| ' + cs.map((c) => String(c).replace(/\|/g, '\\|')).join(' | ') + ' |';
    const head = pad(rows[0]);
    return [line(head), '| ' + head.map(() => '---').join(' | ') + ' |', ...rows.slice(1).map((r) => line(padBody ? pad(r) : r))].join('\n');
  }

  /* ══ task-13：读 front-matter 里的 mp-image-mode ══════════════════════════════════════
     盘上**没有**现成的 front-matter 解析器（grep 过），故新写这个最小实现：
       · 只扫**开头那段** `---` 块（不做全文搜 mp-image-mode，避免正文里出现同名文本被误读）；
       · 宽容：键名大小写不敏感、冒号两侧允许多余空白、值可带引号；
       · 未知值 ⇒ 回落 `inline`，**不报错**；
       · **只读不写**（默认不往文档里写 front-matter，与 D 口径一致）。 */
  /** 【task-17】图片策略的**全局偏好**。与 front-matter 的关系（唯一判定顺序，别在别处再判一次）：
   *  **文档 front-matter 写了 `mp-image-mode` ⇒ 以文档为准**；没写 ⇒ 看这份偏好；偏好也没有 ⇒ `assets`。
   *  键名与 front-matter 同名（`mp-image-mode`），便于用户理解"这是同一件事的两个层级"。
   *  【2026-10-09 默认翻面：inline → assets】依据（外部调研，来源见 `.mp-verify/images-research/REPORT.md`）：
   *   · 主流编辑器**没有一家**把 inline 作默认（Typora / Obsidian / VS Code 1.79+ / JetBrains / Zettlr /
   *     MarkText 全部落盘；Zettlr 的默认目录就叫 `assets/`）；base64 在两款常见扩展里都是 opt-in 且默认关；
   *   · **GitHub / GitLab 渲染会剥离 `data:` 图片**（html-pipeline 白名单：`img src` 仅 http/https/相对）
   *     ⇒ 默认内联的文档推上 forge **必裂图**；
   *   · 内联还把一张 1080p 截图变成**一整行 40~270 万字符**：本机实测"该行在视口里"时每键 12.5ms、
   *     在该行内打字 40ms+（`EXEMPT` OPEN-1 第 1 条）；落盘后那一行只剩 `![](assets/x.png)` 几十个字符。
   *  inline **保留为显式选项**（设置面板 / 文档头 `mp-image-mode: inline`），文案里注明平台不渲染。
   *  存量内联文档**不静默改写**：要转换由用户显式执行「抽出到 assets」命令。 */
  const IMG_MODE_KEY = "mp-image-mode";
  function imageModePref() {
    try { return localStorage.getItem(IMG_MODE_KEY) === "inline" ? "inline" : "assets"; } catch { return "assets"; }
  }
  function setImageModePref(v) {
    try { localStorage.setItem(IMG_MODE_KEY, v === "inline" ? "inline" : "assets"); } catch { }
  }
  /* 首启就把**默认值**落进 localStorage：偏好项必须"可见"（设置面板与验收都按 mp-* 键读它），
     不能只靠"缺省即 assets" —— 那样外部无法区分"默认 assets"与"根本没这项设置"。 */
  setImageModePref(imageModePref());

  function imageModeOf(doc) {
    const m = sourceFrontMatter.exec(String(doc || ""));
    if (!m) return imageModePref();          /* 【task-17】没有 front-matter ⇒ 用全局偏好（默认 inline） */
    for (const line of m[1].split(/\r?\n/)) {
      /* 单一的键值行解析：键名大小写不敏感由 k[1].toLowerCase() 判 —— 只留这一条判定路径 */
      const k = /^[ \t]*([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*?)[ \t]*$/.exec(line);
      if (!k) continue;
      if (k[1].toLowerCase() !== "mp-image-mode") continue;
      const v = String(k[2] || "").trim().toLowerCase().replace(/^["']|["']$/g, "");
      return v === "assets" ? "assets" : "inline";
    }
    return imageModePref();                  /* 【task-17】front-matter 在、但没有这个键 ⇒ 同样看偏好 */
  }

  /** 从剪贴板挑**第一张**位图（image/*）；同时报出图片总数以便提示。 */
  function pickClipboardImage(cd) {
    const out = { file: null, n: 0 };
    try {
      const items = cd.items ? Array.from(cd.items) : [];
      for (const it of items) {
        if (it.kind !== "file") continue;
        if (!/^image\//i.test(it.type || "")) continue;
        out.n++;
        if (!out.file) { try { out.file = it.getAsFile(); } catch (e) { } }
      }
      if (!out.file) {
        for (const f of Array.from(cd.files || [])) {
          if (!/^image\//i.test(f.type || "")) continue;
          out.n++;
          if (!out.file) out.file = f;
        }
      }
    } catch (e) { }
    return out;
  }

  const fileToBase64 = (file) => new Promise((res, rej) => {
    const r = new FileReader();
    const timer = setTimeout(() => { r.abort(); rej(new Error('读图超时')); }, 15000);
    r.onload = () => { clearTimeout(timer); const s = String(r.result || ""); const i = s.indexOf(","); res(i >= 0 ? s.slice(i + 1) : s); };
    r.onerror = r.onabort = () => { clearTimeout(timer); rej(new Error("读图失败")); };
    r.readAsDataURL(file);
  });
  let imageInsertionQueue = Promise.resolve();
  async function imageHostCall(promise) {
    let timer;
    try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('图片处理超时')), 15000); })]); }
    finally { clearTimeout(timer); }
  }

  function pasteTextAtRange(state, range, text, blockPaste) {
    const doc = state.doc, headLine = doc.lineAt(range.from), tailLine = doc.lineAt(range.to);
    const empty = range.from === range.to;
    const prevTableRow = empty && headLine.from === range.from && headLine.number > 1 && !!tableSpanOf(state, headLine.number - 1);
    const nextTableRow = empty && tailLine.to === range.to && tailLine.number < doc.lines && !!tableSpanOf(state, tailLine.number + 1);
    const headNl = blockPaste && range.from > 0 && (headLine.from !== range.from || prevTableRow) ? '\n' : '';
    const tailNl = blockPaste && range.to < doc.length && (tailLine.to !== range.to || nextTableRow) ? '\n' : '';
    return headNl + text + tailNl;
  }

  // Shared image storage policy. The caller owns its queue, ticket and commit.
  async function prepareImageFileSource(file, mode, origin, host, current, requireOwner = false) {
    const base64 = await fileToBase64(file);
    if (!base64) throw new Error('图片是空的');
    if (!await current()) return null;
    const mime = /^image\//i.test(file?.type || '') ? file.type : 'image/png';
    const ext = (imageExtension(mime) || '.png').slice(1);
    const inline = 'data:' + mime + ';base64,' + base64;
    let warning = '';
    if (mode === 'assets') {
      if (!origin?.filePath) warning = '文档还没保存到磁盘（Ctrl+S 保存后即可把图落盘到 assets/），本次已内联';
      else if (!host || typeof host.saveImageToAssets !== 'function') warning = 'assets 落盘失败：当前宿主不支持 saveImageToAssets，已改为内联';
      else try {
        const r = await imageHostCall(host.saveImageToAssets({ docPath: origin.filePath, base64, mime, fileName: 'pasted-image.' + ext,
          ...(requireOwner ? {expectedDocumentId:origin.documentId} : {}) }));
        const rel = r && (r.relPath || r.rel);
        const bytes = Math.floor(base64.length * 3 / 4) - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0);
        if (r?.ok === true && rel && r.bytes === bytes) {
          if (!await current()) return null;
          return { src: rel, warning: '' };
        }
        warning = r?.ok === true && rel
          ? 'assets 同名冲突未解决（返回字节数不匹配），已改为内联'
          : 'assets 落盘失败：' + (r?.error || '宿主未返回路径') + '，已改为内联';
      } catch (e) { warning = 'assets 落盘失败：' + (e?.message || e) + '，已改为内联'; }
    }
    if (!await current()) return null;
    return { src: inline, warning };
  }

  function imageTargetError(view, range, sourceText) {
    if (view.state.readOnly) return '当前为阅读模式';
    if (!range) return '插入位置已变化';
    const head = range.head;
    if (tableSpanOf(view.state, view.state.doc.lineAt(head).number)) return '格内不能放图片，请粘到表格外';
    if (inFrontMatter(sourceText ?? view.state.doc.toString(), head)) return '光标在文档头部信息区，请移到正文再粘贴';
    if (codeBlockAt(view.state, head)) return '代码块内不能粘贴图片';
    const spans = view.state.field(mathSpansField, false)?.spans || [];
    if (spans.some(s => head >= s.from && (head < s.to || s.display && head === s.to))) return '公式内不能粘贴图片';
    return '';
  }

  async function imageFileFromSource(src, host, current) {
    let base64, mime;
    if (/^data:/i.test(src)) {
      const comma = src.indexOf(','), meta = src.slice(5, comma);
      if (comma < 0 || !/^image\//i.test(meta)) throw new Error('图片数据格式不支持');
      mime = meta.split(';')[0];
      base64 = /;base64(?:;|$)/i.test(meta) ? src.slice(comma + 1) : btoa(unescape(encodeURIComponent(decodeURIComponent(src.slice(comma + 1)))));
    } else {
      if (!host || typeof host.readFileBase64 !== 'function') throw new Error('当前宿主无法读取粘贴图片');
      let filePath;
      if (/^https?:\/\//i.test(src)) {
        if (typeof host.downloadImageToCache !== 'function') throw new Error('当前宿主无法获取粘贴图片');
        const got = await imageHostCall(host.downloadImageToCache({ url: src }));
        if (!await current()) return null;
        if (!got?.ok) throw new Error(got?.error || '获取图片失败');
        filePath = got.cachePath || got.absPath;
      } else if (/^file:/i.test(src)) {
        const url = new URL(src);
        filePath = decodeURIComponent(url.pathname);
        if (url.hostname && url.hostname !== 'localhost') filePath = '//' + url.hostname + filePath;
        else if (/^\/[A-Za-z]:/.test(filePath)) filePath = filePath.slice(1);
      } else throw new Error('粘贴图片缺少可读取的完整地址');
      const got = await imageHostCall(host.readFileBase64(filePath));
      if (!await current()) return null;
      if (!got?.ok || !/^image\//i.test(got.mime || '')) throw new Error(got?.error || '粘贴来源不是图片');
      base64 = got.base64; mime = got.mime;
    }
    const raw = atob(base64), bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
    return new File([bytes], 'pasted-image', { type: mime });
  }

  function pasteRichImages(view, htmlDoc) {
    if (view.state.selection.ranges.length !== 1) { toast('含图片的粘贴请只选择一个正文位置'); return; }
    const issue = imageTargetError(view, view.state.selection.main);
    if (issue) { toast(issue); return; }
    const body = htmlDoc.body.cloneNode(true), images = [...body.querySelectorAll('img')].filter(img => !img.closest?.('math'));
    const prefix = 'MP_PASTE_IMAGE_' + crypto.randomUUID().replace(/-/g, '') + '_';
    const originals = images.map((image, i) => {
      const src = image.getAttribute('src') || '', token = prefix + i + '_END';
      image.setAttribute('src', token);
      return { image, src, token };
    });
    const hasText = !!body.textContent.trim();
    try {
      const template = htmlRichToMd(body);
      if (originals.some(({ token }) => template.split(token).length !== 2)) throw new Error('图片所在格式暂不支持');
    } catch (e) { toast('未粘贴：' + (e?.message || e)); return; }
    const ticket = reserveImageInsertion(view);
    if (!ticket) { toast('当前无法插入图片'); return; }
    const host = window.mpHost, mode = imageModeOf(view.state.doc.toString());
    const originRequest = host && typeof host.docInfo === 'function'
      ? imageHostCall(host.docInfo()).catch(() => null) : Promise.resolve(null);
    const work = imageInsertionQueue.then(async () => {
      const origin = await originRequest;
      const current = async () => {
        if (getView() !== view || !ticket.current()) return false;
        if (origin && host && typeof host.docInfo === 'function') {
          const now = await imageHostCall(host.docInfo()).catch(() => null);
          if (!now || now.filePath !== origin.filePath || now.documentId !== origin.documentId) return false;
        }
        return !!ticket.current();
      };
      const canceled = () => toast('插入位置或文档已变化，图片粘贴已取消');
      const warnings = [];
      let missing = 0;
      for (const { image: element, src } of originals) {
        if (!await current()) { canceled(); return; }
        let prepared;
        try {
          const file = await imageFileFromSource(src, host, current);
          if (!file || !await current()) { canceled(); return; }
          prepared = await prepareImageFileSource(file, mode, origin, host, current);
          if (!prepared) { canceled(); return; }
        } catch {
          if (!await current()) { canceled(); return; }
          const alt = (element.getAttribute('alt') || '').trim();
          const label = alt ? '【图片：' + alt + '】' : '【图片】';
          if (/[\\*_~$\x60!\[\]<>|]/.test(alt)) {
            // An unreadable picture's alt is literal text, including inside a
            // link label. Serialize it through the existing code-span encoder.
            const literal = element.ownerDocument.createElement('code');
            literal.textContent = label;
            element.replaceWith(literal);
          } else element.replaceWith(label);
          missing++;
          continue;
        }
        element.setAttribute('src', prepared.src);
        if (prepared.warning) warnings.push(prepared.warning);
        const image = new Image(); let timer;
        try {
          image.src = imageSource(prepared.src);
          try { await Promise.race([image.decode(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('图片解码超时')), 10000); })]); } catch { /* Keep the exact source and the existing visible failure state. */ }
        } finally { clearTimeout(timer); image.src = ''; }
      }
      if (!await current()) { canceled(); return; }
      const finalIssue = imageTargetError(view, ticket.current());
      if (finalIssue) { toast('图片粘贴已取消：' + finalIssue); return; }
      if (missing === originals.length && !hasText) { toast('图片无法读取，原选区已保留'); return; }
      if (missing) warnings.push(missing + ' 张图片无法读取，已保留文字说明');
      const text = htmlRichToMd(body);
      const insert = pasteTextAtRange(view.state, ticket.current(), text, !!body.querySelector(HTML_BLOCKS));
      if (ticket.commit(insert, 'input.paste')) toast(warnings.length ? [...new Set(warnings)].join('；') : '已粘贴富文本和图片');
    }).catch(e => toast('未粘贴：' + (e?.message || e))).finally(() => ticket.cancel());
    imageInsertionQueue = work;
    return work;
  }

  /** 【唯一图片插入路径】粘贴（task-13）/ 选文件（task-3 C2）/ 从浏览器取回（task-3 C2）全部汇到这里。
   *  **策略只由内部的 imageModeOf(doc) 决定**（inline / assets）⇒ 改策略只改这一个函数（task-17），
   *  别在 upload / download / paste 各写一份分支（分叉了就会出现"粘的是 assets、选文件是 inline"）。
   *  @param file  File/Blob（只需 .type，且能被 FileReader 读）
   *  @param total 来源张数（>1 时提示"已插入第 1 张"）
   *  @param userEvent 撤销栈里的动作名 —— **必须与实际来源一致**（用户在撤销提示里看得见）：
   *                   粘贴 "input.paste" / 选文件 "input.upload" / 从浏览器 "input.download" */
  async function insertImageFile(file, total = 1, userEvent = "input.paste", reserved = null) {
    /* 【外部预留票据·2026-10-17 实测缺陷】"从网址插入图片"要等下载（实测 2.5s），改前占票发生在
       下载**之后** ⇒ 用户在这段时间里选中一段正文，图片就把那段正文替换掉（实测 ALPHA 消失）。
       允许调用方在发起请求时就占票、并把票传进来；任何提前返回都要把这张票撤回（否则留下幽灵插入位）。 */
    const abandonReserved = () => { if (reserved) { try { reserved.cancel(); } catch { /* 忽略 */ } } };
    const v = getView();
    if (!v || v.state.readOnly) { abandonReserved(); toast('当前无法插入图片'); return; }
    const target = reserved ? reserved.current() : v.state.selection.ranges.length === 1 ? v.state.selection.main : null;
    const issue = imageTargetError(v, target);
    if (issue) { abandonReserved(); toast(issue); return; }
    const ticket = reserved || reserveImageInsertion(v);
    if (!ticket) { abandonReserved(); toast('请只选择一个插入位置再粘贴图片'); return; }
    const mode = imageModeOf(v.state.doc.toString());
    const host = window.mpHost;
    const originRequest = host && typeof host.docInfo === 'function'
      ? imageHostCall(host.docInfo()).catch(() => null) : Promise.resolve(null);
    const mime = /^image\//i.test((file && file.type) || "") ? file.type : "image/png";
    const work = imageInsertionQueue.then(async () => {
    if (!ticket.current()) return;
    const origin = await originRequest;
    const sameOrigin = async () => {
      if (getView() !== v || !ticket.current()) return false;
      if (origin && host && typeof host.docInfo === 'function') {
        const now = await imageHostCall(host.docInfo()).catch(() => null);
        if (!now || now.filePath !== origin.filePath || now.documentId !== origin.documentId) return false;
      }
      return !!ticket.current();
    };
    const canceled = () => toast('插入位置或文档已变化，图片插入已取消');
    if (!await sameOrigin()) { canceled(); return; }
    // Warm the widget's exact URL before committing its native scroll request.
    // A decode failure still uses the existing visible image failure state.
    const insert = async (md, src) => {
      let image = new Image(), timer;
      try {
        image.src = imageSource(src);
        try {
          await Promise.race([image.decode(), new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('图片解码超时')), 10000);
          })]);
        } catch { /* Keep the real source and let the widget show a failure. */ }
        if (!await sameOrigin()) { canceled(); return false; }
        const issue = imageTargetError(v, ticket.current());
        if (issue) { toast('图片插入已取消：' + issue); return false; }
        return ticket.commit(md, userEvent);
      } finally {
        clearTimeout(timer);
        image.src = '';
        image = null;
      }
    };
    const more = total > 1 ? "（剪贴板里有 " + total + " 张，已粘贴第 1 张）" : "";
    const prepared = await prepareImageFileSource(file, mode, origin, host, sameOrigin);
    if (!prepared) { canceled(); return; }
    if (await insert('![](' + prepared.src + ')', prepared.src)) {
      toast(prepared.warning ? prepared.warning + more : (mode === 'assets' && !prepared.src.startsWith('data:') ? '已存入 assets 并插入图片' : '已插入图片') + more);
    }
    }).catch(e => { toast('插入图片失败：' + (e?.message || e)); }).finally(() => ticket.cancel());
    imageInsertionQueue = work;
    return work;
  }

  /** 位图粘贴入口：**唯一**粘贴专有动作是 preventDefault（保住"不落默认行为"），其余全部委托给共享 helper。 */
  async function pasteImageFile(event, file, total) {
    event.preventDefault();
    return insertImageFile(file, total);
  }

  /* ── task-3（C1 / C2）新增：可复用输入框 · 重新加载 · 图片的两条取回路径 ────────────── */

  /** 可复用单行输入（沿用 dialog() 骨架 + .mp-dlg 一族的视觉）。本仓**没有**专用输入类名，
   *  故输入框按同族内联样式写，不新增全局样式类（免得一个输入框弹窗长得跟设置弹窗不一样）。
   *  @returns {Promise<string|null>} 取消 ⇒ null（与"确认了空串"区分开） */
  function promptLine({ title, placeholder = '', value = '', okText = '确定' }) {
    return new Promise((resolve) => {
      let settled = false;
      const settle = value => { if (!settled) { settled = true; resolve(value); } };
      dialog(title, '<p><input class="mp-line-input" type="text" style="width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid var(--mp-border);border-radius:6px;background:transparent;color:var(--mp-fg);font:inherit" placeholder="' + placeholder + '" value="' + value + '"></p>'
        + '<p style="text-align:right;margin-top:12px"><button class="mp-key" data-ok>' + okText + '</button></p>', () => settle(null));
      const inp = dlgEl && dlgEl.querySelector('input.mp-line-input');
      if (!inp) { resolve(null); return; }
      const panel = dlgEl;
      inp.focus(); inp.select();                 // 默认聚焦 + 全选：用户可直接覆盖
      const done = (val) => { settle(val); closePanel(panel, true); };
      dlgEl.querySelector('[data-ok]').onclick = () => done(inp.value);
      inp.addEventListener('keydown', (ev) => {
        /* 【#50·2026-10-18 实测缺陷 M4】IME 组字中的 Enter/Esc 只负责上屏/取消候选，不能当提交：
           改前不查 isComposing ⇒ 实测组字 "ni" 时按回车上屏直接关框并把半截 "ni" 当地址提交
           （toast「请输入 http(s) 开头的图片地址」，组字结果丢失）。与搜索框同一口径。 */
        if (ev.isComposing || ev.keyCode === 229) return;
        if (ev.key === 'Enter') { ev.preventDefault(); done(inp.value); }
        else if (ev.key === 'Escape') { ev.preventDefault(); done(null); }   // dialog() 没有全局 Esc，这里自带
      });
    });
  }

  /** 「重新加载」：调壳侧 file:reload 重新读盘并灌回编辑器（引擎无任何读盘能力，只能由壳做）。
   *  【为什么这里**不**清空撤销栈、**不**手动挪光标】引擎侧 setValue 用的是"最小 diff 中段替换"：
   *   ① 外部改动以 addToHistory:false 应用 ⇒ 它根本不是历史项 ⇒ Ctrl+Z 永远动不了外部改动
   *      （"盘上外改守恒"）—— 所以"撤销一下就把外改冲掉"这条数据丢失路径**并不存在**；
   *   ② 用户原有的撤销分支经最小 ChangeSet 映射**存活**（全量替换会让它们塌缩成零长 no-op）；
   *   ③ 光标交给 CM6 原生位置映射（上方插 9 字时列仍精确保持），**优于手动钳位**。
   *  ⇒ 本函数只负责"发起 + 如实报结果"，一行重置代码都不要加。 */
  async function reloadDoc() {
    const h = window.mpHost;
    if (!h || typeof h.reload !== 'function') { toast('重新加载需要桌面版'); return; }
    /* 【先落盘，再重载】渲染侧 host.js 的保存是 **500ms 去抖**（SAVE_DEBOUNCE_MS）⇒
       编辑后立刻点「重新加载」，那半秒里的改动会被"以磁盘为准"的重载**静默顶掉**（实测到一次）。
       冲一次待落盘的保存就没有这个窗口：冲完磁盘即最新 ⇒ 重载回来仍是用户刚写的内容；
       冲不下去（保存失败）⇒ 文档仍脏 ⇒ 壳侧的确认框（默认取消）才真正有意义。 */
    try {
      const r = await window.mpReloadDocument({ origin: 'toolbar' });
      if (r && r.ok) toast('已重新加载文件内容');
      else if (r && r.canceled) { /* 用户取消：静默（别弹"失败"误导） */ }
      else toast((r && r.error) || '重新加载失败');
    } catch (e) { toast('重新加载失败：' + ((e && e.message) || e)); }
  }

  /** 把壳侧给的**绝对路径**读成 File/Blob（与粘贴同形状）⇒ 汇入唯一插入路径。
   *  壳侧 file:readBase64 返回 { ok, base64, bytes, mime, path }。 */
  async function imageFileFromPath(p, current = () => true) {
    const h = window.mpHost;
    if (!h || typeof h.readFileBase64 !== 'function') { toast('读取图片需要桌面版'); return null; }
    let r = null;
    try { r = await h.readFileBase64(p); } catch (e) { if (current()) toast('读取图片失败：' + ((e && e.message) || e)); return null; }
    if (!current()) return null;
    if (!r || r.ok === false || !r.base64) { toast('读取图片失败：' + ((r && r.error) || p)); return null; }
    const mime = r.mime || 'image/png';
    const bin = atob(r.base64);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    const name = String(p).split(/[\\/]/).pop() || 'image';
    try { return new File([buf], name, { type: mime }); }
    catch (e) { const b = new Blob([buf], { type: mime }); b.name = name; return b; }
  }

  function imageRequestOrigin() {
    const v = getView(), engine = window.mpEngine, ticket = engine?.commands?.capture();
    if (!v || !ticket) { toast('请先完成当前输入，再插入图片'); return null; }
    // Dialog focus and typing change intent serials. Preserve this document's
    // identity while allowing normal edits and the existing insertion behavior.
    return () => getView() === v && window.mpEngine === engine && engine.commands.valid(ticket, { source: false, intent: false });
  }
  const imageRequestCanceled = () => toast('插入位置或文档已变化，图片插入已取消');

  // The desktop window owns file drops before CodeMirror's native drop handler.
  // A fixed, pointer-transparent caret previews this exact CM position. The
  // selection (including selected text elsewhere) remains unchanged.
  let dropMarker = null, dropFrame = 0, dropTimer = 0, dropDoc = null, dropText = null;
  function clearImageDrop() {
    cancelAnimationFrame(dropFrame);
    clearTimeout(dropTimer);
    dropFrame = dropTimer = 0;
    dropMarker?.remove();
    dropMarker = dropDoc = dropText = null;
  }
  function imageDropHit(v, event) {
    const pos = imageDropSurface(v, event);
    if (pos == null || document.documentElement.dataset.mpReading === '1') return null;
    if (dropDoc !== v.state.doc) { dropDoc = v.state.doc; dropText = dropDoc.toString(); }
    const hit = imageDropPlacement(v, pos, event.clientY, syntaxTree(v.state).topNode);
    return hit && !imageTargetError(v, EditorSelection.cursor(hit.pos), dropText) ? hit : null;
  }
  function previewImageDrop(event) {
    const types = Array.from(event.dataTransfer.items || []).filter(i => i.kind === 'file').map(i => i.type);
    if (!types.length || !types.every(t => imageExtension(t))) { clearImageDrop(); return 'copy'; }
    const v = getView(), hit = imageDropHit(v, event);
    if (!hit) { clearImageDrop(); return 'none'; }
    cancelAnimationFrame(dropFrame);
    dropFrame = requestAnimationFrame(() => {
      if (getView() !== v || v.state.doc !== dropDoc) { clearImageDrop(); return; }
      let left,top,width,height;
      if (hit.kind === 'paragraph') {
        const content = v.contentDOM.getBoundingClientRect(), scroll = v.scrollDOM.getBoundingClientRect();
        left = Math.max(content.left,scroll.left); top = hit.markerY - 1;
        width = Math.min(content.right,scroll.right) - left; height = 2;
        if (width <= 0 || top < scroll.top || top >= scroll.bottom) { clearImageDrop(); return; }
      } else {
        const rect = v.coordsAtPos(hit.pos);
        if (!rect || rect.bottom <= rect.top) { clearImageDrop(); return; }
        left = rect.left; top = rect.top; width = 2; height = rect.bottom - rect.top;
      }
      if (!dropMarker) {
        dropMarker = document.createElement('span');
        dropMarker.setAttribute('aria-hidden','true');
        dropMarker.className = 'mp-file-drop-caret';
        dropMarker.style.cssText = 'position:fixed;pointer-events:none;width:2px;background:var(--mp-primary,currentColor);z-index:100';
        document.body.appendChild(dropMarker);
      }
      dropMarker.dataset.kind = hit.kind;
      Object.assign(dropMarker.style,{left:left+'px',top:top+'px',width:width+'px',height:height+'px'});
    });
    clearTimeout(dropTimer);
    dropTimer = setTimeout(clearImageDrop, 750);
    return 'copy';
  }
  function receiveImageDrop(event, files) {
    clearImageDrop();
    const batch = inspectDrop(files);
    if (!batch) return false;
    if (batch.error) { toast(batch.error); return true; }
    if (!event.isTrusted || files.some(f => !window.mpHost?.pathForFile?.(f))) {
      toast('请从文件管理器拖入本地图片'); return true;
    }
    const currentDocument = imageRequestOrigin();
    if (!currentDocument) return true;
    const v = getView(), placement = imageDropHit(v, event);
    clearImageDrop();
    if (!placement) { toast('请把图片拖到可编辑的正文位置'); return true; }
    const ticket = reserveImageInsertionAt(v, placement.pos);
    if (!ticket) { imageRequestCanceled(); return true; }
    const mode = imageModeOf(v.state.doc.toString()), host = window.mpHost;
    const originRequest = imageHostCall(host.docInfo()).catch(() => null);
    const work = imageInsertionQueue.then(async () => {
      const origin = await originRequest;
      // Both filePath and documentId matter for unsaved documents and Save As.
      const current = async () => {
        if (!origin || origin.documentId == null || !currentDocument() || !ticket.current() || v.state.readOnly) return false;
        const now = await imageHostCall(host.docInfo());
        return currentDocument() && !!ticket.current() && !v.state.readOnly &&
          now && now.documentId === origin.documentId && now.filePath === origin.filePath;
      };
      const parts = [], warnings = new Set();
      // Check every real file as image content before persisting any of the batch.
      // A Blob URL is only used for <img> decoding and is always revoked.
      for (const file of batch.images) {
        if (!await current()) { imageRequestCanceled(); return; }
        const url = URL.createObjectURL(file), image = new Image();
        try { image.src = url; await imageHostCall(image.decode()); }
        finally { image.removeAttribute('src'); URL.revokeObjectURL(url); }
      }
      for (const file of batch.images) {
        if (!await current()) { imageRequestCanceled(); return; }
        const prepared = await prepareImageFileSource(file, mode, origin, host, current, true);
        if (!prepared) { imageRequestCanceled(); return; }
        parts.push('![](' + prepared.src + ')');
        if (prepared.warning) warnings.add(prepared.warning);
      }
      if (!await current()) { imageRequestCanceled(); return; }
      const issue = imageTargetError(v, ticket.current());
      if (issue) { toast(issue); return; }
      const md = droppedImageMarkdown(v.state.doc, ticket.current().from, placement.kind, parts, syntaxTree(v.state).topNode);
      if (md == null) { imageRequestCanceled(); return; }
      if (ticket.commit(md, 'input.drop'))
        toast(warnings.size ? [...warnings].join('；') : '已插入 ' + parts.length + ' 张图片');
    });
    imageInsertionQueue = work.catch(e => toast('拖入图片失败：' + (e?.message || e)))
      .finally(() => ticket.cancel());
    return true;
  }


  /** 【C2·单一语义】图片按钮只做一件事：弹**原生文件选择器**（壳侧 image:pick 现成，壳零改动）。
   *  取回的每张都走 insertImageFile ⇒ 策略 / assets 回落 / 字节守卫与粘贴**完全同源**。
   *  ⚠️ 本函数是 async，但**调用点必须保持同步**（见 toolbarClick 的 case 'upload' 注释）。 */
  async function pickAndInsertImages() {
    const h = window.mpHost;
    if (!h || typeof h.pickImages !== 'function') { toast('插入图片需要桌面版'); return; }
    const current = imageRequestOrigin();
    if (!current) return;
    // Own the source range before either the picker or file IO yields. Forks
    // retain that mapped range and selected-file order, regardless of focus.
    const reserved = reserveImageInsertion(getView());
    if (!reserved) { toast('请只选择一个插入位置再插入图片'); return; }
    const tickets = [reserved];
    try {
    let r;
    try { r = await h.pickImages({ multiple: true }); }
    catch (error) { if (current()) toast('读取图片失败：' + (error?.message || error)); else imageRequestCanceled(); return; }
    if (!current()) { imageRequestCanceled(); return; }
    if (!r || r.canceled) return;
    const list = (r.files || []).filter(Boolean);
    if (!list.length) return;
    for (let i = 1; i < list.length; i++) tickets.push(reserved.fork());
    let ok = 0;
    for (const [index, p] of list.entries()) {
      const ticket = tickets[index];
      if (!ticket?.current()) { imageRequestCanceled(); return; }
      const f = await imageFileFromPath(p, current);
      if (!current()) { imageRequestCanceled(); return; }
      if (!f) { ticket.cancel(); continue; }
      await insertImageFile(f, list.length, 'input.upload', ticket);
      if (!current()) { imageRequestCanceled(); return; }
      ok++;
    }
    if (!ok) toast('没有可插入的图片');
    } finally {
      for (const ticket of tickets) ticket?.cancel();
    }
  }

  /** 「从浏览器打开」：弹地址输入 → **主进程代取**（渲染进程零网络）→ 取回后走同一条插入路径。
   *  【为什么不再需要"二选一"对话框】取回方式不同（选文件 / 按 URL 取），**插入路径只有一个**。 */
  async function openImageFromUrl() {
    const current = imageRequestOrigin();
    if (!current) return;
    const url = await promptLine({ title: '从浏览器打开图片', placeholder: 'https://…/image.png', okText: '获取' });
    if (!current()) { imageRequestCanceled(); return; }
    if (url == null) return;                      // 取消（与"确认了空串"不同：空串在下面被拦住）
    const u = String(url).trim();
    if (!u) { toast('请输入图片地址'); return; }
    if (!/^https?:\/\//i.test(u)) { toast('请输入 http(s) 开头的图片地址'); return; }
    const h = window.mpHost;
    if (!h || typeof h.downloadImageToCache !== 'function') { toast('该功能需要桌面版'); return; }
    /* 【发起时就占票·2026-10-17 实测缺陷】下载是异步的（实测 2.5s）；改前占票在下载完成后才发生
       ⇒ 用户在等待期间选中的一段正文会被 `![](...)` 顶掉并随自动保存落盘（实测 `ALPHA` 消失）。
       这里在**第一个 await 之前**按"用户刚按下获取时的选区"占票；下载/读文件失败一律撤票。 */
    const vNow = getView();
    const reserved = vNow ? reserveImageInsertion(vNow) : null;
    if (!reserved) { toast('请只选择一个插入位置再插入图片'); return; }
    let r = null;
    try { r = await h.downloadImageToCache({ url: u }); } catch (e) { reserved.cancel(); if (current()) toast('获取图片失败：' + ((e && e.message) || e)); else imageRequestCanceled(); return; }
    if (!current()) { reserved.cancel(); imageRequestCanceled(); return; }
    if (!r || r.ok === false) { reserved.cancel(); toast('获取图片失败：' + ((r && r.error) || '未知错误')); return; }
    const src = r.absPath || r.cachePath;
    const f = src ? await imageFileFromPath(src, current) : null;
    if (!current()) { reserved.cancel(); imageRequestCanceled(); return; }
    if (!f) { reserved.cancel(); toast('获取图片失败：宿主未返回可用路径'); return; }
    await insertImageFile(f, 1, 'input.download', reserved);
  }

  /* ── task-17：图片策略的两条**批量**命令 ────────────────────────────────────────
     共同契约（与 7.4 的判据一一对应）：
       · **一次 dispatch 改完整篇** ⇒ 一次 Ctrl+Z 就能整体回退（不是撤 N 次）；
       · **http(s) 外链一律不动**（渲染进程零网络，拉不下来就保持原样，且如实报数量）；
       · **往返幂等**：inline → assets → inline 后源码与第一次 inline **逐字节相同**
         （关键是不重新编码：落盘写原字节、内联读回同一 mime ⇒ base64 不变）；
       · 两条命令都**只改图片的 target**，alt 与其余文本一字不动。 */

  function scanImageRefs(text) {
    const spans = getView()?.state.field(mathSpansField, false)?.spans || [];
    return scanSourceImageRefs(text).filter(ref => !inFrontMatter(text, ref.imageFrom)
      && !spans.some(span => ref.imageFrom < span.to && ref.imageTo > span.from));
  }

  /** 文档所在目录（相对路径的基准）；无路径 ⇒ null。 */
  async function docDirPath() {
    try {
      const info = await window.mpHost.docInfo();
      const fp = info && info.filePath;
      if (!fp) return null;
      const i = Math.max(fp.lastIndexOf("\\"), fp.lastIndexOf("/"));
      return i > 0 ? fp.slice(0, i) : null;
    } catch { return null; }
  }

  /** 相对/本地路径 → 绝对路径（URL 与 data: 由调用方先排除）。 */
  const absImagePath = (dir, target) => localImagePath(target, dir);

  /** 「内联全部图片」：本地路径 → data URI（外链保持原样）。 */
  async function inlineAllImages() {
    const v = getView(); if (!v) return;
    const current = captureImageDocument(v);
    const h = window.mpHost;
    if (!h || typeof h.readFileBase64 !== "function") { toast("内联图片需要桌面版"); return; }
    const dir = await docDirPath();
    if (getView() !== v || !current()) { toast('文档已变化，图片转换已取消'); return; }
    const refs = scanImageRefs(v.state.doc.toString());
    const changes = []; let remote = 0, failed = 0;
    for (const r of refs) {
      if (/^data:/i.test(r.target)) continue;
      if (/^(?:https?:|\/\/)/i.test(r.target)) { remote++; continue; }   // 外链不动
      const abs = absImagePath(dir, r.target);
      if (!abs) { failed++; continue; }
      let res = null;
      try { res = await h.readFileBase64(abs); } catch (e) { res = null; }
      if (getView() !== v || !current()) { toast('文档已变化，图片转换已取消'); return; }
      if (!res || res.ok === false || !res.base64) { failed++; continue; }
      changes.push({ from: r.from, to: r.to, insert: "data:" + (res.mime || "image/png") + ";base64," + res.base64 });
    }
    if (!changes.length) {
      toast((remote ? ("没有可内联的本地图片（" + remote + " 张外链保持原样）") : "文档里没有可内联的本地图片") + (failed ? "，" + failed + " 张读不到已跳过" : ""));
      return;
    }
    v.dispatch({ changes, userEvent: "input.inline-all-images" });      // 一次 ⇒ 一次撤销
    toast("已内联 " + changes.length + " 张图片"
      + (remote ? "（" + remote + " 张外链保持原样）" : "")
      + (failed ? "，" + failed + " 张读不到已跳过" : ""));
  }

  /** 「抽出到 assets」：data URI → 落盘 assets/ + 改写相对路径。 */
  async function extractImagesToAssets() {
    const v = getView(); if (!v) return;
    const current = captureImageDocument(v);
    const h = window.mpHost;
    if (!h || typeof h.saveImageToAssets !== "function") { toast("抽出图片需要桌面版"); return; }
    let docPath = null;
    try { const info = await h.docInfo(); docPath = info && info.filePath ? info.filePath : null; } catch (e) { docPath = null; }
    if (getView() !== v || !current()) { toast('文档已变化，图片转换已取消'); return; }
    if (!docPath) { toast("请先把文档保存到磁盘，再抽出图片（否则不知道 assets 该放哪）"); return; }
    const refs = scanImageRefs(v.state.doc.toString()).filter((r) => /^data:/i.test(r.target));
    if (!refs.length) { toast("文档里没有可抽出的内联图片"); return; }
    let plans;
    try { plans=planAssetDataImages(refs.map(r=>r.target)); }
    catch(error){toast(error.message);return;}
    const source=v.state.doc;
    const changes = []; let failed = 0, idx = 0;
    for (const r of refs) {
      const plan=plans.get(r.target);
      if (!plan) { failed++; continue; }
      idx++;
      let res = null;
      try { res = await h.saveImageToAssets({ docPath, dataUri:r.target, mime:plan.mime, fileName: "inline-" + idx + plan.ext }); } catch (e) { res = null; }
      if (getView() !== v || !current()) { toast('文档已变化，图片转换已取消'); return; }
      const rel = res && (res.relPath || res.rel);
      if (!res || res.ok === false || !rel || res.bytes!==plan.bytes) { failed++; continue; }
      changes.push({ from:r.imageFrom, to:r.imageTo,
        insert:source.sliceString(r.imageFrom,r.from)+rel+source.sliceString(r.to,r.imageTo) });
    }
    if (!changes.length) { toast("抽出失败：没有一张图片落盘成功"); return; }
    const applied=await deps.applyImageConversion({changes,userEvent:"input.extract-images"});
    if(!applied){toast('图片转换已取消，原文已保留');return;}
    toast("已抽出 " + changes.length + " 张图片到 assets/"
      + (failed ? "（" + failed + " 张失败已跳过）" : ""));
  }

  // Windows HTML clipboard context may surround the selected fragment with
  // whitespace. Read its DOM comment boundaries without trimming its text.
  function clipboardFragment(doc) {
    const walker = doc.createTreeWalker(doc, NodeFilter.SHOW_COMMENT);
    let start = null, node;
    while ((node = walker.nextNode())) {
      if (!start && node.data.trim() === 'StartFragment') start = node;
      else if (start && node.data.trim() === 'EndFragment') {
        const range = doc.createRange();
        range.setStartAfter(start); range.setEndBefore(node);
        const enclosingSource = start.parentElement?.closest('[data-markpilot-source="markdown"]');
        return { node: range.cloneContents(), source: !!enclosingSource?.contains(node) };
      }
    }
    return { node: doc.body, source: false };
  }
  const clipboardFragmentText = doc => clipboardFragment(doc).node.textContent || '';
  // Preserve the selected single value; TABLE may belong only to CF_HTML context.
  function singleCellHtmlValue(htmlDoc, fragment) {
    const root = fragment?.node || htmlDoc?.body;
    if (!root) return null;
    const tables = root.querySelectorAll('table');
    if (tables.length > 1 || root.querySelector('caption,tfoot')) return null;
    const allCells = root.querySelectorAll('td,th');
    const allRows = root.querySelectorAll('tr');
    if (allCells.length > 1 || allRows.length > 1) return null;
    if (allRows.length && (!allCells.length || !allRows[0].contains(allCells[0]))) return null;
    let cell;
    if (tables.length) {
      const table = tables[0];
      if (table.rows.length !== 1 || table.rows[0].cells.length !== 1) return null;
      cell = table.rows[0].cells[0];
    } else {
      if (root === htmlDoc.body) return null;
      const cells = root.querySelectorAll('td,th');
      if (cells.length > 1 || root.querySelectorAll('tr').length > 1) return null;
      cell = cells[0] || root;
    }
    for (const attr of ['rowspan', 'colspan']) {
      const raw = cell.getAttribute?.(attr);
      if (raw != null && Number(raw) !== 1) return null;
    }
    if (cell !== root) {
      const outside = root.cloneNode(true);
      outside.querySelector('td,th').remove();
      if ((outside.textContent || '').trim()) return null;
      const wrappers = new Set(['DIV', 'SPAN', 'TABLE', 'TBODY', 'THEAD', 'TR', 'COLGROUP', 'COL']);
      for (const el of outside.querySelectorAll('*')) if (!wrappers.has(el.tagName)) return null;
    }
    const safe = new Set(['B', 'STRONG', 'I', 'EM', 'CODE', 'DEL', 'S', 'A', 'SPAN']);
    for (const el of cell.querySelectorAll('*')) if (!safe.has(el.tagName)) return null;
    const text = htmlInlineToMd(cell).trim();
    const cellText = String(cell.textContent || '').replace(/\s+/g, ' ').trim();
    return { text, cellText };
  }
  const sourceFlavor = 'application/x-markpilot-markdown';
  // CodeMirror writes its plain-text payload and maintains line-copy state
  // on contentDOM. Add provenance while that same event bubbles, after its
  // clearData(), without changing the native source, linewise or image flavors.
  function markNativeSource(event) {
    const cd = event.clipboardData, view = getView();
    if (!event.isTrusted || !event.defaultPrevented || !view?.contentDOM.contains(event.target) || !cd) return;
    if (!cd.types.includes('text/plain') || cd.types.includes('text/html')) return;
    try { cd.setData(sourceFlavor, '1'); } catch { /* Hosts that only support plain text keep the native payload. */ }
  }
  document.addEventListener('copy', markNativeSource);
  document.addEventListener('cut', markNativeSource);
  document.addEventListener('copy', finishNativeImageTransfer);
  document.addEventListener('cut', finishNativeImageTransfer);
  function onDocPaste(event) {
    const cd = event.clipboardData; if (!cd) return;
    const v = getView(), active = document.activeElement;
    const target = event.composedPath?.()[0] || event.target;
    const inEditor = v && v.hasFocus && v.contentDOM.contains(active) && v.contentDOM.contains(target);
    const cell = active?.closest?.('.mp-cell-overlay-text');
    if (!inEditor && !(cell && cell.contains(target))) return;
    const plain = cd.getData('text/plain') || '';
    const html = cd.getData('text/html') || '';
    let htmlDoc = null;
    if (html) { try { htmlDoc = new DOMParser().parseFromString(html, 'text/html'); } catch { /* 完整纯文本回退 */ } }
    const fragment = htmlDoc ? clipboardFragment(htmlDoc) : null;
    const sourceClipboard = plain !== '' && (cd.getData(sourceFlavor) === '1' ||
      !!fragment && (fragment.source || !!fragment.node.querySelector('[data-markpilot-source="markdown"]')));
    const imageTicket = sourceClipboard && (cd.getData(imageTransferFlavor) ||
      htmlDoc?.querySelector('[data-markpilot-source="markdown"][data-markpilot-image-transfer]')?.getAttribute('data-markpilot-image-transfer'));
    const recoverImages = () => readImageTransfer(imageTicket, plain);
    const unavailableImages = () => toast('无法确认所复制内容（图片/链接）的来源，已保留选区；如需原文请使用纯文本粘贴');
    const htmlHasTable = !!htmlDoc && [...htmlDoc.body.querySelectorAll('table')].some(table => !table.closest('math'));
    const htmlHasMath = !!htmlDoc?.body.querySelector('math');
    const htmlHasImage = !!htmlDoc && [...htmlDoc.body.querySelectorAll('img')].some(img => !img.closest('math'));
    // A bitmap may be an additional representation of a whole text fragment.
    // Even whitespace-only plain text owns its paste. HTML containing prose or
    // a table keeps the rich-text route; an image-only fragment uses the bitmap.
    const htmlHasText = htmlHasTable || !!htmlDoc && !!clipboardFragmentText(htmlDoc).trim();
    if (!plain && !htmlHasText) {
      const picked = pickClipboardImage(cd);
      if (picked.file) { pasteImageFile(event, picked.file, picked.n); return; }
    }
    const bare = plain.replace(/\r?\n$/, '');
    const multi = bare.indexOf('\n') >= 0 || sourceClipboard && /[\r\n]/.test(plain);
    const el = document.activeElement;
    const inCell = !!(el && el.classList && el.classList.contains('mp-cell-overlay-text'));
    if (inCell) {
      if (!sourceClipboard && htmlHasImage) {
        event.preventDefault(); toast('格内不能放图片，请粘到表格外'); return;
      }
      /* ① 多行先拒绝；② 1x1 HTML 单 cell 解包；③ 其余表格仍拒绝。 */
      if (multi) {
        event.preventDefault();
        toast('格内不支持多行粘贴（会把表格切开）—— 请粘到表格外');
        return;
      }
      if (htmlHasTable) {
        if (!sourceClipboard) {
          const single = singleCellHtmlValue(htmlDoc, fragment);
          if (single) {
            const plainText = String(bare || '').replace(/\s+/g, ' ').trim();
            const accepted = !(single.text === '' && plainText !== '') && (!plainText || single.cellText === plainText);
            if (accepted) {
              event.preventDefault();
              if (!single.text) return;                 // empty + empty: no-op, no forceInputType
              el.__mpCellForceInputType = 'insertFromPaste';
              document.execCommand('insertText', false, single.text);
              return;
            }
          }
        }
        event.preventDefault();
        toast('格内不能放表格');
        return;
      }
      if (sourceClipboard) {
        event.preventDefault();
        const moved = imageTicket && recoverImages();
        if (imageTicket && !moved) { unavailableImages(); return; }
        el.__mpCellForceInputType = 'insertFromPaste';
        document.execCommand('insertText', false, moved ? moved.text : plain);
        return;
      }
      // Literal pipes stay visible in the DOM; the cell codec encodes the source.
      /* ③ 单行 HTML 行内格式 ⇒ 白名单转 markdown 标记（Q2 ④） */
      if (htmlDoc) {
        const md = htmlInlineToMd(htmlDoc.body);
        if (md != null && md.replace(/\s+/g, ' ').trim() && md.trim() !== bare.trim()) {
          event.preventDefault();
          el.__mpCellForceInputType = 'insertFromPaste';   /* #60：HTML→MD 转换粘贴单独成撤销组 */
          document.execCommand('insertText', false, md.trim());
          return;
        }
      }
      return;   // 其余：交回默认（单值粘贴行为不变）
    }
    if (!v || !el || !v.contentDOM.contains(el)) return;
    const allRanges = v.state.selection.ranges;
    /* 【第二波·code-fence 缺陷·2026-10-10】代码块内粘贴 TSV / 表格片段会被下面的"建表启发式"
       改写成 Markdown 表（实测 CF-5b：Δ58、插入片段变成 `| name | value |…`、随后 4 行
       `code=false`、toast「已建成 3 行 × 2 列」；CF-5c 同形）。**代码块里的内容应当逐字**，
       且 CF-5e 对照臂证明"粘 TSV 建表"在普通段落是设计特性 ⇒ 缺陷是它在围栏内也建。
       这里在接管之前判一次：光标在未闭合的围栏内 ⇒ **直接放行**（交回默认粘贴＝逐字插入）。 */
    /* 【单一真源·改用引擎渲染到行上的类·2026-10-10】前一版我用"从第 1 行累计抖动围栏"推断
       "光标是否在代码块内"，结果在**普通段落**上也判成围栏内 ⇒ 对照臂 CF-5e（普通段落粘 TSV
       应建表）从 ok 变 off、与围栏内的 CF-5b 互相拉扯（两臂对照已证实）。
       现在直接读引擎**已经算好并渲染到行上**的类（普查读数里就是 `cm-line cm-activeLine mp-code`
       这种形态，活动行始终在视口内 ⇒ 一定拿得到）；取不到时用 elementFromPoint 兜底。 */
    const caretOnCodeLine = () => {
      try {
        const el = document.querySelector('.cm-content .cm-line.cm-activeLine') || document.querySelector('.cm-line.cm-activeLine');
        if (el) return el.classList.contains('mp-code');
        const v0 = getView();
        const c = v0.coordsAtPos(v0.state.selection.main.head);
        const hit = document.elementFromPoint(c.left, Math.max(1, c.top + 2));
        const line = hit && hit.closest ? hit.closest('.cm-line') : null;
        return !!(line && line.classList.contains('mp-code'));
      } catch { return false; }
    };
    if (allRanges.length === 1 && caretOnCodeLine()) return;
    // TeX is literal source. All ranges must belong to one mapped body; a
    // cross-formula or delimiter selection keeps the ordinary rich-text route.
    const mathSpans = v.state.field(mathSpansField, false)?.spans || [];
    const literalRange = range => {
      const code = codeBlockAt(v.state, range.from);
      return !!code && range.to <= code.to || mathSpans.some(span => range.from >= span.from && range.to <= span.to);
    };
    if (allRanges.length > 1 && allRanges.every(literalRange)) {
      if (plain) return; // Native CM owns literal text and history.
      if (htmlDoc?.body.querySelector('img') && !clipboardFragmentText(htmlDoc)) {
        event.preventDefault(); toast('代码或公式中的图片没有可粘贴的纯文本，已保留原选区'); return;
      }
    }
    const inMathBody = mathSpans.some(span => {
      const from = mathSourcePosition(span, 0);
      const to = mathSourcePosition(span, span.tex.length);
      const ranges = v.state.selection.ranges;
      const inBody = ranges.every(range => range.from >= from && range.to <= to);
      /* 定界符行也算 TeX（MTH-04）：$ 行尾粘多行 TSV，旧守卫只认 body，实测表格被写进公式源码、
         块公式被切开。整段 span（含定界符）一律按 TeX 字面处理，不做表格/富文本转换。 */
      const inSpan = ranges.every(range => range.from >= span.from && range.to <= span.to);
      return inBody || inSpan;
    });
    if (inMathBody) {
      if (plain || !htmlDoc) return; // Native CM paste owns text and history.
      const literal = clipboardFragmentText(htmlDoc);
      if (literal) {
        event.preventDefault();
        v.dispatch({ ...v.state.replaceSelection(literal), userEvent: 'input.paste' });
      }
      return;
    }
    if (!sourceClipboard && htmlHasImage && !allRanges.every(literalRange)) {
      event.preventDefault(); pasteRichImages(v, htmlDoc); return;
    }
    const plainBare = String(plain || '').replace(/\r\n?/g, '\n').trim();
    const linesNonEmpty = plainBare ? plainBare.split('\n').filter((l) => l.trim()) : [];
    const plainIsTableOnly = linesNonEmpty.length > 0 && linesNonEmpty.every((l) => /\t/.test(l) || /^\s*\|/.test(l));
    const rows = sourceClipboard ? null : tableFromPlain(plain);
    /* 【editing-3616·纯 markdown 表保真】text/plain 且整块已是成形 markdown 表 ⇒ 逐字保真。
       TSV / 复杂 HTML（convertHtml 臂）/ 应用内部剪贴板（sourceClipboard）不走这里：
       TSV 形态下 markdownTableVerbatim 返回 null，仍走 rowsToMdTable 原路径。 */
    const mdVerbatim = (!sourceClipboard && rows && markdownTableVerbatim(plain)) || null;
    const convertHtml = !sourceClipboard && !!htmlDoc && (htmlHasTable || htmlHasMath || !plainIsTableOnly);
    const plainDiagram = !sourceClipboard && !htmlDoc && allRanges.length === 1 &&
      !literalRange(allRanges[0]) && pastedMermaidBlock(plain);
    if (!convertHtml && !rows && !sourceClipboard && !plainDiagram) return;
    /* 【P0-4·2026-10-10 由"表格日常"普查查出（剪贴板可用后复验为真缺陷）】
       ① 光标停在**表格行内**（但没有格覆盖层，例如点表格左侧空白 / 表头行）时，多行 TSV 会走
          普通块插入 ⇒ **原表被劈开**：实测管道数 `[4,4,4,4,4]` 变成 `[4,4,8,4,4,4]`，
          表头被粘走、分隔行 `---` 被当数据渲染。原来的守卫只判"焦点是否在格覆盖层里"，
          没判光标是否在表格里 ⇒ 这里补上：**与格内一致，拒绝并给同一句提示**。
       ② 插入新表时不做块级前后换行 ⇒ 末行会把正文行剩余文字吞进表格（实测
          `| T4 | T5 | T6 |前置段落。`，屏幕上那句正文消失）⇒ 光标不在行首/行尾时各补一个换行。 */
    /* 【单一实现·2026-10-17 实测缺陷】改前这里自造了一套判据（`trim().startsWith('|') && endsWith('|')`）✗
       ⇒ **带引用前缀**的表（`> | a | b |`）与**省略外侧管道**的表（`a | b` / `--- | ---`）都不算"在表里"
       ⇒ 守卫整条不执行 ⇒ 多行粘贴把原表劈成两半（实测引用区表格粘 2×2 TSV：原表被拆成
       `> | ` 孤立行 + 文末半张表，数据行错位）。本模块早就 import 了 tables.js 的 `tableSpanOf`，
       这里必须用**同一函数**（与渲染层/键位层同源），不再自己数管道。 */
    const inTableAt = (state) => {
      try { return allRanges.some(range => !literalRange(range) && !!tableSpanOf(state, state.doc.lineAt(range.head).number)); } catch { return false; }
    };
    if (inTableAt(v.state) && (multi || htmlHasTable)) {
      event.preventDefault();
      toast('格内不支持多行粘贴（会把表格切开）—— 请粘到表格外');
      return;
    }
    if (sourceClipboard) {
      if (imageTicket) {
        const literalImageRange = range => {
          if (literalRange(range)) return true;
          const line = v.state.doc.lineAt(range.from);
          return range.to <= line.to && inlineCodeSpans(line.text).some(s =>
            range.from >= line.from + s.innerFrom && range.to <= line.from + s.innerTo);
        };
        if (allRanges.every(literalImageRange)) return;
        const moved = recoverImages(), original = plain.replace(/\r\n?/g, '\n');
        if (!moved) { event.preventDefault(); unavailableImages(); return; }
        /* 【同目录≠同一文件】票据的 crossDocument 以真实文件身份判定：同目录两份笔记资源相对
           路径即使不变，搬来的定义仍要按本文档调解标签；只有同一文件的本地复制逐字不动。 */
        const settled = moved.crossDocument ? reconcilePastedDefinitions(moved.text, v.state.doc, allRanges) : moved.text;
        if (settled !== original) {
          event.preventDefault();
          /* 【引用定义随选区搬运】换不冲突标签后单事务插入，一次撤销还原整个粘贴。 */
          applyImageTransfer(v, original, settled === moved.text ? moved : {...moved, text: settled},
            literalImageRange, EditorSelection);
        }
      }
      return; // Unchanged source keeps native CM selection and history semantics.
    }
    let text;
    if (convertHtml) {
      try {
        text = htmlRichToMd(htmlDoc.body);
        if (rows && htmlHasMath && !htmlHasTable && linesNonEmpty.every(line => line.includes('\t'))) {
          // A scientific fragment can carry a separate TSV representation.
          // If it contains other values, do not guess which column owns a formula.
          const visible = htmlDoc.body.cloneNode(true);
          for (const alternate of visible.querySelectorAll('annotation,annotation-xml,[aria-hidden="true"]')) alternate.remove();
          if (visible.textContent.replace(/\s+/g, '') !== plain.replace(/\s+/g, ''))
            text = rowsToMdTable(rows) + '\n\n附带的富文本\n\n' + text;
        }
      }
      catch { text = plain || htmlDoc.body.textContent || ''; }
      if (!text.trim()) text = plain;
    } else if (plainDiagram) text = plainDiagram;
    else text = mdVerbatim || rowsToMdTable(rows);
    if (!text) return;
    event.preventDefault();
    const sel = v.state.selection.main;
    const doc = v.state.doc;
    // A rich selection can also end with a diagram after several paragraphs.
    let endsInDiagram = !!plainDiagram;
    if (convertHtml && allRanges.length === 1 && !literalRange(sel) && /`{3}[ \t]*$/.test(text)) {
      const last = scanFenceLines(text.split('\n')).at(-1);
      endsInDiagram = last?.closeFrom != null && last.to === text.length && /^mermaid$/i.test(last.info);
    }
    if (endsInDiagram) {
      // A caret on the closing fence keeps source mode active. Reuse the
      // next line when possible and keep insertion + caret in one undo step.
      let insert = pasteTextAtRange(v.state, sel, text, true);
      if (text.endsWith('\n') && insert.endsWith(text + '\n')) insert = insert.slice(0, -1);
      let anchor = sel.from + insert.length;
      if (!insert.endsWith('\n')) {
        if (sel.to === doc.length) insert += '\n';
        anchor++;
      }
      v.dispatch({ changes: { from: sel.from, to: sel.to, insert }, selection: { anchor }, userEvent: 'input.paste' });
      return;
    }
    const blockPaste = !!rows || !!htmlDoc?.body.querySelector(HTML_BLOCKS);
    /* 【#40·2026-10-18 实测缺陷 N4】分隔行判据只看"光标在本行首/尾"，不看**相邻行是不是表行**：
       紧贴表格下方行首粘 TSV 时 headNl='' ⇒ 新表直接接在旧表最后一行后；紧贴表格上方行尾时 tailNl=''
       ⇒ 新表直接顶在旧表头前。两种都被渲染成**一张表**（实测 1 表 2 分隔 5 行，分隔行成中段数据行）。
       相邻行是表行时补一个换行隔开。 */
    /* 【#49·2026-10-18 实测缺陷 NX6】多光标粘贴：改前只认 selection.main 并硬设单锚点 ⇒ 两处光标
       粘富文本/TSV 时只有主光标落稿、其余光标被吞（实测 before=2 ⇒ after=1）。这里逐落点写同一份
       内容（每处仍按 #40 的邻行表判据补换行），一次事务 + 多光标恢复；极端重叠时退回单光标路径。 */
    const nlFor = (r) => {
      if (allRanges.length > 1 && literalRange(r)) return String(plain || (htmlDoc ? clipboardFragmentText(htmlDoc) : '')).replace(/\r\n?/g, '\n');
      return pasteTextAtRange(v.state, r, text, blockPaste);
    };
    if (allRanges.length > 1) {
      let spec;
      try {
        spec = v.state.changeByRange(range => {
          const insert = nlFor(range);
          return { changes: { from: range.from, to: range.to, insert }, range: EditorSelection.cursor(range.from + insert.length) };
        });
      } catch { toast('无法粘贴到当前多光标选区'); return; }
      v.dispatch({ ...spec, userEvent: 'input.paste' });
      toast(convertHtml ? '已粘贴富文本' : '已建成 ' + rows.length + ' 行 × ' + rows.reduce((m, r) => Math.max(m, r.length), 0) + ' 列');
      return;
    }
    const ins = nlFor(sel);
    v.dispatch({ changes: { from: sel.from, to: sel.to, insert: ins }, selection: { anchor: sel.from + ins.length }, userEvent: 'input.paste' });
    toast(convertHtml ? '已粘贴富文本' : '已建成 ' + rows.length + ' 行 × ' + rows.reduce((m, r) => Math.max(m, r.length), 0) + ' 列');
  }
  /* 【Ctrl+Shift+V＝原样（纯文本）粘贴·2026-10-10 由普查查出】普查实测它与 Ctrl+V **逐项相同**
     （同样 27 字符 / 3 个 TAB / 同样被改写成表）⇒ 用户想要"原样粘贴"时没有任何出路。
     做法：按下 Ctrl+Shift+V 时置一次标志，**下一次粘贴不接管**（不 preventDefault、不改写），
     直接放行给浏览器默认 ⇒ 逐字落进文档（在代码块里尤其要紧）。标志用完即清，不影响后续粘贴。 */
  let plainPasteOnce = false, plainMenuPaste = null;
  function clearPlainMenuPaste(request = plainMenuPaste) {
    if (!request || plainMenuPaste !== request) return;
    clearTimeout(request.timer);
    document.removeEventListener('pointerdown', clearPlainMenuPasteOnIntent, true);
    document.removeEventListener('keydown', clearPlainMenuPasteOnIntent, true);
    window.removeEventListener('blur', clearPlainMenuPasteOnIntent);
    document.removeEventListener('focusin', clearPlainMenuPasteOnFocus, true);
    plainMenuPaste = null;
  }
  function armPlainMenuPaste(v) {
    const request = { view: v, doc: v.state.doc, selection: v.state.selection, timer: null };
    plainMenuPaste = request;
    document.addEventListener('pointerdown', clearPlainMenuPasteOnIntent, true);
    document.addEventListener('keydown', clearPlainMenuPasteOnIntent, true);
    window.addEventListener('blur', clearPlainMenuPasteOnIntent);
    document.addEventListener('focusin', clearPlainMenuPasteOnFocus, true);
    request.timer = setTimeout(() => clearPlainMenuPaste(request), 2000);
    return request;
  }
  function clearPlainMenuPasteOnIntent() { clearPlainMenuPaste(); }
  function clearPlainMenuPasteOnFocus(e) {
    if (plainMenuPaste && !plainMenuPaste.view.contentDOM.contains(e.target)) clearPlainMenuPaste();
  }
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && String(e.key || '').toLowerCase() === 'v') plainPasteOnce = true;
  }, true);
  const onDocPasteGuarded = (event) => {
    const request = plainMenuPaste;
    clearPlainMenuPaste();
    if (request && event.isTrusted && request.view === getView() &&
        request.doc === request.view.state.doc && request.selection.eq(request.view.state.selection) &&
        request.view.hasFocus && request.view.contentDOM.contains(event.target)) return;
    if (plainPasteOnce) { plainPasteOnce = false; return; }     // 原样粘贴：放行，不做任何改写
    return onDocPaste(event);
  };
  document.addEventListener('paste', onDocPasteGuarded, true);

  /* 【代码块内 Tab·2026-10-10 由"人类常用操作普查"查出】code-fence-daily 族实测：
     代码块内按 Tab **文档零改动**，keydown 到了编辑面却无人消费 ⇒ 浏览器把焦点遍历带走
     （`focusin → BUTTON.mp-tb-item.mp-tb-fold`）；用户体感就是"在代码块里按 Tab 后打字没反应"。
     列表/表格各有自己的 Tab 绑定（lists.js:138、tables.js:397），**代码块这一支从来没有绑定**。
     这里补上：Tab 插两空格（与列表缩进同宽），Shift+Tab 退两格；Shift+Tab 在嵌入环境会被浏览器反向
     焦点遍历劫走（仓里早有这条记录），故同样给 Mod-] / Mod-[ 两个入口。
     判定用"从文首数 ``` / ~~~ 围栏"的纯文本扫描（Tab 是低频操作，不为它引入新的状态依赖）。 */
  const inCodeFence = (state, pos) => {
    return !!codeBlockAt(state, pos);
  };
  const fenceNewline = view => {
    const st = view.state;
    const leadFor = r => {
      const block = codeBlockAt(st, r.from), line = st.doc.lineAt(r.from);
      if (!block || line.from === block.closeFrom || r.to > (block.closeFrom ?? block.to)) return null;
      const lead = quoteLead(line.text, block.depth);
      if (r.from < line.from + lead.off) return null;
      return lead.q + /^[ \t]*/.exec(line.text.slice(lead.off))[0];
    };
    if (st.selection.ranges.some(r => leadFor(r) === null)) return false;
    view.dispatch(st.changeByRange(r => {
      const insert = '\n' + leadFor(r);
      return { changes: { from: r.from, to: r.to, insert }, range: EditorSelection.cursor(r.from + insert.length) };
    }), { scrollIntoView: true, userEvent: 'input' });
    return true;
  };
  /* 【#42·2026-10-18 实测缺陷 NX3】多光标下代码块 Tab 不许让位给焦点遍历：
     所有光标都在代码块内 ⇒ 逐个缩进/反缩进（CM6 自动映射多选区）；任一光标不在围栏 ⇒ 维持原行为。 */
  const fenceIndentMulti = (view, outdent, ranges) => {
    const st = view.state;
    if (!ranges.every((r) => inCodeFence(st, r.head))) return false;
    const changes = [];
    if (ranges.some((r) => !r.empty)) {
      const lines = new Set();
      for (const r of ranges) {
        const first = st.doc.lineAt(r.from), last = st.doc.lineAt(r.to);
        for (let n = first.number; n <= last.number; n++) lines.add(n);
      }
      for (const n of [...lines].sort((a, b) => a - b)) {
        const line = st.doc.line(n);
        const depth = codeBlockAt(st, line.from)?.depth ?? 0;
        const off = quoteLead(line.text, depth).off;
        if (outdent) {
          const body = line.text.slice(off);
          const strip = body.startsWith('  ') ? 2 : (body.startsWith(' ') ? 1 : 0);
          if (strip) changes.push({ from: line.from + off, to: line.from + off + strip, insert: '' });
        } else changes.push({ from: line.from + off, insert: '  ' });
      }
      if (!changes.length) return true;
    } else if (outdent) {
      for (const r of ranges) {
        const line = st.doc.lineAt(r.from);
        const off = quoteLead(line.text, codeBlockAt(st, r.from)?.depth ?? 0).off;
        const body = line.text.slice(off);
        const strip = body.startsWith('  ') ? 2 : (body.startsWith(' ') ? 1 : 0);
        if (strip) changes.push({ from: line.from + off, to: line.from + off + strip, insert: '' });
      }
      if (!changes.length) return true;
    } else {
      for (const r of ranges) changes.push({ from: r.from, insert: '  ' });
    }
    try { view.dispatch(st.update({ changes, userEvent: 'input.indent' })); } catch { return false; }
    return true;
  };
  const fenceIndent = (view, outdent) => {
    const st = view.state;
    if (st.selection.ranges.length !== 1) return fenceIndentMulti(view, outdent, st.selection.ranges);
    if (!inCodeFence(st, st.selection.main.head)) return false;      // 不在代码块 ⇒ 让位给列表/表格/默认行为
    const r = st.selection.main;
    /* 【有选区＝整段缩进/反缩进·2026-10-17 实测缺陷】改前非空选区直接走
       `{from:r.from, to:r.to, insert:'  '}` ⇒ **选中两行代码按 Tab，两行被两个空格替换**：
       实测夹具 ```js\nconst a = 1;\nconst b = 2;\n``` 选中两行按 Tab ⇒ 正文变成 ```js\nc  ;\n```，
       用户选中的代码整段消失（只能 Ctrl+Z 找回）。空选区（折叠光标）路径本来就是对的。
       这里对有选区按**行首**插/剥两空格（引用前缀之后），选区用 ChangeSet.mapPos 映射。 */
    if (!r.empty) {
      const depth = codeBlockAt(st, r.from)?.depth ?? 0;
      const changes = [];
      const first = st.doc.lineAt(r.from), last = st.doc.lineAt(r.to);
      for (let n = first.number; n <= last.number; n++) {
        const line = st.doc.line(n);
        const off = quoteLead(line.text, depth).off;
        if (outdent) {
          const body = line.text.slice(off);
          const strip = body.startsWith('  ') ? 2 : (body.startsWith(' ') ? 1 : 0);
          if (strip) changes.push({ from: line.from + off, to: line.from + off + strip, insert: '' });
        } else {
          changes.push({ from: line.from + off, insert: '  ' });
        }
      }
      if (!changes.length) return true;                              // 反向但都顶格 ⇒ 吃掉按键
      try {
        const tr = st.update({ changes, userEvent: 'input.indent' });
        view.dispatch(tr);
        view.dispatch({ selection: EditorSelection.range(tr.changes.mapPos(r.anchor, 1), tr.changes.mapPos(r.head, 1)) });
      } catch { return false; }
      return true;
    }
    if (outdent) {
      const line = st.doc.lineAt(r.from);
      const off = quoteLead(line.text, codeBlockAt(st, r.from).depth).off;
      const body = line.text.slice(off);
      const strip = body.startsWith('  ') ? 2 : (body.startsWith(' ') ? 1 : 0);
      if (!strip) return true;                                       // 已顶格：吃掉按键，别让焦点跑掉
      view.dispatch({ changes: { from: line.from + off, to: line.from + off + strip, insert: '' }, userEvent: 'input.indent' });
      return true;
    }
    try {
      const at = r.from;
      view.dispatch({
        changes: { from: at, to: r.to, insert: '  ' },
        selection: { anchor: at + 2 },
        userEvent: 'input.indent',
      });
    } catch { return false; }
    return true;
  };
  /* 【Tab 语义·方案 D 的安全阀·2026-10-10（GLM 调研报告第 0 节 ✓）】
     D ＝「有选区 ⇒ 缩进整段；在列表/表格/引用/代码块内 ⇒ 结构缩进；纯光标且在普通段落 ⇒ **焦点遍历**」，
     并**必须**配齐三个焦点出口 ✓（否则等于自造"键盘陷阱"✗，CM6 官方默认不处理 Tab 正是为避开它 ✓）。
     这里补其中的 **Ctrl+M 全局切换** ✓：一键在"Tab 缩进 / Tab 走焦点"之间切 ✓，并落盘记忆 ✓。
     三个出口的另两个：**Esc 后 Tab**（由浏览器默认行为提供 ✓，Tab 未被接管时自然可用 ✓）、帮助文档写明 ✓。
     默认值 **true**（缩进可用 ✓）＝与今天的行为一致 ✓ ⇒ 本处**不改任何默认行为** ✗（纯增量 ✓）。 */
  const TAB_INDENT_KEY = 'mp-pref-tab-indent';
  const tabIndentOn = () => { try { return localStorage.getItem(TAB_INDENT_KEY) !== '0'; } catch { return true; } };
  const toggleTabIndent = () => {
    const next = !tabIndentOn();
    try { localStorage.setItem(TAB_INDENT_KEY, next ? '1' : '0'); } catch { /* 忽略 */ }
    try { window.mpTabIndent = next; } catch { /* 探针读数口 ✓ */ }
    try { if (typeof toast === 'function') toast(next ? 'Tab：缩进（Ctrl+M 可切回焦点遍历）' : 'Tab：焦点遍历（Ctrl+M 可切回缩进）'); } catch { /* 忽略 */ }
    return true;
  };
  try { window.mpTabIndent = tabIndentOn(); } catch { /* 忽略 */ }   // 启动即暴露给探针 ✓
  /* 【方案 D 第 6 项·有选区 ⇒ 整段缩进·2026-10-10】D ＝「有选区 ⇒ 缩进整段；列表/表格/引用/代码块内
     ⇒ 结构缩进；**纯光标且在普通段落 ⇒ 焦点遍历**」✓。这条只补"选区缩进"一半 ✓：
       · **纯光标（空选区）⇒ 返回 false 不接管** ✓ ⇒ 交给浏览器做焦点遍历 ✓（D 的第三条 ✓）；
       · **有选区** ⇒ 逐行在行首插两空格 ✓（缩进语境统一用**空格**不用 tab ✓，报告第 0 节 ✓），
         选区整体跟着位移 ✓；`Shift+Tab` 反向最多去两格 ✓；
       · **保守边界** ✗：选区里只要**有一行在代码块内**（交给 codeFenceKeys ✓）**或像表格行**（`|` 起手 ✓
         交给 tables.js ✓），本处**一律不接管** ✓ ⇒ 既有三处 Tab 行为**一字不变** ✗。
     成本 ✓：只在"确实有选区"时才起一次 transaction ✓（纯光标路径**零开销** ✓）。 */
  const indentSelection = (view, outdent) => {
    if (view.state.selection.ranges.length !== 1) return false;
    const st = view.state, r = st.selection.main;
    if (r.empty) return false;                       // 纯光标 ⇒ 不接管（焦点遍历 ✓）
    const first = st.doc.lineAt(r.from), last = st.doc.lineAt(r.to);
    if (first.number === last.number && !outdent) return false;   // 单行内的普通选区也走默认 ✓
    for (let n = first.number; n <= last.number; n++) {
      const t = st.doc.line(n).text;
      if (/^\s*\|/.test(t) || /^\s*(```|~~~)/.test(t)) return false;   // 表格行/围栏 ⇒ 让位 ✓
    }
    if (inCodeFence(st, r.from)) return false;       // 代码块内 ⇒ 交给 codeFenceKeys ✓
    const changes = [];
    for (let n = first.number; n <= last.number; n++) {
      const line = st.doc.line(n);
      if (outdent) {
        const strip = line.text.startsWith('  ') ? 2 : (line.text.startsWith(' ') ? 1 : 0);
        if (strip) changes.push({ from: line.from, to: line.from + strip, insert: '' });
      } else if (line.text.length) {
        changes.push({ from: line.from, insert: '  ' });
      } else {
        changes.push({ from: line.from, insert: '  ' });   // 空行也补，保持整块对齐 ✓
      }
    }
    if (!changes.length) return true;                // 反向缩进但都顶格 ⇒ 吃掉按键 ✓
    /* 【自证·2026-10-10（错-27 范式 ✓）】只有"我真的接管了"才会 +1 ✓ ⇒ 探针据此判"有没有接管"✓，
       不再拿文档比对 ✗ —— 表格里按 Tab 会被 **tables.js 合法地加一行** ✓，文档比对会把这种
       正常行为读成失败 ✗（本轮实测就是这样连中两次错-19 ✗）。 */
    try { window.__tabSel = (window.__tabSel || 0) + 1; } catch { /* 忽略 */ }
    try {
      const tr = view.state.update({ changes, userEvent: 'input.indent' });
      /* 【用引擎映射·2026-10-17 实测缺陷】改前这里手算 `addFrom/addTo`：
         · 缩进分支的 changes 只有 `{from, insert}`、**没有 `to`** ⇒ `c.to - c.from` 是 NaN
           ⇒ 第二条 dispatch 的选区是 NaN（异常被下面的 catch 吞掉，命令"看起来成功"）；
         · 反缩进分支把"行首删除"也当成"整体左移 2" ⇒ 选区起点被抬进**上一行**：
           实测 `- 项目一 /   continuation A /   continuation B` 从续行行首选到行尾按 Shift+Tab，
           anchor 6 → 4（选中文本变成 `一\ncontinuation A…`，后续键入会吃掉上一行末字）。
         一律改用 ChangeSet.mapPos(…, 1)：插入 ⇒ 落在前缀之后；删除 ⇒ 留在删除处。 */
      view.dispatch(tr);
      view.dispatch({ selection: EditorSelection.range(tr.changes.mapPos(r.anchor, 1), tr.changes.mapPos(r.head, 1)) });
    } catch { return false; }
    return true;
  };
  const tabPolicyKeys = deps.keymap.of([
    { key: 'Mod-m', run: () => toggleTabIndent() },
    /* 【双绑定·2026-10-10（实测 Mod-m 收不到按键）】探针实测：按 Ctrl+M 后 `window.mpTabIndent` 与
       落盘值**都没变** ✓ ⇒ 而启动行已执行（值为 true ✓）⇒ 说明**按键没进我的 keymap** ✗，
       但有更高优先级的 keymap 或捕获期监听器先吃掉了它 ✗（已排除菜单加速键：全清单里没有 Ctrl+M ✓）。
       这里增设 **Ctrl+Alt+M** ✓（无冲突 ✓、不会与任何系统/菜单键打架 ✓）—— D 要求的是"**有一个全局
       开关**"✓，键位归实现定 ✓；两条同时留着 ⇒ 哪天 Ctrl+M 通了也自动可用 ✓。 */
    { key: 'Mod-Alt-m', run: () => toggleTabIndent() },
    { key: 'Tab', run: (v) => indentSelection(v, false), shift: (v) => indentSelection(v, true) },
  ]);
  const codeFenceKeys = deps.Prec.highest(deps.keymap.of([
    { key: 'Enter', run: fenceNewline, shift: fenceNewline },
    { key: 'Tab', run: (v) => fenceIndent(v, false), shift: (v) => fenceIndent(v, true) },
    { key: 'Mod-]', run: (v) => fenceIndent(v, false) },
    { key: 'Mod-[', run: (v) => fenceIndent(v, true) },
  ]));

  /* 【浮岛遮挡与跳转丢滚动·2026-10-10 由"长文导航"普查查出】工具栏是**悬浮浮岛**：
     实测 Ctrl+Home 后文档第一行 `top=-1.4`，而浮岛底边 `barBottom=37.1` ⇒ 首行被压住；
     `.cm-scroller` 只有 16px padding-top，产品**从未登记 `EditorView.scrollMargins`**。
     CM6 的正解就是登记它：此后任何 `scrollIntoView`（Ctrl+Home/End、大纲跳转、查找命中、光标移动）
     都会自动在顶部让出浮岛高度，不需要各处手写补偿。高度按浮岛实际底边算，随字号/换行自适应。 */
  const toolbarScrollMargins = EditorView.scrollMargins.of(() => {
    try {
      const bar = document.querySelector('.mp-toolbar');
      /* 【P1-7 后半·2026-10-10 由"窗口状态"普查查出】Ctrl+End 到文末后光标整条被**底部状态栏**盖住
         （实测光标 y=377.9、状态栏顶 374.3 ⇒ 100% 在后面；距滚动极限还差 ~28px）。
         这里把底部也让出来：状态栏的类名在多个模块里出现过不同写法，故用一组候选选择器取
         "贴着窗口底边的覆盖条"，取不到就退化为 0（不会误伤无状态栏的布局）。 */
      let bottom = 0;
      for (const sel of ['.mp-statusbar', '#mp-statusbar', '.mp-status', '.mp-status-bar', '.mp-footer', '.mp-bottom-bar']) {
        const el = document.querySelector(sel);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        if (r.height > 0 && r.bottom > window.innerHeight - 80) bottom = Math.max(bottom, Math.round(window.innerHeight - r.top + 6));
      }
      if (!bar) return bottom ? { bottom } : null;
      const r = bar.getBoundingClientRect();
      return { top: Math.max(0, Math.round(r.bottom + 6)), bottom };
    } catch { return null; }
  });

  return {
    extension: [tableKeys, codeFenceKeys, tabPolicyKeys, toolbarScrollMargins,
      /* 【#47·2026-10-18 NX2】文档变更后 150ms 去抖重建已打开的大纲；未打开时零开销。 */
      ...(deps.EditorView?.updateListener ? [deps.EditorView.updateListener.of((u) => {
        if (!u.docChanged || (!outlineEl && !dockEl)) return;
        clearTimeout(outlineRefreshTimer);
        outlineRefreshTimer = setTimeout(refreshOutline, 150);
      })] : [])],
    previewImageDrop, receiveImageDrop, clearImageDrop,
    toast, /* 【#38】块级命令的表内拒绝提示与引擎其他提示同一条通道（toolbar.js 调用） */
    toolbarClick, applyPalette, toggleOutline, refreshOutline, exportHtml, exportFolder, exportPdf, buildPrintHtml: buildPluginPrintHtml, copyRich, copyTable, tableOp, setAlign, alignAt, about, help, shortcutDialog, rebindKeys, PALETTES,
    /* 【发布面·2026-11-25】面板/复制/草稿的唯一出口（预览与草稿同源；wechat 原生菜单也走这里）。 */
    openPublishPanel, buildWechatArticle, copyArticle, copyWechat: (o) => copyArticle('wechat', o), copyZhihu: (o) => copyArticle('zhihu', o),
    openWechatDraft: openWechatDraftDialog,
    /* 【AI 润色】用户入口与宿主命令共用的唯一动作（菜单/快捷键/壳层菜单都调它）。 */
    openAiRewrite,
    /* 版式选择（面板/外部命令共用）：走宿主的唯一写者，不是在本文件再贴一遍根属性。 */
    setArticleEdition: (edition) => {
      const next = normalizeEdition(edition);
      if (window.mpArticleEdition && typeof window.mpArticleEdition.set === 'function') return window.mpArticleEdition.set(next);
      try { localStorage.setItem(EDITION_STORAGE_KEY, JSON.stringify(next)); } catch { /* 无存储 */ }
      return next;
    },
    currentArticleEdition: () => currentEdition(),
    /* 【大纲公式显示】只读取证通道（mathCssStat 同款范式）：缓存真实命中/未命中与占用，探针读它，不另造状态。 */
    outlineMathStat: () => ({ items: outlineMathCache.size, bytes: outlineMathBytes, hits: outlineMathHits, misses: outlineMathMisses }),
    /* 【Typora 社区主题】安装/移除/读数：`installTyporaThemeFromText` 是**核心**（对话框与探针同源），
       `installTyporaTheme` 走壳层选文件；`userThemeInfo` 供设置面板与取证读当前状态。 */
    installTyporaTheme, installTyporaThemeFromText, removeTyporaTheme, userThemeInfo, refreshAppearance, resetAppearance,
    setFontPreference, fontPreferences: () => ({ ...fontPreferences }), settingsDialog,
    /* 【图片命令导出·2026-10-10】对齐/缩放/范围解析：探针与后续的自定义百分比输入都用这两个。 */
    setImageAlignAt, setImageScaleAt, imageRangeAt,
    /* 【N1/B-1 同源出口】引擎侧（覆盖层 Ctrl+C、整表选区 Ctrl+C）取**同一个** TSV/HTML 构造器；
       引擎不重写一份载荷逻辑，口径只在这里。 */
    tableClipPayload, copyTableSource,
    /* 【β2】工具栏 ▦/⋮ 槽复用同一份表格菜单（矩形锚点：只读 clientX/clientY） */
    tableMenuAt: (rect, tableFrom) => { try { tableMenu(rect || { clientX: 40, clientY: 80 }, tableFrom); } catch (e) { console.error('[mp] tableMenuAt 失败：', e); } },
    lastExport: () => lastExport, collectImageRefs, mdToHtml, mdBodyChunks,
    buildMathCss, mathCssStat: () => mathCssStat, // 导出公式排版（探针/报告取证用）
  };
}

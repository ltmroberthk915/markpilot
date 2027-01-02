# MarkPilot for DSH 2.2.3

放大页面时，长公式会按可用宽度等比缩放。超长公式保留易读字号，鼠标悬停时才显示滚动条。用 Shift + 滚轮横向浏览，或点边缘的省略号看全式，点击正文即可回到原来的位置。

在「编辑器设置 → 页面 → 长公式」勾选「始终缩放至完整显示」，就能随时看到整条公式。打印、导出 PDF 和 HTML 时始终显示完整公式。

[下载 2.2.3 安装包和查看安装步骤](https://github.com/ltmroberthk915/markpilot/releases/tag/dsh-markdown-editor-typora-v2.2.3)

# MarkPilot for DSH 2.2.1

全屏写作时，文字和纸面一起切换。浅色书页保留暖白纸色，深色研报保留深底浅字。退出全屏后，如果文档与宿主明暗一致，编辑器自动恢复你选过的透明效果。

在「设置 → Markdown 编辑器」里开启「编辑区透明」，就能在配色相符时看到宿主背景。切到另一种明暗的主题、使用导入样式，或尚未收到宿主配色时，编辑器保留文档自己的背景。

[下载 2.2.1 安装包和查看安装步骤](https://github.com/ltmroberthk915/markpilot/releases/tag/dsh-markdown-editor-typora-v2.2.1)

# MarkPilot for DSH 2.2.0

一边看对话，一边并排编辑两份 Markdown。点「分栏」从文件树选择另一篇，点「浮窗」把当前文档移出来，需要时再点「停靠」。移动前的选区和撤销记录会保留。

- **找到文档**　点编辑器上方的文件名，搜索已打开和最近使用的文档，或粘贴其他目录的完整路径后回车。点「文件树」可定位工作区内的文件。同名文档在切换列表里显示完整路径。
- **与 AI 协作**　选中文字，右键选择「修改选区」。使用建议模式时，可以在对话中预览正在生成的改写，完成后对照原文逐段接受或拒绝。无法可靠配对的段落合并审阅，代码块和公式内的空行保留在原块中。
- **在文档和对话间往返**　点回复下的「新建并打开 Markdown」，把回复正文保存到当前工作目录。文档菜单中的「返回来源对话」可回到本次打开期间仍在页面中的回复。选中文字也能作为只读引用放回输入框。插入回执中的「打开并定位」会核对版本和原文，再跳至第一处插入。
- **快捷操作**　在宿主页面按 Ctrl+Alt+M 打开 Markdown，macOS 用 Command+Option+M。文件可直接拖入编辑器。若浏览器无法提供原路径，可确认导入一份不超过 1 MB 的 UTF-8 Markdown 副本。
- **切换更轻便**　空闲时预取编辑器资源，首次查看标签时再加载编辑器。后台标签暂停磁盘监听，返回前台时重新核对文件。编辑器和菜单跟随宿主的明暗主题。

支持多面板的 DeepSeek Harness 默认使用宿主布局。已有打开方式会保留，可以在「设置 → Markdown 编辑器 → 文档打开方式」选择「宿主多面板」，再打开新标签。旧版宿主仍可使用原工作台。

安装本地包时，在安装包所在目录运行以下命令。网页版将 `desktop` 换成 `web`。安装后重新打开 DeepSeek Harness。

```sh
dsh plugin --profile desktop add ./dsh-markdown-editor-typora-2.2.0.tgz
```

# MarkPilot for DSH 2.1.26

在 DeepSeek Harness 0.4 中，点击侧栏「Markdown」即可继续编辑当前工作区的文档。新会话的目录信息还在加载时，MarkPilot 会短暂等待，目录就绪后继续打开。

- 切换工作目录时，编辑器会按你的设置恢复该目录的最近文档或草稿。想继续编辑原文，可以在设置中选择保留当前文档。
- 打开文档后，左栏会同步显示最新的最近文档列表。恢复同一目录的草稿时，选区引用跟随当前对话。
- 远程文件链接由宿主打开，避免误改本机的同名文件。

在 DeepSeek Harness 插件市场搜索 MarkPilot，或使用以下命令安装桌面版插件。

```sh
dsh plugin --profile desktop add dsh-markdown-editor-typora@2.1.26
```

网页版将命令中的 `desktop` 换成 `web`。安装后重新打开 DeepSeek Harness。

# MarkPilot for DSH 2.1.25

复杂的 Mermaid 流程图现在默认使用 ELK 离线布局。多条连线沿水平和垂直方向排布，圆角节点和中文标签随明暗主题切换。已有文档仍可指定 Dagre。

将单独一张 Mermaid 图粘贴到正文时，编辑器会识别包在图表外的四反引号。点击「放大查看图表」，用滚轮缩放、拖动平移，按 0 适应窗口，按 Esc 返回正文。

在 DeepSeek Harness 插件市场搜索 MarkPilot，或使用以下命令安装。

```sh
dsh plugin --profile desktop add dsh-markdown-editor-typora@2.1.25
```

重新打开 DeepSeek Harness，在侧栏选择「Markdown」。

# MarkPilot for DSH 2.1.23

默认保留左编右聊。想在宿主右栏编辑 Markdown，可在「设置 → Markdown 编辑器 → 被动打开的文档」选择「在右栏用 MarkPilot 编辑」。之后从文件树或链接打开的 Markdown 会留在右栏标签中。切换标签后，未保存内容和撤销记录仍在。左栏「Markdown」仍可打开工作台，同一会话里重复打开同一文件会定位到已有编辑器。

快速切换文档、工作区或主面板时，较早返回的请求不会覆盖当前选择。

# MarkPilot for DSH 2.1.22

在 DeepSeek Harness 0.3 中点击侧栏的「Markdown」，即可打开当前工作区的最近文档。编辑器和对话输入框并排显示，切换文档后可以继续编辑。仍支持使用原有连接认证接口的 DSH 0.2 宿主。

# MarkPilot for DSH 2.1.21

使用「修改此处」时，模型返回的思考会随生成进度显示在对话输入框上方。修改完成后，可在对应轮次查看思考和建议状态，重开对话后仍可查看。

# MarkPilot for DSH 2.1.20

新对话的第一轮也可以使用「修改此处」。在对话里可以看到修改要求、处理结果，展开模型返回的思考记录。重开对话后仍可查看。

# MarkPilot for DSH 2.1.19

新对话可以先使用「修改此处」，再继续聊天。重开时可以正常加载历史。

# MarkPilot for DSH 2.1.18

选中笔记里的段落或公式，点「修改此处」，写下要求后按 Enter 或点「生成建议」。Shift+Enter 可以换行。提交后输入框自动收起，可以继续写笔记。

建议显示在正文对应位置。公式按整块对照原式与建议式，每项都可以单独采纳或拒绝。Ctrl+S 保存自己输入和已经采纳的内容，待审建议单独保留，重开文档后可以接着审。

需要让修改直接进入编辑器时，在设置的「修改如何进入正文」中选择「直接应用到编辑器」。

[下载 2.1.18 插件包](https://github.com/ltmroberthk915/markpilot/releases/download/dsh-markdown-editor-typora-v2.1.18/dsh-markdown-editor-typora-2.1.18.tgz)

# MarkPilot for DSH 2.1.17

在表格边缘拖动手柄即可移动整行或整列。跨格拖选保留字符选区，表格保持渲染。单元格中有多个公式时，可点击当前公式预览中的符号定位到相应的 TeX 源码。

安装或更新可下载 [2.1.17 插件包](https://github.com/ltmroberthk915/markpilot/releases/download/dsh-markdown-editor-typora-v2.1.17/dsh-markdown-editor-typora-2.1.17.tgz)。

# MarkPilot for DSH 2.1.16

在「更多 → 编辑器设置 → 主题与字体 → 内置配色」选择 Textus 系列，可使用五套主题的十种明暗外观。纸张采用衬线字体，棱镜在工具栏和大纲显示渐变。

# MarkPilot for DSH 2.1.15

在窄分栏或放大正文后点开行内公式，正文宽度保持稳定。把短公式扩写成长公式时，超宽内容可以在预览框内横滚。安装或更新可在 DSH 插件管理器中选择 `dsh-markdown-editor-typora`。[插件下载与版本说明](https://github.com/ltmroberthk915/markpilot/releases/tag/dsh-markdown-editor-typora-v2.1.15)

# MarkPilot for DSH 2.1.11

左栏选对话，中间写 Markdown，右栏与 AI 讨论。开启「编辑区透明」，壁纸会原样穿过正文区域。书页和研报各自保留标题样式、排版和明暗配色。

![左侧对话列表、中间透明书页编辑区和右侧 AI 对话](https://raw.githubusercontent.com/ltmroberthk915/markpilot/dsh-markdown-editor-typora-v2.1.11/dsh-markdown-editor-typora/assets/screenshots/01-transparent-workbench.jpg)

在插件设置中打开「编辑区透明」。收起 Markdown 文件列表和宿主文件面板，即可使用图中的三栏布局。关闭透明后，书页与研报使用各自的纸色。微信、知乎和静态文档的发布预览保留相应版式。

# MarkPilot for DSH 2.1.10

## 本版更新

- 切换文件时会提示未保存的修改。回到文件后，可以继续使用该文件的草稿和光标位置。
- 编辑与阅读模式之间切换时，正文尽量停在原来的阅读位置。阅读时选中各级标题会保留标题排版。
- 书页、研报和默认（宋韵）的版式选择已集中到主题设置。每个主题都有自己的浅色和深色，工具栏切换明暗时会保留主题。
- 微信、知乎和静态文档继续使用发布预览与复制功能。需要 AI 润色时，可从选区菜单进入，原先冲突的 Ctrl+Alt+R 已移除。

## 安装

在 DSH 中安装或更新到本版可运行下面的命令。

```sh
dsh plugin --profile desktop add dsh-markdown-editor-typora@2.1.10
```

也可以从 [GitHub 下载插件安装包](https://github.com/ltmroberthk915/markpilot/releases/download/dsh-markdown-editor-typora-v2.1.10/dsh-markdown-editor-typora-2.1.10.tgz)。对应的 Windows 桌面版是 [MarkPilot 3.7.4](https://github.com/ltmroberthk915/markpilot/releases/tag/v3.7.4)。

# MarkPilot for DSH 2.1.7

指定一个章节后，AI 可以直接修改该章节。切换到另一份文件继续阅读时，修改仍绑定原文件，差异可在对话中逐笔查看。表格内向前拖选可以跨过格线，文件解除占用后可再次按 Ctrl+S 保存。

# MarkPilot for DSH 2.1.6

选中一段文字，点 **修改此处** 并说明“把解释补到附录 M”，即可保留选中原文，把新内容插在 M 的最后一个子节之后。存在多个附录时，在当前编辑框里选一次章节即可。

引用文件后，可以把问题和补写要求放在同一句。只想先听答案时，回复下方的 **写入当前文件** 可以把这份答案追加到引用文件，旁边显示目标文件名。需要收回时，点 **撤销这次插入**。

# MarkPilot for DSH 2.1.5

让 AI 在指定章节、段落或列表项前后补写，也可以直接追加到文末。“在附录 H 后新增 I”会把 I 放在 H 的全部子节之后。插入完成后，在对话里点 **查看改动** 可以展开新增原文，点 **撤销这次插入** 可以单独撤回这一笔。后续编辑与新增文字重叠时，会保留现有正文并提示冲突。

# MarkPilot for DSH 2.1.4

引用文档讨论时，AI 可以读取图片、列出 Markdown 段落、展示已有文件和向你提问。让 AI “检查保存后的编码和结构”，即可查看磁盘文件的编码、BOM、行数、换行和未闭合的代码围栏。确认修改后，批量编辑也遵循所选文件的范围。

# MarkPilot for DSH 2.1.3

引用 Markdown 和 AI 讨论时，可以直接搜索网页、读取网页正文和检索本地文件。查完资料后，回复“改”仍沿用上次选定的引用文件。

# MarkPilot for DSH 2.1.2

“修改此处”的结果以编辑器通知保存在对话中。无论修改成功、取消或失败，之后都可以继续聊天和使用 `/compact` 压缩上下文。

# MarkPilot for DSH 2.1.1

在 Markdown 中选一段文字引用给 AI，切换标签后仍可接着讨论。回复“改”可修改上次引用的文件。一次引用多份文件时，先按编号选择目标；只想改一段时，使用“修改此处”，审阅后点击“保留并保存”。

在窄窗口点击左栏 **Markdown** 即可专心编辑，点 **返回对话** 可回到聊天，原来的文档和选区都会保留。AI 输入栏支持多行草稿，数学提问可单独发送。浅色和深色主题下的确认框都会显示文件路径、选文和键盘焦点。

# MarkPilot for DSH 2.1.1-ide.3 · 本地预览

在 Markdown 中选中文字并引用到对话，可以先和 AI 讨论，再回复“改”来修改这份文件。切到另一个标签，已发送引用仍指向原文件。一次发送多个文件时，按输入框中的引用顺序编号，展开引用可查看完整路径。回复“选择目标 2”选定文件，再发修改要求。回复“结束引用”即可回到普通对话。

只想改一段时，选中原文后使用“修改此处”。从数学工具发送问题会保留 AI 输入栏中已有的文字和引用。

# MarkPilot for DSH 2.1.1-ide.2 · 本地预览

在 AI 输入框里引用文件后，可以从行首继续阅读和编辑草稿。长引用名称显示为省略号，多行草稿仍可上下滚动。

# MarkPilot for DSH 2.1.1-ide.1 · 本地预览

点击左栏 **Markdown**，即可在编辑器和会话之间工作。已安装 dsh-remote 1.3.0 时，点击会话标题旁的 **IDE 模式** 可切到它的文件树和编辑器，再点 IDE 标题栏的 **Markdown** 即可回到原文档和选区。在窄窗口手动打开 Markdown 时，可从编辑区顶部返回对话。

在 **设置 → Markdown 编辑器 → 打开与切换 → 被动打开的文档** 中选择 **保留宿主侧栏，仅手动打开工作台**，文件链接和会话恢复会沿用宿主侧栏。要隐藏 IDE 标题栏的切回按钮，可关闭 **第三方 IDE 中的 Markdown 入口**。

# MarkPilot for DSH 2.0.22

表格里同时有文字和公式时，点哪一条公式就只有那一条展开成源码，其余保持排版；点旁边的文字不会再让整格的公式一起露出来。在已排版的公式上点某个字符，光标落到它在源码中的对应位置，前面增删文字后依然准确。一格词还没上屏时直接点另一格，这段中文会先落到原来那一格，随后可以继续输入；选区里有公式时，复制和剪切给出 Markdown 原文。

在「导出」中选择 PDF，即可将正文、表格、公式和流程图保存为 A4 文档。安装正式版请运行 `dsh plugin --profile desktop add dsh-markdown-editor-typora@2.0.22`。

# MarkPilot for DSH 2.0.21

编辑器默认居中，左边选文件，右边聊 AI。点任意表格单元格编辑公式时可就地对照排版，工具岛上的脚注按钮可在引用与定义之间跳转。主题、页面、阅读和快捷键集中在「更多 → 编辑器设置」。

在「导出」中选择 PDF，即可将正文、表格、公式和流程图保存为 A4 文档。安装正式版请运行 `dsh plugin --profile desktop add dsh-markdown-editor-typora@2.0.21`。

> 自 1.4.0 起，插件包名为 **`dsh-markdown-editor-typora`**。安装 2.0.20 正式版可运行 **`dsh plugin --profile desktop add dsh-markdown-editor-typora@2.0.20`**。旧包 `dsh-markdown-typora` 停留在 1.3.x。

# dsh-markdown-typora

[![开放插件市场](https://img.shields.io/endpoint?url=https%3A%2F%2Fdshopen.org%2Fbadge%2Fdsh-markdown-editor-typora.json)](https://dshopen.org/zh/plugins/dsh-markdown-editor-typora/)

## 2.0.20 · 原位预览 Markdown 示例

在标记为 `markdown` 或 `md` 的围栏里写流程图、表格和公式，移出光标即可看到结果，点回去继续编辑源码。

## MarkPilot for DSH 1.1 · IDE 式 Markdown × AI 工作台

**一边写文档，一边聊 AI，让思路直接变成项目里的 Markdown。** 文件树、编辑器与 AI 对话同屏，整理方案、推敲公式、编写项目文档，都能边写边讨论。

![DSH 中的 Markdown 编辑器与 AI 对话并排，选中文段一键插入对话](https://raw.githubusercontent.com/ltmroberthk915/markpilot/main/docs/screenshots/3.6.6/dsh-insert-to-chat.jpg)

- **选中即聊，精准交给 AI。** 选中文段，一键把 Markdown 源码和文件路径插入当前对话输入框；支持 Ctrl/Cmd+Shift+Enter，也可用 `@mp` 引用当前文档。检查后再发送，上下文由你掌控。
- **选中即改，直接交给对话。** 选中文段点「修改此处」，说明要怎么改后点「提交给对话」，这段选区、文件与行定位和说明会作为一条消息提交；输入框里已有的草稿与附件不会被发送或覆盖。只想先讨论时用「引用」或 Ctrl/Cmd+Shift+Enter，只进入草稿，等你确认后再发送。
- **像 IDE 一样安排工作空间。** 文件、正文、对话并排，拖动分栏分配空间；收起工具栏专注写作，关闭编辑器恢复原生布局。
- **项目切换，思路不断。** 每个工作目录记住最近打开的笔记；同目录切会话保留文档，跨目录可跟随项目，也可固定当前文档。
- **灵感来了，先写再存。** 直接打开空白稿，首次保存落在所属工作目录；最近文档、文件列表、空白起笔任你选，无历史时另设打开方式。
- **技术写作，也能赏心悦目。** Typora 式即时渲染、可编辑公式与表格、离线 Mermaid、十套主题与透明外观。
- **保存有反馈，写作少打断。** 自动保存、版本冲突提示与草稿恢复；未保存持续显示，已保存三秒后消失。

**开始使用：** 从本仓库构建的 `dsh-markdown-editor-typora-2.0.0.tgz` 安装（`dsh plugin --profile desktop add <绝对路径>/dsh-markdown-editor-typora-2.0.0.tgz`）。重启 DSH，点击左侧 **Markdown**；打开策略位于 **设置 → Markdown 编辑器 → 打开与切换**。



**1.1.1：** 点开会话只恢复该目录上次打开的文档，不再自动弹出文件列表；文件列表与空白稿在点击左侧 **Markdown** 时打开。安装：`dsh plugin --profile desktop add dsh-markdown-typora@1.1.1`



**1.1.2：** × 关闭记忆按你关掉的那份文档所属目录记录，关闭成功才生效。安装：`dsh plugin --profile desktop add dsh-markdown-typora@1.1.2`

**1.2.0：** 对话里的文件链接、切会话恢复的 Markdown 默认按文档工作台打开（左列表 + 左上角收起/关闭按钮）；设置里可改回全宽浮层。安装：`dsh plugin --profile desktop add dsh-markdown-typora@1.2.0`

**1.2.1：** DSH 重启后恢复的 .md 标签也会被接管进文档工作台，不再停在宿主预览里。安装：`dsh plugin --profile desktop add dsh-markdown-typora@1.2.1`

**1.2.2：** 链接打开的 md 进中间后，右栏的重复标签会自动关闭，右栏不再为此弹出。安装：`dsh plugin --profile desktop add dsh-markdown-typora@1.2.2`

**1.3.1：** 消息里的 `file://` Markdown 链接（此前点了没反应）与绝对路径 `.md` 芯片现在都在捕获阶段被接管，解析成本地路径后直接进中间工作台，不再弹出右栏的改动对比；1.3.0 的认证 fail-closed 宿主修复一并包含。安装：`dsh plugin --profile desktop add dsh-markdown-typora@1.3.1`

**1.3.2：** 修外部修改不刷新（1–2 秒内自动采纳；有草稿时显示可操作的冲突横幅）；修主题不保持（保留所选主题，宿主明暗切换只切同族）；修左右侧栏手柄位置不保持（切会话回来按上次拖动恢复）；透明模式下重新应用设置会恢复透明。安装：`dsh plugin --profile desktop add dsh-markdown-typora@1.3.2`

**1.4.0（更名）：** 包名改为 `dsh-markdown-editor-typora`；含 1.3.2 的三项修复 + live 刷新路径加固。安装：`dsh plugin --profile desktop add dsh-markdown-editor-typora@1.4.0`







[下载 1.1.0](https://github.com/ltmroberthk915/markpilot/releases/tag/dsh-markdown-typora-v1.1.0) · [npm](https://www.npmjs.com/package/dsh-markdown-typora/v/1.1.0)

## MarkPilot for DSH 1.1 · An IDE-style Markdown workspace beside your AI

**Write, discuss and keep the result in your project.** Bring files, Markdown editing and DSH chat together for project docs, research notes and technical writing.

- **Give AI exactly the context you choose.** Insert selected Markdown source and its file path into the chat composer with one click or Ctrl/Cmd+Shift+Enter. Reference the open document with `@mp`; review before sending.
- **Arrange your workspace like an IDE.** Keep files, editor and chat side by side. Resize columns, tuck away the toolbar and restore the native layout when you close the editor.
- **Pick up where each project left off.** Resume the last-opened note per working directory. Keep your document across same-directory conversations; follow a different project or keep the current note open.
- **Start with an idea, save it where it belongs.** Open a blank note and save directly into its original directory, or start from recent notes or the Files panel. Choose a separate fallback for projects without history.
- **Full Markdown editing, beautifully presented.** Typora-style live rendering, editable math and tables, offline Mermaid, ten themes and adjustable transparency.
- **Stay informed without losing focus.** Autosave, version-conflict notices and draft recovery. Unsaved status stays visible; saved status clears after three seconds.

**Install:** `dsh plugin --profile desktop add dsh-markdown-typora@1.1.0`. Restart DSH and click **Markdown**. Opening preferences: **Settings → Markdown 编辑器 → 打开与切换**.



**1.1.1:** conversation switching restores only the note from that working directory; the file list opens when you click **Markdown**. Install: `dsh plugin --profile desktop add dsh-markdown-typora@1.1.1`



**1.1.2:** the × close memory follows the document you actually closed, and only a real close counts. Install: `dsh plugin --profile desktop add dsh-markdown-typora@1.1.2`

**1.2.0:** a Markdown file opened from a conversation link or restored by a working directory opens in the document workspace by default (file list and the floating collapse/close buttons); a setting switches back to the full-width view. Install: `dsh plugin --profile desktop add dsh-markdown-typora@1.2.0`

**1.2.1:** Markdown tabs restored at startup are adopted into the document workspace instead of staying in the right-side preview. Install: `dsh plugin --profile desktop add dsh-markdown-typora@1.2.1`

**1.2.2:** a Markdown link opens in the middle workspace and the duplicate right-sidebar tab closes itself. Install: `dsh plugin --profile desktop add dsh-markdown-typora@1.2.2`

**1.3.1:** `file://` Markdown links in a message (previously inert) and absolute `.md` path chips are taken over in the capture phase and opened in the middle workspace instead of bringing up the sidebar change preview. This build includes the 1.3.0 fail-closed host authentication fix. Install: `dsh plugin --profile desktop add dsh-markdown-typora@1.3.1`

**1.3.2:** external edits reach the editor (1–2 s; unsaved drafts show an actionable banner); the chosen editor theme survives host light/dark switches and conversation switches; dragged sidebar/right-bar widths are restored after a conversation switch; re-applying the transparency setting restores transparency. Install: `dsh plugin --profile desktop add dsh-markdown-typora@1.3.2`

**1.4.0 (renamed):** the package is now `dsh-markdown-editor-typora`. It carries the 1.3.2 fixes plus hardening of the live refresh path. Install: `dsh plugin --profile desktop add dsh-markdown-editor-typora@1.4.0`







[Get 1.1.0](https://github.com/ltmroberthk915/markpilot/releases/tag/dsh-markdown-typora-v1.1.0)

*以下保留各产品与历史版本介绍；DSH 插件当前安装方式以本节 1.1.0 为准。* *Historical product and version details remain below; the 1.1.0 instructions above are current.*


**A Markdown editor for the DeepSeek Harness right sidebar, built on MarkPilot CM6 3.6.17.**

Write Markdown in DSH with Typora-style live rendering; select a passage and send its **Markdown source** straight into the current conversation.

## Screenshots

| | |
| --- | --- |
| **Selection → chat, inside DSH**<br>![A selection inserted into the DSH conversation](assets/screenshots/01-dsh-insert-to-chat.jpg) | **A formula block, Typora-style — click a glyph and the source caret lands on it**<br>![Formula source with its rendered preview](assets/screenshots/02-math-formula-box.jpg) |
| **Notion dark**<br>![Editor in the Notion dark theme](assets/screenshots/03-hero-notion-dark.jpg) | **护眼米黄 (sepia light)**<br>![Editor in the sepia light theme](assets/screenshots/04-hero-sepia-light.jpg) |
| **9 themes, switchable from the toolbar**<br>![Theme picker](assets/screenshots/05-theme-panel.jpg) | **A selection that crosses inline formulas**<br>![Selection across inline math](assets/screenshots/06-selection-across-math.jpg) |
| **Table cells are real cells**<br>![Table cell toolbar](assets/screenshots/07-table-toolbar.jpg) | **Images render in the document**<br>![Image in the document](assets/screenshots/08-image-in-doc.jpg) |

## Beyond Typora, inside DSH

- **Click a formula to edit its source** — block and inline math expand to the editable `$…$` source in place, and return to the rendered form when the caret leaves.
- **Selections keep formulas whole** — a selection that crosses inline math carries complete formulas; copy and cut hand back the Markdown source, not the rendered glyphs.
- **Table cells, not table text** — an alignment toolbar appears over the table, with row/column operations, escaped pipes, Chinese IME composition and undo/redo kept in sync with the cell source.
- **Ten built-in themes** — 宋韵 (dark, light and the restored V2 deep-blue), Notion (dark/light), Solarized (dark/light), GitHub dark, 护眼米黄 and 柔和淡绿. Follow the host, or pick one from the toolbar.
- **Live Mermaid, KaTeX and the Markdown worker, all offline** — diagrams, math and fonts load from the plugin; there is no CDN in the path.
- **Large documents** — the Markdown syntax tree is built in a web worker, so a 150,000-character document loads and accepts typing without the UI thread parsing it.
- **Selection → chat** — the DSH-specific move: the selection's Markdown source goes into the current conversation from the floating button or `Ctrl/Cmd + Shift + Enter`.
- **Guarded saves** — version-checked writes, a conflict banner instead of an overwrite, and a recovery slot when a tab closes with unsaved edits.

## Features

- **Real editor, not a preview** — CodeMirror 6 with live headings, lists, tables, inline math, code blocks and Mermaid.
- **Selection → chat** — a floating **Insert into chat** button appears beside a selection; `Ctrl/Cmd + Shift + Enter` does the same. The payload starts with the document's absolute path, then a blank line and the Markdown source (not the rendered text), inserted at the composer caret without stealing focus.
- **Guarded saves** — debounced autosave with version checks; `Ctrl/Cmd + S` saves immediately with a visible result, whether the caret is in the editor or elsewhere in the panel. An external edit is never overwritten. A dirty buffer is kept in a recovery slot when the tab closes.
- **Shared notes across windows** — the same file can be edited in the MarkPilot desktop app and the DSH sidebar at once. Unsaved changes are exchanged live, each window keeps its own undo history, and a genuine conflict is reported with the draft preserved.
- **Save files outside the session workspace** — a file opened from the sidebar saves directly to its own folder even when it sits outside the workspace root of the current session; version checks and conflict warnings are unchanged. Files that are read-only or locked at the OS level still report an error.
- **Theme-aware** — follows the host's light/dark theme, including the first frame.
- **Offline assets** — KaTeX fonts, the Markdown worker and Mermaid ship with the plugin; no CDN.
- **Document reference** — type `@mp` in the composer to reference the open document.
- **Local images in the document** — `![](assets/diagram.png)` and parent-folder references such as `![](../figures/a.png)` render in the panel, read through the plugin's own read-only image route; a file that is genuinely missing still shows an explicit placeholder instead of an empty box.
- **Edit right beside an image** — a click in the blank to the right of an image starts editing on the following line (headings, lists and task items keep their markers), instead of opening the image's Markdown source; clicking the image itself still opens its source.

## What's new in the 3.6.17 engine

The editor engine is the same accepted build that ships with MarkPilot 3.6.17. Since the 0.3.4 plugin, the right sidebar gained the engine's multi-window work and the save-path fixes that came with it:

- **Shared editing across windows** — the same note can be open in the desktop app and the DSH sidebar. Unsaved edits are exchanged live, each window undoes only its own typing, and a real conflict is shown with the draft kept instead of overwriting the other window.
- **Save while typing** — a save in flight is re-synced to the latest text; an external writer is detected and reported; the recovery banner's **Keep my changes** now actually writes the shared draft; and a cut → undo → redo followed by Ctrl+S no longer fails as an invalid collaborative edit.
- **Reverse selections** — dragging from a rendered formula across code, images or into the previous paragraph keeps the selection under the pointer, including auto-scroll at the top edge.
- **Table and rich-paste editing** — cell commands, End/Backspace, escaped pipes, Chinese IME composition, and pasted HTML tables keep captions, source links, inline images and alignment.
- **Cross-note cut** — real images and local Markdown links are re-based when a passage moves between lecture and summary notes; included definitions are renamed without breaking existing references.
- **Plugin manager reload** — notes opened after a plugin reload still join the live session, and repeated reloads reuse the background writer instead of leaking workers.
- **Restored V2 theme** — the final V2 release's deep-blue Song palette is back as **宋韵 深蓝** (#2E3440), a tenth built-in theme; the existing 宋韵 深色 stays unchanged.

## Install

### 2.0.0

- 文件生命周期：missing/改名候选/只读逃生/另存为/恢复中心。
- P5 安全切片：state 快照、写守卫、磁盘 AI 写归档、真实 SQLite 锁 fail-closed。
- 2.0.0 已打包，Desktop 已安装；完整重启验收待做。

Install the exact tarball, not a package-name/latest lookup:

- Desktop: **Settings → Plugins → Add plugin**, choose the absolute path to `dsh-markdown-editor-typora-2.0.0.tgz`. Desktop profile is managed by the Electron app; `dsh plugin --profile desktop …` is rejected by the CLI.
- Web/host profile: `dsh plugin --profile web add /absolute/path/dsh-markdown-editor-typora-2.0.0.tgz`
- Verify SHA256 against `SHA256SUMS.txt` before installing.
- Restart the host afterwards; check **Plugins** and the **Markdown** entry.

Older 2.0.0/rc.1/rc.2 tarballs are pre-GA and must not be installed.

### Manual (development checkout)

The plugin is the `dsh-markdown-typora/` subdirectory of the [MarkPilot repository](https://github.com/ltmroberthk915/markpilot). To load a checkout as a bundle:

```sh
git clone https://github.com/ltmroberthk915/markpilot.git
```

Then add a junction/symlink from the profile's `node_modules` to `markpilot/dsh-markdown-typora`, add `"dsh-markdown-typora"` to the profile `package.json`'s `dsh.profile.bundles`, and restart the host. The plugin must be a bundle, not a raw `cordis.patch.yml` file-URL insert, to appear in the Plugins page.

## Use

1. Open the right sidebar, press `Ctrl+P` (workspace files) and click a `.md` file.
2. Write; the editor autosaves after 1.5 s and refuses to overwrite a newer file on disk.
3. Select a passage → click **Insert into chat** (or `Ctrl/Cmd + Shift + Enter`). The document's absolute path is placed at the top, then a blank line and the selection.
4. To undo the insertion, click back into the composer and press `Ctrl/Cmd + Z`; focus stays in the editor by design.

## How it is built

The editor engine is the already-built MarkPilot CM6 3.6.17 renderer, copied byte-for-byte into `renderer-cm6/cm6/`. The plugin adds only:

- `renderer-cm6/index.html` + `dsh-bridge.js` + `dsh-selection.js` — the DSH skin and selection bridge;
- `lib/index.js` — static routes, version-guarded file API, SSE change stream;
- `lib/client.js` — the right-sidebar tab, iframe lifecycle, save/conflict/recovery, composer insertion.

The engine source is not modified. `core.json` records the version and a SHA-256 for every core file. Maintainers of the MarkPilot monorepo can refresh it with:

```sh
node dsh-markdown-typora/scripts/sync-core.mjs
node dsh-markdown-typora/scripts/sync-core.mjs --check
```

## Known limits

- Desktop-only MarkPilot features that need Electron native APIs (export, image picker) may be unavailable in DSH.
- Image references are resolved against the document's folder, so relative paths (`assets/…`, `../figures/…`) work; an absolute Windows path (`![](D:\pics\a.png)`) does not render in DSH, and a reference whose filename contains `#`, `?` or `%` cannot be addressed as a URL.
- A selection over 256 KiB is rejected with a message instead of being silently truncated.
- Insertion does not steal focus; undo it from the composer.
- Requires a DSH host whose `connection` service exposes `requestRejection` (verified on DSH 0.2.1-rc.5). Hosts without it are refused with `503 host-auth-unavailable`; 1.3+ deliberately does not fall back to loopback authentication.

## License

MIT. The MarkPilot engine and its bundled Mermaid/KaTeX assets retain their upstream licenses; see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## MarkPilot 1.0

Enjoy a wider writing canvas, compact vertical workbench controls, live transparency and theme updates, and stable table editing when moving between your document and AI chat. Closing the editor restores the native workspace layout; an optional setting keeps adjustable split handles available. Windows layout and file-worker optimizations improve responsiveness while preserving existing editor features.

Install this release with `dsh plugin --profile desktop add dsh-markdown-typora@1.0.0`, or use `dsh-markdown-typora-1.0.0.tgz` from the matching GitHub release. The earlier version-specific examples above remain as historical installation examples.


## MarkPilot 1.1 · Workspace memory

Click Markdown to return to the last note opened in the current conversation’s working directory. In **Settings → Markdown 编辑器 → 打开与切换**, choose a recent note, the native Files panel, or a blank document; choose a separate fallback when no recent note exists. Recent notes follow the order you opened them, independent of file modification times.

Switching to another working directory follows this opening choice by default. Select **保持当前文档** to keep your note across directories. Conversations in the same directory always preserve the current document. Unsaved notes stay in local recovery when switching safely.

Blank documents create no file until their first Ctrl/Cmd+S. That save creates a uniquely named `未命名-….md` directly in the original working directory; subsequent edits autosave. Rename the file using your normal file tools after saving. The top save indicator shows only **未保存** while dirty and **已保存** for three seconds after a confirmed save.

Install `dsh-markdown-typora@1.1.0` or the matching GitHub release archive, then restart DSH. Windows and DSH 0.2.2-rc.1 are the validated combination for these workspace features; the bundled editor core remains 3.6.17.




## MarkPilot for DSH 1.1.1 · 打开更安静 / A quieter open

点开会话时，编辑器只恢复该工作目录上次打开的文档；该目录还没有文档时不弹文件列表、也不新建空白稿，跟随模式下会收起上一个目录的文档。文件列表与空白文档在点击左侧 Markdown 时按设置打开。同一目录内切换会话仍保留当前文档与未保存内容。用 × 关掉编辑区后该工作目录会被记住，下次点开会话不再自动弹出文档或文件列表，直到你重新打开这个目录里的文档（点 Markdown 或从文件树打开）；未保存的草稿仍留在本地，点 Markdown 可以接着写。

Switching conversations restores only the note from that working directory. A directory without a note stays quiet: no file list, no blank document, and a document from another directory steps aside. The file list and blank notes open when you click Markdown, following the opening settings. Conversations in the same directory keep the current document and unsaved edits. Closing the editor with × is remembered per working directory: conversations there open without the editor or the file list until you open a document from that directory again (click Markdown, or open it from the file tree). Unsaved drafts stay on disk and are restored when you click Markdown.

Install `dsh-markdown-typora@1.1.1` or the matching GitHub release archive, then restart DSH.



## MarkPilot for DSH 1.1.2 · 关的是哪份，就记哪份 / The project you closed stays quiet

用 × 关掉编辑区时，记忆落在你关掉的那份文档所属的工作目录，而不是此刻会话所在的目录；关闭没真正完成时不留记忆。重新打开该目录里的文档（点 Markdown、最近列表或文件树）即恢复自动打开。

Closing the editor with × remembers the working directory of the document you actually closed, not the conversation in front. A close that cannot complete yet leaves no memory. Opening a document from that directory again restores automatic opening.

Install `dsh-markdown-typora@1.1.2` or the matching GitHub release archive, then restart DSH.


## MarkPilot for DSH 1.2.0 · 被动打开也带那组按钮 / Same controls wherever a document opens

对话里的文件链接、切会话时恢复的 Markdown 默认按文档工作台打开（左列表 + 左上角收起/关闭按钮），与点 Markdown 一致；可在设置里改回全宽浮层。

A Markdown file opened from a conversation link or restored by a working directory opens in the document workspace by default, with the file list and the floating collapse/close buttons. A setting switches back to the full-width view.

Install `dsh-markdown-typora@1.2.0` or the matching GitHub release archive, then restart DSH.


## MarkPilot for DSH 1.2.1 · 重启后恢复的文档也进工作台

DSH 重启后恢复的 .md 标签会被接管进文档工作台，不再停在宿主预览；只含这些预览的右栏会被收起；设置里可改回全宽浮层。× 关闭记忆保持不变。

Markdown tabs restored at startup are adopted into the document workspace instead of staying in the right-side preview; the setting switches back to the full-width view. Closing with × keeps its meaning.

Install `dsh-markdown-typora@1.2.1` or the matching GitHub release archive, then restart DSH.


## MarkPilot for DSH 1.2.2 · 点链接不再弹右栏

对话里的 Markdown 链接开进中间工作台后，右栏的重复标签会自动关闭；右栏只剩它时随之一并收起。

A Markdown link opens in the middle workspace and the duplicate right-sidebar tab closes itself.

Install `dsh-markdown-typora@1.2.2` or the matching GitHub release archive, then restart DSH.

## MarkPilot for DSH 1.3.0 · 认证 fail-closed / Fail-closed authentication

文件 API 的信任栅栏现在只认宿主的 `connection.requestRejection`：宿主缺少这个能力（或 `connection` 服务不存在）时，插件对自身全部路由返回 `503 host-auth-unavailable`，并打一条明确的启动日志。此前的 loopback Host/Origin 兜底放行已删除——它在认证能力缺失时等于跳过鉴权；1.3.0 起不再兼容这类旧宿主，宁可插件不可用，也不放行未认证的文件读写。

The file API's trust fence now trusts only the host's `connection.requestRejection`. A host that lacks the capability — or has no `connection` service — receives `503 host-auth-unavailable` on every plugin route, and a single startup warning explains why. The loopback Host/Origin fallback is gone: when authentication is unavailable it silently skipped the check, so 1.3.0 drops compatibility with such hosts instead of failing open. This is the fail-closed behavior requested in [polang233/dsh-plugin-index#213](https://github.com/polang233/dsh-plugin-index/issues/213).

Install `dsh-markdown-typora@1.3.0` or the matching GitHub release archive, then restart DSH.


## MarkPilot for DSH 1.3.1 · 文档链接一律进工作台

消息里的 `file://` Markdown 链接此前点击没有任何反应；1.3.1 起在捕获阶段解析成本地路径并在中间工作台打开。绝对路径的 `.md` 芯片同样走工作台，不再连带弹出右栏的改动对比。本版同时包含 1.3.0 的认证 fail-closed 宿主修复。

`file://` Markdown links and absolute `.md` path chips now open in the middle workspace instead of being ignored or opening the sidebar change preview. Includes the 1.3.0 fail-closed host authentication fix.

Install `dsh-markdown-typora@1.3.1` or the matching GitHub release archive, then restart DSH.


## MarkPilot for DSH 1.3.2 · 外部修改会刷新了

外部进程（另一个会话、git、编辑器）改写正在打开的 md 后，插件会自动从磁盘采纳新内容：协同编辑房间在收到变更事件后先向磁盘对齐，再把差异下发给编辑区；干净文档 1–2 秒内更新。

有未保存草稿时不再静默：「文件已在磁盘上更新」横幅提供「重载磁盘版本」（用磁盘内容覆盖草稿）与「复制我的内容」（保留草稿）。

External edits now reach the editor: a live room adopts the disk text before pushing deltas, and an unsaved draft surfaces an actionable banner instead of stale content.

Install `dsh-markdown-typora@1.3.2` or the matching GitHub release archive, then restart DSH.


## MarkPilot for DSH 1.4.0 · 更名

包名改为 `dsh-markdown-editor-typora`（原 `dsh-markdown-typora` 停在 1.3.x）。内部路由前缀、tab 类型与恢复槽键随包名一起更新；设置与最近文档存储键（`dsh.markpilot.*`）保持不变，升级后用户设置不丢。

The package is renamed to `dsh-markdown-editor-typora`; internal route prefix, tab type and recovery-slot keys follow the new name, while `dsh.markpilot.*` settings storage is unchanged.

Install `dsh-markdown-editor-typora@1.4.0` or the matching GitHub release archive, then restart DSH.


## MarkPilot for DSH 1.7.0 · AI 改的就是你眼前这一份 / AI edits the document you see

MarkPilot 打开着某篇文档时，AI 的 `markdown` 工具会读取编辑器里的当前内容——包括你还没保存的修改——并直接在这份内容上做替换。改动会立刻出现在编辑区，随后按编辑器既有的自动保存节奏落盘；每次 AI 修改前都会保留一份可恢复的旧稿副本。

如果 AI 读取之后你又改了同一段，AI 会收到“版本已过期”，必须重新读取后再改，不会静默覆盖你刚输入的内容。未打开的文档仍按原方式直接读写文件。

While a document is open in MarkPilot, the AI `markdown` tool reads the editor's current text — including unsaved changes — and edits that text. The change appears in the editor immediately and follows the editor's normal auto-save cadence; a recoverable copy of the pre-edit text is kept. If you change the same region after the AI read, the edit is refused as stale and the AI must read again instead of overwriting your input. Files that are not open keep the normal disk behavior.

Install `dsh-markdown-editor-typora@1.7.0` or the matching GitHub release archive, then restart DSH.

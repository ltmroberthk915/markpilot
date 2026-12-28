# MarkPilot for DSH 2.2.1

全屏写作时，文字和纸面一起切换。浅色书页保留暖白纸色，深色研报保留深底浅字。退出全屏后，如果文档与宿主明暗一致，编辑器自动恢复你选过的透明效果。

在「设置 → Markdown 编辑器」里开启「编辑区透明」，就能在配色相符时看到宿主背景。切到另一种明暗的主题、使用导入样式，或尚未收到宿主配色时，编辑器保留文档自己的背景。

## 安装

在 DeepSeek Harness 的插件管理中更新 MarkPilot，或下载本页的 `dsh-markdown-editor-typora-2.2.1.tgz`，在下载目录运行以下命令。

```sh
dsh plugin --profile desktop add ./dsh-markdown-editor-typora-2.2.1.tgz
```

网页版请将 `desktop` 换成 `web`。保存工作后重新打开宿主即可使用。

## English

Keep the page and text colors together in full screen. When you return to the workspace, transparency resumes automatically if the document and host use compatible light or dark colors. Imported styles retain their own background.

Update MarkPilot in the DeepSeek Harness plugin manager or download the package and run the command above. Use `web` for the web profile. Save your work and reopen the host.

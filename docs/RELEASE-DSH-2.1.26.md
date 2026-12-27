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

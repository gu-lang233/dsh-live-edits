# dsh-live-edits

> 在 DeepSeek Harness 的输入框上方，**实时看着 AI 把字敲进文件**。

A DeepSeek Harness plugin that streams the agent's in-flight `write` / `edit` / `apply_patch` calls into a slim dock panel above the composer — token by token, before the JSON argument is even complete.

![dock](https://img.shields.io/badge/DSH-Client%20Plugin-blueviolet) ![license](https://img.shields.io/badge/license-MIT-green)

## 它长什么样

面板常驻在输入框正上方：

- **空闲时**：一条细条 `● 实时写入 · 待命`，默认收起，不占正文。
- **开始写入时**：自动展开，逐字滚动出正在落盘的代码（带行号、`-/+` 高亮）。
- **多个文件**：顶部文件名 chip 切换，默认跟随最新写入。
- **收起 / 展开**：点标题或右侧箭头；手动收起后本轮不再自动弹开。
- **清除**：右下角按钮，清空当前会话的展示（正在写的那次也会静音，不会半截复活）。
- **设置**：齿轮按钮里两个开关——`写入时自动展开`（默认开）、`对话结束后自动收起`（默认关：最后一条会话事件后静默 2.5 秒才折回）。只影响这个面板，按浏览器记住。
- **高度**：默认 300px，拖面板上沿可改（150–760px），高度固定，不随代码行数变；设置页以浮层覆盖在代码上，不额外占高度。

## 设置

点头部右侧的 `⚙` 展开设置页：

| 开关 | 默认 | 行为 |
|---|---|---|
| 写入时自动展开 | 开 | 有新的写入进入面板时自动展开；关掉后只能手动点开（手动收起的老规矩不变：本轮不再自动弹） |
| 对话结束后自动收起 | 关 | 这一轮对话不再有新事件（静默 2.5 秒）才折回细条；写入结束但模型还在说话时不会收 |

偏好（含面板高度）存在浏览器 `localStorage` 的 `dsh-live-edits:settings` 键里，刷新与重启都保留；换机器不跟随。

设置页是浮层：`position: absolute` 盖在代码区上方，打开它不会让面板长高，也不会把输入框往下推。

## 高度

- 面板展开后是**固定高度**（默认 300px），代码在内部滚动，行数变化不改变面板尺寸。
- 鼠标移到面板上沿会出现一道拖拽条（`cursor: ns-resize`），按住上下拖即可调整，范围 150–760px，松手后记住。
- 收起时只有标题条，不受这个高度影响。

## 支持的工具

| 工具 | 展示内容 |
|---|---|
| `write` | 文件名 + 内容全文（边流边出，JSON 未闭合也能显示） |
| `edit` | `-` 被替换的旧文本 / `+` 新文本 |
| `apply_patch` | 多文件 patch 分段 + `+/-` 行 |
| `str_replace_editor` | `create` / `str_replace` / `insert` 映射为整文件或增删行 |
| 其它 | 忽略（`read`、`bash`、搜索等） |

## 已知边界

- 只捕获上述工具的调用；`bash` 里 heredoc 写文件看不到。
- 子 agent 的写入不在当前会话事件流里，不显示。
- 刷新页面后会从会话历史回填最近 6 次写入（状态为「已完成」）。
- 依赖 DSH 的 `conversation.input.dock` 槽位与会话事件流的 transient 帧，DSH 内部 API 变动时可能需要跟着改。

## 安装

### 方式一：脚本

```bash
node install-local.mjs                 # 安装 / 更新
node install-local.mjs --dry-run       # 只看路径，不落盘
node install-local.mjs --profile <路径> # 指定 profile
```

脚本会复制插件到 `<profile>/plugins/dsh-live-edits`，备份并更新 profile 的 `package.json`，然后启用 bundle。

### 方式二：手动

1. 复制整个目录到 `<profile>/plugins/dsh-live-edits`。
2. 编辑 `<profile>/package.json`：
   - `dependencies` 加 `"dsh-live-edits": "file:<该目录绝对路径>"`
   - `dsh.profile.bundles` 数组加 `"dsh-live-edits"`
3. 重启 DSH（或在插件面板里把该 bundle 关掉再打开）。

## 工作原理

- **数据**：订阅当前会话的 `SessionBinding.eventSource`（`ObservableSnapshot<SessionEventWindow>`），只读 `assistant/live-chunk` 这类 transient 帧。`tool-call-delta` 里是逐 token 的参数增量，所以能在 JSON 闭合前就把内容显示出来——一个容错扫描器会从半截 JSON 里抠出 `file_path`、`content`、`old_string`、`new_string` 等字段。
- **渲染**：注册进 `conversation.input.dock` 这个槽位，不做任何会话折叠或写操作，也不往事件流里塞自定义事件。
- **样式**：只用 DSH 的 `--dsw-alias-*` 主题 token，跟随亮暗主题；文案走 `ctx.locale`，内置中英双语。
- **零第三方依赖**：`client.js` 只 `require('react')`，宿主侧几乎是空壳。

## 开发

```bash
node 03-测试文件/run.cjs        # 离线渲染测试（假 DOM / 假事件流）
```

## License

MIT

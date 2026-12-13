# dsh-live-edits 细节

## 数据链路

```
DSH host ──session event stream──▶ client SessionBinding.eventSource
                                        │
                       entries[]: {type:'event', event}
                                  {type:'transient', event: assistant/live-chunk}
                                        │
            assistant/live-chunk.data.chunk = tool-call-delta
                              { id, name?, argumentsDelta, index }
                                        │
        createStore 累积 argumentsDelta 字符串 ──▶ 容错 JSON 扫字段 ──▶ 记录
```

- `tool-call-delta` 的 JSON 是半截的（可能停在 `"content":"def ma` ），所以不用 `JSON.parse`：
  `scanFields()` 用 `/"((?:[^"\\]|\\.)*)"\s*:\s*"/g` 抓已闭合的字符串值，逐字符解码转义（`\" \\ \/ \b \f \n \r \t \uXXXX`）。
- 定稿时机：`assistant/live-chunk` 的 `block-end`（`block.type === 'tool-call'`，带完整 `arguments`）、`tool/call` 事件、`tool/result` 事件三者任一，且以最后一次完整参数为准。
- 去重：窗口 `revision` 单调递增，只处理比上次更新的窗口；同一 `callId` 覆盖更新。
- 合并：`schedule()` 40ms 一提交，避免逐 token 触发 React 渲染。
- 生命周期：首个订阅者到达时 `ctx.sessions.retain(sessionId, { source: 'liveCode' })`，最后一个订阅者离开后 60s `release()`；store 缓存上限 8 个会话，淘汰最旧的。

## 容错 JSON 的已知取舍

- 只认「字段值是字符串」的形态（四种写文件工具的参数全是字符串），嵌套对象/数组不解析。
- 字段名出现前的内容（如 `{"file_path":"a.py","content":"x` 中 `x` 之后的半截）不可见——这是流式的天然代价，下一批 delta 到达后补齐。
- 字符串里出现 4 位以上的 `\u` 代理对时按 UTF-16 原样处理。

## 渲染

- 组件挂在 `conversation.input.dock`（`order: 30`），与 todo / goal / queue 同槽，输入框正上方。
- `useSyncExternalStore` 订阅 store；`getSnapshot()` 返回稳定缓存对象，避免无限重渲染。
- 代码区 `role="log"`，流式时只渲染尾部 140 行、静态时 320 行；滚动位置 `useLayoutEffect` 到底。
- 所有颜色 `var(--dsw-alias-xxx, fallback)`，跟随亮暗主题；文案 `t('...')` 走 locale 字典，缺键回退已内置中英文。
- 不 import 任何 Harness 客户端包（bundle 只 `require('react')`）。

## 设置

- 头部 `⚙` 展开面板内的设置页（不占独立路由，也不注册新槽位）。
- 两个偏好 `{ autoExpand, autoCollapse }` 存在 `localStorage['dsh-live-edits:settings']`；读取失败或没有存储时回落到 `{autoExpand:true, autoCollapse:false}`。
- `autoExpand` 关掉后，只有手动点标题/箭头才会展开；`manual` 的语义不变——手动收起后本轮不再自动弹。
- `autoCollapse` 在一次写入从 `streaming|running` 落到终态后启动 1.5 秒定时器再收起；期间有新写入进入则因 `streaming` 直接返回，不会把正在滚动的面板折掉。
- 定时器放在 effect 的清理函数里，重渲染即取消，避免“用户刚展开又被折回去”。

## 尺寸

- 展开时根节点 `display:flex; flexDirection:column` 且写死 `height`（默认 300px，`clamp` 到 150–760），代码区 `flex:1 1 auto; minHeight:0; overflow:auto` —— 高度与内容量解耦，行数再多也不推挤输入框。
- 尺寸独立于 `settings` 之外用 `liveHeight` 暂存：拖动过程只 `setState`，松手才写入 `settings.height` 与 `localStorage`，避免拖动中频繁写存储。
- 拖拽条是根节点顶部 6px 的绝对定位条，`pointerdown` 时挂 `window` 的 `pointermove`/`pointerup`，`pointerup` 时解绑；`clientY` 反向计算（向上拖变大）。
- 设置浮层 `position:absolute; top:30px; zIndex:3`，覆盖代码区而不参与布局；面板收起时点齿轮会先展开再开设置，否则浮层会被 `overflow:hidden` 裁掉。
- 头部、页签行、页脚一律 `flex:none`，只有代码区 `flex:1`，所以拖到最矮也不会把行挤成重叠。
- 页签按 `pathKey()` 去重：`F:\a\b.py`、`f:/a/b.py` 两种写法算同一个文件（同一个文件被 `edit` 多次只留最新一条），否则会看到一排同名 chip。

## 不做什么

- 不写事件、不改会话、不注册 Host 服务。
- 不抓 `bash` 里的重定向/heredoc 写文件。
- 不展示 assistant 正文里的代码块。
- 不显示子 agent 会话的写入。

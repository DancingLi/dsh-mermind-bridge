# Mermind 桥接（dsh-mermind-bridge）

让 [Mermind](https://github.com/DancingLi/mermind) 成为 DSH 的输入窗口，并把回复写进 Markdown 文件，DSH 窗口本身可以一直最小化。

## 安装

1. 把本仓库下载到本地任意目录（或 `git clone`）。
2. 在 DSH 的 **插件 → 添加插件** 中选择该目录，安装并启用 **Mermind 桥接**；插件会写入发现文件 `~/.mermind-dsh/bridge.json`。
3. 在 Mermind 中使用工具栏的「发送到 DSH」按钮即可（Mermind v0.1.3 及以上）。

## 功能

- **发送**：Mermind 工具栏的「发送到 DSH」把当前导图的 Mermaid 源码和附加的图片发到 DSH **当前显示的会话**并直接发送，效果与在输入框里输入后按发送一致（模型不支持图片时会返回错误）。
- **输出**：通过这种方式发起的每一轮对话，其回复写入 `输出目录/<会话标题>.md`。只包含这些对话的输出，段与段之间用三层分割线隔开。会话标题变化时文件随之改名。
- 处理中的一段会显示「⏳ DSH 正在处理…」，结束后替换为回复；取消或出错会注明。

## 工作方式

- 本插件在 DSH 网页端记录每个页面正在显示的会话；最近一次被聚焦、切换或打开的页面胜出。
- 启动时写入发现文件 `~/.mermind-dsh/bridge.json`（DSH 本机地址和访问令牌），Mermind 读取它来连接。令牌只存在本机用户目录中。
- 发送走 DSH 输入框同一条 `sessionController.prompt` 路径；请求 ID 以 `mermind-` 开头并记在会话日志里，输出文件完全由会话日志推导，重启后仍能重建。
- 兼容 DSH 0.3 起的接口鉴权：Mermind 调用的两个接口（查状态、发送）由插件自己的令牌把关，不依赖 DSH 登录；DSH 页面上报当前会话的接口使用 DSH 自带的登录态。

## 设置

在 **插件 → 已安装 → Mermind 桥接** 页面上的「Mermind 桥接设置」中修改（「组件」列表里点 Mermind 桥接这一行也能打开同一个表单），保存后立即生效，无需重启 DSH：

| 项 | 默认值 | 说明 |
| --- | --- | --- |
| `outputDir` | `F:\DSH_Workspace_new\DSH_Output` | 回复文件保存位置；可点「选择文件夹…」用系统对话框选择。更改后新回复写到新位置，旧位置已有的文件不动 |
| `content` | `final` | `final` 只写每轮最后一条回复；`all` 写本轮所有回复文字 |
| `separator` | `---`×3 | 段间分割线 |
| `showProgress` | `true` | 处理中时显示提示 |

## 接口（供 Mermind 使用）

所有请求带 `Authorization: Bearer <bridge.json 中的 token>`。

- `GET /plugin/mermind-bridge/status` → `{ ok, target: { sessionId, title, pageLive } | null, outputDir, outputFile }`
- `POST /plugin/mermind-bridge/send`，正文 `{ text, images: [{ mediaType, data(base64), name }], sessionId? }` → `{ ok, sessionId, title, requestId, outputFile }`

## 限制

- 需要至少打开过一次 DSH 网页端（桌面版窗口即可），插件才知道当前显示的是哪个会话；窗口最小化不影响。
- 子代理（subagent）会话不能作为发送目标。

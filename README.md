# Mermind 桥接

将 [Mermind 桌面版](https://github.com/DancingLi/mermind/releases/latest) 的导图、分支或变更发送到 DeepSeek Harness（DSH），按会话保存 Markdown 回复。完整功能需要 Mermind 0.2.0 与桥接 0.4.0 或更高版本。

## 首次安装与旧版迁移

1. 在每台电脑上安装 DSH 和 Mermind。DSH 应支持 `sessionController`、会话投影和 Git 插件更新。打开一个普通 DSH 会话。
2. 打开 [版本标签](https://github.com/DancingLi/dsh-mermind-bridge/tags)，选择最新的正式 `vX.Y.Z` 标签，打开对应提交并复制完整的 40 位提交号。也可从 [Mermind 安装说明](https://github.com/DancingLi/mermind#dsh) 复制已验证的安装地址。
3. 在 DSH 的「插件 → 添加插件」中使用下面的 Git 地址，把 `COMMIT` 换成完整提交号。已使用本地目录的用户先记下原输出设置，在插件管理器移除旧插件后再安装。无需删除原源码或回复文件。

   ```text
   git+https://github.com/DancingLi/dsh-mermind-bridge.git#COMMIT
   ```

4. 启用「Mermind 桥接」，核对输出目录。打开 Mermind 的 **DSH ▾**，点击 **Verbindung prüfen**。确认 **Empfänger** 显示预期会话后即可发送。

### 自动更新

插件启动约一分钟后检查本仓库的正式版本标签，随后每六小时检查一次。若会话正在处理、消息排队或文件正在写入，会延后约五分钟。插件只向 GitHub 查询公开的标签信息，更新地址固定为本仓库的完整提交号。DSH 插件管理器负责版本、包名、来源和兼容性检查，热更新失败会尝试恢复旧版。若宿主提示需要重启，在工作保存后重启 DSH。

本地目录、分支名、其他仓库和不支持 Git 更新的宿主会跳过自动更新。安装更新依赖 GitHub 网络可用。自动更新只更新软件，每台电脑的令牌、导图绑定、历史和输出目录各自独立。

## 使用

- **DSH folgen** 跟随最近使用且仍在线的 DSH 页面。目标变化或页面失联时会阻止按旧预览投递。**Aktuelle Sitzung anheften** 固定到本图，**Neue Sitzung** 在当前 DSH 会话所属工作区创建并绑定新会话。子代理和已归档会话不能接收发送。
- 选择 **Inhalt** 预览整图、分支、分支及祖先、变更或扩展请求。纸飞机和 `Ctrl/Cmd + Shift + Enter` 直接发送整图及附件。
- 点击底部 **DSH** 查看 **Sendeverlauf**。这里能区分入队、生成、完成、保存、失败和取消。**Empfang prüfen** 核对接收状态。接收未确认时，重试使用同一请求号和原会话。**Nur Speichern wiederholen** 仅补写 Markdown。对已取消或生成失败的记录发起新请求会再次调用模型。
- **In Mindmap übernehmen** 打开回复预览，检查原文、勾选节点并比较源码。编辑过导图时先核对目标。应用后可一步撤销。界面状态、历史和程序生成的进度文字使用德语，原始内容、标题和路径保持原文。

## 输出设置

在 DSH 的「插件 → 已安装 → Mermind 桥接」中修改，保存后自动生效。

| 字段 | 默认值 | 用途 |
| --- | --- | --- |
| `outputDir` | `~/DSH_Output` | 支持用户主目录。Windows 上若已有旧目录 `F:\DSH_Workspace_new\DSH_Output`，默认沿用。改目录时保留旧文件 |
| `content` | `final` | `final` 保存每轮最后一条可见回复，`all` 保存本轮各条可见回复 |
| `separator` | 三行 `---` | 每轮回复之间的分隔线 |
| `showProgress` | `true` | 生成时显示「⏳ DSH erstellt die Antwort …」 |

每个会话一份 Markdown，只记录由 Mermind 发起的轮次。文件随会话标题改名。遇到重名、文件被手动编辑或旧索引无法确认归属时，会保留原文件并另选文件名。相同轮次的多个请求共享该轮回复。每条回复最多保留 20 万字符，排除推理和工具调用。

## 本机接口与隐私

Mermind 主进程读取 `~/.mermind-dsh/bridge.json` 中的本机地址和令牌，使用 Bearer 鉴权。请勿分享发现文件或复制到其他电脑。导图和附件交给 DSH 当前配置的模型处理。历史存放在 Mermind 本机，含源图快照、消息正文、回复、路径和会话标识，不保存令牌和图片数据。

以下路径相对于 `/plugin/mermind-bridge`，协议版本为 2。

| 方法与路径 | 含义 |
| --- | --- |
| `GET /status` | 查询版本、目标、页面在线状态、可用操作、输出目录和更新状态 |
| `POST /send` | 发送 `text`、`images`、`clientRequestId`（UUID），指定固定 `sessionId` 或预览的 `expectedSessionId`。回执含 `sessionId` 和 `requestId`，仅代表接收 |
| `POST /create` | 由当前 `sessionId` 确定工作区并新建会话 |
| `POST /result` | 按 `sessionId` 和 `requestId` 查询状态、回复和已验证的输出路径。`retryWrite: true` 可单独补写 |
| `POST /open` | 请求在线 DSH 窗口打开指定 `sessionId` |

`/presence` 和 `/navigation` 由 DSH 页面调用，使用宿主的登录态。Mermind 不需要 DSH 登录凭据。

## 开发验证

使用 Node.js 22 或更新版本执行 `npm test`。测试使用临时目录、本机 HTTP 服务和模拟的 DSH 控制器。`npm pack --dry-run` 可核对分发文件。本地目录安装适用于开发，保留本地修改并跳过自动更新。

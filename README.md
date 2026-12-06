# GitHub Issue Advisor (ACP + CLI)

一个面向开发者的 **Chrome MV3 Side Panel 扩展 + 本地只读 Bridge**：在任意 GitHub Issue 页面一键生成**结合真实仓库源码**的处理建议，并在同一分析上下文中通过补充背景增量更新方案、直观展示步骤变化与待澄清项闭环。

## 核心特性

- **两种 Agent 接入方式**。ACP 支持 OpenCode、Devin、Gemini 和 Codex / Claude 适配器，也支持本地配置的自定义 ACP Agent。CLI 直连支持 [Codex CLI](https://developers.openai.com/codex/cli/) 和 [Claude Code](https://code.claude.com/docs/en/setup)。在终端用 `codex login` 或 `claude auth login` 登录，再到设置的「CLI 直连」分组选择对应工具并保存。Bridge 通过标准输入向 `codex exec` 或 `claude -p` 传递 Issue 和预检索片段。两种 CLI 都可在「分析设置 → CLI 模型」从下拉列表选择模型，选择「CLI 默认」即可恢复默认设置。配置按 Agent 分别保存，从下次分析生效。Codex 以临时会话运行，跳过用户配置并将工具文件访问限定在只读空目录。
- **只读代码感知 + 可验证代码行链接**：
  - 自动匹配本机已有 Git 仓库（支持 fork 的 `upstream` / `origin` 多 remote），未命中时支持体积提示 + 一键浅克隆，或降级为仅 Issue 模式；
  - 分析前用 `git grep` 返回候选文件、命中行号和原文。
  - 点击已验证的行号即可在侧栏查看上下文。快照对应已验证的远端提交时，还可跳转到 GitHub 上的同一行。
- **增量补充与条目级差异闭环**：
  - 侧边面板展示 **Issue 标题与原链接**、**问题摘要**、**建议处理步骤**、**待澄清信息**；
  - 待澄清项旁提供 **「补充这条」** 快捷按钮；补充分析会带上旧结果和历史背景产出新版本；ACP 可复用会话，通过确定性 Diff 校正精确标出 `新增` / `已调整`（可展开旧版原文）/ `已移除`（删除线）与 `已澄清` 状态，消除模型微调措辞噪音。
- **跟进与交接**：点击步骤序号标记完成，从最近记录重新打开分析。可复制当前版本的修复任务给编码 Agent，也可复制剩余问题作为 Issue 评论草稿。
- **Agent 设置**：配对后从 ACP Agent 探测可选的模型、速度及思考深度。只展示当前 Agent 提供的参数。
- **四层只读安全隔离 + 本地鉴权**：
  - 专为「公开 Issue 正文存在提示词注入」场景设计，永不触碰你的真实工作区。

## 架构概览

```mermaid
flowchart LR
  GH["GitHub Issue Page\n(Content Script Button)"] -->|sync sidePanel.open| SP["Chrome MV3 Side Panel\n(React + WXT)"]
  SP <-->|Bearer Token + Fixed Origin\nHTTP / SSE| BR["Local Bridge\n(127.0.0.1:4319)"]
  BR -->|gh issue view / REST| API["GitHub Issue & Comments"]
  BR -->|Isolated Git Snapshot\nowner__repo@sha__num| SNAP["Read-Only Snapshot CWD"]
  BR <-->|ACP stdio JSON-RPC| AGENT["Local ACP Agent\n(opencode / devin / codex / claude)"]
  BR <-->|stdin / stdout| CLI["Codex CLI / Claude Code CLI"]
  AGENT -.->|Read-Only| SNAP
```

### 仓库结构

| 包 | 职责 |
|---|---|
| `packages/shared` | 共享 Zod Schema、JSON 抽取、自包含防注入 Prompt 构造器、确定性条目级 Diff 校正、Markdown 导出 |
| `apps/bridge` | 本地只读 Bridge（Token 配对与 Host/Origin 鉴权、`gh` 抓 Issue、三级仓库解析与隔离快照、`git grep` 预检索、ACP 进程池与权限护栏、代码行校验、SSE 单飞与断线保活） |
| `apps/extension` | Chrome MV3 扩展（WXT + React）：Issue 页轻量按钮注入、原生 Side Panel 窄屏 UI、版本管理、错误与空状态处理、DOM 兜底提取 |

## 快速开始

### 前置条件

- Node.js `>= 20`、`pnpm >= 9`、`git`
- 已登录的 Codex CLI、Claude Code CLI，或至少一个本机可用的 ACP Agent（例如 `opencode`、`devin`、`gemini`、`codex-acp`、`claude-agent-acp`）
- 推荐安装并登录 [GitHub CLI (`gh`)](https://cli.github.com/)（用于完整拉取 Markdown 正文、近期评论及私有仓库 Issue）

### 1. 安装依赖并构建

```bash
pnpm install
pnpm build
```

### 2. 注册本地 Bridge（仅需一次）

```bash
pnpm setup:bridge
```

macOS 和 Linux 上的 Chrome / Chromium 会在扩展连接时启动 Bridge。自动启动的 Bridge 空闲 30 分钟后退出，分析、克隆或流式连接期间会保持运行。移动项目目录后，请在新目录重新运行注册命令。

开发调试时可运行 `pnpm dev:bridge`，让 Bridge 持续运行并监听代码改动。

首次设置会自动：
- 生成 32 字节随机配对 Token 并保存到 `~/.issue-advisor/token`（权限 `0600`，可用 `cat ~/.issue-advisor/token` 查看）；
- 生成配置文件 `~/.issue-advisor/config.json` 并自动探测本机支持的 CLI、ACP Agent 与常见代码目录（`~/dev`、`~/repos`、`~/workspace`、`~/Projects`、`~/code`、`~/Developer`、`~/Documents/GitHub` 等，配置中支持 `~` 路径展开）。

### 3. 在 Chrome 加载扩展并配对

1. 打开 `chrome://extensions/`，开启右上角 **开发者模式**。
2. 点击 **加载已解压的扩展程序**，选择 `apps/extension/.output/chrome-mv3`。
3. 打开任意 GitHub Issue 页面（`https://github.com/<owner>/<repo>/issues/<number>`），点击页面内的 **「生成处理建议」** 按钮（或点击工具栏插件图标）。
4. macOS 和 Linux 上的 Chrome / Chromium 会自动连接到本机 Bridge。首次使用更新后版本时，完成上述注册并重新加载扩展，使浏览器获得原生通信权限。

其他浏览器或自动连接不可用时，运行 `pnpm dev:bridge`，点击面板右上角设置图标，粘贴 `~/.issue-advisor/token` 中的配对 Token，点击 **「测试并保存」** 即可开始使用。

## 配置文件 (`~/.issue-advisor/config.json`)

为避免浏览器侧通过 HTTP 注入可执行命令或任意本地路径，自定义 Agent 命令、`scanRoots` 与 `repoOverrides` 仅支持本地手动编辑：

```json
{
  "port": 4319,
  "selectedAgentId": "opencode",
  "scanRoots": [
    "/Users/you/workspace",
    "/Users/you/Projects"
  ],
  "repoOverrides": {
    "owner/repo": "/Users/you/path/to/local-repo"
  },
  "customAgents": {},
  "initialTimeoutMs": 300000,
  "followUpTimeoutMs": 180000
}
```

## 安全与只读边界

公开仓库的 Issue 标题、正文与评论由外部第三方控制，存在提示词注入风险。本工具采用多层防御：

1. **隔离快照 `cwd`**：代码模式的 ACP 会话使用 `~/.issue-advisor/snapshots/<owner>__<repo>@<sha>__<issueNumber>` 的独立 Git 快照。直连 CLI 在 Bridge 的空目录运行，代码证据来自标准输入。
2. **强制切入并持续核对只读模式**：`session/new` 后切入并核对只读模式（兼容 ACP `configOptions` 与 `modes`），会话中途离开只读模式立即作废并中止。
3. **默认拒绝权限回调 + 快照越界拦截**：仅放行快照根目录内的 `read` / `search` / `think`，拒绝 `edit` / `delete` / `execute` / `fetch` 及任何快照外路径读取。
4. **Prompt 隔离 + 事后验污**：Issue 正文与评论经闭合标签转义后包裹于 `<untrusted_issue_data>`；每轮结束后执行 `git -c core.fsmonitor=false status --porcelain --ignored --untracked-files=all`，发现任何改动立即标为不可信并销毁快照。
5. **本地 Bridge 鉴权**：仅绑定 `127.0.0.1`，严格校验 `Host`、固定扩展 ID `Origin` 与 `Authorization: Bearer <token>`。

## 开发与测试

```bash
pnpm typecheck   # 全量 TypeScript 类型检查
pnpm test        # 运行 shared / bridge (含 Mock ACP 集成测试) / extension 单测
pnpm build       # 构建全部包与 Chrome MV3 扩展
```

## License

[MIT](./LICENSE)

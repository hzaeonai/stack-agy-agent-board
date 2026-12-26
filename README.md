<!-- stack-readme:masthead -->
<div align="center">

<h1>stack-agy-agent-board · 代理任务</h1>

<p><strong>在 Antigravity 里把任务派给 Codex、OpenCode 或 Pi，并在同一块面板看进度、改动文件和最终回复。</strong></p>

<p><a href="#quick-start"><strong>快速开始</strong></a> &nbsp;·&nbsp; <a href="#usage"><strong>派活与巡检</strong></a> &nbsp;·&nbsp; <a href="#privacy"><strong>隐私与安全</strong></a></p>

<!-- stack-readme:metadata -->
<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF%E8%AF%81-MIT-eab308?style=flat-square" alt="许可证 · MIT"></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B-3776ab?style=flat-square" alt="Node.js 22.13+">
  <img src="https://img.shields.io/badge/%E7%89%88%E6%9C%AC-0.1.0-16a34a?style=flat-square" alt="版本 · 0.1.0">
</p>

<p><strong>简体中文</strong> &nbsp;·&nbsp; <a href="README.en.md" hreflang="en">English</a></p>

</div>
<!-- stack-readme:masthead:end -->

<!-- stack-readme:hero:start -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/overview-dark.svg">
    <img width="960" src="assets/readme/overview.svg" alt="Antigravity 对话与代理任务面板发出派活，经 MCP 派给 Codex、OpenCode、Pi，结果回到面板。">
  </picture>
</p>

<p align="center"><sub>派活来自对话或面板，三种执行器共用同一套回看界面；执行器各自读取本机已配置的模型。</sub></p>
<!-- stack-readme:hero:end -->

<a id="usage"></a>

## 派活与巡检

在 Antigravity 对话里说一句，或用插件附带的提示语「派发一个任务给 OpenCode 或 Pi」：

```text
派发一个任务给 OpenCode：在 /path/to/app 里修复登录页 P95 超过 2s 的问题，完成后列出改动文件。模型留空。
```

返回里有会话 ID、工作目录和后续查询方式：

```text
已派发给 OpenCode（新任务）
会话 ID：opencode:<session-id>
工作目录：/path/to/app
可用 get_agent_task 查询进度或在「代理任务」面板查看实时日志。
```

接下来二选一：

- **继续用对话查**：把会话 ID 交给 `get_agent_task`，得到状态、耗时、轮次、Token 与缓存命中率、输出速率、最近动作、改动文件和最终回复；不传会话 ID 时返回最近 7 天的派发摘要，适合同时盯着几个任务。
- **打开面板看**：`open_agent_board` 打开「代理任务」，或在侧栏 `aux_pane` / 整页 `global` 入口进入。左侧按执行器和状态筛选会话（自动关联面板派发与对话终端 `run_command` 发起的任务，含纯文本模式 `opencode run`），右侧在概览、执行日志、改动文件、任务信息之间切换；概览实时展示任务进度、轮次与步骤、上下文占比、缓存命中率与输出速率（`tok/s`），日志条目可展开命令、工具调用、子代理活动，改动文件可按 UTF-8 文本预览。

两种入口读的是同一份日志。同一任务续轮或追问时，`dispatch_agent_task` 可传入 `sessionId`，或传入稳定的业务键 `taskKey`（同一执行器与工作目录下自动命中最近会话，无需手工记 ID；传 `forceNew: true` 可强制新开并接管该键）。任务没跑完时会自动排队到下一轮（Codex / Pi 还支持本轮纠偏），已结束则续同一会话，不用重述上下文。Codex 的续轮会核对它当前最后一轮是否与看板记录一致，不一致时拒绝发送，以免接错上下文。

面板内部还有若干 `app_*` 工具，只对 UI 开放，不用于对话调用。

## 三个执行器的差别

| 执行器 | 控制通道 | 面板里能做的 | 本机依赖 |
| --- | --- | --- | --- |
| Codex | `codex app-server`（WebSocket over UDS） | 本轮补充（`steer`）、下一轮排队、`turn/interrupt` 官方中止、`solo`/`parallel`/`review` 协作模式、独立 Git Worktree、查看子代理会话 | `codex` CLI 及其会话目录 |
| OpenCode | `opencode serve`（HTTP + Basic Auth + SSE `/api/event`，自动降级 CLI） | 续轮、下一轮排队、`/api/session/{id}/interrupt` 官方中止、权限网关应答、指定 Agent/模型、独立 Git Worktree | `opencode` CLI 与会话数据库（`opencode debug paths db`） |
| Pi | `pi --mode rpc`（长驻 JSONL 通道） | 本轮补充（`steer`）、续轮、下一轮排队（`follow_up`）、`abort` 官方中止、思考深度（off～max）、独立 Git Worktree | `pi` CLI 与会话日志 |

模型列表优先走各端官方通道（Codex `model/list`、OpenCode `/api/model`、Pi `get_available_models`），不支持或失败时自动降级读取本地配置/CLI 输出，60 秒内复用缓存。留空沿用该执行器默认模型，绝不写死模型名。执行器未安装会在面板标成「未检测到本机 CLI」，其余执行器照常可用。

## 任务状态真源、过程管理与次级用量

插件以**任务派发、过程可观测、可中止、可审计**为第一优先级，上下文与用量为次级指标：

- **单一真源与事件驱动**：所有派发与过程事件写入本地 `tasks.sqlite`（WAL 模式），状态由实时事件与回执驱动；历史日志仅用于回填且不得覆盖事件状态。未确认回执（`assumed`）落为 `uncertain`，等待事件对账升级。
- **进程生命周期持久化**：子进程以 detached 进程组运行，PID/PGID 落库；MCP Server 重启后启动 `adopt` 对账，仍可中止存活任务，避免孤儿进程。
- **三层自研进度上报（仅反重力派单生效）**：支持原生计划/待办折算（Codex `update_plan`、OpenCode `todowrite`）、内置零依赖进度 MCP（`plugin/server/progress-mcp.mjs`，仅按需手动接入）及文本进度标记（`[progress: 45% 阶段说明]`）。进度提示注入（`injectProgressHint`）只追加到反重力派发的任务指令末尾，终端直跑 OpenCode / Codex / Pi 不受影响；插件启动时会自动清理旧版全局同步遗留的 `AGENTS.md` 受控块与 `opencode.json` 中的 `stack_agy_progress` 注册，**不再向任何全局配置写入进度规则**。
- **上下文与用量（次级优雅降级）**：优先取实时事件与官方 API（如 Pi `get_session_stats`），其次回填；任一指标缺失时稳定显示 `—`，绝不为了补指标触发全量日志解析或阻塞主链路。列表默认瘦身，面板按运行中 3s / 空闲 30s 自适应轮询。

<a id="privacy"></a>

## 隐私与安全

- **不联网 & 本地只读回填**：插件无任何上传通道；会话日志仅只读回填，不修改历史记录。
- **环境变量只读安全策略（防模型降权）**：关键安全项仅从启动环境读取，无法通过 MCP 工具或面板修改：
  - `STACK_AGY_PERMISSION_MODE`：权限档位，可选 `readonly`（只读，Pi 自动加 `--tools read,grep,find,ls`，Codex 走 `read-only` 沙箱）/ `workspace`（默认，工作区内经策略放行）/ `strict`（严格，拒绝自动批准，需人工确认）。
  - `STACK_AGY_ALLOWED_ROOTS`：允许的工作区根目录白名单（冒号或逗号分隔，默认当前工作区）；强制 `realpath` 校验，拒绝 `/`、`$HOME`、`/Users`、`/home`、`/tmp` 作为白名单根。
  - `STACK_AGY_SYNC_GLOBAL_PROGRESS`：已废弃且忽略。插件不再写入全局 `AGENTS.md` / `opencode.json`；启动时仅清理旧版遗留的受控进度块与 `stack_agy_progress` MCP 注册（清理前生成 `.stack-agy.bak` 备份）。
  - `STACK_AGY_STOP_CODEX_DAEMON`：退出时是否顺带停止 Codex app-server daemon，默认 `0`。
- **统一审批网关与危险命令审计**：三端审批请求统一经安全网关评估，拦截 `rm -rf /`、`mkfs`、`dd ... of=/dev/`、`git push --force`、`curl|wget ... | sh`、`sudo`、写入 `~/.ssh`/`~/.aws`/`.env` 等高危操作；全部审批与拦截记录落 `tasks.sqlite` 的 `audit` 表并在面板详情页告警展示。
- **全链路脱敏**：统一脱敏模块（`plugin/server/redact.mjs`）覆盖时间线、文件预览与任务描述，自动脱敏 Bearer/Basic 令牌、常见密钥赋值、API Key、JWT、私钥 PEM 及 URL 内嵌密码。
- **三端通用隔离**：`dispatch_agent_task` 传入 `worktree: true` 时，三端均可运行在独立 `git worktree` 中，保持主仓库干净。
- **本地数据与渲染说明**：`${PLUGIN_DATA}`（默认 `~/.gemini/config/plugin-data/stack-agy-agent-board`）目录权限 `0700`，`settings.json`、`dispatch.sqlite`、`tasks.sqlite` 权限 `0600`；`ui://` 交互面板仅在 Antigravity App 中渲染。

<a id="quick-start"></a>

## 快速开始

### 让 Agent 安装（推荐）

先在 Agent 中打开这个项目的文件夹，或附上项目 ZIP，再发送下面这段话。

```text
请帮我安装这个项目到 Antigravity：stack-agy-agent-board。
先核对安装说明和我当前的环境，保留已有配置。安装后验证是否可用，告诉我在哪里打开或怎么调用。
```

### 确认前提

- macOS，已安装 Antigravity（插件目录为 `~/.gemini/config/plugins`）。
- Node.js 22.13+（启动器按 Homebrew、`PATH`、volta、fnm、nvm 的顺序查找 `node`）。
- 至少装一个目标执行器 CLI：`codex`、`opencode`、`pi`。缺失的会被标出来，不影响其余执行器。
- 执行器不在常见 `PATH` 位置时，在启动环境里用 `STACK_AGY_CODEX_BIN`、`STACK_AGY_OPENCODE_BIN`、`STACK_AGY_PI_BIN` 指向可执行文件。

### 构建、自检并挂载

在仓库根目录依次执行。`./install.sh` 会把 `plugin/` 软链接到 `~/.gemini/config/plugins/stack-agy-agent-board`，并跑一次启动器自检：

```bash
npm --prefix web ci
npm run build
npm test
./install.sh
```

没有独立的 npm 安装声明，这里统一用 npm 命令。可选：`npm run smoke` 会打印本机检测到的执行器、各自的模型数量，以及三种会话数据的实际位置。

### 打开第一个任务

1. 重启 Antigravity，在插件管理中确认 **代理任务**（`stack-agy-agent-board`）已启用，并重启 `board` MCP Server。
2. 在对话里说「打开代理任务看板」，或直接用插件提示语派活。
3. 派发成功后，面板里出现会话卡片，执行日志开始刷新；此时再用 `get_agent_task` 就能看到同一条任务的状态。

**期望结果**：对话返回带 `会话 ID` 的确认，面板中对应会话的状态与执行日志随之刷新，最终回复和改动文件都能在面板里打开。

<details>
<summary>入口与数据位置</summary>

| 项目 | 位置 |
| --- | --- |
| 插件清单 | `plugin/plugin.json`（显示名「代理任务」，版本 0.1.0） |
| MCP Server | `plugin/mcp_config.json` → `bin/run-node.sh server/index.mjs --data-dir=${PLUGIN_DATA}` |
| 内置进度 MCP | `plugin/server/progress-mcp.mjs`（零外部依赖，暴露 `report_progress` 工具；仅按需手动接入，不自动注册） |
| 面板前端 | `plugin/dist/app.html`，由 `web/` 构建出的单文件 HTML |
| 设置与派单记录 | `${PLUGIN_DATA}` 下的 `settings.json` 与 `dispatch.sqlite` |
| 会话来源 | Codex `~/.codex/sessions`；OpenCode `~/.local/share/opencode/opencode.db`；Pi `~/.pi/agent` |

</details>

## 三个 MCP 工具

| 工具 | 用途 | 关键参数 |
| --- | --- | --- |
| `open_agent_board` | 打开「代理任务」面板，可预选执行器或直接定位会话 | `runner`、`sessionId` |
| `dispatch_agent_task` | 派发新任务或按 `sessionId` / `taskKey` 复用续轮，返回会话 ID | `prompt`（必填）、`runner`、`cwd`、`sessionId`、`taskKey`、`forceNew`、`model`、`mode`、`agent`、`thinking`、`worktree` |
| `get_agent_task` | 查单条任务详情，或列出最近派发摘要 | `sessionId`（可带 `runner:` 前缀）、`runner`、`limit` |

## 开发

```bash
npm --prefix web run dev       # 前端在 Vite 中调试
npm --prefix web run typecheck # 类型检查
npm run test                   # MCP Server 与执行器测试
```

- `plugin/server/`：MCP Server、执行器驱动（`runners/`）、本地派单记录与文件预览。
- `web/`：React 面板，构建产物写入 `plugin/dist/app.html`。
- `tests/`：`node --test` 用例，以及手工运行的本机探测脚本 `smoke-local.mjs`。

<a id="license"></a>

## 许可证

[MIT](LICENSE)

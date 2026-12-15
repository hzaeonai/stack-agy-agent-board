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

两种入口读的是同一份日志。任务没跑完时，`dispatch_agent_task` 继续传入 `sessionId` 会把新指令排到下一轮；Codex 还能在本轮补充。任务已结束则续同一会话，不用重述上下文。Codex 的续轮会核对它当前最后一轮是否与看板记录一致，不一致时拒绝发送，以免接错上下文。

面板内部还有若干 `app_*` 工具，只对 UI 开放，不用于对话调用。

## 三个执行器的差别

| 执行器 | 面板里能做的 | 本机依赖 |
| --- | --- | --- |
| Codex | 本轮补充、下一轮排队、`solo` / `parallel` / `review` 协作模式，查看子代理会话；不支持中途中止 | `codex` CLI 及其会话目录 |
| OpenCode | 续轮、下一轮排队、中止运行中任务；可指定 Agent、模型，或使用独立 Git Worktree | `opencode` CLI 与会话数据库 |
| Pi | 续轮、下一轮排队、中止运行中任务；可指定思考深度（off～max） | `pi` CLI 与会话日志 |

模型下拉在打开面板时读取本机配置：Codex 的 `config.toml` 与 `models.json`、`opencode models`、`pi --list-models`，每 60 秒内复用缓存。留空就沿用该执行器自己的默认模型，插件不写死模型名。执行器没装会在面板里标成「未检测到本机 CLI」，其余执行器照常可用。

## 零外部依赖的进度与用量监控

无需安装第三方进度软件，插件内置完整的三端进度与用量体系：

- **三层自研进度上报**：同时支持原生计划/待办自动折算（Codex `update_plan`、OpenCode `todowrite`）、内置零依赖 MCP（`plugin/server/progress-mcp.mjs`，暴露 `report_progress` 工具，完整兼容 OpenCode 2.x 的 `execute` 嵌套调用），以及轻量文本进度标记（`[progress: 45% 阶段说明]`）。
- **开箱即用的全局同步**：设置中默认开启「派发自动注入进度提示」与「全局同步进度上报」。启动或切换开关时，仅对本机已存在的 CLI 配置目录以受控注释块同步 `AGENTS.md`（并为 OpenCode 注册内置 `stack_agy_progress` MCP），让终端直跑的 CLI 任务也能实时显示进度条；关闭开关即精准移除，保留原有配置不变。
- **统一口径的真实用量**：三端对齐总输入（含缓存）、累计 Token、缓存命中率、输出速率（`tok/s`）、轮次与步骤及费用；OpenCode 自动合并 `opencode.db` 内置 `models-dev` 目录与自定义 `opencode.json` 获取上下文窗口上限。

<a id="privacy"></a>

## 隐私与安全

- **不联网**：插件本身没有上传通道，会话正文、代码和派单内容都留在本机。
- **最小化本地读写**：会话时间线与用量均以只读方式解析 Codex `~/.codex/sessions`、OpenCode `~/.local/share/opencode/opencode.db`、Pi `~/.pi/agent` 及 Antigravity 对话记录；仅在开启「全局同步进度上报」时，向已存在的 CLI 配置目录写入受控进度注释块（及 OpenCode `opencode.json` 中的 `mcp.servers.stack_agy_progress`），关闭开关即可自动清理。
- **展示前脱敏**：`Bearer` 令牌、`api_key` / `password` / `secret` 一类赋值、`sk-…` 与 GitHub 令牌在输出到面板或 MCP 结果前会被替换为 `[redacted]`。
- **本地数据**：设置与派单记录写在 `${PLUGIN_DATA}`，未注入该变量时回退到 `~/.gemini/config/plugin-data/stack-agy-agent-board`；`settings.json` 与 `dispatch.sqlite` 权限为 `0600`，目录为 `0700`。删除这个目录即可重置。
- **自动批准要先想清楚**：默认权限策略会让执行器在工作区里非交互地改文件、跑命令。不确定时在设置页切到「严格模式」，改用各 CLI 自己的确认流程。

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
| 内置进度 MCP | `plugin/server/progress-mcp.mjs`（零外部依赖，暴露 `report_progress` 工具） |
| 面板前端 | `plugin/dist/app.html`，由 `web/` 构建出的单文件 HTML |
| 设置与派单记录 | `${PLUGIN_DATA}` 下的 `settings.json` 与 `dispatch.sqlite` |
| 会话来源 | Codex `~/.codex/sessions`；OpenCode `~/.local/share/opencode/opencode.db`；Pi `~/.pi/agent` |

</details>

## 三个 MCP 工具

| 工具 | 用途 | 关键参数 |
| --- | --- | --- |
| `open_agent_board` | 打开「代理任务」面板，可预选执行器或直接定位会话 | `runner`、`sessionId` |
| `dispatch_agent_task` | 派发新任务或续轮，返回会话 ID | `prompt`（必填）、`runner`、`cwd`、`sessionId`、`model`、`mode`、`agent`、`thinking`、`worktree` |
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

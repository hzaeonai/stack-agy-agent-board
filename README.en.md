<!-- stack-readme:masthead -->
<div align="center">

<h1>stack-agy-agent-board · Agent Tasks</h1>

<p><strong>Dispatch work to Codex, OpenCode or Pi from Antigravity, then watch progress, changed files and final replies in one panel.</strong></p>

<p><a href="#quick-start"><strong>Quick start</strong></a> &nbsp;·&nbsp; <a href="#usage"><strong>Dispatching and monitoring</strong></a> &nbsp;·&nbsp; <a href="#privacy"><strong>Privacy and safety</strong></a></p>

<!-- stack-readme:metadata -->
<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-eab308?style=flat-square" alt="License · MIT"></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B-3776ab?style=flat-square" alt="Node.js 22.13+">
  <img src="https://img.shields.io/badge/version-0.1.0-16a34a?style=flat-square" alt="Version · 0.1.0">
</p>

<p><a href="README.md" hreflang="zh-CN">简体中文</a> &nbsp;·&nbsp; <strong>English</strong></p>

</div>
<!-- stack-readme:masthead:end -->

<!-- stack-readme:hero:start -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/overview-dark.svg">
    <img width="960" src="assets/readme/overview.svg" alt="A dispatch from the Antigravity chat and Agent Tasks panel goes through MCP to Codex, OpenCode and Pi, and results come back to the panel.">
  </picture>
</p>

<p align="center"><sub>Dispatches start in the chat or in the panel; all three runners share the same review view and read the models configured on your machine.</sub></p>
<!-- stack-readme:hero:end -->

<a id="usage"></a>

## Dispatching and monitoring

Say one sentence in the Antigravity chat, or use the bundled prompt "派发一个任务给 OpenCode 或 Pi":

```text
Dispatch this to OpenCode: in /path/to/app, fix the login page whose P95 is over 2s, then list the files you changed. Leave the model empty.
```

The reply carries a session ID, the working directory and how to follow up:

```text
已派发给 OpenCode（新任务）
会话 ID：opencode:<session-id>
工作目录：/path/to/app
可用 get_agent_task 查询进度或在「代理任务」面板查看实时日志。
```

Then pick either path:

- **Stay in the chat**: pass the session ID to `get_agent_task` to read status, elapsed time, recent actions, changed files and the final reply. Without a session ID it returns a summary of dispatches from the last 7 days, which helps when several tasks run in parallel.
- **Open the panel**: `open_agent_board` opens Agent Tasks, also reachable from an `aux_pane` side view or the `global` page. Filter sessions by runner and status on the left, then switch between overview, execution log, changed files and task info on the right. Log entries expand to commands, tool calls and sub-agent activity; changed files can be previewed as UTF-8 text.

Both entry points read the same logs. While a task is running, calling `dispatch_agent_task` again with its `sessionId` queues the new instruction for the next turn, and Codex can take it mid-turn. If the task already finished, the same session resumes, so you do not restate context. Resuming a Codex session first checks that its latest turn still matches the board's record and refuses to send when it does not, so the instruction never lands in the wrong context.

The server also exposes several `app_*` tools reserved for the UI; they are not meant for chat calls.

## How the runners differ

| Runner | What the panel can do | Local dependency |
| --- | --- | --- |
| Codex | Mid-turn steering, next-turn queueing, `solo` / `parallel` / `review` collaboration modes, sub-agent sessions; no mid-run abort | The `codex` CLI and its session folder |
| OpenCode | Resume, next-turn queue, abort a running task; pick an agent, a model, or an isolated Git worktree | The `opencode` CLI and its session database |
| Pi | Resume, next-turn queue, abort a running task; pick a thinking level (off to max) | The `pi` CLI and its session logs |

Model lists are read from your local config when the panel opens: Codex `config.toml` and `models.json`, `opencode models`, and `pi --list-models`, each cached for 60 seconds. Leaving the field empty keeps the runner's own default; the plugin never hard-codes model names. A missing runner shows as "未检测到本机 CLI" and leaves the others usable.

<a id="privacy"></a>

## Privacy and safety

- **No uploads**: the plugin has no outbound channel. Conversation text, code and dispatch content stay on your machine.
- **Read-only session access**: the timeline is rebuilt by parsing Codex `~/.codex/sessions`, OpenCode `~/.local/share/opencode/opencode.db`, Pi `~/.pi/agent` and Antigravity conversation records, all read-only.
- **Redaction before display**: `Bearer` tokens, `api_key` / `password` / `secret` assignments, `sk-…` keys and GitHub tokens become `[redacted]` before reaching the panel or an MCP result.
- **Local data**: settings and dispatch records live in `${PLUGIN_DATA}`, falling back to `~/.gemini/config/plugin-data/stack-agy-agent-board`. The directory is created with mode `0700`, and `settings.json` plus `dispatch.sqlite` use `0600`. Delete the folder to reset.
- **Weigh auto-approval first**: the default permission mode lets runners edit files and run commands in the workspace without interactive prompts. When unsure, switch to "严格模式" in settings and rely on each CLI's own confirmation flow.

<a id="quick-start"></a>

## Quick start

### Ask your agent to install it (recommended)

Open the project folder in your agent or attach its ZIP, then send:

```text
Please install this project for Antigravity: stack-agy-agent-board.
Check the instructions against my setup and keep my existing settings. Verify it works and show me where to open or invoke it.
```

### Check prerequisites

- macOS with Antigravity installed (plugins live in `~/.gemini/config/plugins`).
- Node.js 22.13+ (the launcher looks for `node` in Homebrew, `PATH`, volta, fnm and nvm, in that order).
- At least one runner CLI: `codex`, `opencode` or `pi`. Missing ones are flagged and do not affect the others.
- If a runner lives outside the usual `PATH` locations, point `STACK_AGY_CODEX_BIN`, `STACK_AGY_OPENCODE_BIN` or `STACK_AGY_PI_BIN` at the executable in the launcher environment.

### Build, check and mount

Run these from the repository root. `./install.sh` symlinks `plugin/` into `~/.gemini/config/plugins/stack-agy-agent-board` and runs a launcher self-check:

```bash
npm --prefix web ci
npm run build
npm test
./install.sh
```

There is no separate package-manager declaration, so npm commands are the supported path. Optional: `npm run smoke` prints the runners found on your machine, their model counts, and where each session store lives.

### Open your first task

1. Restart Antigravity, confirm **代理任务** (`stack-agy-agent-board`) is enabled, and restart the `board` MCP server.
2. Say "打开代理任务看板" in the chat, or use the bundled prompt to dispatch.
3. After a successful dispatch the panel shows a session card and starts refreshing its execution log, and `get_agent_task` reads the same task.

**Expected result**: the chat reply includes a `会话 ID`, and the panel's status, execution log, final reply and changed files for that session update as the task runs.

<details>
<summary>Entry points and data locations</summary>

| Item | Location |
| --- | --- |
| Plugin manifest | `plugin/plugin.json` (display name 代理任务, version 0.1.0) |
| MCP server | `plugin/mcp_config.json` → `bin/run-node.sh server/index.mjs --data-dir=${PLUGIN_DATA}` |
| Panel frontend | `plugin/dist/app.html`, a single HTML file built from `web/` |
| Settings and dispatch records | `settings.json` and `dispatch.sqlite` in `${PLUGIN_DATA}` |
| Session sources | Codex `~/.codex/sessions`; OpenCode `~/.local/share/opencode/opencode.db`; Pi `~/.pi/agent` |

</details>

## The three MCP tools

| Tool | Purpose | Key arguments |
| --- | --- | --- |
| `open_agent_board` | Open the Agent Tasks panel, optionally preselecting a runner or a session | `runner`, `sessionId` |
| `dispatch_agent_task` | Start a task or continue a session, returns the session ID | `prompt` (required), `runner`, `cwd`, `sessionId`, `model`, `mode`, `agent`, `thinking`, `worktree` |
| `get_agent_task` | Read one task, or list recent dispatches | `sessionId` (a `runner:` prefix is allowed), `runner`, `limit` |

## Development

```bash
npm --prefix web run dev       # develop the panel with Vite
npm --prefix web run typecheck # type checking
npm run test                   # MCP server and runner tests
```

- `plugin/server/`: the MCP server, runner drivers (`runners/`), local dispatch records and file preview.
- `web/`: the React panel; the build writes `plugin/dist/app.html`.
- `tests/`: `node --test` suites plus `smoke-local.mjs`, a manual probe of local runners.

<a id="license"></a>

## License

[MIT](LICENSE)

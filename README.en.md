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

- **Stay in the chat**: pass the session ID to `get_agent_task` to read status, elapsed time, turns, token usage, cache hit rate, output speed, recent actions, changed files and the final reply. Without a session ID it returns a summary of dispatches from the last 7 days, which helps when several tasks run in parallel.
- **Open the panel**: `open_agent_board` opens Agent Tasks, also reachable from an `aux_pane` side view or the `global` page. Filter sessions by runner and status on the left (automatically linking both panel dispatches and CLI tasks started via chat `run_command`, including plain-text `opencode run`), then switch between overview, execution log, changed files and task info on the right. The overview shows live progress, turns & steps, context window usage, cache hit rate and output speed (`tok/s`); log entries expand to commands, tool calls and sub-agent activity; changed files can be previewed as UTF-8 text.

Both entry points read the same logs. To continue the same task without restating context, pass `sessionId` or a stable business `taskKey` to `dispatch_agent_task` (matching the latest session for the same runner and workspace automatically; pass `forceNew: true` to start fresh and rebind the key). While a task is running, follow-ups queue for the next turn (or steer mid-turn on Codex/Pi); once finished, the same session resumes. Resuming a Codex session first checks that its latest turn still matches the board's record and refuses to send when it does not, so the instruction never lands in the wrong context.

The server also exposes several `app_*` tools reserved for the UI; they are not meant for chat calls.

## How the runners differ

| Runner | Control channel | What the panel can do | Local dependency |
| --- | --- | --- | --- |
| Codex | `codex app-server` (WebSocket over UDS) | Mid-turn steering (`steer`), next-turn queueing, official `turn/interrupt` abort, `solo`/`parallel`/`review` collaboration modes, isolated Git worktree, sub-agent sessions | `codex` CLI and its session folder |
| OpenCode | `opencode serve` (HTTP + Basic Auth + SSE `/api/event`, CLI fallback) | Resume, next-turn queue, official `/api/session/{id}/interrupt` abort, permission gateway reply, agent/model selection, isolated Git worktree | `opencode` CLI and DB (`opencode debug paths db`) |
| Pi | `pi --mode rpc` (persistent JSONL channel) | Mid-turn steering (`steer`), resume, next-turn queue (`follow_up`), official `abort`, thinking level (off to max), isolated Git worktree | `pi` CLI and session logs |

Model lists query each runner's official API first (Codex `model/list`, OpenCode `/api/model`, Pi `get_available_models`) and fall back to local config/CLI output with a 60s cache. Leaving the model empty uses each runner's own default; no model names are hard-coded.

## Task truth store, process control & secondary usage metrics

Task dispatch, live process control, abortability and auditability come first; context & usage metrics are strictly secondary:

- **Event-driven truth store**: all dispatches, events and audit trails are persisted in local `tasks.sqlite` (SQLite WAL). Live events and receipts drive state transitions; historical logs are backfill-only and never overwrite event state. Unconfirmed receipts (`assumed`) land in `uncertain` until reconciled by events.
- **Process lifecycle persistence**: child processes run in detached process groups with PID/PGID persisted in SQLite. On server restart, surviving processes are adopted so tasks remain abortable without leaving orphans.
- **Three-layer progress tracking (Antigravity dispatches only)**: supports native checklists (`update_plan` / `todowrite`), the bundled zero-dependency `progress-mcp.mjs` (opt-in and never auto-registered), and inline markers (`[progress: 45% stage]`). Prompt hint injection (`injectProgressHint`) only appends to the instruction of tasks dispatched from Antigravity, so direct CLI sessions in OpenCode / Codex / Pi are unaffected. On startup the plugin automatically removes legacy controlled blocks from `AGENTS.md` and the `stack_agy_progress` MCP registration from `opencode.json`; it **never writes progress rules into global config**.
- **Context & usage (graceful degradation)**: prefers live events and official APIs (such as Pi `get_session_stats`), then backfill; missing fields display `—` without triggering full log scans. List payloads are slimmed and polling adapts between 3s (running) and 30s (idle).

<a id="privacy"></a>

## Privacy and safety

- **No uploads & read-only backfill**: zero outbound telemetry; historical session stores are read-only.
- **Env-only security controls (tamper-proof from MCP tools/UI)**:
  - `STACK_AGY_PERMISSION_MODE`: `readonly` (Pi `--tools read,grep,find,ls`, Codex `read-only` sandbox) | `workspace` (default) | `strict` (declines auto-approval).
  - `STACK_AGY_ALLOWED_ROOTS`: colon/comma-separated workspace allowlist (defaults to current workspace); verified via `realpath`, rejecting `/`, `$HOME`, `/Users`, `/home`, `/tmp`.
  - `STACK_AGY_SYNC_GLOBAL_PROGRESS`: deprecated and ignored. The plugin never writes global `AGENTS.md` / `opencode.json` anymore; on startup it only removes legacy controlled progress blocks and the `stack_agy_progress` MCP entry (with `.stack-agy.bak` backup before cleanup).
  - `STACK_AGY_STOP_CODEX_DAEMON`: default `0`; set `1` to stop the Codex app-server daemon on exit.
- **Unified approval gateway & audit**: evaluates approval requests across all three runners, blocks dangerous commands (`rm -rf /`, `mkfs`, `dd ... of=/dev/`, `git push --force`, `curl|wget ... | sh`, `sudo`, writes to `~/.ssh`/`~/.aws`/`.env`), records every decision in the `audit` table and surfaces denials in the panel.
- **Unified redaction**: `plugin/server/redact.mjs` redacts Bearer/Basic tokens, secret assignments, API keys, JWTs, PEM private keys and URL credentials across timelines, file previews and task summaries.
- **Universal worktree isolation**: passing `worktree: true` to `dispatch_agent_task` isolates runs in a detached `git worktree` across all three runners.
- **Local storage & rendering**: `${PLUGIN_DATA}` (`0700`) stores `settings.json`, `dispatch.sqlite` and `tasks.sqlite` (`0600`). Note that `ui://` interactive panels render in Antigravity App only.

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
| Built-in progress MCP | `plugin/server/progress-mcp.mjs` (zero-dependency stdio MCP exposing `report_progress`; opt-in, never auto-registered) |
| Panel frontend | `plugin/dist/app.html`, a single HTML file built from `web/` |
| Settings and dispatch records | `settings.json` and `dispatch.sqlite` in `${PLUGIN_DATA}` |
| Session sources | Codex `~/.codex/sessions`; OpenCode `~/.local/share/opencode/opencode.db`; Pi `~/.pi/agent` |

</details>

## The three MCP tools

| Tool | Purpose | Key arguments |
| --- | --- | --- |
| `open_agent_board` | Open the Agent Tasks panel, optionally preselecting a runner or a session | `runner`, `sessionId` |
| `dispatch_agent_task` | Start a task or reuse a session via `sessionId` / `taskKey`, returns the session ID | `prompt` (required), `runner`, `cwd`, `sessionId`, `taskKey`, `forceNew`, `model`, `mode`, `agent`, `thinking`, `worktree` |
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

# stack-agy-agent-board 最终方案（v4 定稿）

- 仓库：https://github.com/hzaeonai/stack-agy-agent-board ｜ 基线 HEAD `90f82a8`（本地 `npm test` 26 passed）
- 范围：Codex / OpenCode / Pi 三端，不新增执行器；插件形态不变（Antigravity 原生插件 = MCP Server + MCP App 面板）
- 标注：`[代码]` 可从基线代码读出 ｜ `[官方文档]` 来源见附录 C ｜ `[待实测]` 见附录 A ｜ `[建议]` 可调

## 0. 目标与优先级（冲突裁决规则）

**目标**：在 Antigravity 里把任务派给三端 agent；面板准确展示**任务情况**；上下文/用量为次级；整体设计统一、准确、安全。

**优先级**：P0 任务状态准确（事件驱动 + 单一真源 + 可中止 + 可审计） ＞ P1 安全隔离 ＞ P2 上下文与用量 ＞ P3 性能与工程。

**冲突裁决（写进开发纪律）**：

1. 任何实现冲突，优先保证"现在在跑什么 / 能不能中止 / 为什么停"三问可回答。
2. 上下文与用量指标**允许降级为"—"**，不得为了补指标而引入全量日志解析或阻塞主链路。
3. 状态**只由事件与回执驱动**；日志解析只能"回填历史"，不得覆盖事件写入。
4. 未实测的接口/字段/枚举不得实现（附录 A），宁可显示"不支持"。

---

## 1. 选型结论（定稿）

### 1.1 三端通道

| 端 | 控制通道（定稿） | 任务状态来源 | 中止 | 审批 | 上下文/用量（次级） | 历史回填 |
| --- | --- | --- | --- | --- | --- | --- |
| **Codex** | 保留 app-server（WebSocket over unix socket）`[代码]` 已用 | `codex/event/*` 实时事件 + v2 通知（`thread/started`、`turn/completed`）+ `turn/start`/`turn/steer` 回执 `[官方文档]` | **`turn/interrupt`** `[官方文档]` | 人工命令检查点（`requirements.toml` + `experimentalApi`/`requiredHumanApproval`，应答 `accept`/`decline`/`cancel`）`[官方文档]`；插件 deny 列表兜底 | 事件内 token 信息（现有 `token_count` 解析已支持 `[代码]`）；`model/list` 提供模型与推理档位 `[官方文档]` | rollout jsonl（**只回填**） |
| **OpenCode** | **`opencode serve` HTTP + SSE** `[官方文档]` | `GET /event`（SSE，首事件 `server.connected`）+ HTTP 响应回执 | `POST /session/:id/abort`（**以本机 `/doc` 为准**；另有 `/api/session/:id/interrupt` 一代写法） | `POST /session/:id/permissions/:permissionID`（`{response, remember?}`） | server/SDK 若暴露 usage 则用；否则 DB 回填；都没有显示"—"（A-13） | `opencode.db` 只读（**只回填**，路径用 `opencode debug paths db`） |
| **Pi** | **`pi --mode rpc`**（长驻 JSONL 子进程）`[官方文档]` | RPC 事件 + `prompt` 回执 `data.disposition` + 完成事件 **`agent_settled`** | `abort`（必要时 `abort_bash`、`abort_retry`） | A-8 确认的通道（若为 `extension_ui_request` 则按档位应答）；**确认前默认"需人工确认"，不实现猜测的自动批准** | `get_session_stats` / 事件 usage（字段 A-14）；拿不到显示"—" | `~/.pi/agent/sessions/*.jsonl`（**只回填**） |

### 1.2 明确不选（及理由）

| 不选 | 理由 |
| --- | --- |
| **ACP 作为主通道** | 规范（`initialize`/`session/new`/`session/prompt`/`session/cancel`/`session/update`/`session/request_permission`）统一性好，但**无 token / 上下文窗口 / 压缩次数**等面板字段；Codex 需第三方适配器 `@agentclientprotocol/codex-acp`（破坏零依赖）；Pi 的 ACP 支持未核实。列为 **P3 可选（FIX-24）**，仅当附录 A-15 三条件同时满足才切换 |
| 一次性 CLI + 逆向日志作主通道 | 无可靠回执、无法中止、与内部 schema 强耦合、必须全量解析（当前性能问题根源 `[代码]`） |
| 官方 SDK 进程内嵌入 | Pi SDK 进程内嵌入会丢失进程隔离与"server 重启后任务仍存活"；Codex/OpenCode SDK 引入 npm 依赖。→ 自研轻量客户端（WS / HTTP+SSE / JSONL），保持零运行时依赖 |
| 宿主 Agent `run_command` 直跑 | 不受幂等键、队列、审批、中止管辖，只能事后关联 `[代码]` `dispatches.mjs` |
| 插件自研审批正则作为唯一防线 | 官方有检查点/权限端点；正则只做第二层兜底 |

### 1.3 选型带来的能力变化

| 能力 | 现状 `[代码]` | 定稿后 |
| --- | --- | --- |
| 中止 | Codex 不支持；OpenCode/Pi 仅 SIGTERM 父进程 | 三端均有官方中止 |
| 回执 | Pi 350ms / OpenCode 续轮 400ms 假回执 | 三端 `confirmed`（HTTP/JSON-RPC 响应即回执） |
| 状态来源 | 解析日志 + mtime 阈值猜 | 事件驱动 + 单一真源 |
| 审批 | `--auto`/`--approve` 一刀切（Pi 语义还用错） | 统一审批网关 + 三档策略 + 审计 |
| 模型列表 | 解析 `config.toml` / CLI 文本 | Codex `model/list`、Pi `get_available_models`、OpenCode provider/model API |

---

## 2. 目标架构（统一设计）

```
MCP Tools:  dispatch_agent_task / get_agent_task / open_agent_board  +  app_*（仅面板）
        │
TaskService     幂等键 · 队列 · 状态机 · 回执对账 · 唯一写库者
        │
TaskStore (sqlite WAL)  ← 唯一真源
   sessions │ turns │ items(增量) │ commands │ agents │ usage │ audit
   ▲                                   ▲
   │ 事件写入（权威）                    │ 历史回填（低优先级，source=backfill，不得覆盖事件）
Normalizer（统一事件模型）              Backfill
   ▲                                   ├ codex rollout jsonl
Transport（只翻译协议，不做业务判断）      ├ opencode.db（debug paths db）
   ├ codex-app-server（WS over UDS）    └ pi sessions jsonl
   ├ opencode-server（HTTP + SSE）
   └ pi-rpc（JSONL over stdio）
   ▲
CLI 子进程（detached 进程组 · pid 落库 · 启动 adopt · 优雅关闭）

横切：Security ── 权限档位(env) · 统一审批网关 · cwd allowlist · 隔离(worktree) · redact · audit
```

### 2.1 统一事件模型（Normalizer 输出，字段固定）

```
{ ts, runner, sessionId, turnId, type, payload }
type ∈ session.started | session.ended | turn.started | turn.completed | turn.aborted | turn.failed
     | item.upserted | permission.requested | permission.resolved
     | usage.updated | context.updated | progress.updated | model.changed | degraded
```

规则：Transport 只翻译协议；Normalizer 只归一类型与字段；**TaskService 是唯一写库者**；Backfill 结果带 `source='backfill'` 且遇到已有事件记录时让位。

### 2.2 统一状态机

- `command`：`queued → sending → sent | uncertain → failed | withdrawn`
  - `sent` 仅当 `receipt='confirmed'`；`assumed` 一律落 `uncertain`，由对账（事件/官方查询）升级
- `session`：`idle → running → completed | aborted | failed`
  - `stale` 只表示"事件流中断且无回执"，**不再用 mtime/时间阈值猜状态**
- `turn`：`running → completed | aborted | failed`（附 stop reason / 错误摘要）

**任务情况三问必须可回答**：现在在跑什么（turn + 最近 item）、能不能中止（capabilities + 真实进程）、为什么停（stop reason / 错误 / 被拒命令）。

### 2.3 上下文与用量（次级，明确降级链）

取值顺序：**事件 `usage.updated`/`context.updated` ＞ 官方 API（`get_session_stats` / server usage / `model/list` 窗口）＞ Backfill ＞ 空**。
任一环缺失即显示"—"，**禁止**为了指标触发全量日志解析或阻塞状态更新。

---

## 3. 安全设计（统一）

1. **权限档位 env-only**（不可经 MCP 工具修改）：`STACK_AGY_PERMISSION_MODE=readonly|workspace|strict`（默认 `workspace`）
2. **统一审批网关**：各端审批请求 → `permission.requested` → 策略（档位 × cwd allowlist × 危险命令）→ 应答 → `permission.resolved`；**全部落 `audit` 表**（时间、runner、session、命令/路径、决定、决定来源），面板可见被拒项
3. **cwd allowlist**：`STACK_AGY_ALLOWED_ROOTS`（默认当前工作区），realpath 校验，拒绝 `$HOME`/`/`/`/Users`/`/home`/`/tmp` 作为 root
4. **隔离**：默认 workspace；`isolation=worktree` 三端通用（`git worktree add --detach`），终态后保留或移除；CoW（clonefile）列为 P3 参考
5. **`app_*` 服务端鉴权** + 纵深防御：安全关键项（权限/白名单/全局同步）只读 env
6. **脱敏单模块** `plugin/server/redact.mjs`：覆盖 items、预览、`describeTask`、导出
7. **进程安全**：detached 进程组、`pid` 落库、启动 `adopt`（`ps -o comm=` 校验防 pid 复用）、优雅关闭 + 超时 `SIGKILL`
8. **全局配置写入默认关**：`AGENTS.md` / `opencode.json` 仅在 `STACK_AGY_SYNC_GLOBAL_PROGRESS=1` 时同步，写前备份、保留原格式
9. **危险命令**：官方检查点 / 权限端点优先；插件 deny 列表（`rm -rf /`、`mkfs`、`dd … of=/dev/`、`git push --force`、`curl|wget … | sh`、`sudo`、写 `~/.ssh`/`~/.aws`/`.env` 等）兜底

---

## 4. 重构清单（工作包）

### WP-1 状态真源与事件驱动（P0 · 任务情况）
- **FIX-25（新增）**：建 `TaskStore`（sessions/turns/items/commands/agents/usage/audit）与统一事件模型；TaskService 唯一写库；列表/详情只读 TaskStore（`sinceSeq` 增量）；状态只由事件/回执迁移
- **FIX-11**：外部派单索引请求级 memo + 1s 时间窗缓存
- **FIX-13**：会话 ID 强制 `runner:id`，歧义报错
- **FIX-14**：`ahead` 判定改能力位 `turnStrict`
- **产出**：面板"任务情况"三问准确；list 不再解析日志
- **验收**：事件驱动与回填冲突时事件优先；`assumed` 不落 `sent`；无事件会话显示 `stale` 而非猜测 `running`

### WP-2 三端 Transport 落地（P0/P1）
- **FIX-18（P0 止血）**：Pi 消费 stdout + 真实就绪信号（若 WP-2 的 RPC 同批上线可跳过）
- **FIX-19（P1）**：Pi 切 `--mode rpc`（`prompt`/`steer`/`follow_up`/`abort`/`clear_queue`/`get_state`/`get_messages`/`get_session_stats`/`get_available_models`/`set_thinking_level`；完成以 `agent_settled`）
- **FIX-20（P1）**：OpenCode 切 `serve` + SSE + `abort` + 权限端点；DB 路径用 `opencode debug paths db`；解析失败显式 `degraded`
- **FIX-21（P1）**：Codex 补 `turn/interrupt`、`model/list`、`collaborationMode/list`、审批枚举补 `cancel`、协议能力探测（`-32601` 降级）
- **验收**：三端派活/续轮/中止/审批走官方通道；老版本自动降级且面板提示

### WP-3 统一审批网关与安全项 env 化（P0）
- **FIX-26（新增）**：审批网关 + `audit` 表 + 面板可见被拒命令
- **FIX-03**：`app_*` 服务端鉴权；权限/白名单/全局同步只读 env
- **FIX-04**：cwd allowlist
- **FIX-05**：三档权限 + 危险命令（官方优先）+ 三端 worktree 隔离
- **FIX-06**：脱敏单模块 + 规则扩充
- **FIX-07**：全局配置写入默认关 + 备份 + 保格式
- **验收**：模型无法降权；越界 cwd 被拒；危险命令被拦且可审计；全局配置默认零改动

### WP-4 进程生命周期与回执（P1）
- **FIX-08**：`pid`/`worktree`/`state` 落库 + 启动 `adopt` + tick 降级条件
- **FIX-09**：Codex daemon 归属（`STACK_AGY_STOP_CODEX_DAEMON`，默认 0）+ 连接状态
- **FIX-22**：统一 `{id, turn, pid, receipt}`；进程组 kill；stdin 非交互策略
- **验收**：server 重启后仍可中止；无残留子进程；`assumed` 可对账升级

### WP-5 Backfill 降级与性能（P2）
- **FIX-01**：OpenCode / Pi `previewFile` 适配（`toPreviewState`）+ 统一 `replyLink` 走 `previewSessionFile`
- **FIX-02**：`scanWorkspaceFiles` 传参修正（`[{cwd, intervals}]`）+ `source:'workspace'`
- **FIX-10**：Backfill 路径优化（列表不解析 parts、摘要缓存、分页、TTL）
- **验收**：预览可用且越界被拒；shell 改动可见；200 会话回填不拖慢主链路

### WP-6 面板与宿主对齐（P2）
- **FIX-12**：面板读 TaskStore；list 瘦身；轮询 3s / 30s 自适应；可选 `ui/update-model-context`
- **FIX-23**：迁移废弃 `_meta["ui/resourceUri"]` → `_meta.ui.resourceUri`；按官方 `/mcp-app-development` 对齐 CSP / host 变量；README 注明"仅 Antigravity App 渲染 `ui://`"
- **验收**：面板渲染正常、无废弃字段、响应体变小

### WP-7 上下文与用量（P2 · 次级）
- 事件 / 官方 API 优先；Backfill 兜底；缺失显示"—"
- **验收**：任何字段缺失都不触发全量解析；上下文占比、缓存命中率、tok/s 有则显示、无则"—"

### WP-8 协议与工程（P1 贯穿）
- **FIX-15**：stdout 守卫、协议版本协商、补 `prompts/list`/`resources/templates/list`/`logging/setLevel`、Node 版本自检与降级、`engines`
- **FIX-16**：提示注入默认关（`injectProgressHint=false`），返回文本注明附加提示
- **FIX-17**：测试与 CI（Node 22/24 matrix）
- **验收**：新增用例全绿；`tools/list` 输出干净；低版本 Node 降级运行

### P3 可选
- **FIX-24**：ACP 通道评估（仅当 A-15 三条件满足：pi 原生/官方适配器可用、Codex 适配器与本机版本兼容且可接受依赖、指标缺口有官方补充方案）

---

## 5. 交付顺序与验收

| 批次 | 内容 | 依赖 |
| --- | --- | --- |
| 1 | WP-1（状态真源）+ FIX-01/02/18（正确性） | 无 |
| 2 | WP-3（安全） | A-5、A-8 |
| 3 | WP-2（三端官方通道）+ WP-4（进程/回执） | A-1～A-4、A-6、A-8 |
| 4 | WP-5（Backfill/性能）+ WP-6（面板）+ WP-7（上下文） | A-9、A-10、A-13、A-14 |
| 5 | WP-8（协议/工程）+ FIX-24 评估 | A-11、A-12、A-15 |

**总验收**

- [ ] 任务三问准确：当前 turn 与最近动作、可中止、停止原因（事件/回执驱动，非日志猜测）
- [ ] 三端中止均走官方通道；server 重启后仍可中止，无残留进程
- [ ] 回执 `confirmed/assumed` 语义统一；`assumed` 不落 `sent`
- [ ] 审批统一走网关并落审计；危险命令被拦且面板可见；模型无法降权
- [ ] 越界 cwd 被拒；worktree 隔离下主仓库干净；全局配置默认零改动
- [ ] OpenCode 解析失败显式降级；未安装显示未检测到
- [ ] 上下文/用量缺失时显示"—"，且未触发全量解析
- [ ] 预览（改动文件 + 回复链接）可用，越界被拒
- [ ] 面板渲染正常、无废弃 `_meta`；无 running 时轮询 30s
- [ ] 新增测试全绿、CI 可运行；附录 A 全部有结论并回填

## 6. 明确不做

- 不新增执行器 / 不做 runner 动态注册
- 不引入第三方运行时依赖（官方 SDK、ACP 适配器均需单独论证）
- 不新增联网能力；会话数据只读
- 不为补上下文指标而解析全量日志或阻塞状态更新
- 不实现未实测的接口 / 字段 / 枚举
- 不把 `plugin/dist/app.html` 移出仓库

---

## 附录 A：待实测（开发前逐条确认，验证不了走降级）

| 编号 | 待确认 | 验证 | 降级 | 影响 |
| --- | --- | --- | --- | --- |
| A-1 | Codex `turn/interrupt` 请求/响应形状 | 手动发一次；查本机 app-server README | `-32601` → `stop=false` 并在面板注明 | FIX-21 |
| A-2 | OpenCode 本机 `/doc` 真实路由（abort vs interrupt、权限端点） | `opencode serve` 后取 `/doc` | 只以 `/doc` 为准 | FIX-20 |
| A-3 | OpenCode SSE 事件类型与字段 | 订阅 `/event` 跑一次任务存原文 | 事件仅作"有更新"信号 | FIX-20 |
| A-4 | Pi RPC 首条事件是否带会话标识、`agent_settled` 字段 | `pi --mode rpc` 发 `prompt` 存 stdout | 就绪退化为"首条事件 + 进程存活" | FIX-18/19 |
| A-5 | 不传 `--auto` 时 OpenCode 行为（拒绝/报错/挂起） | 隔离目录跑短任务 | 该档位标注可能挂起并提示 | FIX-05/22 |
| A-6 | Codex `item/permissions/requestApproval` 是否存在及应答形状；`execCommandApproval`/`applyPatchApproval` 实际字段 | 抓 WS 报文 | 只实现文档确认的检查点，其余拒绝并提示 | FIX-05/21 |
| A-7 | 宿主是否在 `tools/call` 的 `params._meta` 透传"来自 UI" | 打 stderr，面板与对话各一次 | 依赖 env 只读方案 | FIX-03 |
| A-8 | Pi 工具审批通道（是否 `extension_ui_request`）；`--approve` 是否仅项目文件信任 | RPC 模式触发需审批工具 | 默认"需人工确认"，不实现自动批准 | FIX-05/19/26 |
| A-9 | 宿主是否支持 `ui/update-model-context` / `toggle-aux-pane` / `ui/message` | `/mcp-app-development` + 实测 | 只用 `tools/call` | FIX-12/23 |
| A-10 | OpenCode `session_part` 是否可聚合 counts | `sqlite3 "$(opencode debug paths db)" ".schema session_part"` | 列表 counts 留空 | FIX-10 |
| A-11 | `zlib.zstdDecompressSync` 最低 Node 版本 | 目标版本 `node -e "console.log(typeof require('zlib').zstdDecompressSync)"` | 启动自检 + 降级提示 | FIX-15 |
| A-12 | `--disable-warning=ExperimentalWarning` 可用性 | `node --disable-warning=ExperimentalWarning -e "require('node:sqlite')"` | 不加 | FIX-15 |
| A-13 | OpenCode server/SDK 是否暴露 usage（token/context/cost） | 查 `/doc` 与 SSE 事件 | 显示"—"，仅 DB 回填 | WP-7 |
| A-14 | Pi `get_session_stats` / 事件是否含 token、context 窗口 | RPC 实测 | 显示"—" | WP-7 |
| A-15 | ACP 切换三条件：pi 支持、Codex 适配器兼容、指标缺口可补 | 逐项实测 | 不切换，维持本方案 | FIX-24 |

**已由官方文档解决**：Codex 中止（`turn/interrupt`）、OpenCode 服务模式（`serve` + SSE + abort + 权限端点）、Pi 双向控制（`--mode rpc`）。

## 附录 B：同类项目参考（借鉴点）

| 项目 | 借鉴 |
| --- | --- |
| **zerogrok**（Antigravity 多 agent 插件：MCP Server + MCP App + Hook + 可选 Rust 守护） | 形态一致；按 CLI 声明权限档位；**CoW（clonefile）沙箱**（P3 参考）；并发上限 |
| **agent-board**（questpie） | 全 ACP 驱动 codex/opencode/pi、复用各 agent 登录、运行时发现不硬编码模型、**mock 模式做免 token 测试** |
| **CodeDash**（vakovalskii/codbash） | 多端日志解析（含 pi jsonl、opencode.db）、活跃检测、成本、handoff |
| **olimp-run / bernstein** | 每任务独立 worktree → 验证 → 提交/PR 的落地流程 |
| **openrig** | 守护进程 + SQLite + 常驻会话（比 pid adopt 更稳的持久化思路） |
| **agentlens-dashboard** | 导出含脱敏版本 |
| **modboard** | 任务认领与中断交接笔记 |
| **ACP 规范** | 统一控制面方法集（`session/new|prompt|cancel|load`、`session/update`、`session/request_permission`）——P3 评估 |

## 附录 C：官方来源

- Codex：`codex-rs/docs/codex_mcp_interface.md`（v2 RPC、事件、审批、`model/list`、`collaborationMode/list`）、`codex-rs/app-server/README.md`（人工命令检查点、`thread/read|list|search`、`experimentalApi`）— https://github.com/openai/codex
- OpenCode：https://opencode.ai/docs/server ｜ /docs/cli ｜ /docs/sdk ｜ /docs/build/api
- Pi（earendil-works/pi，原 badlogic/pi-mono）：`packages/coding-agent/docs/` 的 `cli-integration.md`、`rpc.md`、`rpc-commands.md`、`rpc-extension-ui.md`、`cli.md`、`sdk.md` — https://github.com/earendil-works/pi
- 宿主：https://antigravity.google/docs/mcp-apps ｜ /docs/commands/mcp-app-development ｜ /docs/build-plugins
- MCP Apps：https://github.com/modelcontextprotocol/ext-apps （SEP-1865；`_meta.ui.resourceUri` / `visibility` 由宿主强制）
- ACP：https://agentclientprotocol.com/protocol/overview

## 附录 D：FIX 编号沿革

v3 的 FIX-01～FIX-23 编号与含义不变；v4 新增 **FIX-24**（ACP 评估）、**FIX-25**（TaskStore + 统一事件模型 + 状态机）、**FIX-26**（统一审批网关 + 审计）。工作包与 FIX 的对应见第 4 节。

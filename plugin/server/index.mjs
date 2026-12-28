import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { clip } from './codex-sessions.mjs';
import { createControls } from './controls.mjs';
import { createDispatchIndex } from './dispatches.mjs';
import { createStore, resolveDataDir } from './store.mjs';
import { cleanupLegacyGlobalProgress as defaultCleanupLegacyProgress } from './progress-sync.mjs';
import { redactText } from './redact.mjs';
import { applyDynamicRoots, hasLiveCliProcess, resolveSecurityConfig } from './security.mjs';
import { createTaskStore } from './task-store.mjs';
import { detectRunners, isValidRunner, listRunnerModels, parseTaskKey, RUNNER_IDS, RUNNER_META } from './runners/registry.mjs';
import { createCodexRunner } from './runners/codex.mjs';
import { createOpenCodeRunner } from './runners/opencode.mjs';
import { createPiRunner } from './runners/pi.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_HTML_PATH = path.resolve(__dirname, '..', 'dist', 'app.html');

export const APP_RESOURCE_URI = 'ui://stack-agy-agent-board/app.html';
export const APP_MIME_TYPE = 'text/html;profile=mcp-app';
export const SERVER_INFO = { name: 'stack-agy-agent-board', version: '0.2.0' };
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];

const TITLES = { 'zh-CN': '代理任务', 'zh-TW': '代理任務', en: 'Agent Tasks' };

export function resolveLang(settingLang = 'auto', env = process.env) {
  if (settingLang && settingLang !== 'auto' && TITLES[settingLang]) return settingLang;
  const raw = String(env.LC_ALL || env.LC_MESSAGES || env.LANG || '').toLowerCase();
  if (raw.startsWith('zh_tw') || raw.startsWith('zh-tw') || raw.includes('hant')) return 'zh-TW';
  if (raw.startsWith('en')) return 'en';
  return 'zh-CN';
}

export function checkNodeEnvironment() {
  const version = process.versions.node || '0.0.0';
  const [major, minor] = version.split('.').map(Number);
  const zstdSupported = typeof zlib.zstdDecompressSync === 'function';
  const warnings = [];
  if (major < 22 || (major === 22 && minor < 13)) {
    warnings.push(`当前 Node 版本 ${version} 低于推荐版本 22.13+，部分功能可能降级`);
  }
  if (!zstdSupported) {
    warnings.push('当前 Node 不支持 zlib.zstdDecompressSync，.zst 压缩的历史会话将降级显示');
  }
  return { version, zstdSupported, warnings };
}

let htmlCache = { target: '', stamp: '', content: '' };
export function readAppHtml() {
  const override = String(process.env.STACK_AGY_AGENT_BOARD_HTML || '').trim();
  const target = override ? path.resolve(override) : DEFAULT_HTML_PATH;
  if (!fs.existsSync(target)) {
    return '<!doctype html><html><body style="font-family:system-ui;padding:24px"><h3>stack-agy-agent-board 前端尚未构建</h3><p>请在项目根目录执行 npm run build。</p></body></html>';
  }
  const st = fs.statSync(target);
  const stamp = `${st.size}:${st.mtimeMs}`;
  if (htmlCache.target === target && htmlCache.stamp === stamp) return htmlCache.content;
  const content = fs.readFileSync(target, 'utf8');
  htmlCache = { target, stamp, content };
  return content;
}

export function getServerCapabilities() {
  return { tools: { listChanged: true }, resources: {}, prompts: {}, logging: {} };
}

export function getResourcesList() {
  return [{
    uri: APP_RESOURCE_URI,
    name: '代理任务 UI',
    description: '统一派发和查看 Codex、OpenCode、Pi 任务进度与执行详情的交互界面',
    mimeType: APP_MIME_TYPE,
    _meta: { ui: { prefersBorder: false } }
  }];
}

const APP_ONLY = { ui: { visibility: ['app'] } };
const STATUS_ZH = { running: '运行中', completed: '已完成', aborted: '已中断', failed: '失败', stale: '长时间无更新', idle: '未开始' };
const KIND_ZH = { command: '命令', file: '改文件', mcp: 'MCP', web: '搜索', progress: '进度', agent: '回复', subagent: '子代理', image: '看图', error: '错误' };

function fmtDuration(ms) {
  const s = Math.round((ms || 0) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60}s`;
  return `${Math.floor(m / 60)}h${m % 60}m`;
}

export function describeTask(detail) {
  const s = detail.summary;
  const label = RUNNER_META[s.runner]?.label || s.runner || 'Agent';
  const lines = [
    `${label} 会话 ${s.runner}:${s.id}`,
    `状态：${STATUS_ZH[s.status] || s.status}${s.stopReason ? `（${s.stopReason}）` : ''}｜执行器：${label}｜模型：${s.model || '—'} ${s.effort || ''}`.trim(),
    `目录：${s.cwd || '—'}`,
    `开始：${s.startedAt || '—'}｜最近事件：${s.lastEventAt || '—'}｜耗时：${fmtDuration(s.elapsedMs)}｜轮次：${s.turns}`,
    `统计：命令 ${s.counts.commands}（异常退出 ${s.counts.failedCommands}）｜改动文件 ${s.counts.filesTouched}｜MCP ${s.counts.mcp}｜搜索 ${s.counts.web}｜Token ${s.tokens?.reported ? s.tokens.total : '—'}${s.tokens?.cacheHitRate != null ? `｜缓存命中率 ${s.tokens.cacheHitRate}%` : ''}${s.tokens?.tokensPerSec != null ? `｜输出速率 ${s.tokens.tokensPerSec} tok/s` : ''}${s.cost ? `｜费用 $${Number(s.cost).toFixed(4)}` : ''}`,
    ...(s.progress != null ? [`最近上报进度：${s.progress}%`] : []),
    ...(s.degradedReason ? [`降级提示：${s.degradedReason}`] : []),
    `任务：${clip(s.title, 300)}`
  ];
  const recent = (detail.items || []).filter((it) => KIND_ZH[it.kind]).slice(-8);
  if (recent.length) {
    lines.push('最近动作：');
    for (const it of recent) {
      const flag = it.status === 'failed' ? '✗' : '·';
      lines.push(`  ${flag} [${KIND_ZH[it.kind]}] ${clip(it.title, 160)}${it.exitCode != null && it.exitCode !== 0 ? `（exit ${it.exitCode}）` : ''}`);
    }
  }
  if (detail.files?.length) lines.push(`改动文件：${detail.files.slice(0, 20).map((f) => `${f.type}:${f.path}`).join('，')}`);
  if (s.finalMessage) lines.push(`最终回复：\n${clip(s.finalMessage, 1500)}`);
  else if (s.lastAgentMessage) lines.push(`最新回复：\n${clip(s.lastAgentMessage, 600)}`);
  return redactText(lines.join('\n'));
}

export function getToolsList(lang = resolveLang()) {
  const title = TITLES[lang] || TITLES['zh-CN'];
  return [
    {
      name: 'open_agent_board',
      title,
      description: '打开代理任务看板：统一派发和查看 Codex、OpenCode、Pi 任务的实时进度、时间线、改动文件与最终回复。',
      inputSchema: {
        type: 'object',
        properties: {
          runner: { type: 'string', enum: ['all', ...RUNNER_IDS], description: '可选，默认筛选的执行器' },
          sessionId: { type: 'string', description: '可选，直接定位到指定会话 ID（建议使用 runner:id）' }
        }
      },
      // FIX-23: 移除废弃的 _meta["ui/resourceUri"]，仅保留标准 _meta.ui.resourceUri
      _meta: {
        ui: { resourceUri: APP_RESOURCE_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title, hideFloatingComposer: true },
            { type: 'global', title }
          ]
        }
      }
    },
    {
      name: 'dispatch_agent_task',
      title: '派发代理任务',
      description: '向 Codex、OpenCode 或 Pi 派发异步任务。同一任务续轮、追问或返工时，优先传 sessionId 或稳定 taskKey 自动复用会话（续轮/排队/纠偏），避免重复新开；确需另起新会话时传 forceNew=true。受环境变量权限档位与工作区白名单保护，返回 runner:id 供看板与 get_agent_task 追踪。',
      inputSchema: {
        type: 'object',
        required: ['prompt'],
        properties: {
          runner: { type: 'string', enum: RUNNER_IDS, description: '目标执行器：codex / opencode / pi（留空使用设置中的默认执行器）' },
          prompt: { type: 'string', maxLength: 24000, description: '给目标代理的任务指令' },
          cwd: { type: 'string', description: '可选，项目绝对路径；留空默认使用当前工作区' },
          sessionId: { type: 'string', description: '可选，续轮或追问已有任务时传入其会话 ID（建议使用 runner:id）' },
          taskKey: { type: 'string', maxLength: 128, description: '可选，业务任务键（如 fix-login、pr-123）。同一执行器与工作目录下再次传相同 taskKey 时自动复用最近会话，无需手工记 sessionId' },
          forceNew: { type: 'boolean', description: '可选，默认 false。为 true 时忽略 sessionId / taskKey 复用，强制新开会话（同时传 taskKey 时由新会话接管该键）' },
          mode: { type: 'string', enum: ['solo', 'parallel', 'review'], description: '可选，Codex 协作模式' },
          model: { type: 'string', description: '可选，指定模型名（Codex / OpenCode / Pi 均支持）；留空则沿用该执行器本机默认模型，绝不写死' },
          agent: { type: 'string', description: '可选，OpenCode 指定 Agent' },
          thinking: { type: 'string', description: '可选，思考/推理深度（none/minimal/low/medium/high/xhigh/max；OpenCode 自动转为 variant，Codex 透传 effort，Pi 透传 thinkingLevel）' },
          worktree: { type: 'boolean', description: '可选，是否在独立 git worktree 中运行（三端通用，默认 false）' }
        }
      }
    },
    {
      name: 'get_agent_task',
      title: '查询代理任务进度',
      description: '查看指定任务的状态、耗时、最近动作、改动文件与最终回复。不传 sessionId 时返回最近派发任务的汇总列表，便于巡检并行任务。',
      inputSchema: {
        type: 'object',
        properties: {
          runner: { type: 'string', enum: RUNNER_IDS, description: '可选，指定执行器' },
          sessionId: { type: 'string', description: '可选，会话 ID（强烈建议带 runner:id 前缀）' },
          limit: { type: 'number', description: '不传 sessionId 时返回的最近任务条数（默认 5）' }
        }
      }
    },
    {
      name: 'app_list_sessions',
      title: '列出会话',
      description: '仅供 UI 调用：聚合列出 Codex / OpenCode / Pi 的本机全部近期会话摘要与同目录排队任务。',
      inputSchema: {
        type: 'object',
        properties: {
          days: { type: 'number' },
          runner: { type: 'string', enum: ['all', ...RUNNER_IDS] },
          query: { type: 'string' },
          onlyDispatched: { type: 'boolean' }
        }
      },
      _meta: APP_ONLY
    },
    {
      name: 'app_get_session',
      title: '会话详情',
      description: '仅供 UI 调用：读取指定执行器与会话 ID 的摘要、时间线、审计记录与控制态。',
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: { runner: { type: 'string', enum: RUNNER_IDS }, id: { type: 'string' }, sinceSeq: { type: 'number' }, beforeSeq: { type: 'number' } }
      },
      _meta: APP_ONLY
    },
    {
      name: 'app_get_item',
      title: '条目全文',
      description: '仅供 UI 调用：读取单条时间线条目的完整内容。',
      inputSchema: {
        type: 'object',
        required: ['id', 'seq'],
        properties: { runner: { type: 'string', enum: RUNNER_IDS }, id: { type: 'string' }, seq: { type: 'number' } }
      },
      _meta: APP_ONLY
    },
    {
      name: 'app_preview_file',
      title: '预览任务文件',
      description: '仅供 UI 调用：预览任务引用或改动的本地文本文件。',
      inputSchema: {
        type: 'object',
        required: ['id', 'path'],
        properties: { runner: { type: 'string', enum: RUNNER_IDS }, id: { type: 'string' }, path: { type: 'string', maxLength: 4096 }, replyLink: { type: 'boolean' } }
      },
      _meta: APP_ONLY
    },
    {
      name: 'app_get_state',
      title: '读取面板状态',
      description: '仅供 UI 调用：读取设置、安全策略、执行器状态与默认工作区。',
      inputSchema: { type: 'object', properties: {} },
      _meta: APP_ONLY
    },
    {
      name: 'app_send_command',
      title: '派发或继续任务',
      description: '仅供 UI 调用：由面板提交新任务、续轮、补充或下一轮指令。',
      _meta: APP_ONLY,
      inputSchema: {
        type: 'object',
        required: ['key', 'action', 'text'],
        properties: {
          key: { type: 'string' },
          runner: { type: 'string', enum: RUNNER_IDS },
          id: { type: 'string' },
          action: { enum: ['new', 'resume', 'steer', 'queue'] },
          turn: { type: 'string' },
          cwd: { type: 'string' },
          text: { type: 'string', maxLength: 24000 },
          mode: { enum: ['solo', 'parallel', 'review'] },
          options: { type: 'object' }
        }
      }
    },
    {
      name: 'app_withdraw_command',
      title: '取回待发指令',
      description: '仅供 UI 调用：将未派发的指令取回草稿。',
      _meta: APP_ONLY,
      inputSchema: {
        type: 'object',
        required: ['id', 'key'],
        properties: { runner: { type: 'string', enum: RUNNER_IDS }, id: { type: 'string' }, key: { type: 'string' } }
      }
    },
    {
      name: 'app_stop_task',
      title: '中止运行中任务',
      description: '仅供 UI 调用：通过三端官方通道中止正在运行的任务。',
      _meta: APP_ONLY,
      inputSchema: {
        type: 'object',
        required: ['runner', 'id'],
        properties: { runner: { type: 'string', enum: RUNNER_IDS }, id: { type: 'string' } }
      }
    },
    {
      name: 'app_list_models',
      title: '读取执行器模型列表',
      description: '仅供 UI 调用：读取指定执行器本机已配置的可用模型列表。',
      _meta: APP_ONLY,
      inputSchema: {
        type: 'object',
        required: ['runner'],
        properties: { runner: { type: 'string', enum: RUNNER_IDS } }
      }
    },
    {
      name: 'app_save_settings',
      title: '保存设置',
      description: '仅供 UI 调用：保存界面偏好设置（权限档位由环境变量只读控制）。',
      inputSchema: { type: 'object', properties: { settings: { type: 'object' } } },
      _meta: APP_ONLY
    },
    {
      name: 'app_check_cwd_conflicts',
      title: '检测同目录并发任务',
      description: '仅供 UI 调用：检测目标项目目录是否已有运行中任务，辅助选择独立 Worktree 或串行排队。',
      inputSchema: { type: 'object', properties: { cwd: { type: 'string' } } },
      _meta: APP_ONLY
    },
    {
      name: 'app_withdraw_queued',
      title: '撤回同目录排队任务',
      description: '仅供 UI 调用：撤回尚未拉起的同目录串行排队任务。',
      inputSchema: { type: 'object', required: ['key'], properties: { key: { type: 'string' } } },
      _meta: APP_ONLY
    },
    {
      name: 'app_worktree_action',
      title: '管理任务独立 Worktree',
      description: '仅供 UI 调用：查看独立 Worktree 分支变更、安全合回主分支或清理 Worktree。',
      inputSchema: {
        type: 'object',
        required: ['runner', 'id', 'action'],
        properties: {
          runner: { type: 'string', enum: RUNNER_IDS },
          id: { type: 'string' },
          action: { type: 'string', enum: ['status', 'diff', 'merge', 'cleanup'] },
          force: { type: 'boolean' }
        }
      },
      _meta: APP_ONLY
    }
  ];
}

function makePlaceholderSummary(row, active, stored = null) {
  const ts = new Date(stored?.started_at || row.created_at || Date.now()).toISOString();
  const lastTs = new Date(stored?.last_event_at || row.created_at || Date.now()).toISOString();
  const status = stored?.source === 'event' ? stored.status : (active ? 'running' : 'idle');
  return {
    id: row.id,
    runner: row.runner,
    file: '',
    cwd: stored?.cwd || row.cwd,
    project: path.basename((stored?.cwd || row.cwd || '').replace(/\/+$/, '')) || row.cwd,
    source: 'exec',
    originator: row.runner,
    cliVersion: '',
    parentThreadId: '',
    agentNickname: '',
    agentPath: '',
    model: stored?.model || '',
    effort: stored?.effort || '',
    sandbox: 'workspace',
    approval: 'policy',
    title: stored?.title || row.title,
    status,
    stopReason: stored?.stop_reason || '',
    error: stored?.error || '',
    degradedReason: stored?.degraded_reason || '',
    startedAt: ts,
    lastEventAt: lastTs,
    elapsedMs: Math.max(0, Date.now() - (stored?.started_at || row.created_at || Date.now())),
    progress: stored?.progress ?? null,
    turns: 1,
    currentTurnStartedAt: ts,
    counts: { commands: 0, failedCommands: 0, fileChanges: 0, mcp: 0, web: 0, messages: 0, subagents: 0, filesTouched: 0 },
    tokens: { input: 0, cached: 0, output: 0, reasoning: 0, total: 0, cacheHitRate: null, tokensPerSec: null, reported: false },
    context: null,
    compactions: 0,
    steps: 0,
    lastActivity: stored?.last_activity || '任务已派发，等待事件回报…',
    finalMessage: '',
    lastAgentMessage: '',
    panelTask: true,
    taskKey: row.task_key || '',
    unsupported: false,
    sizeBytes: 0
  };
}

/** WP-1 (FIX-25): 用 TaskStore 权威事件状态覆盖回填摘要（事件优先于回填），并修正强杀后无存活进程的假 running 状态 */
function overlayTaskStoreSummary(summary, taskStore, { drv = null, checkLiveProcess = hasLiveCliProcess, now = Date.now() } = {}) {
  if (!summary) return summary;
  const stored = taskStore?.getSession(summary.runner, summary.id) || null;
  const usage = taskStore?.getUsage(summary.runner, summary.id) || null;
  const out = { ...summary };
  if (stored) {
    if (stored.source === 'event') {
      out.status = stored.status;
      if (stored.stop_reason) out.stopReason = stored.stop_reason;
      if (stored.error) out.error = stored.error;
      if (stored.progress != null) out.progress = stored.progress;
    }
    if (stored.degraded_reason) out.degradedReason = stored.degraded_reason;
    if (stored.model && !out.model) out.model = stored.model;
    if (stored.effort && !out.effort) out.effort = stored.effort;
    if (stored.last_activity && !out.lastActivity) out.lastActivity = stored.last_activity;
    if (stored.worktree_path) out.worktreePath = stored.worktree_path;
    if (stored.worktree_branch) out.worktreeBranch = stored.worktree_branch;
    if (stored.base_cwd) out.baseCwd = stored.base_cwd;
  }
  // 外部 CLI 进程被强杀（如重启宿主）时日志未写结束事件：若无事件真源、无托管活跃态、20s 无写入且本机无对应 CLI 进程，则立刻修正为已中断
  if (out.status === 'running' && stored?.source !== 'event' && !drv?.isActive?.(out.id)) {
    const lastMs = Date.parse(out.lastEventAt) || 0;
    if (lastMs > 0 && now - lastMs > 20_000 && typeof checkLiveProcess === 'function' && !checkLiveProcess(out.runner)) {
      out.status = 'aborted';
      if (!out.stopReason) out.stopReason = '进程已退出（未写入结束事件）';
    }
  }
  if (usage && usage.source === 'event') {
    if (usage.total_tokens > 0) {
      out.tokens = {
        ...out.tokens,
        input: usage.input_tokens,
        cached: usage.cached_tokens,
        output: usage.output_tokens,
        reasoning: usage.reasoning_tokens,
        total: usage.total_tokens,
        reported: true
      };
    }
    if (usage.cost > 0) out.cost = usage.cost;
    if (usage.context_used != null) {
      out.context = {
        used: usage.context_used,
        window: usage.context_window ?? out.context?.window ?? null,
        sampledAt: new Date(usage.sampled_at || Date.now()).toISOString()
      };
    }
  }
  return out;
}

/** FIX-12: 列表项瘦身，剔除大段文本字段减小响应体 */
function slimSummary(s) {
  const { finalMessage: _f, lastAgentMessage: _l, ...rest } = s;
  return { ...rest, finalMessage: '', lastAgentMessage: '' };
}

export function createRuntime({
  dataDir,
  defaultCwd = process.cwd(),
  runners: injectedRunners,
  dispatches: injectedDispatches,
  env = process.env,
  cleanupLegacyProgress = false,
  cleanupLegacyProgressFn: injectedCleanup
} = {}) {
  const store = createStore(dataDir);
  const security = resolveSecurityConfig(env, defaultCwd);
  const taskStore = createTaskStore(dataDir);
  // FIX-03: 权限档位 env-only，不可经 MCP 工具修改
  const getPermissionMode = () => security.permissionMode;
  const external = injectedDispatches || createDispatchIndex();
  const cleanupFn = typeof injectedCleanup === 'function' ? injectedCleanup : defaultCleanupLegacyProgress;
  let legacyProgressCleanup = null;
  if (cleanupLegacyProgress) {
    try {
      // 进度上报仅对反重力派发的任务生效：启动时清理旧版全局同步写入的规则块与 MCP 注册，不再改写全局配置。
      legacyProgressCleanup = cleanupFn({ env });
    } catch (err) {
      legacyProgressCleanup = {
        cleanedAt: new Date().toISOString(),
        targets: {},
        error: String(err?.message || err)
      };
    }
  }

  let controls;
  const onRunnerEvent = (ev) => controls?.ingestEvent(ev, 'event');
  const onApprovalRequest = (req) => controls?.handleApprovalRequest(req);

  const runners = injectedRunners || {
    codex: createCodexRunner({
      onEvent: (m, p) => controls?.onCodexEvent(m, p),
      getPermissionMode,
      onApprovalRequest,
      stopDaemonOnClose: security.stopCodexDaemon
    }),
    opencode: createOpenCodeRunner({
      getPermissionMode,
      onEvent: onRunnerEvent,
      onApprovalRequest
    }),
    pi: createPiRunner({
      getPermissionMode,
      onEvent: onRunnerEvent,
      onApprovalRequest
    })
  };

  controls = createControls({
    dataDir,
    runners,
    external,
    defaultCwd,
    taskStore,
    securityConfig: security,
    env
  });

  const runtime = {
    store,
    security,
    taskStore,
    runners,
    controls,
    external,
    defaultCwd,
    env,
    nodeEnv: checkNodeEnvironment(),
    legacyProgressCleanup
  };
  return runtime;
}

export async function handleToolCall(name, args = {}, ctx = {}) {
  const { store, security, taskStore, runners, controls, external, defaultCwd = process.cwd(), env = process.env } = ctx;
  const effectiveSecurity = security || resolveSecurityConfig(env, defaultCwd);

  // FIX-11: 请求级 memo，避免单次 tool call 重复扫描外部派单索引
  let memoDispatches = null;
  function mergedDispatches() {
    if (memoDispatches) return memoDispatches;
    const ext = external?.() || { codex: new Map(), opencode: new Map(), pi: new Map() };
    const panel = controls?.tasks() || { codex: new Map(), opencode: new Map(), pi: new Map() };
    const out = {};
    for (const r of RUNNER_IDS) {
      out[r] = new Map([...(ext[r] || new Map()), ...(panel[r] || new Map())]);
    }
    memoDispatches = { merged: out, panel };
    return memoDispatches;
  }

  function listAll({ days, runnerFilter = 'all', query = '', onlyDispatched = true }) {
    const { merged, panel } = mergedDispatches();
    const targetRunners = (runnerFilter && runnerFilter !== 'all' && isValidRunner(runnerFilter)) ? [runnerFilter] : RUNNER_IDS;
    const rows = [];
    const seen = new Set();

    for (const r of targetRunners) {
      const drv = runners[r];
      if (!drv) continue;
      const taskRows = controls?.listTaskRows(r) || [];
      const taskKeyById = new Map(taskRows.filter((row) => row.task_key).map((row) => [row.id, row.task_key]));
      const list = drv.list({ days, dispatches: merged[r], onlyDispatched, query }) || [];
      for (const s of list) {
        const key = `${r}:${s.id}`;
        seen.add(key);
        const isDispatched = merged[r].has(s.id);
        const enriched = overlayTaskStoreSummary({
          ...s,
          runner: r,
          panelTask: panel[r].has(s.id),
          ...(taskKeyById.get(s.id) ? { taskKey: taskKeyById.get(s.id) } : {}),
          dispatchedBy: s.dispatchedBy || (isDispatched ? 'antigravity' : 'local')
        }, taskStore, { drv, checkLiveProcess: ctx.checkLiveProcess });
        rows.push(enriched);
      }
      const q = String(query || '').trim().toLowerCase();
      for (const row of taskRows) {
        const key = `${r}:${row.id}`;
        if (seen.has(key)) continue;
        if (Date.now() - (row.created_at || 0) > days * 86400000) continue;
        if (q && !`${row.title} ${row.cwd} ${row.id} ${row.task_key || ''}`.toLowerCase().includes(q)) continue;
        const stored = taskStore?.getSession(r, row.id) || null;
        rows.push(makePlaceholderSummary(row, Boolean(drv.isActive?.(row.id)), stored));
      }
    }

    rows.sort((a, b) => (Date.parse(b.lastEventAt) || 0) - (Date.parse(a.lastEventAt) || 0));
    return rows;
  }

  // FIX-13: 强制 runner:id 歧义检测
  function resolveTarget(rawId, explicitRunner) {
    const text = String(rawId || '').trim();
    const parsed = parseTaskKey(text, isValidRunner(explicitRunner) ? explicitRunner : 'codex');
    if (isValidRunner(explicitRunner)) return { runner: explicitRunner, id: parsed.id };
    if (text.includes(':')) {
      const prefix = text.slice(0, text.indexOf(':')).toLowerCase();
      if (isValidRunner(prefix)) return { runner: prefix, id: text.slice(text.indexOf(':') + 1) };
    }
    const { merged } = mergedDispatches();
    const matches = [];
    for (const r of RUNNER_IDS) {
      const candidate = r === 'opencode' ? parsed.id : parsed.id.toLowerCase();
      if (merged[r].has(candidate)) matches.push({ runner: r, id: candidate });
    }
    if (matches.length > 1) {
      throw new Error(`会话 ID「${text}」同时存在于多个执行器（${matches.map((m) => `${m.runner}:${m.id}`).join(' / ')}），请使用 runner:id 格式明确指定。`);
    }
    if (matches.length === 1) return matches[0];
    return parsed;
  }

  if (name === 'open_agent_board') {
    const settings = store.loadSettings();
    const runner = (args?.runner && (args.runner === 'all' || isValidRunner(args.runner))) ? args.runner : 'all';
    const sessionId = typeof args?.sessionId === 'string' ? args.sessionId.trim() : '';
    const rows = listAll({ days: settings.days, runnerFilter: runner });
    const running = rows.filter((r) => r.status === 'running').length;
    const text = `已打开代理任务看板。最近 ${settings.days} 天共 ${rows.length} 个任务，运行中 ${running} 个。`;
    return {
      content: [{ type: 'text', text }],
      structuredContent: { initialView: 'board', initialRunner: runner, initialSessionId: sessionId, generatedAtMs: Date.now() }
    };
  }

  if (name === 'dispatch_agent_task') {
    const settings = store.loadSettings();
    const runner = isValidRunner(args?.runner) ? args.runner : settings.defaultRunner;
    const prompt = typeof args?.prompt === 'string' ? args.prompt.trim() : '';
    if (!prompt) return { isError: true, content: [{ type: 'text', text: '请提供有效的任务指令（prompt）。' }] };
    const sessionId = typeof args?.sessionId === 'string' ? args.sessionId.trim() : '';
    const taskKey = typeof args?.taskKey === 'string' ? args.taskKey.trim().slice(0, 128) : '';
    const forceNew = Boolean(args?.forceNew);
    const effectiveCwd = args?.cwd || defaultCwd;
    const options = {
      ...(args?.model ? { model: String(args.model) } : {}),
      ...(args?.agent ? { agent: String(args.agent) } : {}),
      ...(args?.thinking ? { thinking: String(args.thinking) } : {}),
      ...(args?.worktree ? { worktree: true } : {}),
      ...(taskKey ? { taskKey } : {})
    };
    try {
      let action = 'new';
      let targetRunner = runner;
      let targetId = '';
      let turn = '';
      let reuseSource = '';
      if (!forceNew && sessionId) {
        const resolved = resolveTarget(sessionId, args?.runner);
        targetRunner = resolved.runner;
        targetId = resolved.id;
        const drv = runners[targetRunner];
        const detail = drv?.detail(targetId, { maxItems: 0 });
        const ctrl = controls.state(targetRunner, targetId, detail);
        action = ctrl.action;
        turn = ctrl.turn;
        reuseSource = 'sessionId';
      } else if (!forceNew && taskKey) {
        const matched = controls.findTaskByKey?.(runner, effectiveCwd, taskKey);
        if (matched) {
          targetRunner = matched.runner;
          targetId = matched.id;
          const drv = runners[targetRunner];
          const detail = drv?.detail(targetId, { maxItems: 0 });
          const ctrl = controls.state(targetRunner, targetId, detail);
          action = ctrl.action;
          turn = ctrl.turn;
          reuseSource = 'taskKey';
        }
      }
      const res = await controls.send({
        key: crypto.randomUUID(),
        runner: targetRunner,
        id: targetId,
        action,
        turn,
        cwd: effectiveCwd,
        text: prompt,
        mode: args?.mode || 'solo',
        options
      });
      const label = RUNNER_META[res.runner]?.label || res.runner;
      const rcptNote = res.receipt === 'assumed' ? '\n（回执为待对账状态，请稍后刷新确认）' : '';
      const actionLabel = action === 'new'
        ? '新任务'
        : action === 'queue'
          ? '排队下一轮'
          : action === 'steer'
            ? '本轮纠偏'
            : '续轮';
      const reuseNote = reuseSource === 'taskKey'
        ? `按 taskKey 复用会话·${actionLabel}`
        : actionLabel;
      const keyLine = taskKey ? `\n任务键：${taskKey}` : '';
      return {
        content: [{
          type: 'text',
          text: `已派发给 ${label}（${reuseNote}）\n会话 ID：${res.runner}:${res.id}${keyLine}\n工作目录：${effectiveCwd}\n权限档位：${effectiveSecurity.permissionMode}${rcptNote}\n可用 get_agent_task 查询进度或在「代理任务」面板查看实时日志。`
        }],
        structuredContent: {
          ...res,
          reused: Boolean(reuseSource),
          reuseSource: reuseSource || null,
          ...(taskKey ? { taskKey } : {})
        }
      };
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: `派发失败：${e.message}` }] };
    }
  }

  if (name === 'get_agent_task') {
    const rawId = typeof args?.sessionId === 'string' ? args.sessionId.trim() : '';
    if (!rawId) {
      const limit = Math.max(1, Math.min(20, Number(args?.limit) || 5));
      const rows = listAll({ days: 7, runnerFilter: args?.runner || 'all' }).slice(0, limit);
      if (!rows.length) return { content: [{ type: 'text', text: '最近 7 天暂无派发任务。' }] };
      const lines = rows.map((r) => {
        const label = RUNNER_META[r.runner]?.label || r.runner;
        return `- [${label}] ${r.runner}:${r.id}｜${STATUS_ZH[r.status] || r.status}｜${r.project || '—'}｜${clip(r.title, 70)}`;
      });
      return { content: [{ type: 'text', text: redactText(`最近派发任务（${rows.length} 条）：\n${lines.join('\n')}`) }] };
    }
    try {
      const { runner, id } = resolveTarget(rawId, args?.runner);
      const drv = runners[runner];
      const detail = drv?.detail(id, { maxItems: 16 });
      if (!detail) {
        const row = controls?.listTaskRows(runner).find((r) => r.id === id);
        if (row) {
          const stored = taskStore?.getSession(runner, id) || null;
          return { content: [{ type: 'text', text: describeTask({ summary: makePlaceholderSummary(row, Boolean(drv?.isActive?.(id)), stored), items: [], files: [] }) }] };
        }
        return { isError: true, content: [{ type: 'text', text: `未找到会话：${runner}:${id}` }] };
      }
      const { merged, panel } = mergedDispatches();
      const matchedTaskRow = controls?.listTaskRows(runner).find((r) => r.id === id);
      detail.summary = overlayTaskStoreSummary(detail.summary, taskStore, { drv, checkLiveProcess: ctx.checkLiveProcess });
      detail.summary.panelTask = panel[runner].has(id);
      if (matchedTaskRow?.task_key) detail.summary.taskKey = matchedTaskRow.task_key;
      if (merged[runner].get(id)) detail.summary.title = merged[runner].get(id);
      return { content: [{ type: 'text', text: describeTask(detail) }] };
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: String(e.message || e) }] };
    }
  }

  if (name === 'app_list_sessions') {
    const settings = store.loadSettings();
    const days = Number(args?.days) || settings.days;
    const runnerFilter = args?.runner || 'all';
    const onlyDispatched = args?.onlyDispatched !== undefined ? Boolean(args.onlyDispatched) : true;
    const sessions = listAll({ days, runnerFilter, query: args?.query || '', onlyDispatched }).map(slimSummary);
    const queuedTasks = controls?.listQueuedCwdTasks?.() || [];
    return {
      content: [{ type: 'text', text: `${sessions.length} 个会话` }],
      structuredContent: {
        sessions,
        queuedTasks,
        days,
        runner: runnerFilter,
        runners: detectRunners(env),
        defaultCwd,
        generatedAtMs: Date.now()
      }
    };
  }

  if (name === 'app_get_session') {
    let target;
    try { target = resolveTarget(args?.id, args?.runner); } catch (e) {
      return { isError: true, content: [{ type: 'text', text: String(e.message || e) }] };
    }
    const { runner, id } = target;
    const drv = runners[runner];
    const { merged, panel } = mergedDispatches();
    const beforeSeq = Number.isSafeInteger(args?.beforeSeq) ? args.beforeSeq : 0;
    const sinceSeq = Number.isSafeInteger(args?.sinceSeq) ? args.sinceSeq : 0;
    let detail = drv ? drv.detail(id, { sinceSeq, beforeSeq, includeWorkspaceFiles: !beforeSeq }) : null;
    if (!detail) {
      const row = controls?.listTaskRows(runner).find((r) => r.id === id);
      if (row) {
        const stored = taskStore?.getSession(runner, id) || null;
        detail = { summary: makePlaceholderSummary(row, Boolean(drv?.isActive?.(id)), stored), turns: [], files: [], items: [], promptSeq: 0, omittedBefore: 0, lastSeq: 0 };
      }
    }
    if (!detail) return { isError: true, content: [{ type: 'text', text: `未找到会话：${runner}:${id}` }] };
    const isDispatched = Boolean(merged[runner]?.has(id));
    const matchedTaskRow = controls?.listTaskRows(runner).find((r) => r.id === id);
    detail.summary = overlayTaskStoreSummary({
      ...detail.summary,
      runner,
      ...(matchedTaskRow?.task_key ? { taskKey: matchedTaskRow.task_key } : {}),
      dispatchedBy: detail.summary.dispatchedBy || (isDispatched ? 'antigravity' : 'local')
    }, taskStore, { drv, checkLiveProcess: ctx.checkLiveProcess });
    detail.summary.panelTask = panel[runner].has(id);
    if (merged[runner].get(id)) detail.summary.title = merged[runner].get(id);
    const wtMeta = controls?.getTaskWorktreeMeta?.(runner, id);
    const worktreeStatus = wtMeta?.worktreePath ? controls?.worktreeAction?.({ runner, id, action: 'status' }) : null;
    return {
      content: [{ type: 'text', text: `${detail.items.length} 条` }],
      structuredContent: {
        ...detail,
        worktreeStatus,
        control: controls?.state(runner, id, detail),
        audit: taskStore?.listAudit({ runner, sessionId: id, limit: 30 }) || [],
        generatedAtMs: Date.now()
      }
    };
  }

  if (name === 'app_get_item') {
    let target;
    try { target = resolveTarget(args?.id, args?.runner); } catch (e) {
      return { isError: true, content: [{ type: 'text', text: String(e.message || e) }] };
    }
    const { runner, id } = target;
    const item = runners[runner]?.item(id, Number(args?.seq)) || null;
    if (!item) return { isError: true, content: [{ type: 'text', text: '条目不存在' }] };
    return { content: [{ type: 'text', text: 'ok' }], structuredContent: { item } };
  }

  if (name === 'app_preview_file') {
    let target;
    try { target = resolveTarget(args?.id, args?.runner); } catch (e) {
      return { isError: true, content: [{ type: 'text', text: String(e.message || e) }] };
    }
    const { runner, id } = target;
    const file = runners[runner]?.previewFile(id, args?.path, { replyLink: Boolean(args?.replyLink) }) || null;
    if (!file) return { isError: true, content: [{ type: 'text', text: '无法读取该文件' }] };
    const resolvedPath = file.path || String(args?.path || '');
    return { content: [{ type: 'text', text: resolvedPath }], structuredContent: { path: resolvedPath, ...file } };
  }

  if (name === 'app_send_command') {
    const data = await controls.send(args);
    return { content: [{ type: 'text', text: 'ok' }], structuredContent: data };
  }

  if (name === 'app_withdraw_command') {
    const { runner, id } = resolveTarget(args?.id, args?.runner);
    const data = controls.withdraw(runner, id, args?.key);
    return { content: [{ type: 'text', text: 'ok' }], structuredContent: data };
  }

  if (name === 'app_stop_task') {
    const { runner, id } = resolveTarget(args?.id, args?.runner);
    const data = await controls.stop(runner, id);
    return { content: [{ type: 'text', text: data.stopped ? '已发送中止信号' : '任务未在运行' }], structuredContent: data };
  }

  if (name === 'app_get_state') {
    const saved = store.loadSettings();
    const settings = {
      ...saved,
      // FIX-03/07: 安全项以 env 为准，面板只读展示
      permissionMode: effectiveSecurity.permissionMode
    };
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        settings,
        security: {
          permissionMode: effectiveSecurity.permissionMode,
          allowedRoots: effectiveSecurity.allowedRoots,
          envManaged: true
        },
        nodeEnv: ctx.nodeEnv || checkNodeEnvironment(),
        runners: detectRunners(env),
        defaultCwd,
        dataDir: store.dataDir,
        legacyProgressCleanup: ctx.legacyProgressCleanup || null,
        generatedAtMs: Date.now()
      }
    };
  }

  if (name === 'app_list_models') {
    const runner = isValidRunner(args?.runner) ? args.runner : 'codex';
    let data = null;
    if (typeof runners?.[runner]?.listModels === 'function') {
      try {
        const res = await runners[runner].listModels(env);
        if (res?.models?.length) data = res;
      } catch { /* fallback */ }
    }
    if (!data) data = await listRunnerModels(runner, env);
    return { content: [{ type: 'text', text: `${data.models.length} 个模型` }], structuredContent: data };
  }

  if (name === 'app_save_settings') {
    // FIX-03/07: 禁止经 MCP 工具覆写 env-only 安全关键项（permissionMode）
    const incoming = { ...(args?.settings || {}) };
    delete incoming.permissionMode;
    delete incoming.syncGlobalProgress;
    delete incoming.injectProgressHint;
    const saved = store.saveSettings(incoming);
    const settings = {
      ...saved,
      permissionMode: effectiveSecurity.permissionMode
    };
    return {
      content: [{ type: 'text', text: '设置已保存' }],
      structuredContent: { settings, generatedAtMs: Date.now() }
    };
  }

  if (name === 'app_check_cwd_conflicts') {
    const res = controls.checkCwdConflicts(args?.cwd || defaultCwd);
    return { content: [{ type: 'text', text: `${res.conflicts.length} 个冲突` }], structuredContent: res };
  }

  if (name === 'app_withdraw_queued') {
    const res = controls.withdrawQueued(args?.key);
    return { content: [{ type: 'text', text: '已撤回排队任务' }], structuredContent: res };
  }

  if (name === 'app_worktree_action') {
    const { runner, id } = resolveTarget(args?.id, args?.runner);
    const res = controls.worktreeAction({ runner, id, action: args?.action || 'status', force: Boolean(args?.force) });
    return { content: [{ type: 'text', text: res.message || 'ok' }], structuredContent: res };
  }

  return { isError: true, content: [{ type: 'text', text: `未知工具：${name}` }] };
}

function parseCliArgs(argv) {
  let dataDir = '';
  for (const a of argv) {
    if (a.startsWith('--data-dir=')) dataDir = a.slice('--data-dir='.length);
  }
  return { dataDir: resolveDataDir(dataDir) };
}

function startStdioServer() {
  // FIX-15: stdout 守卫，防止意外 console.log 污染 JSON-RPC stdout
  const writeStdout = process.stdout.write.bind(process.stdout);
  console.log = (...a) => console.error(...a);
  console.info = (...a) => console.error(...a);

  const { dataDir } = parseCliArgs(process.argv.slice(2));
  const ctx = createRuntime({ dataDir, cleanupLegacyProgress: true });
  let lastLang = resolveLang(ctx.store.loadSettings().language);
  let logLevel = 'info';

  const send = (obj) => { writeStdout(`${JSON.stringify(obj)}\n`); };
  let serverReqSeq = 0;
  const pendingHostRequests = new Map();
  let hostSupportsRoots = false;

  const requestHostRoots = () => {
    if (!hostSupportsRoots || ctx.security?.explicitRoots) return;
    const reqId = `roots-${++serverReqSeq}`;
    pendingHostRequests.set(reqId, (res) => {
      const roots = Array.isArray(res?.roots) ? res.roots.map((r) => r?.uri || r?.path || '').filter(Boolean) : [];
      if (roots.length) applyDynamicRoots(ctx.security, roots);
    });
    send({ jsonrpc: '2.0', id: reqId, method: 'roots/list', params: {} });
  };

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (!msg.method && msg.id != null && pendingHostRequests.has(msg.id)) {
      const handler = pendingHostRequests.get(msg.id);
      pendingHostRequests.delete(msg.id);
      if (!msg.error) handler(msg.result);
      return;
    }
    if (msg.method === 'notifications/roots/list_changed') {
      requestHostRoots();
      return;
    }
    if (msg.id == null) return;
    const { id, method, params = {} } = msg;
    try {
      if (method === 'initialize') {
        const requested = String(params.protocolVersion || '');
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
        hostSupportsRoots = Boolean(params.capabilities?.roots);
        send({ jsonrpc: '2.0', id, result: { protocolVersion, capabilities: getServerCapabilities(), serverInfo: SERVER_INFO } });
        if (hostSupportsRoots) setImmediate(requestHostRoots);
      } else if (method === 'ping') {
        send({ jsonrpc: '2.0', id, result: {} });
      } else if (method === 'tools/list') {
        lastLang = resolveLang(ctx.store.loadSettings().language);
        send({ jsonrpc: '2.0', id, result: { tools: getToolsList(lastLang) } });
      } else if (method === 'resources/list') {
        send({ jsonrpc: '2.0', id, result: { resources: getResourcesList() } });
      } else if (method === 'resources/templates/list') {
        send({ jsonrpc: '2.0', id, result: { resourceTemplates: [] } });
      } else if (method === 'prompts/list') {
        send({ jsonrpc: '2.0', id, result: { prompts: [] } });
      } else if (method === 'logging/setLevel') {
        logLevel = String(params.level || logLevel);
        send({ jsonrpc: '2.0', id, result: {} });
      } else if (method === 'resources/read') {
        if (params.uri !== APP_RESOURCE_URI) {
          send({ jsonrpc: '2.0', id, error: { code: -32002, message: `未知资源：${params.uri}` } });
        } else {
          send({ jsonrpc: '2.0', id, result: { contents: [{ uri: APP_RESOURCE_URI, mimeType: APP_MIME_TYPE, text: readAppHtml(), _meta: { ui: { prefersBorder: false } } }] } });
        }
      } else if (method === 'tools/call') {
        const result = await handleToolCall(params.name, params.arguments || {}, ctx);
        send({ jsonrpc: '2.0', id, result });
        if (params.name === 'app_save_settings') {
          const nextLang = resolveLang(ctx.store.loadSettings().language);
          if (nextLang !== lastLang) {
            lastLang = nextLang;
            send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
          }
        }
      } else {
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method: ${method}` } });
      }
    } catch (err) {
      send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: String(err?.message || err) }] } });
    }
  });

  const cleanup = () => { ctx.controls.close(); process.exit(0); };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
  rl.on('close', () => { ctx.controls.close(); });
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isMain) {
  startStdioServer();
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { clip } from './codex-sessions.mjs';
import { createControls } from './controls.mjs';
import { createDispatchIndex } from './dispatches.mjs';
import { createStore, resolveDataDir } from './store.mjs';
import { syncGlobalProgress as defaultSyncGlobalProgress } from './progress-sync.mjs';
import { detectRunners, isValidRunner, listRunnerModels, parseTaskKey, RUNNER_IDS, RUNNER_META } from './runners/registry.mjs';
import { createCodexRunner } from './runners/codex.mjs';
import { createOpenCodeRunner } from './runners/opencode.mjs';
import { createPiRunner } from './runners/pi.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_HTML_PATH = path.resolve(__dirname, '..', 'dist', 'app.html');
const PROGRESS_MCP_PATH = path.resolve(__dirname, 'progress-mcp.mjs');

export const APP_RESOURCE_URI = 'ui://stack-agy-agent-board/app.html';
export const APP_MIME_TYPE = 'text/html;profile=mcp-app';
export const SERVER_INFO = { name: 'stack-agy-agent-board', version: '0.1.0' };

const TITLES = { 'zh-CN': '代理任务', 'zh-TW': '代理任務', en: 'Agent Tasks' };

export function resolveLang(settingLang = 'auto', env = process.env) {
  if (settingLang && settingLang !== 'auto' && TITLES[settingLang]) return settingLang;
  const raw = String(env.LC_ALL || env.LC_MESSAGES || env.LANG || '').toLowerCase();
  if (raw.startsWith('zh_tw') || raw.startsWith('zh-tw') || raw.includes('hant')) return 'zh-TW';
  if (raw.startsWith('en')) return 'en';
  return 'zh-CN';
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
  return { tools: { listChanged: true }, resources: {} };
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
    `${label} 会话 ${s.id}`,
    `状态：${STATUS_ZH[s.status] || s.status}｜执行器：${label}｜模型：${s.model || '-'} ${s.effort || ''}`.trim(),
    `目录：${s.cwd || '-'}`,
    `开始：${s.startedAt || '-'}｜最近事件：${s.lastEventAt || '-'}｜耗时：${fmtDuration(s.elapsedMs)}｜轮次：${s.turns}`,
    `统计：命令 ${s.counts.commands}（异常退出 ${s.counts.failedCommands}）｜改动文件 ${s.counts.filesTouched}｜MCP ${s.counts.mcp}｜搜索 ${s.counts.web}｜Token ${s.tokens.total}${s.tokens.cacheHitRate != null ? `｜缓存命中率 ${s.tokens.cacheHitRate}%` : ''}${s.tokens.tokensPerSec != null ? `｜输出速率 ${s.tokens.tokensPerSec} tok/s` : ''}${s.cost ? `｜费用 $${Number(s.cost).toFixed(4)}` : ''}`,
    ...(s.progress != null ? [`最近上报进度：${s.progress}%`] : []),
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
  return lines.join('\n');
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
          sessionId: { type: 'string', description: '可选，直接定位到指定会话 ID' }
        }
      },
      _meta: {
        ui: { resourceUri: APP_RESOURCE_URI },
        'ui/resourceUri': APP_RESOURCE_URI,
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title },
            { type: 'global', title }
          ]
        }
      }
    },
    {
      name: 'dispatch_agent_task',
      title: '派发代理任务',
      description: '向 Codex、OpenCode 或 Pi 派发异步任务（或传入 sessionId 续轮追问）。默认在当前工作区直接执行并自动批准工作区权限，返回会话 ID 供看板与 get_agent_task 追踪。',
      inputSchema: {
        type: 'object',
        required: ['prompt'],
        properties: {
          runner: { type: 'string', enum: RUNNER_IDS, description: '目标执行器：codex / opencode / pi（留空使用设置中的默认执行器）' },
          prompt: { type: 'string', maxLength: 24000, description: '给目标代理的任务指令' },
          cwd: { type: 'string', description: '可选，项目绝对路径；留空默认使用当前工作区' },
          sessionId: { type: 'string', description: '可选，续轮或追问已有任务时传入其会话 ID' },
          mode: { type: 'string', enum: ['solo', 'parallel', 'review'], description: '可选，Codex 协作模式' },
          model: { type: 'string', description: '可选，指定模型名（Codex / OpenCode / Pi 均支持）；留空则沿用该执行器本机默认模型，绝不写死' },
          agent: { type: 'string', description: '可选，OpenCode 指定 Agent' },
          thinking: { type: 'string', description: '可选，Pi 指定思考深度（off/minimal/low/medium/high/xhigh/max）' },
          worktree: { type: 'boolean', description: '可选，OpenCode 是否在独立 git worktree 中运行（默认 false）' }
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
          sessionId: { type: 'string', description: '可选，会话 ID（可带 runner:id 前缀）' },
          limit: { type: 'number', description: '不传 sessionId 时返回的最近任务条数（默认 5）' }
        }
      }
    },
    {
      name: 'app_list_sessions',
      title: '列出会话',
      description: '仅供 UI 调用：聚合列出 Codex / OpenCode / Pi 的派发会话摘要。',
      inputSchema: {
        type: 'object',
        properties: { days: { type: 'number' }, runner: { type: 'string', enum: ['all', ...RUNNER_IDS] }, query: { type: 'string' } }
      },
      _meta: APP_ONLY
    },
    {
      name: 'app_get_session',
      title: '会话详情',
      description: '仅供 UI 调用：读取指定执行器与会话 ID 的摘要、时间线与控制态。',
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
      description: '仅供 UI 调用：读取设置、执行器状态与默认工作区。',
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
      description: '仅供 UI 调用：中止正在运行的 OpenCode 或 Pi 后台任务。',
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
      description: '仅供 UI 调用：保存设置（编辑即保存）。',
      inputSchema: { type: 'object', properties: { settings: { type: 'object' } } },
      _meta: APP_ONLY
    }
  ];
}

function makePlaceholderSummary(row, active) {
  const ts = new Date(row.created_at || Date.now()).toISOString();
  return {
    id: row.id,
    runner: row.runner,
    file: '',
    cwd: row.cwd,
    project: path.basename((row.cwd || '').replace(/\/+$/, '')) || row.cwd,
    source: 'exec',
    originator: row.runner,
    cliVersion: '',
    parentThreadId: '',
    agentNickname: '',
    agentPath: '',
    model: '',
    effort: '',
    sandbox: 'auto',
    approval: 'auto',
    title: row.title,
    status: active ? 'running' : 'idle',
    startedAt: ts,
    lastEventAt: ts,
    elapsedMs: Math.max(0, Date.now() - (row.created_at || Date.now())),
    progress: null,
    turns: 1,
    currentTurnStartedAt: ts,
    counts: { commands: 0, failedCommands: 0, fileChanges: 0, mcp: 0, web: 0, messages: 0, subagents: 0, filesTouched: 0 },
    tokens: { input: 0, cached: 0, output: 0, reasoning: 0, total: 0, cacheHitRate: null, tokensPerSec: null, reported: false },
    context: null,
    compactions: 0,
    steps: 0,
    lastActivity: '任务已派发，等待日志写入…',
    finalMessage: '',
    lastAgentMessage: '',
    panelTask: true,
    unsupported: false,
    sizeBytes: 0
  };
}

export function createRuntime({
  dataDir,
  defaultCwd = process.cwd(),
  runners: injectedRunners,
  dispatches: injectedDispatches,
  env = process.env,
  syncProgress = true,
  syncGlobalProgress: injectedSync,
  syncGlobalProgressFn: injectedSyncFn
} = {}) {
  const store = createStore(dataDir);
  const getPermissionMode = () => store.loadSettings().permissionMode;
  const external = injectedDispatches || createDispatchIndex();
  const syncProgressFn = typeof injectedSyncFn === 'function'
    ? injectedSyncFn
    : typeof injectedSync === 'function'
      ? injectedSync
      : defaultSyncGlobalProgress;
  const syncEnabled = syncProgress !== false && injectedSync !== false;

  const syncState = { value: null };
  const runSync = (enabled) => {
    try {
      return syncProgressFn({ enabled, env });
    } catch (err) {
      return {
        enabled: Boolean(enabled),
        updatedAt: new Date().toISOString(),
        targets: {},
        error: String(err?.message || err)
      };
    }
  };
  if (syncEnabled) {
    syncState.value = runSync(store.loadSettings().syncGlobalProgress);
  }

  let controls;
  const runners = injectedRunners || {
    codex: createCodexRunner({ onEvent: (m, p) => controls?.onCodexEvent(m, p), getPermissionMode }),
    opencode: createOpenCodeRunner({ getPermissionMode }),
    pi: createPiRunner({ getPermissionMode })
  };

  controls = createControls({
    dataDir,
    runners,
    external,
    defaultCwd,
    getInjectProgressHint: () => store.loadSettings().injectProgressHint
  });
  const runtime = {
    store,
    runners,
    controls,
    external,
    defaultCwd,
    env,
    syncProgressFn,
    syncProgress: syncEnabled,
    getGlobalProgressSync: () => syncState.value,
    setGlobalProgressSync: (value) => { syncState.value = value; }
  };
  Object.defineProperty(runtime, 'globalProgressSync', {
    get: () => syncState.value,
    enumerable: true
  });
  return runtime;
}

export async function handleToolCall(name, args = {}, ctx = {}) {
  const { store, runners, controls, external, defaultCwd = process.cwd(), env = process.env } = ctx;

  function mergedDispatches() {
    const ext = external?.() || { codex: new Map(), opencode: new Map(), pi: new Map() };
    const panel = controls?.tasks() || { codex: new Map(), opencode: new Map(), pi: new Map() };
    const out = {};
    for (const r of RUNNER_IDS) {
      out[r] = new Map([...(ext[r] || new Map()), ...(panel[r] || new Map())]);
    }
    return { merged: out, panel };
  }

  function listAll({ days, runnerFilter = 'all', query = '' }) {
    const { merged, panel } = mergedDispatches();
    const targetRunners = (runnerFilter && runnerFilter !== 'all' && isValidRunner(runnerFilter)) ? [runnerFilter] : RUNNER_IDS;
    const rows = [];
    const seen = new Set();

    for (const r of targetRunners) {
      const drv = runners[r];
      if (!drv) continue;
      const list = drv.list({ days, dispatches: merged[r], query }) || [];
      for (const s of list) {
        const key = `${r}:${s.id}`;
        seen.add(key);
        rows.push({ ...s, runner: r, panelTask: panel[r].has(s.id) });
      }
      // 刚派发但日志文件尚未落盘的任务，补入占位条目保证即时可见
      const q = String(query || '').trim().toLowerCase();
      for (const row of controls?.listTaskRows(r) || []) {
        const key = `${r}:${row.id}`;
        if (seen.has(key)) continue;
        if (Date.now() - (row.created_at || 0) > days * 86400000) continue;
        if (q && !`${row.title} ${row.cwd} ${row.id}`.toLowerCase().includes(q)) continue;
        rows.push(makePlaceholderSummary(row, Boolean(drv.isActive?.(row.id))));
      }
    }

    rows.sort((a, b) => (Date.parse(b.lastEventAt) || 0) - (Date.parse(a.lastEventAt) || 0));
    return rows;
  }

  function resolveTarget(rawId, explicitRunner) {
    const parsed = parseTaskKey(rawId, isValidRunner(explicitRunner) ? explicitRunner : 'codex');
    if (isValidRunner(explicitRunner)) return { runner: explicitRunner, id: parsed.id };
    if (rawId && String(rawId).includes(':')) return parsed;
    const { merged } = mergedDispatches();
    for (const r of RUNNER_IDS) {
      const candidate = r === 'opencode' ? parsed.id : parsed.id.toLowerCase();
      if (merged[r].has(candidate)) return { runner: r, id: candidate };
    }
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
    const options = {
      ...(args?.model ? { model: String(args.model) } : {}),
      ...(args?.agent ? { agent: String(args.agent) } : {}),
      ...(args?.thinking ? { thinking: String(args.thinking) } : {}),
      ...(args?.worktree ? { worktree: true } : {})
    };
    try {
      let action = 'new';
      let targetRunner = runner;
      let targetId = '';
      let turn = '';
      if (sessionId) {
        const resolved = resolveTarget(sessionId, args?.runner);
        targetRunner = resolved.runner;
        targetId = resolved.id;
        const drv = runners[targetRunner];
        const detail = drv?.detail(targetId, { maxItems: 0 });
        const ctrl = controls.state(targetRunner, targetId, detail);
        action = ctrl.action;
        turn = ctrl.turn;
      }
      const res = await controls.send({
        key: crypto.randomUUID(),
        runner: targetRunner,
        id: targetId,
        action,
        turn,
        cwd: args?.cwd || defaultCwd,
        text: prompt,
        mode: args?.mode || 'solo',
        options
      });
      const label = RUNNER_META[res.runner]?.label || res.runner;
      return {
        content: [{
          type: 'text',
          text: `已派发给 ${label}（${action === 'new' ? '新任务' : action === 'queue' ? '排队下一轮' : '续轮'}）\n会话 ID：${res.runner}:${res.id}\n工作目录：${args?.cwd || defaultCwd}\n可用 get_agent_task 查询进度或在「代理任务」面板查看实时日志。`
        }],
        structuredContent: res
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
        return `- [${label}] ${r.id}｜${STATUS_ZH[r.status] || r.status}｜${r.project || '-'}｜${clip(r.title, 70)}`;
      });
      return { content: [{ type: 'text', text: `最近派发任务（${rows.length} 条）：\n${lines.join('\n')}` }] };
    }
    const { runner, id } = resolveTarget(rawId, args?.runner);
    const drv = runners[runner];
    const detail = drv?.detail(id, { maxItems: 16 });
    if (!detail) {
      const row = controls?.listTaskRows(runner).find((r) => r.id === id);
      if (row) return { content: [{ type: 'text', text: describeTask({ summary: makePlaceholderSummary(row, Boolean(drv?.isActive?.(id))), items: [], files: [] }) }] };
      return { isError: true, content: [{ type: 'text', text: `未找到会话：${runner}:${id}` }] };
    }
    const { merged, panel } = mergedDispatches();
    detail.summary.panelTask = panel[runner].has(id);
    if (merged[runner].get(id)) detail.summary.title = merged[runner].get(id);
    return { content: [{ type: 'text', text: describeTask(detail) }] };
  }

  if (name === 'app_list_sessions') {
    const settings = store.loadSettings();
    const days = Number(args?.days) || settings.days;
    const runnerFilter = args?.runner || 'all';
    const sessions = listAll({ days, runnerFilter, query: args?.query || '' });
    return {
      content: [{ type: 'text', text: `${sessions.length} 个会话` }],
      structuredContent: {
        sessions,
        days,
        runner: runnerFilter,
        runners: detectRunners(env),
        defaultCwd,
        generatedAtMs: Date.now()
      }
    };
  }

  if (name === 'app_get_session') {
    const { runner, id } = resolveTarget(args?.id, args?.runner);
    const drv = runners[runner];
    const { merged, panel } = mergedDispatches();
    const beforeSeq = Number.isSafeInteger(args?.beforeSeq) ? args.beforeSeq : 0;
    const sinceSeq = Number.isSafeInteger(args?.sinceSeq) ? args.sinceSeq : 0;
    let detail = (drv && merged[runner].has(id)) ? drv.detail(id, { sinceSeq, beforeSeq, includeWorkspaceFiles: !beforeSeq }) : null;
    if (!detail) {
      const row = controls?.listTaskRows(runner).find((r) => r.id === id);
      if (row) {
        detail = { summary: makePlaceholderSummary(row, Boolean(drv?.isActive?.(id))), turns: [], files: [], items: [], promptSeq: 0, omittedBefore: 0, lastSeq: 0 };
      }
    }
    if (!detail) return { isError: true, content: [{ type: 'text', text: `未找到会话：${runner}:${id}` }] };
    detail.summary.runner = runner;
    detail.summary.panelTask = panel[runner].has(id);
    if (merged[runner].get(id)) detail.summary.title = merged[runner].get(id);
    return {
      content: [{ type: 'text', text: `${detail.items.length} 条` }],
      structuredContent: { ...detail, control: controls?.state(runner, id, detail), generatedAtMs: Date.now() }
    };
  }

  if (name === 'app_get_item') {
    const { runner, id } = resolveTarget(args?.id, args?.runner);
    const { merged } = mergedDispatches();
    const item = merged[runner]?.has(id) ? runners[runner]?.item(id, Number(args?.seq)) : null;
    if (!item) return { isError: true, content: [{ type: 'text', text: '条目不存在' }] };
    return { content: [{ type: 'text', text: 'ok' }], structuredContent: { item } };
  }

  if (name === 'app_preview_file') {
    const { runner, id } = resolveTarget(args?.id, args?.runner);
    const { merged } = mergedDispatches();
    const file = merged[runner]?.has(id) ? runners[runner]?.previewFile(id, args?.path, { replyLink: Boolean(args?.replyLink) }) : null;
    if (!file) return { isError: true, content: [{ type: 'text', text: '无法读取该文件' }] };
    return { content: [{ type: 'text', text: file.path }], structuredContent: { file } };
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
    const data = controls.stop(runner, id);
    return { content: [{ type: 'text', text: data.stopped ? '已发送中止信号' : '任务未在运行' }], structuredContent: data };
  }

  if (name === 'app_get_state') {
    const settings = store.loadSettings();
    const globalProgressSync = (typeof ctx.getGlobalProgressSync === 'function'
      ? ctx.getGlobalProgressSync()
      : ctx.globalProgressSync) || null;
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        settings,
        runners: detectRunners(env),
        defaultCwd,
        dataDir: store.dataDir,
        progressMcpPath: PROGRESS_MCP_PATH,
        globalProgressSync,
        generatedAtMs: Date.now()
      }
    };
  }

  if (name === 'app_list_models') {
    const runner = isValidRunner(args?.runner) ? args.runner : 'codex';
    const data = await listRunnerModels(runner, env);
    return { content: [{ type: 'text', text: `${data.models.length} 个模型` }], structuredContent: data };
  }

  if (name === 'app_save_settings') {
    const settings = store.saveSettings(args?.settings || {});
    const syncFn = typeof ctx.syncProgressFn === 'function'
      ? ctx.syncProgressFn
      : typeof ctx.syncGlobalProgressFn === 'function'
        ? ctx.syncGlobalProgressFn
        : typeof ctx.syncGlobalProgress === 'function'
          ? ctx.syncGlobalProgress
          : defaultSyncGlobalProgress;
    let globalProgressSync;
    try {
      globalProgressSync = syncFn({ enabled: settings.syncGlobalProgress, env });
    } catch (err) {
      globalProgressSync = {
        enabled: Boolean(settings.syncGlobalProgress),
        updatedAt: new Date().toISOString(),
        targets: {},
        error: String(err?.message || err)
      };
    }
    if (typeof ctx.setGlobalProgressSync === 'function') ctx.setGlobalProgressSync(globalProgressSync);
    return {
      content: [{ type: 'text', text: '设置已保存' }],
      structuredContent: { settings, globalProgressSync, generatedAtMs: Date.now() }
    };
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
  const { dataDir } = parseCliArgs(process.argv.slice(2));
  const ctx = createRuntime({ dataDir });
  let lastLang = resolveLang(ctx.store.loadSettings().language);

  const send = (obj) => { process.stdout.write(`${JSON.stringify(obj)}\n`); };

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (msg.id == null) return;
    const { id, method, params = {} } = msg;
    try {
      if (method === 'initialize') {
        send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion || '2024-11-05', capabilities: getServerCapabilities(), serverInfo: SERVER_INFO } });
      } else if (method === 'ping') {
        send({ jsonrpc: '2.0', id, result: {} });
      } else if (method === 'tools/list') {
        lastLang = resolveLang(ctx.store.loadSettings().language);
        send({ jsonrpc: '2.0', id, result: { tools: getToolsList(lastLang) } });
      } else if (method === 'resources/list') {
        send({ jsonrpc: '2.0', id, result: { resources: getResourcesList() } });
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

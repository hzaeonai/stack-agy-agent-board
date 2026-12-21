// Codex 会话记录（~/.codex/sessions/**/rollout-*.jsonl）只读解析。
// 纯逻辑 + 增量读取：同一文件只解析新增字节，适合轮询正在运行的会话。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { previewSessionFile, previewWorkspaceFile } from './file-preview.mjs';
import { scanWorkspaceFiles } from './workspace-files.mjs';
import { calcChecklistProgress, cleanIntentSnippet, computeTokenMetrics, deriveExecutionPhase, extractTextProgress, summarizeChecklist } from './progress.mjs';
import { redactText } from './redact.mjs';

export const PREVIEW_CHARS = 600;
export const FULL_CHARS = 200_000;
export const STALE_MS = 15 * 60 * 1000;
const ROLLOUT_RE = /^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-([0-9a-f-]{36})\.jsonl(\.zst)?$/i;

export function resolveCodexHome(env = process.env) {
  const raw = String(env.CODEX_HOME || '').trim();
  return raw || path.join(os.homedir(), '.codex');
}

export function parseRolloutName(name) {
  const m = ROLLOUT_RE.exec(name);
  if (!m) return null;
  const [d, t] = m[1].split('T');
  return { id: m[2].toLowerCase(), startedLocal: `${d}T${t.replace(/-/g, ':')}`, compressed: Boolean(m[3]) };
}

function pad(n) { return String(n).padStart(2, '0'); }

/** 列出最近 days 天（含今天）的 rollout 文件，新的在前。 */
export function listRolloutFiles(sessionsDir, { days = 3, now = Date.now() } = {}) {
  const out = [];
  const span = Math.max(1, Math.min(90, Number(days) || 3));
  for (let i = 0; i < span; i += 1) {
    const d = new Date(now - i * 86400000);
    const dir = path.join(sessionsDir, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const info = parseRolloutName(name);
      if (!info) continue;
      const file = path.join(dir, name);
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      out.push({ ...info, file, size: st.size, mtimeMs: st.mtimeMs });
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

/** 在最近 days 天中按会话 id 查找文件。 */
export function findRolloutFile(sessionsDir, id, { days = 30, now = Date.now() } = {}) {
  const key = String(id || '').toLowerCase();
  if (!key) return null;
  return listRolloutFiles(sessionsDir, { days, now }).find((f) => f.id === key) || null;
}

// ---------- 文本工具 ----------
export function clip(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

// 统一复用 redact.mjs 脱敏模块（FIX-06）。
function displayText(value) {
  return redactText(value);
}

function textOf(content) {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : '';
  return content.map((c) => (typeof c === 'string' ? c : c?.text || '')).filter(Boolean).join('\n');
}

function durationMs(d) {
  if (!d || typeof d !== 'object') return null;
  return Math.round((Number(d.secs) || 0) * 1000 + (Number(d.nanos) || 0) / 1e6);
}

export function commandText(cmd) {
  if (typeof cmd === 'string') return cmd;
  if (!Array.isArray(cmd)) return '';
  const i = cmd.findIndex((x) => x === '-lc' || x === '-c');
  if (i >= 0 && cmd[i + 1]) return cmd[i + 1];
  return cmd.join(' ');
}

export function classifySource(meta) {
  const src = meta?.source;
  if (src && typeof src === 'object' && src.subagent) return 'subagent';
  if (src === 'exec' || meta?.originator === 'codex_exec') return 'exec';
  return 'interactive';
}

// ---------- 条目归一化 ----------
function isNamedTool(tool, name) {
  const s = String(tool || '').toLowerCase();
  return s === name || s.endsWith(name) || s.endsWith(`__${name}`) || s.endsWith(`/${name}`) || s.endsWith(`.${name}`);
}

function planItemsOf(value) {
  if (!value || typeof value !== 'object') return null;
  for (const key of ['plan', 'todos', 'items']) {
    if (Array.isArray(value[key])) return value[key];
  }
  return null;
}

/** 把一条 item_completed 的 item 转成看板时间线条目；full 为详情全文。 */
export function normalizeItem(item) {
  const t = item?.type;
  const toolName = String(item?.tool || item?.name || '');
  const failed = item?.status === 'failed' || Boolean(item?.result?.isError) || Boolean(item?.error);
  if (t !== 'McpToolCall' && (isNamedTool(toolName, 'update_plan') || isNamedTool(toolName, 'todowrite'))) {
    const percent = failed ? null : calcChecklistProgress(planItemsOf(item?.arguments ?? item?.input ?? item));
    if (percent !== null) return { kind: 'progress', percent, title: `${percent}%`, full: '' };
  }
  switch (t) {
    case 'UserMessage': {
      const text = textOf(item.content);
      return { kind: 'user', title: clip(text.replace(/\s+/g, ' ').trim(), 120), full: text };
    }
    case 'AgentMessage': {
      if (item.phase && !['commentary', 'final_answer'].includes(item.phase)) return null;
      const text = textOf(item.content);
      return { kind: 'agent', phase: item.phase || '', title: clip(text.replace(/\s+/g, ' ').trim(), 160), full: text };
    }
    case 'CommandExecution': {
      const cmd = commandText(item.command);
      const output = String(item.aggregated_output ?? '');
      const exitCode = typeof item.exit_code === 'number' ? item.exit_code : null;
      const failed = item.status === 'failed' || (exitCode !== null && exitCode !== 0);
      return {
        kind: 'command', title: clip(cmd.replace(/\s+/g, ' ').trim(), 200), status: failed ? 'failed' : (item.status || 'completed'),
        exitCode, durationMs: durationMs(item.duration), cwd: String(item.cwd || '').replace(/^file:\/\//, ''),
        full: `$ ${cmd}\n\n${output}`.trimEnd()
      };
    }
    case 'McpToolCall': {
      if (!failed && (isNamedTool(toolName, 'report_progress') || isNamedTool(toolName, 'reportprogress'))) {
        const rawPercent = item.arguments?.percent;
        const percent = Number(rawPercent);
        if (rawPercent !== '' && rawPercent != null && Number.isFinite(percent) && percent >= 0 && percent <= 100) {
          const rounded = Math.round(percent);
          const stage = typeof item.arguments?.stage === 'string' ? item.arguments.stage.trim() : '';
          return { kind: 'progress', percent: rounded, title: stage ? `${rounded}% · ${stage}` : `${rounded}%`, full: '' };
        }
      }
      if (!failed && (isNamedTool(toolName, 'update_plan') || isNamedTool(toolName, 'todowrite'))) {
        const percent = calcChecklistProgress(planItemsOf(item.arguments));
        if (percent !== null) return { kind: 'progress', percent, title: `${percent}%`, full: '' };
      }
      const res = item.result || {};
      const isError = Boolean(res.isError) || item.status === 'failed';
      const resText = textOf(res.content) || (item.error ? String(item.error?.message || item.error) : '');
      return {
        kind: 'mcp', title: `${item.server || '?'} · ${item.tool || '?'}`, status: isError ? 'failed' : (item.status || 'completed'),
        durationMs: durationMs(item.duration),
        full: `参数 / arguments:\n${JSON.stringify(item.arguments ?? {}, null, 2)}\n\n结果 / result:\n${resText}`
      };
    }
    case 'FileChange': {
      const changes = item.changes && typeof item.changes === 'object' ? item.changes : {};
      const files = Object.entries(changes).map(([p, c]) => ({ path: p, type: c?.type || 'update' }));
      const full = Object.entries(changes).map(([p, c]) => {
        const body = c?.unified_diff || c?.diff || c?.content || '';
        return `### ${c?.type || 'update'} ${p}\n${body}`;
      }).join('\n\n');
      const title = files.length === 1 ? files[0].path : `${files.length} files`;
      return { kind: 'file', title, files, status: item.status || 'completed', full };
    }
    case 'WebSearch':
      return { kind: 'web', title: clip(item.query || item.action?.query || '', 200), full: JSON.stringify(item.action ?? {}, null, 2) };
    case 'ImageView':
      return { kind: 'image', title: String(item.path || '').replace(/^file:\/\//, ''), full: '' };
    case 'SubAgentActivity':
      return {
        kind: 'subagent', title: `${item.kind || ''} ${item.agent_path || ''}`.trim(), agentThreadId: item.agent_thread_id || '',
        full: JSON.stringify(item, null, 2)
      };
    case 'ContextCompaction':
      return { kind: 'compaction', title: '', full: '' };
    case 'PlanUpdate':
    case 'plan_update':
    case 'TodoList': {
      const percent = calcChecklistProgress(planItemsOf(item));
      if (percent !== null) return { kind: 'progress', percent, title: `${percent}%`, full: '' };
      return null;
    }
    default:
      return null;
  }
}

// ---------- 会话状态（增量） ----------
const STEP_KINDS = new Set(['command', 'file', 'mcp', 'web', 'image', 'subagent']);

export function createSessionState(file, { keepItems = false } = {}) {
  return {
    file, keepItems, decoder: new TextDecoder(), offset: 0, rest: '', mtimeMs: 0, seq: 0,
    meta: null, model: '', effort: '', sandbox: '', approval: '',
    startedAt: '', lastEventAt: '', firstPrompt: '', finalMessage: '', lastAgentMessage: '', lastActivity: '', lastActivitySeq: 0,
    turns: [], turnsById: new Map(), openTurn: null,
    progress: null, checklist: null, lastReasoning: '', promptSeq: 0, tokens: null, windowLimit: null, context: null,
    steps: 0, compactions: 0, lastCompaction: null, compactionIds: new Set(),
    counts: { commands: 0, failedCommands: 0, fileChanges: 0, mcp: 0, web: 0, messages: 0, subagents: 0 },
    files: new Map(), receipts: new Map(), agentEvents: new Map(),
    phaseItems: [],
    items: []
  };
}

function pushItem(state, ts, turnId, norm, turn = turnId ? state.turnsById.get(turnId) : state.openTurn) {
  const step = STEP_KINDS.has(norm.kind);
  if (step) state.steps += 1;
  if (norm.kind === 'file' || norm.kind === 'command') {
    state.phaseItems.push({ kind: norm.kind, title: norm.title || '', status: norm.status || '', exitCode: norm.exitCode ?? null });
    if (state.phaseItems.length > 400) state.phaseItems.shift();
  }
  state.seq += 1;
  if (!state.keepItems) return;
  const full = String(norm.full ?? '');
  const { full: _drop, ...rest } = norm;
  state.items.push({
    seq: state.seq, ts, turnId: turnId || turn?.id || '', turnNumber: turn?.number ?? null, ...rest, ...(step && { step }),
    preview: clip(full, PREVIEW_CHARS), truncated: full.length > PREVIEW_CHARS, size: full.length, full: full.length > FULL_CHARS ? `${full.slice(0, FULL_CHARS)}\n…(truncated)` : full
  });
}

function recordCompaction(state, ts, turnId, source, itemId) {
  if (itemId && state.compactionIds.has(itemId)) return;
  if (itemId) state.compactionIds.add(itemId);
  const turn = turnId ? state.turnsById.get(turnId) : state.openTurn;
  const key = turn?.number ?? (turnId || null);
  const previous = state.lastCompaction;
  // One operation can persist several record types with no timeline event between them.
  // Keep the first marker and its sequence stable while later records arrive via polling.
  if (previous && previous.seq === state.seq && previous.key === key &&
      !previous.sources.has(source) && Math.abs(Date.parse(ts) - Date.parse(previous.ts)) <= 2000) {
    previous.sources.add(source);
    return;
  }
  pushItem(state, ts, turnId, { kind: 'compaction', title: '', full: '' }, turn);
  state.lastCompaction = { seq: state.seq, ts, key, sources: new Set([source]) };
  state.compactions += 1;
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function usageTotal(usage) {
  const input = tokenCount(usage?.input_tokens);
  const output = tokenCount(usage?.output_tokens);
  return tokenCount(usage?.total_tokens) ?? (input !== null && output !== null ? tokenCount(input + output) : null);
}

// 完成回执可能迟到。有明确轮次 ID 时，不能把其他轮次标成结束。
function finishTurn(state, p, ts, status) {
  const turn = p.turn_id && state.openTurn?.id !== ''
    ? state.turnsById.get(p.turn_id) : state.openTurn;
  if (!turn || turn.status !== 'running') return null;
  turn.endedAt = ts;
  turn.status = status;
  if (status === 'aborted') turn.reason = String(p.reason || '');
  if (state.openTurn === turn) state.openTurn = null;
  return turn;
}

function turnTime(turn, end) {
  const start = Date.parse(turn.startedAt);
  const finish = turn.endedAt ? Date.parse(turn.endedAt) : end;
  return Number.isFinite(finish - start) ? Math.max(0, finish - start) : 0;
}

export function applyRecord(state, rec) {
  if (!rec || typeof rec !== 'object') return;
  const ts = typeof rec.timestamp === 'string' ? rec.timestamp : '';
  if (ts && (!state.lastEventAt || Date.parse(ts) >= Date.parse(state.lastEventAt))) state.lastEventAt = ts;
  const p = rec.payload && typeof rec.payload === 'object' ? rec.payload : {};
  if (rec.type === 'session_meta') {
    if (!state.meta) {
      state.meta = {
        id: p.id || p.session_id || '', cwd: p.cwd || '', originator: p.originator || '', cliVersion: p.cli_version || '',
        source: classifySource(p), modelProvider: p.model_provider || '',
        parentThreadId: p.source?.subagent?.thread_spawn?.parent_thread_id || '',
        agentNickname: p.source?.subagent?.thread_spawn?.agent_nickname || '',
        agentPath: p.source?.subagent?.thread_spawn?.agent_path || ''
      };
      state.startedAt = p.timestamp || ts;
    }
    return;
  }
  if (rec.type === 'turn_context') {
    state.model = p.model || state.model;
    state.effort = p.effort || state.effort;
    state.sandbox = p.sandbox_policy?.type || state.sandbox;
    state.approval = p.approval_policy || state.approval;
    return;
  }
  if (rec.type === 'compacted') {
    recordCompaction(state, ts, p.turn_id, 'rollout');
    return;
  }
  if (rec.type === 'plan_update' || rec.type === 'PlanUpdate') {
    const percent = calcChecklistProgress(planItemsOf(p));
    if (percent !== null) state.progress = percent;
    return;
  }
  if (rec.type !== 'event_msg') return;
  switch (p.type) {
    case 'task_started': {
      if (p.turn_id && state.turnsById.has(p.turn_id)) return;
      const turn = { id: p.turn_id || '', number: state.turns.length + 1, startedAt: ts, endedAt: '', status: 'running', reason: '' };
      state.progress = null;
      state.finalMessage = '';
      state.lastAgentMessage = '';
      state.lastActivity = '';
      state.lastActivitySeq = 0;
      state.turns.push(turn);
      if (turn.id) state.turnsById.set(turn.id, turn);
      state.openTurn = turn;
      state.windowLimit = tokenCount(p.model_context_window) || null;
      pushItem(state, ts, turn.id, { kind: 'turn_start', title: '', full: '' });
      return;
    }
    case 'task_complete':
    case 'turn_aborted': {
      const aborted = p.type === 'turn_aborted';
      const turn = finishTurn(state, p, ts, aborted ? 'aborted' : 'completed');
      const fallbackAnswer = !aborted && !turn?.answer ? displayText(p.last_agent_message) : '';
      if (turn && turn === state.turns.at(-1)) {
        state.finalMessage = aborted ? '' : displayText(p.last_agent_message || turn.answer);
      }
      if (turn) delete turn.answer;
      pushItem(state, ts, p.turn_id, {
        kind: aborted ? 'turn_abort' : 'turn_end', title: aborted ? String(p.reason || '') : '',
        durationMs: turn ? turnTime(turn, Date.parse(ts)) : p.duration_ms ?? null, full: fallbackAnswer
      }, turn ?? undefined);
      return;
    }
    case 'token_count': {
      const info = p.info || {};
      const total = usageTotal(info.total_token_usage);
      if (total !== null) state.tokens = { ...info.total_token_usage, total_tokens: total };
      state.windowLimit = tokenCount(info.model_context_window) || state.windowLimit;
      const used = usageTotal(info.last_token_usage);
      if (used !== null) state.context = { used, window: state.windowLimit, sampledAt: ts };
      return;
    }
    case 'context_compacted': {
      recordCompaction(state, ts, p.turn_id, 'event');
      return;
    }
    case 'plan_update': {
      const percent = calcChecklistProgress(planItemsOf(p));
      if (percent !== null) {
        const current = !p.turn_id || !state.turns.length || p.turn_id === state.turns.at(-1).id;
        if (current) state.progress = percent;
        pushItem(state, ts, p.turn_id, { kind: 'progress', percent, title: `${percent}%`, full: '' });
      }
      return;
    }
    case 'error': {
      pushItem(state, ts, p.turn_id, { kind: 'error', title: clip(displayText(p.message || 'error'), 200), status: 'failed', full: displayText(p.message) });
      return;
    }
    case 'turn_failed': {
      const turn = finishTurn(state, p, ts, 'failed');
      if (turn) delete turn.answer;
      if (turn && turn === state.turns.at(-1)) state.finalMessage = '';
      const message = displayText(p.message || p.error?.message || 'error');
      pushItem(state, ts, p.turn_id, { kind: 'error', title: clip(message, 200), status: 'failed', full: message }, turn ?? undefined);
      return;
    }
    case 'item_completed': {
      const item = p.item || {};
      if (item.type === 'ContextCompaction') {
        recordCompaction(state, ts, p.turn_id, 'item', item.id);
        return;
      }
      if (item.type === 'UserMessage' && item.client_id) state.receipts.set(item.client_id,p.turn_id);
      if (item.type === 'SubAgentActivity' && item.agent_thread_id) {
        const child=item.agent_thread_id;
        state.agentEvents.set(child,{child,title:item.agent_path || '',state:item.kind || '',note:''});
      }
      if (item.type === 'AgentMessage') {
        const hit = extractTextProgress(textOf(item.content));
        const current = !p.turn_id || !state.turns.length || p.turn_id === state.turns.at(-1).id;
        if (hit && current) state.progress = hit.percent;
      }
      if (item.type === 'CollabAgentToolCall' && item.status === 'completed') {
        for (const child of item.receiver_thread_ids || []) {
          const prior=state.agentEvents.get(child);
          if (!prior && !['spawn_agent','spawnAgent'].includes(item.tool)) continue;
          const data=item.agents_states?.[child] || {};
          state.agentEvents.set(child,{child,title:prior?.title || item.prompt || '',state:data.status || prior?.state || '',note:data.message || prior?.note || ''});
        }
      }
      const norm = normalizeItem(item);
      if (!norm) return;
      norm.title = displayText(norm.title);
      norm.full = displayText(norm.full);
      const current = !p.turn_id || !state.turns.length || p.turn_id === state.turns.at(-1).id;
      const c = state.counts;
      if (norm.kind === 'command') { c.commands += 1; if (norm.status === 'failed') c.failedCommands += 1; }
      else if (norm.kind === 'file' && ['completed','success','succeeded'].includes(norm.status)) {
        c.fileChanges += 1;
        for (const f of norm.files) state.files.set(f.path, { type: f.type, ts });
      }
      else if (norm.kind === 'mcp') c.mcp += 1;
      else if (norm.kind === 'web') c.web += 1;
      else if (norm.kind === 'progress') { if (current) state.progress = norm.percent; c.mcp += 1; }
      else if (norm.kind === 'subagent') c.subagents += 1;
      else if (norm.kind === 'agent') {
        c.messages += 1;
        if (current && norm.full.trim()) {
          state.lastAgentMessage = norm.full;
          if (norm.phase === 'final_answer' && state.openTurn) state.openTurn.answer = norm.full;
        }
      }
      else if (norm.kind === 'user' && !state.firstPrompt) { state.firstPrompt = norm.full || ''; state.promptSeq = state.seq + 1; }
      if (current && norm.kind !== 'user') {
        state.lastActivity = `${norm.kind}:${norm.title}`;
        state.lastActivitySeq = state.seq + 1;
      }
      pushItem(state, ts, p.turn_id, norm);
      return;
    }
    default:
  }
}

export function applyText(state, text) {
  const data = state.rest + text;
  const lines = data.split('\n');
  state.rest = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    applyRecord(state, rec);
  }
}

/** 读取文件新增部分并更新状态。.zst 文件整体解压（已归档会话，不再增长）。 */
export function refreshState(state, { readChunk = 4 * 1024 * 1024 } = {}) {
  let st;
  try { st = fs.statSync(state.file); } catch { return state; }
  if (state.file.endsWith('.zst')) {
    if (state.mtimeMs === st.mtimeMs && state.offset > 0) return state;
    if (typeof zlib.zstdDecompressSync !== 'function') { state.unsupported = true; return state; }
    const fresh = createSessionState(state.file, { keepItems: state.keepItems });
    Object.assign(state, fresh);
    applyText(state, `${zlib.zstdDecompressSync(fs.readFileSync(state.file)).toString('utf8')}\n`);
    state.offset = st.size;
    state.mtimeMs = st.mtimeMs;
    return state;
  }
  if (st.size < state.offset) Object.assign(state, createSessionState(state.file, { keepItems: state.keepItems }));
  if (st.size === state.offset) { state.mtimeMs = st.mtimeMs; return state; }
  const fd = fs.openSync(state.file, 'r');
  try {
    const buf = Buffer.allocUnsafe(readChunk);
    let pos = state.offset;
    while (pos < st.size) {
      const n = fs.readSync(fd, buf, 0, Math.min(readChunk, st.size - pos), pos);
      if (n <= 0) break;
      pos += n;
      applyText(state, state.decoder.decode(buf.subarray(0, n), { stream: true }));
    }
    state.offset = pos;
  } finally {
    fs.closeSync(fd);
  }
  state.mtimeMs = st.mtimeMs;
  return state;
}

// ---------- 摘要 ----------
export function sessionStatus(state, now = Date.now()) {
  const last = state.turns[state.turns.length - 1];
  if (!last) return 'idle';
  if (last.status === 'running') {
    const lastMs = Date.parse(state.lastEventAt) || state.mtimeMs || 0;
    return now - Math.max(lastMs, state.mtimeMs || 0) > STALE_MS ? 'stale' : 'running';
  }
  return last.status;
}

// Keep the original prompt in the log. Prefer an explicit task label or the
// first instruction after a role preamble for the navigation label.
export function taskTitle(prompt) {
  const text = String(prompt || '').trim();
  if (!text) return '(无提示词)';
  const request = text.split(/^#{1,3}\s+(?:My request(?: for Codex)?|我的请求)[：:]?\s*$/im).at(-1).trim();
  const lines = request.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const explicit = lines.slice(0, 8).map(line => line.match(/^(?:#{1,3}\s+)?(?:任务名称|任务标题|任务|Task title|Task)\s*[：:]\s*(.+)$/i)).find(Boolean);
  const first = explicit?.[1] || lines[0] || text;
  const clauses = first.split(/(?:[。！？]|(?<=[.!?])\s+)/).filter(Boolean);
  const role = /^(?:你是|你是一名|You are |Act as )/i.test(first);
  const instruction = role ? (clauses[1] || lines[1] || first) : first;
  const emphasized = instruction.match(/(?:执行|实现|完成|交付|implement|deliver)\s*\*\*([^*]+)\*\*/i);
  let title = (emphasized?.[1] || instruction).replace(/^#{1,6}\s+/, '').replace(/\*\*|__/g, '').replace(/\x60([^\x60]+)\x60/g, '$1').trim();
  // A long parenthetical specification belongs in the original request.
  title = title.replace(/\s*[（(][^（）()]{32,}[）)]$/, '').trim();
  return clip(title || first, 64);
}

export function summarize(state, now = Date.now()) {
  const meta = state.meta || {};
  const name = path.basename(state.file);
  const info = parseRolloutName(name) || {};
  const status = sessionStatus(state, now);
  const lastMs = Date.parse(state.lastEventAt) || state.mtimeMs || 0;
  // 按每轮开始和结束的墙钟时间统计。不同回执中的 duration_ms 可能只覆盖部分阶段。
  const elapsedMs = state.turns.reduce((sum, turn, index) => {
    const end = Date.parse(state.turns[index + 1]?.startedAt) || (status === 'running' ? now : lastMs);
    return sum + turnTime(turn, end);
  }, 0);
  const tokens = state.tokens || {};
  const tokenInput = Number(tokens.input_tokens) || 0;
  const tokenCached = Number(tokens.cached_input_tokens) || 0;
  const tokenOutput = Number(tokens.output_tokens) || 0;
  const tokenReasoning = Number(tokens.reasoning_output_tokens) || 0;
  const tokenTotal = Number(tokens.total_tokens) || (tokenInput + tokenOutput);
  const tokenMetrics = computeTokenMetrics({
    input: tokenInput,
    cached: tokenCached,
    output: tokenOutput,
    reasoning: tokenReasoning,
    total: tokenTotal,
    genTokens: tokenOutput,
    durationMs: elapsedMs,
    reported: state.tokens !== null
  });
  return {
    id: meta.id || info.id || '',
    file: state.file,
    cwd: meta.cwd || '',
    project: meta.cwd ? path.basename(meta.cwd) : '',
    source: meta.source || 'interactive',
    originator: meta.originator || '',
    cliVersion: meta.cliVersion || '',
    parentThreadId: meta.parentThreadId || '',
    agentNickname: meta.agentNickname || '',
    agentPath: meta.agentPath || '',
    model: state.model, effort: state.effort, sandbox: state.sandbox, approval: state.approval,
    title: taskTitle(state.firstPrompt),
    status, progress: state.progress,
    phaseState: deriveExecutionPhase(state.phaseItems, {
      status,
      filesTouched: state.files.size,
      currentIntent: state.lastReasoning || '',
      checklist: state.checklist
    }),
    startedAt: state.startedAt, lastEventAt: state.lastEventAt,
    elapsedMs,
    turns: state.turns.length,
    currentTurnStartedAt: status === 'running' ? state.turns[state.turns.length - 1].startedAt : '',
    counts: { ...state.counts, filesTouched: state.files.size },
    tokens: tokenMetrics,
    context: state.context,
    compactions: state.compactions,
    steps: state.steps,
    lastActivity: clip(state.lastActivity, 160),
    lastActivitySeq: state.lastActivitySeq,
    finalMessage: status === 'completed' ? clip(state.finalMessage, 2000) : '',
    lastAgentMessage: clip(state.lastAgentMessage, 600),
    unsupported: Boolean(state.unsupported),
    sizeBytes: state.offset
  };
}

export function filesTouched(state) {
  return [...state.files.entries()].map(([p, change]) => ({ path: p, type: change.type }));
}

function workspaceIntervals(state, time) {
  if (!state.counts.commands) return [];
  const active = sessionStatus(state, time) === 'running';
  return state.turns.map((turn, index) => {
    const end = turn.endedAt || state.turns[index + 1]?.startedAt;
    return [Date.parse(turn.startedAt), end ? Date.parse(end) : active ? time : Date.parse(state.lastEventAt)];
  }).filter(([start, end]) => Number.isFinite(start) && end >= start);
}

// ---------- 缓存仓库 ----------
/** 汇总缓存（全部文件，不保留条目）+ 详情缓存（LRU，保留条目）。 */
export function createSessionRepo({ codexHome = resolveCodexHome(), detailCacheSize = 6, now = () => Date.now() } = {}) {
  const sessionsDir = path.join(codexHome, 'sessions');
  const summaries = new Map();
  const details = new Map();
  const workspaceCache = new WeakMap();

  function summaryState(file) {
    let s = summaries.get(file);
    if (!s) { s = createSessionState(file); summaries.set(file, s); }
    return refreshState(s);
  }

  function detailState(file) {
    let s = details.get(file);
    if (s) details.delete(file);
    else s = createSessionState(file, { keepItems: true });
    details.set(file, s);
    while (details.size > detailCacheSize) details.delete(details.keys().next().value);
    return refreshState(s);
  }

  function childStates(parent) {
    if (!parent.agentEvents.size || !parent.meta?.id) return [];
    const rollouts = new Map(listRolloutFiles(sessionsDir, { days: 30, now: now() }).map(file => [file.id, file.file]));
    const children = [];
    const visited = new Set([parent.meta.id.toLowerCase()]);
    const queue = [parent];
    for (const state of queue) {
      for (const id of state.agentEvents.keys()) {
        if (visited.has(id) || !rollouts.has(id)) continue;
        const child = summaryState(rollouts.get(id));
        if (child.meta?.parentThreadId !== state.meta.id) continue;
        visited.add(id);
        children.push(child);
        queue.push(child);
      }
    }
    return children;
  }

  function workspaceChanges(owners, time) {
    const state = owners[0];
    let workspace = workspaceCache.get(state);
    const active = owners.some(owner => sessionStatus(owner, time) === 'running');
    const stamp = owners.map(owner => owner.meta?.id + ':' + owner.offset).join();
    if (!workspace || (!active && workspace.stamp !== stamp) || time - workspace.checkedAt >= (active ? 5000 : 60_000)) {
      workspace = {
        ...scanWorkspaceFiles(owners.map(owner => ({ cwd: owner.meta?.cwd, intervals: workspaceIntervals(owner, time) }))),
        stamp, checkedAt: time
      };
      workspaceCache.set(state, workspace);
    }
    return workspace;
  }

  function combinedFiles(state, time) {
    const owners = [state, ...childStates(state)];
    const changes = new Map();
    for (const owner of owners) {
      const cwd = owner.meta?.cwd;
      for (const [name, { type, ts }] of owner.files) {
        const key = path.isAbsolute(cwd || '') ? path.resolve(cwd, name) : name;
        const previous = changes.get(key);
        if (previous && previous.ts >= ts) continue;
        const file = owner === state ? { path: name, type } : { path: key, type, source: 'subagent' };
        changes.set(key, { file, ts });
      }
    }
    const workspace = workspaceChanges(owners, time);
    for (const { path: name } of workspace.files.toSorted((a, b) => a.path.localeCompare(b.path))) {
      if (!changes.has(name)) changes.set(name, { file: { path: name, type: 'update', source: 'workspace' } });
    }
    return { files: [...changes.values()].map(({ file }) => file), workspaceScanLimited: workspace.limited };
  }

  return {
    sessionsDir,
    exists() { try { return fs.statSync(sessionsDir).isDirectory(); } catch { return false; } },
    list({ days = 3, source = 'all', query = '', limit = 200, dispatches, onlyDispatched = false } = {}) {
      const t = now();
      const files = listRolloutFiles(sessionsDir, { days, now: t });
      const q = String(query || '').trim().toLowerCase();
      const rows = [];
      for (const f of files) {
        const isDispatched = Boolean(dispatches?.has(f.id));
        if (dispatches && onlyDispatched && !isDispatched) continue;
        const s = f.id && details.has(f.file) ? refreshState(details.get(f.file)) : summaryState(f.file);
        const row = summarize(s, t);
        row.dispatchedBy = isDispatched ? 'antigravity' : 'local';
        if (dispatches?.get(f.id)) row.title = dispatches.get(f.id);
        if (isDispatched) row.source = 'exec';
        if (source !== 'all' && row.source !== source) continue;
        if (q && !`${row.title} ${s.firstPrompt} ${row.cwd} ${row.id} ${row.model}`.toLowerCase().includes(q)) continue;
        // 列表不携带长回复；详情读取时再返回。
        const { finalMessage, lastAgentMessage, ...summary } = row;
        rows.push(summary);
        if (rows.length >= limit) break;
      }
      return rows;
    },
    find(id, days = 30) { return findRolloutFile(sessionsDir, id, { days, now: now() }); },
    detail(id, { sinceSeq = 0, beforeSeq = 0, maxItems = 500, includeWorkspaceFiles = false } = {}) {
      const f = this.find(id);
      if (!f) return null;
      const s = detailState(f.file);
      const all = s.items;
      const end = beforeSeq > 0 ? Math.min(all.length, beforeSeq - 1) : all.length;
      const start = sinceSeq > all.length ? 0 : Math.max(0, sinceSeq);
      const freshCount = Math.max(0, end - start);
      const items = [];
      let bytes = 0;
      for (let i = end - 1; i >= start && items.length < maxItems; i--) {
        const { full, ...item } = all[i];
        bytes += Buffer.byteLength(JSON.stringify(item));
        if (bytes > 512 * 1024) {
          if (!items.length) items.push({ ...item, files: undefined, preview: clip(item.preview, 128), truncated: true, title: clip(item.title, 200) });
          break;
        }
        items.push(item);
      }
      items.reverse();
      const time = now();
      const fileEvidence = includeWorkspaceFiles ? combinedFiles(s, time) : { files: filesTouched(s) };
      const summary = summarize(s, time);
      summary.counts.filesTouched = fileEvidence.files.length;
      return {
        summary: { ...summary,
          finalMessage: s.turns.at(-1)?.status === 'completed' ? clip(s.finalMessage, FULL_CHARS) : '',
          finalTruncated: s.finalMessage.length > FULL_CHARS
        },
        promptSeq: s.promptSeq,
        turns: s.turns.map(({ answer, ...turn }) => turn),
        ...fileEvidence,
        items,
        omittedBefore: freshCount - items.length,
        lastSeq: s.seq
      };
    },
    deliveryEvidence(id) {
      const file=this.find(id);
      if (!file) return null;
      const s=detailState(file.file);
      return {receipts:s.receipts,agents:[...s.agentEvents.values()]};
    },
    item(id, seq) {
      const f = this.find(id);
      if (!f) return null;
      const s = detailState(f.file);
      return s.items.find((it) => it.seq === Number(seq)) || null;
    },
    filePreview(id, file, replyLink = false) {
      const f = this.find(id);
      if (!f) return { error: 'unavailable' };
      const state = detailState(f.file);
      let preview = previewSessionFile(state, file, replyLink);
      if (!replyLink && preview.error === 'outside' && path.isAbsolute(file)) {
        const children = childStates(state);
        const child = children.find(owner => [...owner.files.keys()].some(name =>
          path.resolve(owner.meta?.cwd || '/', name) === file));
        if (child) preview = previewSessionFile(child, file, false);
        else {
          const candidate = workspaceChanges([state, ...children], now()).files.find(row => row.path === file);
          if (candidate) preview = previewWorkspaceFile(candidate.cwd, file);
        }
      }
      return (preview.error || typeof preview.text !== 'string') ? preview : { ...preview, text: displayText(preview.text) };
    }
  };
}

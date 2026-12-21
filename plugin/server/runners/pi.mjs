import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { clip, PREVIEW_CHARS, FULL_CHARS, STALE_MS, taskTitle } from '../codex-sessions.mjs';
import { previewSessionFile, toPreviewState } from '../file-preview.mjs';
import { scanWorkspaceFiles } from '../workspace-files.mjs';
import { calcChecklistProgress, computeTokenMetrics, deriveExecutionPhase, extractTextProgress, summarizeChecklist } from '../progress.mjs';
import { killProcessGroup } from '../security.mjs';
import { loadPiContextLimits, lookupContextWindow, RUNNER_META, redactText, resolveBinary } from './registry.mjs';

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SESSION_FILE_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d+)?Z?)_([0-9a-f-]{36})\.jsonl$/i;

export function resolvePiSessionsDir(env = process.env) {
  const override = String(env.STACK_AGY_PI_SESSIONS_DIR || env.PI_CODING_AGENT_SESSION_DIR || '').trim();
  if (override) return override;
  const agentDir = String(env.PI_CODING_AGENT_DIR || '').trim() || path.join(os.homedir(), '.pi', 'agent');
  return path.join(agentDir, 'sessions');
}

function projectBase(cwd) {
  if (!cwd) return '';
  return path.basename(cwd.replace(/\/+$/, '')) || cwd;
}

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((c) => typeof c === 'string' || c?.type === 'text')
    .map((c) => (typeof c === 'string' ? c : c.text || ''))
    .filter(Boolean)
    .join('\n');
}

export function listPiSessionFiles(sessionsDir, { days = 3, now = Date.now() } = {}) {
  const out = [];
  if (!fs.existsSync(sessionsDir)) return out;
  const cutoff = now - Math.max(1, Math.min(90, Number(days) || 3)) * 86400000;
  let dirs = [];
  try { dirs = fs.readdirSync(sessionsDir, { withFileTypes: true }); } catch { return out; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const sub = path.join(sessionsDir, d.name);
    let names = [];
    try { names = fs.readdirSync(sub); } catch { continue; }
    for (const name of names) {
      const m = SESSION_FILE_RE.exec(name);
      if (!m) continue;
      const file = path.join(sub, name);
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      if (st.mtimeMs < cutoff) continue;
      out.push({ id: m[2].toLowerCase(), file, size: st.size, mtimeMs: st.mtimeMs });
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

export function parsePiJsonl(rawText, { file = '', size = 0, mtimeMs = 0, active = false, now = Date.now(), contextLimits = null } = {}) {
  const lines = String(rawText || '').split('\n').filter((l) => l.trim());
  const items = [];
  const fullBySeq = new Map();
  const turns = [];
  const fileMap = new Map();
  const pendingTools = new Map();
  const counts = { commands: 0, failedCommands: 0, fileChanges: 0, mcp: 0, web: 0, messages: 0, subagents: 0, filesTouched: 0 };

  let id = '';
  let cwd = '';
  let startedAt = '';
  let lastEventAt = '';
  let model = '';
  let effort = '';
  let seq = 0;
  let promptSeq = 0;
  let currentTurn = null;
  let firstUserText = '';
  let lastAgentMessage = '';
  let finalMessage = '';
  let lastActivity = '';
  let lastActivitySeq = 0;
  let elapsedMs = 0;
  let lastStopReason = '';
  let totalInput = 0;
  let totalCached = 0;
  let totalCacheWrite = 0;
  let totalOutput = 0;
  let totalTokens = 0;
  let totalCost = 0;
  let progress = null;
  let context = null;
  let compactions = 0;

  const pushItem = (raw) => {
    seq += 1;
    const full = redactText(raw.full ?? '');
    const preview = clip(full, PREVIEW_CHARS);
    const item = {
      seq,
      ts: raw.ts || lastEventAt,
      turnId: currentTurn?.id || '',
      turnNumber: currentTurn?.number ?? null,
      kind: raw.kind,
      title: redactText(raw.title || ''),
      ...(raw.phase ? { phase: raw.phase } : {}),
      ...(raw.status ? { status: raw.status } : {}),
      ...(raw.exitCode != null ? { exitCode: raw.exitCode } : {}),
      ...(raw.durationMs != null ? { durationMs: raw.durationMs } : {}),
      ...(raw.cwd ? { cwd: raw.cwd } : {}),
      ...(raw.files ? { files: raw.files } : {}),
      preview,
      size: full.length,
      truncated: full.length > FULL_CHARS,
      ...(raw.step ? { step: true } : {})
    };
    items.push(item);
    fullBySeq.set(seq, clip(full, FULL_CHARS));
    if (raw.kind !== 'user' && raw.title) {
      lastActivity = item.title;
      lastActivitySeq = seq;
    }
    return item;
  };

  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const ts = String(row.timestamp || '');
    if (ts) {
      if (!startedAt) startedAt = ts;
      lastEventAt = ts;
    }
    if (row.type === 'session') {
      if (row.id) id = String(row.id).toLowerCase();
      if (row.cwd) cwd = String(row.cwd);
      continue;
    }
    if (row.type === 'model_change') {
      model = row.provider ? `${row.provider}/${row.modelId}` : String(row.modelId || model);
      continue;
    }
    if (row.type === 'thinking_level_change') {
      effort = String(row.thinkingLevel || effort);
      continue;
    }
    if (row.type === 'compaction') {
      compactions += 1;
      pushItem({ kind: 'compaction', ts, title: '上下文压缩', full: '' });
      continue;
    }
    if (row.type !== 'message' || !row.message) continue;
    const msg = row.message;
    if (msg.role === 'system') continue;

    if (msg.role === 'user') {
      const text = textFromContent(msg.content).trim();
      const turn = { id: String(row.id || `turn-${turns.length + 1}`), number: turns.length + 1, startedAt: ts, endedAt: '', status: 'running', reason: '' };
      turns.push(turn);
      currentTurn = turn;
      if (text) {
        if (!firstUserText) firstUserText = text;
        const it = pushItem({ kind: 'user', ts, title: clip(text.replace(/\s+/g, ' '), 120), full: text, step: true });
        if (!promptSeq) promptSeq = it.seq;
      }
      continue;
    }

    if (msg.role === 'assistant') {
      if (!currentTurn) {
        currentTurn = { id: String(row.id || `turn-${turns.length + 1}`), number: turns.length + 1, startedAt: ts, endedAt: '', status: 'running', reason: '' };
        turns.push(currentTurn);
      }
      if (msg.model) model = msg.provider ? `${msg.provider}/${msg.model}` : String(msg.model);
      if (msg.thinkingLevel) effort = String(msg.thinkingLevel);
      if (Number.isFinite(msg.durationMs)) elapsedMs += Number(msg.durationMs);
      if (msg.usage) {
        totalInput += Number(msg.usage.input || 0);
        totalCached += Number(msg.usage.cacheRead || 0);
        totalCacheWrite += Number(msg.usage.cacheWrite || 0);
        totalOutput += Number(msg.usage.output || 0);
        totalTokens += Number(msg.usage.totalTokens || 0);
        totalCost += Number(msg.usage.cost?.total || 0);
        const used = Number(msg.usage.input || 0) + Number(msg.usage.cacheRead || 0) + Number(msg.usage.cacheWrite || 0);
        if (used > 0) context = { used, window: lookupContextWindow(contextLimits, model), sampledAt: ts };
      }
      if (msg.stopReason) lastStopReason = String(msg.stopReason);

      const content = Array.isArray(msg.content) ? msg.content : [];
      for (const part of content) {
        if (part?.type === 'text' && part.text) {
          const text = String(part.text).trim();
          if (!text) continue;
          const hit = extractTextProgress(text);
          if (hit) progress = hit.percent;
          counts.messages += 1;
          lastAgentMessage = text;
          finalMessage = text;
          pushItem({ kind: 'agent', phase: msg.stopReason === 'stop' ? 'final_answer' : 'commentary', ts, title: clip(text.replace(/\s+/g, ' '), 160), full: text, step: true });
        } else if (part?.type === 'toolCall' || part?.type === 'tool_use') {
          const callId = String(part.id || `${part.name}-${seq}`);
          pendingTools.set(callId, { name: String(part.name || 'tool'), input: part.arguments || part.input || {} });
        }
      }
      if (msg.stopReason === 'stop' || msg.stopReason === 'error' || msg.stopReason === 'aborted') {
        currentTurn.endedAt = ts;
        currentTurn.status = msg.stopReason === 'error' ? 'failed' : msg.stopReason === 'aborted' ? 'aborted' : 'completed';
      }
      continue;
    }

    if (msg.role === 'toolResult') {
      const callId = String(msg.toolCallId || msg.tool_use_id || '');
      const call = pendingTools.get(callId) || { name: String(msg.toolName || 'tool'), input: {} };
      const tname = call.name.toLowerCase();
      const outText = textFromContent(msg.content);
      const status = msg.isError ? 'failed' : 'completed';

      const isPlanTool = tname.includes('todowrite') || tname === 'update_plan' || tname.endsWith('__update_plan') || tname.endsWith('/update_plan') || tname.endsWith('.update_plan');
      if (tname.includes('report_progress')) {
        counts.mcp += 1;
        const pct = Number(call.input?.percent);
        if (status !== 'failed' && Number.isFinite(pct) && pct >= 0 && pct <= 100) {
          progress = Math.round(pct);
          const stage = typeof call.input?.stage === 'string' ? call.input.stage.trim() : '';
          pushItem({ kind: 'progress', ts, status, title: stage ? `${progress}% · ${stage}` : `${progress}%`, full: '' });
        }
      } else if (isPlanTool) {
        const list = Array.isArray(call.input?.todos) ? call.input.todos : Array.isArray(call.input?.plan) ? call.input.plan : Array.isArray(call.input?.items) ? call.input.items : null;
        const pct = status !== 'failed' ? calcChecklistProgress(list) : null;
        if (pct !== null) {
          progress = pct;
          pushItem({ kind: 'progress', ts, status, title: `${pct}%`, full: '' });
        } else if (tname.startsWith('mcp__')) {
          counts.mcp += 1;
          pushItem({ kind: 'mcp', ts, status, title: clip(call.name, 180), full: outText });
        } else {
          pushItem({ kind: 'other', ts, status, title: clip(call.name, 180), full: outText });
        }
      } else if (tname === 'bash' || tname === 'powershell') {
        counts.commands += 1;
        if (status === 'failed') counts.failedCommands += 1;
        const cmd = String(call.input.command || tname);
        pushItem({
          kind: 'command', ts, status, cwd,
          title: clip(cmd.replace(/\s+/g, ' ').trim(), 200),
          full: `$ ${cmd}\n\n${outText}`.trimEnd(),
          step: true
        });
      } else if (tname === 'edit' || tname === 'write') {
        counts.fileChanges += 1;
        const fp = String(call.input.path || '');
        const files = fp ? [{ path: fp, type: tname === 'write' ? 'add' : 'update' }] : [];
        if (fp) fileMap.set(fp, files[0]);
        pushItem({
          kind: 'file', ts, status, files,
          title: clip(fp ? `${tname}: ${fp}` : tname, 200),
          full: JSON.stringify({ tool: tname, input: call.input, output: outText }, null, 2),
          step: true
        });
      } else if (tname.startsWith('mcp__')) {
        counts.mcp += 1;
        pushItem({ kind: 'mcp', ts, status, title: clip(call.name, 180), full: outText });
      } else {
        pushItem({ kind: 'other', ts, status, title: clip(`${call.name}: ${call.input.path || ''}`.trim(), 180), full: outText });
      }
    }
  }

  const files = [...fileMap.values()];
  counts.filesTouched = files.length;

  const updatedMs = Date.parse(lastEventAt) || mtimeMs || 0;
  let status = 'completed';
  if (active) {
    status = 'running';
  } else if (!turns.length) {
    status = 'idle';
  } else if (lastStopReason === 'error') {
    status = 'failed';
  } else if (lastStopReason === 'aborted') {
    status = 'aborted';
  } else if (turns.at(-1)?.status === 'running') {
    status = (now - updatedMs > STALE_MS) ? 'stale' : 'running';
  }

  const title = firstUserText ? taskTitle(firstUserText) : '(无提示词)';
  const normalizedInput = totalInput + totalCached + totalCacheWrite;
  const finalTotal = totalTokens || (normalizedInput + totalOutput);
  const tokenMetrics = computeTokenMetrics({
    input: normalizedInput,
    cached: totalCached,
    output: totalOutput,
    reasoning: 0,
    total: finalTotal,
    genTokens: totalOutput,
    durationMs: elapsedMs,
    reported: finalTotal > 0
  });
  const summary = {
    id,
    runner: 'pi',
    file,
    cwd,
    project: projectBase(cwd),
    source: 'exec',
    originator: 'pi',
    cliVersion: '',
    parentThreadId: '',
    agentNickname: '',
    agentPath: '',
    model,
    effort,
    sandbox: 'workspace',
    approval: 'policy',
    title: redactText(title),
    status,
    startedAt: startedAt || (mtimeMs ? new Date(mtimeMs).toISOString() : ''),
    lastEventAt: lastEventAt || (mtimeMs ? new Date(mtimeMs).toISOString() : ''),
    elapsedMs,
    progress: progress ?? (status === 'completed' ? 100 : null),
    phaseState: deriveExecutionPhase(items, {
      status,
      filesTouched: counts.filesTouched,
      currentIntent: ''
    }),
    turns: turns.length,
    currentTurnStartedAt: turns.at(-1)?.startedAt || startedAt,
    counts,
    tokens: tokenMetrics,
    cost: totalCost,
    context,
    compactions,
    steps: items.filter((it) => it.step).length,
    lastActivity: lastActivity || title,
    lastActivitySeq,
    finalMessage: status === 'running' ? '' : clip(redactText(finalMessage), 4000),
    lastAgentMessage: clip(redactText(lastAgentMessage), 4000),
    unsupported: false,
    sizeBytes: size
  };

  return { summary, turns, files, items, promptSeq, lastSeq: seq, fullBySeq };
}

/** WP-2 (FIX-19): 长驻 Pi RPC 子进程通道（pi --mode rpc），全程消费 stdout，零死锁 */
function createPiRpcSession({ bin, id, cwd, isResume = false, options = {}, permissionMode = 'workspace', onEvent = () => {}, onApprovalRequest = null, onExit = () => {} }) {
  const args = ['--mode', 'rpc'];
  // A-8 实测：--approve 仅用于信任项目本地文件，不作工具审批；readonly 档位通过官方 --tools 限制为只读工具
  if (permissionMode === 'readonly') {
    args.push('--tools', 'read,grep,find,ls');
  }
  if (isResume) args.push('--session', id);
  else args.push('--session-id', id);
  if (options.model) args.push('--model', String(options.model));
  if (options.thinking) args.push('--thinking', String(options.thinking));

  const child = spawn(bin, args, { cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
  let serial = 0;
  let streaming = false;
  let closed = false;
  const pending = new Map();
  let errBuf = '';

  function sendRaw(obj) {
    if (closed || !child.stdin?.writable) return;
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  function request(type, payload = {}, timeoutMs = 20000) {
    const reqId = `req-${++serial}`;
    return new Promise((resolve, reject) => {
      if (closed) return reject(new Error('Pi RPC 会话已关闭'));
      const timer = setTimeout(() => {
        pending.delete(reqId);
        reject(Object.assign(new Error(`等待 Pi RPC ${type} 回执超时`), { uncertain: true }));
      }, timeoutMs);
      pending.set(reqId, { resolve, reject, timer });
      sendRaw({ id: reqId, type, ...payload });
    });
  }

  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }

    if (msg.type === 'response' && msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.success === false) entry.reject(new Error(String(msg.error || `Pi RPC ${msg.command} 失败`)));
      else entry.resolve(msg.data ?? {});
      return;
    }

    if (msg.type === 'extension_ui_request') {
      // A-8：确认前默认拒绝自动批准，交由安全网关审计
      const verdict = typeof onApprovalRequest === 'function'
        ? onApprovalRequest({ runner: 'pi', sessionId: id, action: 'extension_ui', command: String(msg.title || msg.method || '') })
        : { decision: 'decline', reason: 'Pi 扩展交互默认拒绝自动批准' };
      sendRaw({
        type: 'extension_ui_response',
        id: msg.id,
        cancelled: verdict.decision !== 'accept',
        confirmed: verdict.decision === 'accept'
      });
      return;
    }

    if (msg.type === 'agent_start' || msg.type === 'turn_start') {
      streaming = true;
      onEvent({ runner: 'pi', sessionId: id, turnId: String(msg.turnId || ''), type: 'turn.started', payload: {} });
    } else if (msg.type === 'agent_settled' || msg.type === 'agent_end') {
      streaming = false;
      const reason = String(msg.stopReason || msg.reason || 'completed');
      const evType = reason === 'aborted' ? 'turn.aborted' : reason === 'error' ? 'turn.failed' : 'turn.completed';
      onEvent({ runner: 'pi', sessionId: id, type: evType, payload: { stopReason: reason, error: msg.error || '' } });
      // A-14：轮次结束时顺带拉取一次官方 stats 更新用量与上下文（失败静默降级）
      request('get_session_stats', {}, 5000).then((stats) => {
        if (stats?.tokens) {
          onEvent({
            runner: 'pi',
            sessionId: id,
            type: 'usage.updated',
            payload: {
              input: stats.tokens.input || 0,
              cached: stats.tokens.cacheRead || 0,
              output: stats.tokens.output || 0,
              total: stats.tokens.total || 0,
              cost: stats.cost || 0,
              contextUsed: stats.contextUsage?.tokens ?? null,
              contextWindow: stats.contextUsage?.contextWindow ?? null
            }
          });
        }
      }).catch(() => {});
    } else if (msg.type === 'tool_execution_end') {
      onEvent({
        runner: 'pi',
        sessionId: id,
        type: 'item.upserted',
        payload: {
          kind: msg.toolName === 'bash' ? 'command' : (msg.toolName === 'edit' || msg.toolName === 'write' ? 'file' : 'other'),
          title: String(msg.toolName || 'tool'),
          status: msg.isError ? 'failed' : 'completed'
        }
      });
    }
  });

  child.stderr.on('data', (chunk) => {
    if (errBuf.length < 4000) errBuf += chunk.toString('utf8');
  });

  child.on('close', (code) => {
    closed = true;
    streaming = false;
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error(errBuf.trim() || `Pi RPC 进程退出（code=${code ?? 'unknown'}）`));
    }
    pending.clear();
    onExit(code);
  });

  return {
    id,
    pid: child.pid,
    get isStreaming() { return streaming && !closed; },
    get closed() { return closed; },
    request,
    async prompt(message, { action = 'new' } = {}) {
      const cmdType = action === 'steer' ? 'steer' : action === 'queue' ? 'follow_up' : 'prompt';
      const data = await request(cmdType, { message });
      streaming = true;
      return data;
    },
    async abort() {
      if (closed) return false;
      try {
        await request('abort', {}, 5000);
        streaming = false;
        return true;
      } catch {
        return killProcessGroup(child.pid, { expectedComm: 'pi' });
      }
    },
    close() {
      if (closed) return;
      closed = true;
      try { child.stdin?.end(); } catch { /* ignore */ }
      killProcessGroup(child.pid, { expectedComm: 'pi' });
    }
  };
}

export function createPiRunner({
  sessionsDir = resolvePiSessionsDir(),
  getPermissionMode = () => 'workspace',
  onEvent = () => {},
  onApprovalRequest = null,
  command,
  onProcessExit = () => {}
} = {}) {
  const bin = command || resolveBinary('pi', 'STACK_AGY_PI_BIN').command;
  const activeSessions = new Map();
  const cache = new Map();

  function loadFile(info) {
    const active = Boolean(activeSessions.get(info.id)?.isStreaming);
    const stamp = `${info.size}:${info.mtimeMs}:${active}`;
    const cached = cache.get(info.file);
    if (cached?.stamp === stamp) return cached.data;
    const raw = fs.readFileSync(info.file, 'utf8');
    const data = parsePiJsonl(raw, { file: info.file, size: info.size, mtimeMs: info.mtimeMs, active, contextLimits: loadPiContextLimits() });
    if (!data.summary.id) data.summary.id = info.id;
    cache.set(info.file, { stamp, data });
    return data;
  }

  function findFile(id) {
    const key = String(id || '').toLowerCase();
    return listPiSessionFiles(sessionsDir, { days: 30 }).find((f) => f.id === key) || null;
  }

  function ensureRpcSession({ id, cwd, isResume = false, options = {} }) {
    const key = id.toLowerCase();
    const existing = activeSessions.get(key);
    if (existing && !existing.closed) return existing;
    const sess = createPiRpcSession({
      bin,
      id: key,
      cwd,
      isResume,
      options,
      permissionMode: getPermissionMode(),
      onEvent,
      onApprovalRequest,
      onExit: (code) => {
        if (activeSessions.get(key) === sess) activeSessions.delete(key);
        onProcessExit('pi', key, code);
      }
    });
    activeSessions.set(key, sess);
    return sess;
  }

  return {
    id: 'pi',
    label: RUNNER_META.pi.label,
    capabilities: { ...RUNNER_META.pi.capabilities },
    get dataSource() { return sessionsDir; },
    exists() { return fs.existsSync(sessionsDir); },
    isActive(id) { return Boolean(activeSessions.get(String(id || '').toLowerCase())?.isStreaming); },
    list({ days = 3, dispatches, onlyDispatched = false, query = '', limit } = {}) {
      const files = listPiSessionFiles(sessionsDir, { days });
      const q = String(query || '').trim().toLowerCase();
      const out = [];
      for (const info of files) {
        const isDispatched = Boolean(dispatches?.has(info.id));
        if (dispatches && onlyDispatched && !isDispatched) continue;
        const parsed = loadFile(info);
        const summary = { ...parsed.summary, dispatchedBy: isDispatched ? 'antigravity' : 'local' };
        const customTitle = dispatches?.get(info.id);
        if (customTitle) summary.title = customTitle;
        if (q && !`${summary.title} ${summary.project} ${summary.cwd} ${summary.model} ${summary.id}`.toLowerCase().includes(q)) continue;
        out.push(summary);
        if (limit && out.length >= limit) break;
      }
      return out;
    },
    detail(id, { sinceSeq = 0, beforeSeq = 0, maxItems = 120, includeWorkspaceFiles = false } = {}) {
      const info = findFile(id);
      if (!info) return null;
      const parsed = loadFile(info);
      let items = parsed.items;
      let omittedBefore = 0;
      if (sinceSeq > 0) items = items.filter((it) => it.seq > sinceSeq);
      else if (beforeSeq > 0) {
        const earlier = items.filter((it) => it.seq < beforeSeq);
        omittedBefore = Math.max(0, earlier.length - maxItems);
        items = earlier.slice(-maxItems);
      } else if (maxItems > 0 && items.length > maxItems) {
        omittedBefore = items.length - maxItems;
        items = items.slice(-maxItems);
      } else if (maxItems === 0) {
        items = [];
      }
      let files = parsed.files;
      let workspaceScanLimited = false;
      // FIX-02: 正确传递 [{ cwd, intervals: [[startMs, endMs]] }] 并标注 source:'workspace'
      if (includeWorkspaceFiles && !files.length && parsed.summary.cwd) {
        const startMs = Date.parse(parsed.summary.startedAt) || 0;
        const endMs = (Date.parse(parsed.summary.lastEventAt) || Date.now()) + 2000;
        if (startMs > 0 && endMs >= startMs) {
          const scanned = scanWorkspaceFiles([{ cwd: parsed.summary.cwd, intervals: [[startMs, endMs]] }]);
          files = scanned.files.map((f) => ({ path: f.path, type: 'update', source: 'workspace' }));
          workspaceScanLimited = scanned.limited;
        }
      }
      return {
        summary: parsed.summary,
        turns: parsed.turns,
        files,
        workspaceScanLimited,
        items,
        promptSeq: parsed.promptSeq,
        omittedBefore,
        lastSeq: parsed.lastSeq
      };
    },
    item(id, seq) {
      const info = findFile(id);
      if (!info) return null;
      const parsed = loadFile(info);
      const meta = parsed.items.find((it) => it.seq === seq);
      if (!meta) return null;
      return { ...meta, full: parsed.fullBySeq.get(seq) ?? meta.preview };
    },
    // FIX-01: 适配 toPreviewState，统一走 previewSessionFile 校验链接与越界
    previewFile(id, targetPath, opts = {}) {
      const info = findFile(id);
      if (!info) return null;
      const parsed = loadFile(info);
      const previewState = toPreviewState({
        cwd: parsed.summary.cwd,
        files: parsed.files,
        items: parsed.items,
        finalMessage: parsed.summary.finalMessage,
        lastAgentMessage: parsed.summary.lastAgentMessage
      });
      return previewSessionFile(previewState, targetPath, Boolean(opts.replyLink));
    },
    validateId(id) {
      return UUID_RE.test(String(id || ''));
    },
    async listModels() {
      const temp = createPiRpcSession({ bin, id: crypto.randomUUID(), cwd: process.cwd(), permissionMode: 'readonly' });
      try {
        const data = await temp.request('get_available_models', {}, 6000);
        const list = Array.isArray(data?.models) ? data.models : [];
        const models = list.map((m) => (m?.provider && m?.id ? `${m.provider}/${m.id}` : (m?.id || ''))).filter(Boolean);
        return { runner: 'pi', defaultModel: models[0] || '', models: [...new Set(models)] };
      } catch {
        return { runner: 'pi', defaultModel: '', models: [] };
      } finally {
        temp.close();
      }
    },
    async startThread({ cwd, text, options = {} }) {
      const id = crypto.randomUUID().toLowerCase();
      const sess = ensureRpcSession({ id, cwd, isResume: false, options });
      await sess.prompt(text, { action: 'new' });
      return { id, turn: String(Date.now()), pid: sess.pid, pgid: sess.pid, procComm: 'pi', receipt: 'confirmed', title: taskTitle(text) };
    },
    async continueThread({ id, cwd, action = 'resume', text, options = {} }) {
      const key = String(id).toLowerCase();
      const sess = ensureRpcSession({ id: key, cwd, isResume: true, options });
      if (options.thinking) {
        try { await sess.request('set_thinking_level', { level: String(options.thinking) }, 4000); } catch { /* ignore */ }
      }
      await sess.prompt(text, { action });
      return { id: key, turn: String(Date.now()), pid: sess.pid, pgid: sess.pid, procComm: 'pi', receipt: 'confirmed' };
    },
    async stop(id) {
      const key = String(id || '').toLowerCase();
      const sess = activeSessions.get(key);
      if (!sess) return false;
      return sess.abort();
    },
    close() {
      for (const sess of activeSessions.values()) {
        sess.close();
      }
      activeSessions.clear();
    }
  };
}

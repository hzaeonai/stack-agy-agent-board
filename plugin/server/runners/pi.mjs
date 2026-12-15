import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { clip, PREVIEW_CHARS, FULL_CHARS, STALE_MS, taskTitle } from '../codex-sessions.mjs';
import { previewSessionFile, previewWorkspaceFile } from '../file-preview.mjs';
import { scanWorkspaceFiles } from '../workspace-files.mjs';
import { calcChecklistProgress, computeTokenMetrics, extractTextProgress } from '../progress.mjs';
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
    approval: 'auto',
    title: redactText(title),
    status,
    startedAt: startedAt || (mtimeMs ? new Date(mtimeMs).toISOString() : ''),
    lastEventAt: lastEventAt || (mtimeMs ? new Date(mtimeMs).toISOString() : ''),
    elapsedMs,
    progress: progress ?? (status === 'completed' ? 100 : null),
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

export function createPiRunner({ sessionsDir = resolvePiSessionsDir(), getPermissionMode = () => 'auto', command, onProcessExit = () => {} } = {}) {
  const bin = command || resolveBinary('pi', 'STACK_AGY_PI_BIN').command;
  const activeProcs = new Map();
  const cache = new Map();

  function loadFile(info) {
    const stamp = `${info.size}:${info.mtimeMs}:${activeProcs.has(info.id)}`;
    const cached = cache.get(info.file);
    if (cached?.stamp === stamp) return cached.data;
    const raw = fs.readFileSync(info.file, 'utf8');
    const data = parsePiJsonl(raw, { file: info.file, size: info.size, mtimeMs: info.mtimeMs, active: activeProcs.has(info.id), contextLimits: loadPiContextLimits() });
    if (!data.summary.id) data.summary.id = info.id;
    cache.set(info.file, { stamp, data });
    return data;
  }

  function findFile(id) {
    const key = String(id || '').toLowerCase();
    return listPiSessionFiles(sessionsDir, { days: 30 }).find((f) => f.id === key) || null;
  }

  function spawnPi({ id, cwd, text, isResume = false, options = {} }) {
    const args = ['--mode', 'json', '-p'];
    if (getPermissionMode() === 'auto') args.push('--approve');
    if (isResume) args.push('--session', id);
    else args.push('--session-id', id);
    if (options.model) args.push('--model', String(options.model));
    if (options.thinking) args.push('--thinking', String(options.thinking));
    args.push('--', text);

    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
      let settled = false;
      let errBuf = '';

      activeProcs.set(id, { child, pid: child.pid, startedAt: Date.now() });

      const readyTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve({ id, turn: String(Date.now()), pid: child.pid, title: taskTitle(text) });
        }
      }, 350);

      child.stderr.on('data', (chunk) => {
        if (errBuf.length < 4000) errBuf += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        clearTimeout(readyTimer);
        activeProcs.delete(id);
        if (!settled) { settled = true; reject(err); }
      });

      child.on('close', (code) => {
        clearTimeout(readyTimer);
        const cur = activeProcs.get(id);
        if (cur?.child === child) activeProcs.delete(id);
        onProcessExit('pi', id, code);
        if (!settled) {
          settled = true;
          if (code === 0) resolve({ id, turn: String(Date.now()), pid: child.pid, title: taskTitle(text) });
          else reject(new Error(errBuf.trim() || `Pi 启动失败（退出码 ${code ?? 'unknown'}）`));
        }
      });
    });
  }

  return {
    id: 'pi',
    label: RUNNER_META.pi.label,
    capabilities: RUNNER_META.pi.capabilities,
    get dataSource() { return sessionsDir; },
    exists() { return fs.existsSync(sessionsDir); },
    isActive(id) { return activeProcs.has(String(id || '').toLowerCase()); },
    list({ days = 3, dispatches, query = '', limit } = {}) {
      const files = listPiSessionFiles(sessionsDir, { days });
      const q = String(query || '').trim().toLowerCase();
      const out = [];
      for (const info of files) {
        if (dispatches && !dispatches.has(info.id)) continue;
        const parsed = loadFile(info);
        const summary = { ...parsed.summary };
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
      if (includeWorkspaceFiles && !files.length && parsed.summary.cwd) {
        const scanned = scanWorkspaceFiles(parsed.summary.cwd, parsed.summary.startedAt, parsed.summary.lastEventAt);
        files = scanned.files;
        workspaceScanLimited = scanned.limited;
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
    previewFile(id, targetPath, opts = {}) {
      const info = findFile(id);
      if (!info) return null;
      const parsed = loadFile(info);
      if (opts.replyLink) return previewWorkspaceFile(parsed.summary.cwd, targetPath);
      return previewSessionFile(parsed.summary.cwd, targetPath, parsed.files);
    },
    validateId(id) {
      return UUID_RE.test(String(id || ''));
    },
    async startThread({ cwd, text, options = {} }) {
      const id = crypto.randomUUID().toLowerCase();
      return spawnPi({ id, cwd, text, isResume: false, options });
    },
    async continueThread({ id, cwd, text, options = {} }) {
      return spawnPi({ id: String(id).toLowerCase(), cwd, text, isResume: true, options });
    },
    stop(id) {
      const key = String(id || '').toLowerCase();
      const entry = activeProcs.get(key);
      if (!entry) return false;
      try { entry.child.kill('SIGTERM'); } catch { /* ignore */ }
      activeProcs.delete(key);
      return true;
    },
    close() {
      for (const { child } of activeProcs.values()) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }
      activeProcs.clear();
    }
  };
}

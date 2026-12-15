import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { clip, PREVIEW_CHARS, FULL_CHARS, STALE_MS, taskTitle } from '../codex-sessions.mjs';
import { previewSessionFile, previewWorkspaceFile } from '../file-preview.mjs';
import { scanWorkspaceFiles } from '../workspace-files.mjs';
import { calcChecklistProgress, computeTokenMetrics, extractTextProgress } from '../progress.mjs';
import { loadOpenCodeContextLimits, lookupContextWindow, RUNNER_META, redactText, resolveBinary } from './registry.mjs';

export function resolveOpenCodeDb(env = process.env) {
  const override = String(env.STACK_AGY_OPENCODE_DB || '').trim();
  if (override) return override;
  const xdg = String(env.XDG_DATA_HOME || '').trim();
  const base = xdg || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'opencode', 'opencode.db');
}

function isoFromMs(ms) {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : '';
}

function parseJson(raw, fallback = null) {
  if (!raw || typeof raw !== 'string') return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

function projectBase(cwd) {
  if (!cwd) return '';
  return path.basename(cwd.replace(/\/+$/, '')) || cwd;
}

function extractToolOutput(state) {
  if (!state || typeof state !== 'object') return '';
  if (typeof state.output === 'string' && state.output) return state.output;
  if (Array.isArray(state.content)) {
    const joined = state.content.map((c) => (typeof c === 'string' ? c : c?.text || '')).filter(Boolean).join('\n');
    if (joined) return joined;
  }
  if (typeof state.error === 'string' && state.error) return state.error;
  return '';
}

function classifyToolKind(name) {
  const n = String(name || '').toLowerCase();
  if (n.includes('report_progress')) return 'progress';
  if (n.includes('todowrite') || n === 'update_plan' || n.endsWith('__update_plan') || n.endsWith('/update_plan') || n.endsWith('.update_plan')) return 'plan';
  if (['shell', 'bash', 'exec', 'terminal', 'run_command'].includes(n)) return 'command';
  if (['edit', 'write', 'patch', 'apply_patch', 'multiedit', 'replace'].includes(n)) return 'file';
  if (n.includes('web') || n.includes('fetch') || n.includes('search')) return 'web';
  if (n.startsWith('mcp') || n.includes('__')) return 'mcp';
  return 'other';
}

function extractFilePaths(input) {
  if (!input || typeof input !== 'object') return [];
  const out = [];
  for (const key of ['filePath', 'file_path', 'path', 'target_file', 'filename']) {
    if (typeof input[key] === 'string' && input[key].trim()) out.push(input[key].trim());
  }
  return out;
}

export function parseOpenCodeSession(sessionRow, messageRows = [], partRows = [], { active = false, now = Date.now(), contextLimits = null } = {}) {
  const cwd = String(sessionRow.directory || '');
  const startedAt = isoFromMs(sessionRow.time_created);
  const lastEventAt = isoFromMs(sessionRow.time_updated || sessionRow.time_created);
  const partsByMsg = new Map();
  for (const p of partRows) {
    const arr = partsByMsg.get(p.message_id) || [];
    arr.push(p);
    partsByMsg.set(p.message_id, arr);
  }

  const items = [];
  const fullBySeq = new Map();
  const turns = [];
  const fileMap = new Map();
  const counts = { commands: 0, failedCommands: 0, fileChanges: 0, mcp: 0, web: 0, messages: 0, subagents: 0, filesTouched: 0 };

  let seq = 0;
  let promptSeq = 0;
  let currentTurn = null;
  let firstUserText = '';
  let lastAgentMessage = '';
  let finalMessage = '';
  let lastActivity = '';
  let lastActivitySeq = 0;
  let model = String(sessionRow.model || '');
  let agent = String(sessionRow.agent || '');
  let elapsedMs = 0;
  let llmDurationMs = 0;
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

  for (const msg of messageRows) {
    const mdata = parseJson(msg.data, {}) || {};
    const ts = isoFromMs(mdata.time?.created || msg.time_created);
    const endTs = isoFromMs(mdata.time?.completed || msg.time_updated);
    if (mdata.agent && !agent) agent = String(mdata.agent);
    if (mdata.model?.id) {
      model = mdata.model.providerID ? `${mdata.model.providerID}/${mdata.model.id}` : String(mdata.model.id);
    }
    const parts = partsByMsg.get(msg.id) || [];

    if (msg.type === 'user') {
      const text = parts
        .filter((p) => p.type === 'text')
        .map((p) => parseJson(p.data, {})?.text || '')
        .filter(Boolean)
        .join('\n')
        .trim() || String(mdata.text || '').trim();
      const num = turns.length + 1;
      currentTurn = { id: msg.id, number: num, startedAt: ts, endedAt: '', status: 'running', reason: '' };
      turns.push(currentTurn);
      if (text) {
        if (!firstUserText) firstUserText = text;
        const it = pushItem({ kind: 'user', ts, title: clip(text.replace(/\s+/g, ' '), 120), full: text, step: true });
        if (!promptSeq) promptSeq = it.seq;
      }
      continue;
    }

    if (msg.type === 'compaction' || mdata.compaction) {
      compactions += 1;
      pushItem({ kind: 'compaction', ts, title: '上下文压缩', full: '' });
      continue;
    }

    if (msg.type === 'assistant') {
      if (!currentTurn) {
        currentTurn = { id: msg.id, number: turns.length + 1, startedAt: ts, endedAt: '', status: 'running', reason: '' };
        turns.push(currentTurn);
      }
      if (mdata.time?.created && mdata.time?.completed && mdata.time.completed >= mdata.time.created) {
        elapsedMs += (mdata.time.completed - mdata.time.created);
      }
      if (mdata.time?.completed) {
        const genStart = Number(mdata.time.firstToken || mdata.time.created);
        const genEnd = Number(mdata.time.completed);
        if (Number.isFinite(genStart) && Number.isFinite(genEnd) && genEnd >= genStart) {
          llmDurationMs += Math.max(0, genEnd - genStart);
        }
      }
      if (mdata.tokens && typeof mdata.tokens === 'object') {
        const used = Number(mdata.tokens.input || 0) + Number(mdata.tokens.cache?.read || 0) + Number(mdata.tokens.cache?.write || 0);
        if (used > 0) {
          context = { used, window: lookupContextWindow(contextLimits, model), sampledAt: endTs || ts };
        }
      }
      for (const p of parts) {
        const pd = parseJson(p.data, {}) || {};
        const pts = isoFromMs(p.time_created || msg.time_created);
        if (p.type === 'text' && pd.text) {
          const text = String(pd.text).trim();
          if (!text) continue;
          const hit = extractTextProgress(text);
          if (hit) progress = hit.percent;
          counts.messages += 1;
          lastAgentMessage = text;
          finalMessage = text;
          pushItem({ kind: 'agent', phase: 'final_answer', ts: pts, title: clip(text.replace(/\s+/g, ' '), 160), full: text, step: true });
        } else if (p.type === 'tool') {
          const tname = String(pd.name || 'tool');
          const kind = classifyToolKind(tname);
          const state = pd.state || {};
          const input = state.input || pd.input || {};
          const status = state.status === 'error' ? 'failed' : (state.status || 'completed');
          const dur = (state.time?.end && state.time?.start) ? Math.max(0, state.time.end - state.time.start) : null;
          const outText = extractToolOutput(state);
          // OpenCode 2.x 通过 execute（Codemode REPL）调用 MCP 工具，真实调用记录在 state.metadata.toolCalls 中
          const nestedCalls = Array.isArray(state.metadata?.toolCalls)
            ? state.metadata.toolCalls
            : (Array.isArray(state.metadata?.metadata?.toolCalls) ? state.metadata.metadata.toolCalls : []);
          let nestedProgressOnly = false;
          if (nestedCalls.length) {
            let progressHits = 0;
            for (const nc of nestedCalls) {
              const ncName = String(nc?.tool || '').toLowerCase();
              const ncStatus = nc?.status === 'error' ? 'failed' : (nc?.status || status);
              const ncInput = nc?.input && typeof nc.input === 'object' ? nc.input : {};
              if (ncName.includes('report_progress')) {
                counts.mcp += 1;
                progressHits += 1;
                const pct = Number(ncInput.percent);
                if (ncStatus !== 'failed' && Number.isFinite(pct) && pct >= 0 && pct <= 100) {
                  progress = Math.round(pct);
                  const stage = typeof ncInput.stage === 'string' ? ncInput.stage.trim() : '';
                  pushItem({ kind: 'progress', ts: pts, status: ncStatus, title: stage ? `${progress}% · ${stage}` : `${progress}%`, full: '' });
                }
              } else if (['todowrite', 'todo_write', 'update_plan', 'plan_update'].includes(ncName)) {
                const list = Array.isArray(ncInput.todos) ? ncInput.todos : Array.isArray(ncInput.plan) ? ncInput.plan : Array.isArray(ncInput.items) ? ncInput.items : null;
                const pct = calcChecklistProgress(list);
                if (ncStatus !== 'failed' && pct !== null) {
                  progress = pct;
                  progressHits += 1;
                  pushItem({ kind: 'progress', ts: pts, status: ncStatus, title: `${pct}%`, full: '' });
                }
              }
            }
            if (progressHits > 0 && progressHits === nestedCalls.length) nestedProgressOnly = true;
          }
          if (nestedProgressOnly) continue;
          if (kind === 'progress') {
            counts.mcp += 1;
            const pct = Number(input.percent);
            if (status !== 'failed' && Number.isFinite(pct) && pct >= 0 && pct <= 100) {
              progress = Math.round(pct);
              const stage = typeof input.stage === 'string' ? input.stage.trim() : '';
              pushItem({ kind: 'progress', ts: pts, status, title: stage ? `${progress}% · ${stage}` : `${progress}%`, full: '' });
            }
          } else if (kind === 'plan') {
            const list = Array.isArray(input.todos) ? input.todos : Array.isArray(input.plan) ? input.plan : Array.isArray(input.items) ? input.items : null;
            const pct = calcChecklistProgress(list);
            if (status !== 'failed' && pct !== null) {
              progress = pct;
              pushItem({ kind: 'progress', ts: pts, status, title: `${pct}%`, full: '' });
            } else {
              pushItem({ kind: 'other', ts: pts, status, durationMs: dur, title: clip(tname, 180), full: outText || JSON.stringify({ tool: tname, input }, null, 2) });
            }
          } else if (kind === 'command') {
            counts.commands += 1;
            if (status === 'failed') counts.failedCommands += 1;
            const cmd = String(input.command || input.cmd || state.title || tname);
            pushItem({
              kind: 'command', ts: pts, status, durationMs: dur, cwd,
              title: clip(cmd.replace(/\s+/g, ' ').trim(), 200),
              full: `$ ${cmd}\n\n${outText}`.trimEnd(),
              step: true
            });
          } else if (kind === 'file') {
            counts.fileChanges += 1;
            const paths = extractFilePaths(input);
            const changeType = tname.toLowerCase().includes('write') ? 'add' : 'update';
            const files = paths.map((fp) => ({ path: fp, type: changeType }));
            for (const f of files) fileMap.set(f.path, f);
            const label = paths.length ? `${tname}: ${paths.join(', ')}` : tname;
            pushItem({
              kind: 'file', ts: pts, status, durationMs: dur, files,
              title: clip(label, 200),
              full: JSON.stringify({ tool: tname, input, output: outText, error: state.error }, null, 2),
              step: true
            });
          } else {
            if (kind === 'mcp') counts.mcp += 1;
            if (kind === 'web') counts.web += 1;
            const summaryText = input.query || input.url || input.path || input.filePath || state.title || tname;
            pushItem({
              kind, ts: pts, status, durationMs: dur,
              title: clip(`${tname}: ${summaryText}`, 180),
              full: outText || JSON.stringify({ tool: tname, input, error: state.error }, null, 2)
            });
          }
        }
      }
      if (mdata.time?.completed) {
        currentTurn.endedAt = endTs;
        currentTurn.status = mdata.error ? 'failed' : 'completed';
      }
    }
  }

  const diffs = parseJson(sessionRow.summary_diffs, []);
  if (Array.isArray(diffs)) {
    for (const d of diffs) {
      const fp = d?.file || d?.path;
      if (fp && !fileMap.has(fp)) fileMap.set(fp, { path: String(fp), type: d?.status || 'update' });
    }
  }

  const files = [...fileMap.values()];
  counts.filesTouched = files.length || Number(sessionRow.summary_files || 0);

  const busy = Number(sessionRow.time_busy || 0);
  const idle = Number(sessionRow.time_idle || 0);
  const updated = Number(sessionRow.time_updated || sessionRow.time_created || 0);
  const outcome = String(sessionRow.idle_outcome || '').toLowerCase();

  let status = 'completed';
  if (active) {
    status = 'running';
  } else if (busy > idle) {
    status = (now - updated > STALE_MS) ? 'stale' : 'running';
  } else if (outcome.includes('error') || outcome.includes('fail')) {
    status = 'failed';
  } else if (outcome.includes('abort') || outcome.includes('cancel') || outcome.includes('interrupt')) {
    status = 'aborted';
  } else if (!messageRows.length) {
    status = 'idle';
  }

  if (turns.length) {
    const last = turns[turns.length - 1];
    if (status === 'running') last.status = 'running';
    else if (last.status === 'running') last.status = status;
  }

  const title = String(sessionRow.title || '').trim() || (firstUserText ? taskTitle(firstUserText) : '(无提示词)');
  const tokensUncached = Number(sessionRow.tokens_input || 0);
  const tokensCached = Number(sessionRow.tokens_cache_read || 0);
  const tokensCacheWrite = Number(sessionRow.tokens_cache_write || 0);
  const tokensOutput = Number(sessionRow.tokens_output || 0);
  const tokensReasoning = Number(sessionRow.tokens_reasoning || 0);
  const tokensInput = tokensUncached + tokensCached + tokensCacheWrite;
  const tokensTotal = tokensInput + tokensOutput + tokensReasoning;

  if (!elapsedMs && sessionRow.time_created && sessionRow.time_updated) {
    elapsedMs = Math.max(0, Number(sessionRow.time_updated) - Number(sessionRow.time_created));
  }
  const tokenMetrics = computeTokenMetrics({
    input: tokensInput,
    cached: tokensCached,
    output: tokensOutput,
    reasoning: tokensReasoning,
    total: tokensTotal,
    genTokens: tokensOutput + tokensReasoning,
    durationMs: llmDurationMs,
    fallbackDurationMs: elapsedMs,
    reported: tokensTotal > 0
  });

  const summary = {
    id: sessionRow.id,
    runner: 'opencode',
    file: '',
    cwd,
    project: projectBase(cwd),
    source: 'exec',
    originator: 'opencode',
    cliVersion: String(sessionRow.version || ''),
    parentThreadId: String(sessionRow.parent_id || ''),
    agentNickname: agent,
    agentPath: agent,
    model,
    effort: '',
    sandbox: 'auto',
    approval: 'auto',
    title: redactText(title),
    status,
    startedAt,
    lastEventAt,
    elapsedMs,
    progress: progress ?? (status === 'completed' ? 100 : null),
    turns: turns.length,
    currentTurnStartedAt: turns.at(-1)?.startedAt || startedAt,
    counts,
    tokens: tokenMetrics,
    cost: Number(sessionRow.cost || 0),
    context,
    compactions,
    steps: items.filter((it) => it.step).length,
    lastActivity: lastActivity || title,
    lastActivitySeq,
    finalMessage: status === 'running' ? '' : clip(redactText(finalMessage), 4000),
    lastAgentMessage: clip(redactText(lastAgentMessage), 4000),
    unsupported: false,
    sizeBytes: 0
  };

  return { summary, turns, files, items, promptSeq, lastSeq: seq, fullBySeq };
}

function extractSessionIdFromJsonLine(line) {
  try {
    const obj = JSON.parse(line);
    const id = obj?.sessionID || obj?.sessionId || obj?.session?.id || obj?.properties?.sessionID || obj?.part?.sessionID;
    if (typeof id === 'string' && id.trim()) return id.trim();
  } catch { /* ignore non-json */ }
  const m = /\b(ses_[A-Za-z0-9_-]{8,})\b/.exec(line);
  return m ? m[1] : '';
}

export function createOpenCodeRunner({ dbPath = resolveOpenCodeDb(), getPermissionMode = () => 'auto', command, onProcessExit = () => {} } = {}) {
  const bin = command || resolveBinary('opencode', 'STACK_AGY_OPENCODE_BIN').command;
  const activeProcs = new Map();

  function openDb() {
    if (!fs.existsSync(dbPath)) return null;
    try { return new DatabaseSync(dbPath, { readOnly: true }); } catch { return null; }
  }

  function querySession(id) {
    const db = openDb();
    if (!db) return null;
    try {
      const row = db.prepare('SELECT * FROM session_v2 WHERE id = ?').get(id);
      if (!row) return null;
      const msgs = db.prepare('SELECT * FROM session_message WHERE session_id = ? ORDER BY seq ASC, time_created ASC').all(id);
      const parts = db.prepare('SELECT * FROM session_part WHERE session_id = ? ORDER BY time_created ASC, ordinal ASC').all(id);
      return parseOpenCodeSession(row, msgs, parts, { active: activeProcs.has(id), contextLimits: loadOpenCodeContextLimits(process.env, dbPath) });
    } catch {
      return null;
    } finally {
      db.close();
    }
  }

  function spawnRun({ cwd, text, sessionId = '', options = {}, standalone = false }) {
    const args = ['run', '--format', 'json'];
    if (standalone) args.push('--standalone');
    if (getPermissionMode() === 'auto') args.push('--auto');
    if (sessionId) args.push('--session', sessionId);
    else args.push('--title', taskTitle(text).slice(0, 80));
    if (options.model) args.push('--model', String(options.model));
    if (options.agent) args.push('--agent', String(options.agent));
    if (options.worktree) args.push('--worktree');
    args.push(text);

    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
      let resolved = false;
      let capturedId = sessionId;
      let errBuf = '';

      const finish = (id) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        if (id) activeProcs.set(id, { child, pid: child.pid, startedAt: Date.now() });
        resolve({ id, turn: String(Date.now()), pid: child.pid, title: taskTitle(text) });
      };

      const timer = setTimeout(() => {
        if (resolved) return;
        if (capturedId) finish(capturedId);
        else {
          resolved = true;
          reject(Object.assign(new Error('等待 OpenCode 返回会话 ID 超时。'), { uncertain: true }));
        }
      }, 15000);

      if (sessionId) {
        // 续轮已知 sessionId，短等确认进程启动无立即报错
        setTimeout(() => { if (!resolved && child.exitCode === null) finish(sessionId); }, 400);
      }

      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        if (!capturedId) {
          const found = extractSessionIdFromJsonLine(line);
          if (found) {
            capturedId = found;
            finish(found);
          }
        }
      });

      child.stderr.on('data', (chunk) => {
        if (errBuf.length < 4000) errBuf += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        if (!resolved) { resolved = true; reject(err); }
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        if (capturedId) {
          const cur = activeProcs.get(capturedId);
          if (cur?.child === child) activeProcs.delete(capturedId);
          onProcessExit('opencode', capturedId, code);
        }
        if (!resolved) {
          resolved = true;
          if (capturedId) {
            resolve({ id: capturedId, turn: String(Date.now()), pid: child.pid, title: taskTitle(text) });
          } else {
            const msg = errBuf.trim() || `OpenCode 启动失败（退出码 ${code ?? 'unknown'}）`;
            reject(Object.assign(new Error(msg), { retryStandalone: !standalone }));
          }
        }
      });
    });
  }

  return {
    id: 'opencode',
    label: RUNNER_META.opencode.label,
    capabilities: RUNNER_META.opencode.capabilities,
    get dataSource() { return dbPath; },
    exists() { return fs.existsSync(dbPath); },
    isActive(id) { return activeProcs.has(id); },
    list({ days = 3, dispatches, query = '', limit } = {}) {
      const db = openDb();
      if (!db) return [];
      const cutoff = Date.now() - Math.max(1, Math.min(90, Number(days) || 3)) * 86400000;
      const q = String(query || '').trim().toLowerCase();
      try {
        const rows = db.prepare('SELECT * FROM session_v2 WHERE time_updated >= ? ORDER BY time_updated DESC LIMIT 200').all(cutoff);
        const out = [];
        const contextLimits = loadOpenCodeContextLimits(process.env, dbPath);
        for (const row of rows) {
          if (dispatches && !dispatches.has(row.id)) continue;
          const msgs = db.prepare('SELECT * FROM session_message WHERE session_id = ? ORDER BY seq ASC, time_created ASC').all(row.id);
          const parts = db.prepare('SELECT * FROM session_part WHERE session_id = ? ORDER BY time_created ASC, ordinal ASC').all(row.id);
          const parsed = parseOpenCodeSession(row, msgs, parts, { active: activeProcs.has(row.id), contextLimits });
          const summary = parsed.summary;
          const customTitle = dispatches?.get(row.id);
          if (customTitle) summary.title = customTitle;
          if (q && !`${summary.title} ${summary.project} ${summary.cwd} ${summary.model} ${summary.id}`.toLowerCase().includes(q)) continue;
          out.push(summary);
          if (limit && out.length >= limit) break;
        }
        return out;
      } catch {
        return [];
      } finally {
        db.close();
      }
    },
    detail(id, { sinceSeq = 0, beforeSeq = 0, maxItems = 120, includeWorkspaceFiles = false } = {}) {
      const parsed = querySession(id);
      if (!parsed) return null;
      let items = parsed.items;
      let omittedBefore = 0;
      if (sinceSeq > 0) {
        items = items.filter((it) => it.seq > sinceSeq);
      } else if (beforeSeq > 0) {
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
        summary: { ...parsed.summary, file: dbPath },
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
      const parsed = querySession(id);
      if (!parsed) return null;
      const meta = parsed.items.find((it) => it.seq === seq);
      if (!meta) return null;
      return { ...meta, full: parsed.fullBySeq.get(seq) ?? meta.preview };
    },
    previewFile(id, targetPath, opts = {}) {
      const parsed = querySession(id);
      if (!parsed) return null;
      const cwd = parsed.summary.cwd;
      if (opts.replyLink) return previewWorkspaceFile(cwd, targetPath);
      return previewSessionFile(cwd, targetPath, parsed.files);
    },
    validateId(id) {
      return typeof id === 'string' && id.trim().length >= 6;
    },
    async startThread({ cwd, text, options = {} }) {
      try {
        return await spawnRun({ cwd, text, options, standalone: false });
      } catch (e) {
        if (e.retryStandalone) return spawnRun({ cwd, text, options, standalone: true });
        throw e;
      }
    },
    async continueThread({ id, cwd, text, options = {} }) {
      try {
        return await spawnRun({ cwd, text, sessionId: id, options, standalone: false });
      } catch (e) {
        if (e.retryStandalone) return spawnRun({ cwd, text, sessionId: id, options, standalone: true });
        throw e;
      }
    },
    stop(id) {
      const entry = activeProcs.get(id);
      if (!entry) return false;
      try { entry.child.kill('SIGTERM'); } catch { /* ignore */ }
      activeProcs.delete(id);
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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { clip, PREVIEW_CHARS, FULL_CHARS, STALE_MS, taskTitle } from '../codex-sessions.mjs';
import { previewSessionFile, toPreviewState } from '../file-preview.mjs';
import { scanWorkspaceFiles } from '../workspace-files.mjs';
import { calcChecklistProgress, cleanIntentSnippet, computeTokenMetrics, deriveExecutionPhase, extractTextProgress, summarizeChecklist } from '../progress.mjs';
import { killProcessGroup } from '../security.mjs';
import { loadOpenCodeContextLimits, lookupContextWindow, RUNNER_META, redactText, resolveBinary } from './registry.mjs';

let cachedDebugDbPath = null;

export function resolveOpenCodeDb(env = process.env) {
  const override = String(env.STACK_AGY_OPENCODE_DB || '').trim();
  if (override) return override;
  if (env === process.env && cachedDebugDbPath !== null) {
    if (cachedDebugDbPath) return cachedDebugDbPath;
  } else if (env === process.env) {
    try {
      const { command, available } = resolveBinary('opencode', 'STACK_AGY_OPENCODE_BIN', env);
      if (available) {
        const out = execFileSync(command, ['debug', 'paths', 'db'], { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (out && path.isAbsolute(out)) {
          cachedDebugDbPath = out;
          return out;
        }
      }
    } catch { /* fallback to XDG path */ }
    cachedDebugDbPath = '';
  }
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

/** WP-5 (FIX-10): 轻量列表摘要，不扫描 session_part，避免 200 会话全量解析拖慢主链路 */
export function buildOpenCodeListSummary(sessionRow, { active = false, now = Date.now(), contextLimits = null } = {}) {
  const cwd = String(sessionRow.directory || '');
  const startedAt = isoFromMs(sessionRow.time_created);
  const lastEventAt = isoFromMs(sessionRow.time_updated || sessionRow.time_created);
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
  }

  const tokensUncached = Number(sessionRow.tokens_input || 0);
  const tokensCached = Number(sessionRow.tokens_cache_read || 0);
  const tokensCacheWrite = Number(sessionRow.tokens_cache_write || 0);
  const tokensOutput = Number(sessionRow.tokens_output || 0);
  const tokensReasoning = Number(sessionRow.tokens_reasoning || 0);
  const tokensInput = tokensUncached + tokensCached + tokensCacheWrite;
  const tokensTotal = tokensInput + tokensOutput + tokensReasoning;
  const elapsedMs = (sessionRow.time_created && sessionRow.time_updated)
    ? Math.max(0, Number(sessionRow.time_updated) - Number(sessionRow.time_created))
    : 0;
  const model = String(sessionRow.model || '');
  const title = String(sessionRow.title || '').trim() || '(无提示词)';
  const tokenMetrics = computeTokenMetrics({
    input: tokensInput,
    cached: tokensCached,
    output: tokensOutput,
    reasoning: tokensReasoning,
    total: tokensTotal,
    genTokens: tokensOutput + tokensReasoning,
    durationMs: 0,
    fallbackDurationMs: elapsedMs,
    reported: tokensTotal > 0
  });

  return {
    id: sessionRow.id,
    runner: 'opencode',
    file: '',
    cwd,
    project: projectBase(cwd),
    source: 'exec',
    originator: 'opencode',
    cliVersion: String(sessionRow.version || ''),
    parentThreadId: String(sessionRow.parent_id || ''),
    agentNickname: String(sessionRow.agent || ''),
    agentPath: String(sessionRow.agent || ''),
    model,
    effort: '',
    sandbox: 'workspace',
    approval: 'policy',
    title: redactText(title),
    status,
    startedAt,
    lastEventAt,
    elapsedMs,
    progress: status === 'completed' ? 100 : null,
    phaseState: deriveExecutionPhase([], {
      status,
      filesTouched: Number(sessionRow.summary_files || 0)
    }),
    turns: 0,
    currentTurnStartedAt: startedAt,
    counts: { commands: 0, failedCommands: 0, fileChanges: 0, mcp: 0, web: 0, messages: 0, subagents: 0, filesTouched: Number(sessionRow.summary_files || 0) },
    tokens: tokenMetrics,
    cost: Number(sessionRow.cost || 0),
    context: tokensInput > 0 ? { used: tokensInput, window: lookupContextWindow(contextLimits, model), sampledAt: lastEventAt } : null,
    compactions: 0,
    steps: 0,
    lastActivity: redactText(title),
    lastActivitySeq: 0,
    finalMessage: '',
    lastAgentMessage: '',
    unsupported: false,
    sizeBytes: 0
  };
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
  let checklist = null;
  let latestReasoning = '';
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
        if (p.type === 'reasoning' && pd.text) {
          const snippet = cleanIntentSnippet(redactText(String(pd.text)));
          if (snippet) latestReasoning = snippet;
          continue;
        }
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
                const cl = summarizeChecklist(list);
                if (ncStatus !== 'failed' && cl) {
                  progress = cl.percent;
                  checklist = cl;
                  progressHits += 1;
                  pushItem({ kind: 'progress', ts: pts, status: ncStatus, title: `${cl.percent}%`, full: '' });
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
            const cl = summarizeChecklist(list);
            if (status !== 'failed' && cl) {
              progress = cl.percent;
              checklist = cl;
              pushItem({ kind: 'progress', ts: pts, status, title: `${cl.percent}%`, full: '' });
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
    sandbox: 'workspace',
    approval: 'policy',
    title: redactText(title),
    status,
    startedAt,
    lastEventAt,
    elapsedMs,
    progress: progress ?? (status === 'completed' ? 100 : null),
    phaseState: deriveExecutionPhase(items, {
      status,
      filesTouched: counts.filesTouched,
      currentIntent: latestReasoning,
      checklist
    }),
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

const VALID_OPENCODE_VARIANTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export function normalizeOpenCodeModelOptions(options = {}) {
  const rawModel = typeof options.model === 'string' ? options.model.trim() : '';
  const rawThinking = typeof options.thinking === 'string' ? options.thinking.trim().toLowerCase() : '';
  let baseModel = rawModel;
  let variant = VALID_OPENCODE_VARIANTS.has(rawThinking) ? rawThinking : '';
  if (rawModel.includes('#')) {
    const hashIdx = rawModel.indexOf('#');
    baseModel = rawModel.slice(0, hashIdx).trim();
    const inlineVariant = rawModel.slice(hashIdx + 1).trim().toLowerCase();
    if (VALID_OPENCODE_VARIANTS.has(inlineVariant) && !variant) variant = inlineVariant;
  }
  const cliModel = baseModel ? (variant ? `${baseModel}#${variant}` : baseModel) : '';
  let modelRef = undefined;
  if (baseModel) {
    const slashIdx = baseModel.indexOf('/');
    modelRef = slashIdx > 0
      ? { providerID: baseModel.slice(0, slashIdx), modelID: baseModel.slice(slashIdx + 1) }
      : baseModel;
  }
  return { baseModel, variant, cliModel, modelRef };
}

/** WP-2 (FIX-20): OpenCode `opencode serve` 轻量 HTTP + SSE 客户端（基于本机 v2.5.1 /openapi.json 实测路由） */
function createOpenCodeServerClient({ bin, onEvent = () => {}, onApprovalRequest = null }) {
  let proc = null;
  let baseUrl = '';
  let authHeader = '';
  let readyPromise = null;
  let sseAbort = null;
  const activeSessionIds = new Set();

  function headers(extra = {}) {
    return {
      ...(authHeader ? { Authorization: authHeader } : {}),
      'Content-Type': 'application/json',
      ...extra
    };
  }

  async function api(method, endpoint, body) {
    await ensureStarted();
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method,
      headers: headers(),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      const err = new Error(`OpenCode API ${method} ${endpoint} 失败 (${res.status}): ${txt.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    const ct = res.headers.get('content-type') || '';
    return ct.includes('json') ? res.json() : res.text();
  }

  function startSse() {
    if (!baseUrl) return;
    sseAbort?.abort();
    sseAbort = new AbortController();
    fetch(`${baseUrl}/api/event`, { headers: headers({ Accept: 'text/event-stream' }), signal: sseAbort.signal })
      .then(async (res) => {
        if (!res.ok || !res.body) return;
        const decoder = new TextDecoder();
        let buf = '';
        for await (const chunk of res.body) {
          buf += decoder.decode(chunk, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop() || '';
          for (const frame of frames) {
            const dataLine = frame.split('\n').find((l) => l.startsWith('data:'));
            if (!dataLine) continue;
            let payload;
            try { payload = JSON.parse(dataLine.slice(5).trim()); } catch { continue; }
            handleSsePayload(payload);
          }
        }
      })
      .catch(() => {});
  }

  function handleSsePayload(ev) {
    const type = String(ev?.type || ev?.event || '');
    const props = ev?.properties || ev?.data || ev || {};
    const sessionId = String(props.sessionID || props.sessionId || props.session?.id || '');
    if (!sessionId) return;

    if (/permission/i.test(type) && props.id) {
      const verdict = typeof onApprovalRequest === 'function'
        ? onApprovalRequest({
            runner: 'opencode',
            sessionId,
            action: props.type === 'edit' ? 'file_write' : 'command',
            command: String(props.command || props.title || ''),
            filePath: String(props.path || props.filePath || '')
          })
        : { decision: 'decline', reason: '默认拒绝' };
      const response = verdict.decision === 'accept' ? 'once' : 'reject';
      api('POST', `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(props.id)}/reply`, { response }).catch(() => {});
      return;
    }

    if (/idle|completed/i.test(type)) {
      activeSessionIds.delete(sessionId);
      onEvent({ runner: 'opencode', sessionId, type: 'turn.completed', payload: { stopReason: type } });
    } else if (/error|failed/i.test(type)) {
      activeSessionIds.delete(sessionId);
      onEvent({ runner: 'opencode', sessionId, type: 'turn.failed', payload: { stopReason: type, error: String(props.error?.message || props.error || '') } });
    } else if (/abort|interrupt/i.test(type)) {
      activeSessionIds.delete(sessionId);
      onEvent({ runner: 'opencode', sessionId, type: 'turn.aborted', payload: { stopReason: type } });
    } else if (/busy|started/i.test(type)) {
      activeSessionIds.add(sessionId);
      onEvent({ runner: 'opencode', sessionId, type: 'turn.started', payload: {} });
    }
  }

  function ensureStarted() {
    if (readyPromise) return readyPromise;
    readyPromise = new Promise((resolve, reject) => {
      const child = spawn(bin, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env
      });
      proc = child;
      let logs = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          readyPromise = null;
          reject(new Error('启动 opencode serve 超时'));
        }
      }, 8000);

      const tryParse = () => {
        if (settled) return;
        const mUrl = /server listening on\s+(http:\/\/[^\s]+)/i.exec(logs);
        if (!mUrl) return;
        const mPwd = /server password\s+(\S+)/i.exec(logs);
        baseUrl = mUrl[1].replace(/\/+$/, '');
        authHeader = mPwd ? `Basic ${Buffer.from(`opencode:${mPwd[1]}`).toString('base64')}` : '';
        settled = true;
        clearTimeout(timer);
        startSse();
        resolve();
      };

      child.stdout.on('data', (d) => { logs += d.toString('utf8'); tryParse(); });
      child.stderr.on('data', (d) => { logs += d.toString('utf8'); tryParse(); });
      child.on('error', (err) => {
        clearTimeout(timer);
        if (!settled) { settled = true; readyPromise = null; reject(err); }
      });
      child.on('close', () => {
        sseAbort?.abort();
        if (proc === child) {
          proc = null;
          baseUrl = '';
          readyPromise = null;
        }
        if (!settled) { settled = true; clearTimeout(timer); reject(new Error('opencode serve 意外退出')); }
      });
    });
    return readyPromise;
  }

  return {
    isActive(id) { return activeSessionIds.has(id); },
    async startSession({ cwd, text, options = {} }) {
      const created = await api('POST', '/api/session', {
        title: taskTitle(text).slice(0, 80),
        directory: cwd
      });
      const id = created?.id || created?.data?.id;
      if (!id) throw new Error('OpenCode serve 未返回会话 ID');
      const { modelRef, variant } = normalizeOpenCodeModelOptions(options);
      await api('POST', `/api/session/${encodeURIComponent(id)}/prompt`, {
        parts: [{ type: 'text', text }],
        ...(modelRef ? { model: modelRef } : {}),
        ...(variant ? { variant } : {}),
        ...(options.agent ? { agent: options.agent } : {})
      });
      activeSessionIds.add(id);
      return { id, turn: String(Date.now()), pid: proc?.pid || null, pgid: proc?.pid || null, procComm: 'opencode', receipt: 'confirmed', title: taskTitle(text) };
    },
    async continueSession({ id, text, options = {} }) {
      const { modelRef, variant } = normalizeOpenCodeModelOptions(options);
      await api('POST', `/api/session/${encodeURIComponent(id)}/prompt`, {
        parts: [{ type: 'text', text }],
        ...(modelRef ? { model: modelRef } : {}),
        ...(variant ? { variant } : {}),
        ...(options.agent ? { agent: options.agent } : {})
      });
      activeSessionIds.add(id);
      return { id, turn: String(Date.now()), pid: proc?.pid || null, pgid: proc?.pid || null, procComm: 'opencode', receipt: 'confirmed' };
    },
    async interrupt(id) {
      activeSessionIds.delete(id);
      try {
        await api('POST', `/api/session/${encodeURIComponent(id)}/interrupt`, {});
        return true;
      } catch (e) {
        if (e?.status === 404) {
          try {
            await api('POST', `/session/${encodeURIComponent(id)}/abort`, {});
            return true;
          } catch { return false; }
        }
        return false;
      }
    },
    async listModels() {
      const res = await api('GET', '/api/model');
      const items = Array.isArray(res?.data) ? res.data : (Array.isArray(res) ? res : []);
      const models = items.map((m) => (m?.providerID && m?.id ? `${m.providerID}/${m.id}` : (m?.id || ''))).filter(Boolean);
      return { runner: 'opencode', defaultModel: '', models: [...new Set(models)] };
    },
    close() {
      sseAbort?.abort();
      if (proc?.pid) killProcessGroup(proc.pid, { expectedComm: 'opencode' });
      proc = null;
      readyPromise = null;
      activeSessionIds.clear();
    }
  };
}

export function createOpenCodeRunner({
  dbPath = resolveOpenCodeDb(),
  getPermissionMode = () => 'workspace',
  onEvent = () => {},
  onApprovalRequest = null,
  command,
  onProcessExit = () => {},
  useServer = true
} = {}) {
  const bin = command || resolveBinary('opencode', 'STACK_AGY_OPENCODE_BIN').command;
  const activeProcs = new Map();
  const listSummaryCache = new Map();
  const server = useServer ? createOpenCodeServerClient({ bin, onEvent, onApprovalRequest }) : null;
  let lastDbError = '';

  function openDb() {
    if (!fs.existsSync(dbPath)) return null;
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      lastDbError = '';
      return db;
    } catch (e) {
      lastDbError = String(e?.message || e);
      return null;
    }
  }

  function querySession(id) {
    const db = openDb();
    if (!db) return null;
    try {
      const row = db.prepare('SELECT * FROM session_v2 WHERE id = ?').get(id);
      if (!row) return null;
      const msgs = db.prepare('SELECT * FROM session_message WHERE session_id = ? ORDER BY seq ASC, time_created ASC').all(id);
      const parts = db.prepare('SELECT * FROM session_part WHERE session_id = ? ORDER BY time_created ASC, ordinal ASC').all(id);
      return parseOpenCodeSession(row, msgs, parts, {
        active: activeProcs.has(id) || Boolean(server?.isActive(id)),
        contextLimits: loadOpenCodeContextLimits(process.env, dbPath)
      });
    } catch (e) {
      lastDbError = String(e?.message || e);
      onEvent({ runner: 'opencode', sessionId: id, type: 'degraded', payload: { reason: `OpenCode DB 解析失败：${lastDbError}` } });
      return null;
    } finally {
      db.close();
    }
  }

  function spawnRunFallback({ cwd, text, sessionId = '', options = {}, standalone = false }) {
    const args = ['run', '--format', 'json'];
    if (standalone) args.push('--standalone');
    if (getPermissionMode() === 'workspace') args.push('--auto');
    if (sessionId) args.push('--session', sessionId);
    else args.push('--title', taskTitle(text).slice(0, 80));
    const { cliModel } = normalizeOpenCodeModelOptions(options);
    if (cliModel) args.push('--model', cliModel);
    if (options.agent) args.push('--agent', String(options.agent));
    if (options.worktree) args.push('--worktree');
    args.push(text);

    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
      let resolved = false;
      let capturedId = sessionId;
      let errBuf = '';

      const finish = (id, receiptKind) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        if (id) activeProcs.set(id, { child, pid: child.pid, startedAt: Date.now() });
        resolve({
          id,
          turn: String(Date.now()),
          pid: child.pid,
          pgid: child.pid,
          procComm: 'opencode',
          receipt: receiptKind,
          title: taskTitle(text)
        });
      };

      const timer = setTimeout(() => {
        if (resolved) return;
        if (capturedId) finish(capturedId, 'assumed');
        else {
          resolved = true;
          reject(Object.assign(new Error('等待 OpenCode 返回会话 ID 超时。'), { uncertain: true }));
        }
      }, 15000);

      if (sessionId) {
        // FIX-22: 续轮 CLI 降级模式下，未收到确认事件前标记为 assumed（落 uncertain 待对账）
        setTimeout(() => { if (!resolved && child.exitCode === null) finish(sessionId, 'assumed'); }, 400);
      }

      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        if (!capturedId) {
          const found = extractSessionIdFromJsonLine(line);
          if (found) {
            capturedId = found;
            finish(found, 'confirmed');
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
            resolve({ id: capturedId, turn: String(Date.now()), pid: child.pid, pgid: child.pid, procComm: 'opencode', receipt: 'confirmed', title: taskTitle(text) });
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
    capabilities: { ...RUNNER_META.opencode.capabilities },
    get dataSource() { return dbPath; },
    get degradedReason() { return lastDbError; },
    exists() { return fs.existsSync(dbPath); },
    isActive(id) { return activeProcs.has(id) || Boolean(server?.isActive(id)); },
    // FIX-10: 列表不扫描 session_part，改用 session_v2 轻量摘要 + 缓存
    list({ days = 3, dispatches, onlyDispatched = false, query = '', limit } = {}) {
      const optionsOnlyDispatched = Boolean(onlyDispatched);
      const db = openDb();
      if (!db) return [];
      const cutoff = Date.now() - Math.max(1, Math.min(90, Number(days) || 3)) * 86400000;
      const q = String(query || '').trim().toLowerCase();
      try {
        const rows = db.prepare('SELECT * FROM session_v2 WHERE time_updated >= ? ORDER BY time_updated DESC LIMIT 200').all(cutoff);
        const out = [];
        const contextLimits = loadOpenCodeContextLimits(process.env, dbPath);
        for (const row of rows) {
          const isDispatched = Boolean(dispatches?.has(row.id));
          if (dispatches && optionsOnlyDispatched) {
            if (!isDispatched) continue;
          }
          const active = activeProcs.has(row.id) || Boolean(server?.isActive(row.id));
          const stamp = `${row.time_updated}:${row.time_busy}:${row.time_idle}:${active}`;
          let summary = listSummaryCache.get(row.id)?.stamp === stamp ? { ...listSummaryCache.get(row.id).summary } : null;
          if (!summary) {
            summary = buildOpenCodeListSummary(row, { active, contextLimits });
            listSummaryCache.set(row.id, { stamp, summary });
          }
          summary.dispatchedBy = isDispatched ? 'antigravity' : 'local';
          const customTitle = dispatches?.get(row.id);
          if (customTitle) summary.title = customTitle;
          if (q && !`${summary.title} ${summary.project} ${summary.cwd} ${summary.model} ${summary.id}`.toLowerCase().includes(q)) continue;
          out.push(summary);
          if (limit && out.length >= limit) break;
        }
        return out;
      } catch (e) {
        lastDbError = String(e?.message || e);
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
      // FIX-02: 传参修正为 [{ cwd, intervals: [[startMs, endMs]] }] 并标注 source:'workspace'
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
    // FIX-01: 适配 toPreviewState 并统一走 previewSessionFile
    previewFile(id, targetPath, opts = {}) {
      const parsed = querySession(id);
      if (!parsed) return null;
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
      return typeof id === 'string' && id.trim().length >= 6;
    },
    async listModels() {
      if (server) {
        try {
          const res = await server.listModels();
          if (res.models.length) return res;
        } catch { /* fallback to CLI */ }
      }
      return { runner: 'opencode', defaultModel: '', models: [] };
    },
    async startThread({ cwd, text, options = {} }) {
      if (server) {
        try {
          return await server.startSession({ cwd, text, options });
        } catch {
          // 降级回退到 CLI
        }
      }
      try {
        return await spawnRunFallback({ cwd, text, options, standalone: false });
      } catch (e) {
        if (e.retryStandalone) return spawnRunFallback({ cwd, text, options, standalone: true });
        throw e;
      }
    },
    async continueThread({ id, cwd, text, options = {} }) {
      if (server) {
        try {
          return await server.continueSession({ id, text, options });
        } catch {
          // 降级回退到 CLI
        }
      }
      try {
        return await spawnRunFallback({ cwd, text, sessionId: id, options, standalone: false });
      } catch (e) {
        if (e.retryStandalone) return spawnRunFallback({ cwd, text, sessionId: id, options, standalone: true });
        throw e;
      }
    },
    async stop(id) {
      if (server?.isActive(id)) {
        const ok = await server.interrupt(id);
        if (ok) return true;
      }
      const entry = activeProcs.get(id);
      if (!entry) return false;
      activeProcs.delete(id);
      return killProcessGroup(entry.pid, { expectedComm: 'opencode' });
    },
    close() {
      server?.close();
      for (const { pid } of activeProcs.values()) {
        killProcessGroup(pid, { expectedComm: 'opencode' });
      }
      activeProcs.clear();
    }
  };
}

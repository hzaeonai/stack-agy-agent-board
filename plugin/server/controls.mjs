import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { taskTitle } from './codex-sessions.mjs';
import { isValidRunner, RUNNER_IDS } from './runners/registry.mjs';
import { createTaskStore } from './task-store.mjs';
import {
  createTaskWorktree,
  diffTaskWorktree,
  evaluateApproval,
  inspectTaskWorktree,
  isGitRepository,
  isProcessAlive,
  killProcessGroup,
  mergeTaskWorktree,
  removeTaskWorktree,
  resolveSecurityConfig,
  validateAllowedCwd
} from './security.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const modes = new Set(['solo', 'parallel', 'review']);
const terminal = new Set(['completed', 'aborted', 'failed']);

function parseOptions(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

function normTaskKey(raw) {
  return typeof raw === 'string' ? raw.trim().slice(0, 128) : '';
}

export function createControls({
  dataDir,
  runners,
  external,
  defaultCwd = process.cwd(),
  interval = 3000,
  getInjectProgressHint = () => false,
  taskStore: injectedTaskStore,
  securityConfig: injectedSecurity,
  env = process.env
}) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const security = injectedSecurity || resolveSecurityConfig(env, defaultCwd);
  const taskStore = injectedTaskStore || createTaskStore(dataDir);

  const file = path.join(dataDir, 'dispatch.sqlite');
  const db = new DatabaseSync(file);
  try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS tasks(
      runner TEXT NOT NULL DEFAULT 'codex',
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      cwd TEXT NOT NULL,
      worktree_path TEXT NOT NULL DEFAULT '',
      task_key TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(runner, id)
    );
    CREATE TABLE IF NOT EXISTS commands(
      key TEXT PRIMARY KEY,
      runner TEXT NOT NULL DEFAULT 'codex',
      thread TEXT,
      previous TEXT,
      action TEXT NOT NULL,
      cwd TEXT NOT NULL,
      text TEXT NOT NULL,
      mode TEXT NOT NULL,
      options TEXT NOT NULL DEFAULT '{}',
      pid INTEGER,
      receipt TEXT NOT NULL DEFAULT 'confirmed',
      state TEXT NOT NULL,
      turn TEXT,
      error TEXT,
      stamp INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS pending_runner_thread
      ON commands(runner, thread) WHERE state IN ('sending','queued','uncertain');
    CREATE TABLE IF NOT EXISTS agents(
      runner TEXT NOT NULL DEFAULT 'codex',
      parent TEXT NOT NULL,
      child TEXT NOT NULL,
      title TEXT,
      state TEXT,
      note TEXT,
      PRIMARY KEY(runner, parent, child)
    );`);

  // 兼容旧版 dispatch.sqlite 增量列
  for (const sql of [
    "ALTER TABLE tasks ADD COLUMN worktree_path TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE tasks ADD COLUMN worktree_branch TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE tasks ADD COLUMN base_cwd TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE tasks ADD COLUMN task_key TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE commands ADD COLUMN receipt TEXT NOT NULL DEFAULT 'confirmed'"
  ]) {
    try { db.exec(sql); } catch { /* column already exists */ }
  }
  try {
    db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_lookup_key ON tasks(runner, task_key, created_at DESC)');
  } catch { /* ignore index creation failure */ }

  function normRealpath(p) {
    if (!p || typeof p !== 'string') return '';
    try { return fs.realpathSync(p); } catch { return path.resolve(p); }
  }

  function pathsOverlap(a, b) {
    if (!a || !b) return false;
    const ra = normRealpath(a);
    const rb = normRealpath(b);
    if (ra === rb) return true;
    const relAB = path.relative(ra, rb);
    const relBA = path.relative(rb, ra);
    return (Boolean(relAB) && !relAB.startsWith('..') && !path.isAbsolute(relAB))
      || (Boolean(relBA) && !relBA.startsWith('..') && !path.isAbsolute(relBA));
  }

  function checkCwdConflicts(targetCwd) {
    const resolved = normRealpath(targetCwd || defaultCwd);
    const gitRepo = isGitRepository(resolved);
    const conflicts = [];
    const seen = new Set();
    const worktreeRoot = normRealpath(path.join(dataDir, 'worktrees'));

    for (const r of RUNNER_IDS) {
      const drv = runners[r];
      if (!drv?.list) continue;
      let list = [];
      try { list = drv.list({ days: 2, onlyDispatched: false }) || []; } catch { list = []; }
      for (const s of list) {
        if (s.status !== 'running' && !drv.isActive?.(s.id)) continue;
        const stored = taskStore.getSession(r, s.id);
        const effCwd = s.cwd || stored?.cwd || '';
        if (!effCwd) continue;
        const normEff = normRealpath(effCwd);
        // 独立 worktree 内的任务不会与主目录冲突
        if (stored?.worktree_path && normRealpath(stored.worktree_path) === normEff) continue;
        if (normEff.startsWith(worktreeRoot + path.sep)) continue;
        if (pathsOverlap(resolved, normEff)) {
          const k = `${r}:${s.id}`;
          if (seen.has(k)) continue;
          seen.add(k);
          conflicts.push({
            runner: r,
            id: s.id,
            title: s.title || stored?.title || '(运行中任务)',
            cwd: effCwd,
            startedAt: s.startedAt || ''
          });
        }
      }
    }
    return { targetCwd: resolved, isGitRepo: gitRepo, conflicts };
  }

  function listQueuedCwdTasks() {
    return db.prepare("SELECT key, runner, cwd, text, mode, options, stamp FROM commands WHERE state='queued_cwd' ORDER BY stamp ASC, rowid ASC").all()
      .map((r) => ({
        key: r.key,
        runner: r.runner,
        cwd: r.cwd,
        project: path.basename((r.cwd || '').replace(/\/+$/, '')) || r.cwd,
        title: taskTitle(r.text),
        text: r.text,
        mode: r.mode,
        createdAt: new Date(r.stamp).toISOString()
      }));
  }

  function withdrawQueued(key) {
    const row = get(key);
    if (!row || row.state !== 'queued_cwd') throw Error('排队任务已启动或不存在。');
    db.prepare("UPDATE commands SET state='withdrawn' WHERE key=? AND state='queued_cwd'").run(key);
    return { ok: true, key, text: row.text, cwd: row.cwd, runner: row.runner };
  }

  function getTaskWorktreeMeta(runner, id) {
    const taskRow = db.prepare('SELECT cwd, worktree_path, worktree_branch, base_cwd FROM tasks WHERE runner=? AND id=?').get(runner, id);
    const stored = taskStore.getSession(runner, id);
    const worktreePath = taskRow?.worktree_path || stored?.worktree_path || '';
    const worktreeBranch = taskRow?.worktree_branch || stored?.worktree_branch || '';
    const baseCwd = taskRow?.base_cwd || stored?.base_cwd || '';
    return { worktreePath, worktreeBranch, baseCwd };
  }

  function worktreeAction({ runner, id, action = 'status', force = false }) {
    const meta = getTaskWorktreeMeta(runner, id);
    if (!meta.worktreePath) {
      return { ok: false, exists: false, message: '该任务未在独立 Git Worktree 中运行。' };
    }
    const repoDir = meta.baseCwd || defaultCwd;
    if (action === 'status') {
      return { ok: true, ...inspectTaskWorktree(repoDir, meta.worktreePath, meta.worktreeBranch), baseCwd: repoDir };
    }
    if (action === 'diff') {
      return diffTaskWorktree(repoDir, meta.worktreePath, meta.worktreeBranch);
    }
    if (action === 'merge') {
      return mergeTaskWorktree(repoDir, meta.worktreePath, meta.worktreeBranch);
    }
    if (action === 'cleanup') {
      const res = removeTaskWorktree(repoDir, meta.worktreePath, { branchName: meta.worktreeBranch, force: Boolean(force) });
      if (res.removed) {
        db.prepare("UPDATE tasks SET worktree_path='', worktree_branch='' WHERE runner=? AND id=?").run(runner, id);
        taskStore.upsertSessionMeta(runner, id, { worktreePath: '', worktreeBranch: '' }, 'event');
      }
      return res;
    }
    return { ok: false, message: `不支持的 Worktree 操作：${String(action)}` };
  }

  function projectDir(input, fallback = '') {
    const target = (typeof input === 'string' && input.trim()) ? input.trim() : fallback;
    return validateAllowedCwd(target, security);
  }

  const get = (key) => db.prepare('SELECT * FROM commands WHERE key=?').get(key);
  const pending = (runner, id) => db.prepare(
    "SELECT * FROM (SELECT * FROM commands WHERE runner=? AND thread=? ORDER BY stamp DESC,rowid DESC LIMIT 1) WHERE state IN ('queued','sending','uncertain','failed')"
  ).get(runner, id);
  const ourTurn = (runner, id, turn) => !!turn && !!db.prepare(
    "SELECT 1 FROM commands WHERE runner=? AND thread=? AND turn=? AND state='sent' AND action!='steer'"
  ).get(runner, id, turn);

  function tasks(runner) {
    if (runner) {
      return new Map(db.prepare('SELECT id, title FROM tasks WHERE runner=?').all(runner).map((r) => [r.id, r.title]));
    }
    const out = { codex: new Map(), opencode: new Map(), pi: new Map() };
    for (const r of db.prepare('SELECT runner, id, title FROM tasks').all()) {
      if (out[r.runner]) out[r.runner].set(r.id, r.title);
    }
    return out;
  }

  function listTaskRows(runner) {
    return runner
      ? db.prepare('SELECT * FROM tasks WHERE runner=? ORDER BY created_at DESC').all(runner)
      : db.prepare('SELECT * FROM tasks ORDER BY created_at DESC').all();
  }

  function findTaskByKey(runner, cwd, rawTaskKey) {
    const key = normTaskKey(rawTaskKey);
    if (!key || !isValidRunner(runner)) return null;
    const drv = runners[runner];
    const targetCwd = normRealpath(cwd || defaultCwd);
    const rows = db.prepare(
      'SELECT runner, id, title, cwd, base_cwd, worktree_path, task_key, created_at FROM tasks WHERE runner=? AND task_key=? ORDER BY created_at DESC, rowid DESC LIMIT 20'
    ).all(runner, key);
    for (const row of rows) {
      if (drv?.validateId && !drv.validateId(row.id)) continue;
      const rowBase = normRealpath(row.base_cwd || row.cwd);
      const rowCwd = normRealpath(row.cwd);
      if (rowBase === targetCwd || rowCwd === targetCwd) {
        return {
          runner: row.runner,
          id: row.id,
          title: row.title,
          cwd: row.cwd,
          baseCwd: row.base_cwd || '',
          taskKey: row.task_key,
          createdAt: row.created_at
        };
      }
    }
    return null;
  }

  function recordAgent(runner, parent, child, title, status, note) {
    if (!uuid.test(child || '') || child === parent) return;
    db.prepare(`INSERT INTO agents(runner,parent,child,title,state,note) VALUES(?,?,?,?,?,?)
      ON CONFLICT(runner,parent,child) DO UPDATE SET
      title=coalesce(nullif(excluded.title,''),agents.title),
      state=coalesce(nullif(excluded.state,''),agents.state),
      note=coalesce(nullif(excluded.note,''),agents.note)`).run(
      runner, parent, child, String(title || '').slice(0, 160), String(status || ''), String(note || '').slice(0, 1000)
    );
  }

  // WP-1 (FIX-25): TaskService 是 TaskStore 的唯一写库者
  function ingestEvent(rawEvent, source = 'event') {
    const ev = taskStore.applyEvent(rawEvent, source);
    if (!ev) return null;
    if (source === 'event' && ev.sessionId && ['turn.started', 'turn.completed', 'turn.aborted', 'turn.failed', 'session.started'].includes(ev.type)) {
      // 事件到达时，将同会话的 uncertain 命令对账升级为 sent
      const turnId = ev.turnId || String(ev.payload?.turnId || '');
      if (turnId) {
        db.prepare("UPDATE commands SET state='sent', receipt='confirmed', turn=coalesce(nullif(turn,''), ?), error=NULL WHERE runner=? AND thread=? AND state='uncertain'")
          .run(turnId, ev.runner, ev.sessionId);
      } else {
        db.prepare("UPDATE commands SET state='sent', receipt='confirmed', error=NULL WHERE runner=? AND thread=? AND state='uncertain'")
          .run(ev.runner, ev.sessionId);
      }
    }
    return ev;
  }

  // WP-3 (FIX-26): 统一审批网关入口，评估并落 audit 表
  function handleApprovalRequest({ runner, sessionId = '', turnId = '', action = 'command', command = '', filePath = '', cwd = '' }) {
    ingestEvent({
      runner,
      sessionId,
      turnId,
      type: 'permission.requested',
      payload: { action, target: command || filePath || '', decision: 'requested', source: 'runner' }
    }, 'event');
    const verdict = evaluateApproval({
      permissionMode: security.permissionMode,
      action,
      command,
      filePath,
      cwd,
      allowedRoots: security.allowedRoots
    });
    ingestEvent({
      runner,
      sessionId,
      turnId,
      type: 'permission.resolved',
      payload: {
        action,
        target: command || filePath || '',
        decision: verdict.decision,
        reason: verdict.reason,
        source: verdict.source
      }
    }, 'event');
    return verdict;
  }

  function onCodexEvent(method, params = {}) {
    const { threadId, item, turn, turnId } = params;
    if (threadId && method === 'thread/started') {
      ingestEvent({ runner: 'codex', sessionId: threadId, type: 'session.started', payload: { status: 'running' } });
    } else if (threadId && method === 'turn/started') {
      ingestEvent({ runner: 'codex', sessionId: threadId, turnId: turn?.id || turnId || '', type: 'turn.started', payload: {} });
    } else if (threadId && method === 'turn/completed') {
      const st = turn?.status || params.status || 'completed';
      const type = st === 'interrupted' || st === 'aborted' ? 'turn.aborted' : st === 'failed' ? 'turn.failed' : 'turn.completed';
      ingestEvent({
        runner: 'codex',
        sessionId: threadId,
        turnId: turn?.id || turnId || '',
        type,
        payload: { stopReason: st, error: turn?.error?.message || params.error?.message || '' }
      });
    }
    if (!threadId || method !== 'item/completed' || !item) return;
    if (!db.prepare("SELECT 1 FROM commands WHERE runner='codex' AND thread=?").get(threadId)) return;
    if (item.type === 'collabAgentToolCall') {
      for (const child of item.receiverThreadIds || []) {
        const agent = item.agentsStates?.[child];
        if ((item.tool === 'spawnAgent' && item.status === 'completed') ||
          db.prepare("SELECT 1 FROM agents WHERE runner='codex' AND parent=? AND child=?").get(threadId, child)) {
          recordAgent('codex', threadId, child, item.tool === 'spawnAgent' ? item.prompt : '', agent?.status || '', agent?.message);
        }
      }
    } else if (item.type === 'subAgentActivity' && item.agentThreadId) {
      recordAgent('codex', threadId, item.agentThreadId, item.agentPath, item.kind, item.message);
    }
  }

  // WP-4 (FIX-08): 启动时 adopt 持久化进程，检查存活状态
  function adoptProcesses() {
    for (const row of taskStore.listActiveProcessSessions()) {
      if (!row.pid) continue;
      if (!isProcessAlive(row.pid)) {
        ingestEvent({
          runner: row.runner,
          sessionId: row.id,
          type: 'degraded',
          payload: { status: 'stale', reason: '进程已退出（服务重启对账）' }
        });
      }
    }
  }
  adoptProcesses();

  function reconcile(runner, id) {
    const drv = runners[runner];
    if (!drv?.deliveryEvidence) return;
    const evidence = drv.deliveryEvidence(id);
    if (!evidence) return;
    for (const row of db.prepare("SELECT key FROM commands WHERE runner=? AND thread=? AND state IN ('uncertain','sending')").all(runner, id)) {
      const turn = evidence.receipts.get(row.key);
      if (turn) db.prepare("UPDATE commands SET state='sent',receipt='confirmed',turn=?,error=NULL WHERE key=?").run(turn, row.key);
    }
    for (const agent of evidence.agents || []) recordAgent(runner, id, agent.child, agent.title, agent.state, agent.note);
  }

  function state(runner, id, detail) {
    reconcile(runner, id);
    const drv = runners[runner];
    const stored = taskStore.getSession(runner, id);
    const last = detail?.turns?.at(-1);
    const activeByProc = Boolean(drv?.isActive?.(id)) || Boolean(stored?.pid && isProcessAlive(stored.pid));
    const activeByEvent = stored?.source === 'event' && stored?.status === 'running';
    const active = activeByProc || activeByEvent || last?.status === 'running';

    const head = db.prepare("SELECT turn FROM commands WHERE runner=? AND thread=? AND state='sent' AND action!='steer' ORDER BY stamp DESC LIMIT 1").get(runner, id);
    // FIX-14: ahead 判定改能力位 turnStrict，不再硬编码 runner === 'codex'
    const turnStrict = Boolean(drv?.capabilities?.turnStrict);
    const ahead = Boolean(head?.turn && head.turn !== last?.id && !detail?.turns?.some((t) => t.id === head.turn) && turnStrict);
    const turn = ahead ? head.turn : last?.id || head?.turn || '';
    const canSteer = Boolean(drv?.capabilities?.steer);
    const action = (ahead || active) ? (canSteer && ourTurn(runner, id, turn) ? 'steer' : 'queue') : 'resume';
    const cmd = pending(runner, id);
    const agents = db.prepare('SELECT child,title,state,note FROM agents WHERE runner=? AND parent=? ORDER BY rowid').all(runner, id);
    if (runner === 'codex' && drv) {
      for (const agent of agents) {
        if (!uuid.test(agent.child)) continue;
        const child = drv.detail(agent.child, { maxItems: 0 });
        if (child?.summary.parentThreadId === id) {
          agent.title = child.summary.agentPath || child.summary.agentNickname || agent.title;
          agent.note = String(child.summary.finalMessage || child.summary.lastAgentMessage || agent.note || '').slice(0, 1600);
          if (child.summary.status !== 'idle') agent.state = child.summary.status;
        }
      }
    }
    return {
      runner,
      action,
      turn,
      canStop: Boolean(active && (drv?.capabilities?.stop || stored?.pid)),
      pending: cmd ? { key: cmd.key, state: cmd.state, text: cmd.text, mode: cmd.mode, error: cmd.error } : null,
      agents,
      audit: taskStore.listAudit({ runner, sessionId: id, limit: 20 })
    };
  }

  function receipt(row) {
    if (row.state === 'failed') throw Error(row.error);
    if (row.state === 'uncertain') {
      if (row.receipt === 'assumed') {
        return { runner: row.runner, id: row.thread, state: 'uncertain', receipt: 'assumed', turn: row.turn };
      }
      throw Error(row.error);
    }
    if (row.state === 'sending') throw Error('该指令正在等待回执，请稍后重试。');
    if (row.state === 'withdrawn') throw Error('该排队指令已撤回。');
    return { runner: row.runner, id: row.thread, state: row.state, receipt: row.receipt || 'confirmed', turn: row.turn };
  }

  async function deliver(cmd) {
    const drv = runners[cmd.runner];
    if (!drv) throw Error(`未知执行器：${cmd.runner}`);
    let id = cmd.thread;
    let sendingTurn = false;
    const options = parseOptions(cmd.options);
    const execText = cmd.text;
    let execCwd = cmd.cwd;
    let worktreePath = '';
    let worktreeBranch = '';
    const baseCwd = cmd.cwd;

    // FIX-05: 三端通用 git worktree 具名分支隔离
    if (cmd.action === 'new' && options.worktree && !drv.handlesOwnWorktree) {
      const wt = createTaskWorktree(cmd.cwd, dataDir, cmd.key, cmd.runner);
      execCwd = wt.worktreePath;
      worktreePath = wt.worktreePath;
      worktreeBranch = wt.branchName;
    }

    try {
      let res;
      if (cmd.action === 'new') {
        sendingTurn = true;
        res = await drv.startThread({ cwd: execCwd, mode: cmd.mode, text: execText, key: cmd.key, options });
        id = res.id;
        const rcpt = res.receipt === 'assumed' ? 'assumed' : 'confirmed';
        // FIX-22: assumed 一律落 uncertain，不得落 sent
        const cmdState = rcpt === 'confirmed' ? 'sent' : 'uncertain';
        const taskKey = normTaskKey(options.taskKey);
        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare('UPDATE commands SET thread=?,pid=?,receipt=?,state=?,turn=?,error=? WHERE key=?')
            .run(id, res.pid || null, rcpt, cmdState, res.turn || '', rcpt === 'assumed' ? '回执待事件对账确认' : null, cmd.key);
          db.prepare('INSERT OR REPLACE INTO tasks(runner,id,title,cwd,worktree_path,worktree_branch,base_cwd,task_key,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(
            cmd.runner, id, taskTitle(cmd.text), execCwd, worktreePath, worktreeBranch, worktreePath ? baseCwd : '', taskKey, Date.now()
          );
          db.exec('COMMIT');
        } catch (e) { db.exec('ROLLBACK'); throw Object.assign(e, { uncertain: true }); }

        if (rcpt === 'confirmed') {
          ingestEvent({
            runner: cmd.runner,
            sessionId: id,
            turnId: res.turn || '',
            type: 'session.started',
            payload: {
              title: taskTitle(cmd.text),
              cwd: execCwd,
              status: 'running',
              pid: res.pid || null,
              pgid: res.pgid || res.pid || null,
              procComm: res.procComm || cmd.runner,
              worktreePath,
              worktreeBranch,
              baseCwd: worktreePath ? baseCwd : ''
            }
          }, 'event');
          if (res.turn) {
            ingestEvent({ runner: cmd.runner, sessionId: id, turnId: res.turn, type: 'turn.started', payload: {} }, 'event');
          }
        } else {
          // assumed 回执不伪造权威事件，仅落进程元数据供重启 adopt 与中止，等待真实事件对账升级
          taskStore.upsertSessionMeta(cmd.runner, id, {
            title: taskTitle(cmd.text),
            cwd: execCwd,
            status: 'running',
            pid: res.pid || null,
            pgid: res.pgid || res.pid || null,
            procComm: res.procComm || cmd.runner,
            worktreePath,
            worktreeBranch,
            baseCwd: worktreePath ? baseCwd : ''
          }, 'backfill');
        }
      } else {
        sendingTurn = true;
        res = await drv.continueThread({ id, cwd: execCwd, previous: cmd.previous, action: cmd.action, mode: cmd.mode, text: execText, key: cmd.key, options });
        const rcpt = res.receipt === 'assumed' ? 'assumed' : 'confirmed';
        const cmdState = rcpt === 'confirmed' ? 'sent' : 'uncertain';
        const taskKey = normTaskKey(options.taskKey);
        db.prepare('UPDATE commands SET pid=?,receipt=?,state=?,turn=?,error=? WHERE key=?')
          .run(res.pid || null, rcpt, cmdState, res.turn || '', rcpt === 'assumed' ? '回执待事件对账确认' : null, cmd.key);
        if (taskKey) {
          db.prepare('UPDATE tasks SET task_key=? WHERE runner=? AND id=?').run(taskKey, cmd.runner, id);
        }
        if (rcpt === 'confirmed') {
          ingestEvent({
            runner: cmd.runner,
            sessionId: id,
            turnId: res.turn || '',
            type: 'turn.started',
            payload: { pid: res.pid || null }
          }, 'event');
        }
      }
      return receipt(get(cmd.key));
    } catch (e) {
      const uncertain = sendingTurn && e.uncertain;
      const tid = id || e.threadId;
      if (uncertain && tid && cmd.action === 'new') {
        db.prepare('INSERT OR IGNORE INTO tasks(runner,id,title,cwd,worktree_path,task_key,created_at) VALUES(?,?,?,?,?,?,?)').run(
          cmd.runner, tid, taskTitle(cmd.text), execCwd, worktreePath, normTaskKey(options.taskKey), Date.now()
        );
      }
      db.prepare('UPDATE commands SET state=?,error=? WHERE key=?').run(uncertain ? 'uncertain' : 'failed', String(e.message), cmd.key);
      throw e;
    }
  }

  async function send(args) {
    const runner = isValidRunner(args.runner) ? args.runner : 'codex';
    const drv = runners[runner];
    if (!drv) throw Error(`不支持的执行器：${runner}`);
    const { key, id = '', action, turn = '', mode = 'solo', options = {} } = args;
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    if (!uuid.test(key) || !text || text.length > 24000 || !modes.has(mode)) throw Error('请填写有效指令（最多 24000 字）。');

    const old = get(key);
    if (old) {
      if (old.runner !== runner || old.text !== text || old.mode !== mode || old.action !== action || old.previous !== turn || (id && old.thread !== id)) {
        throw Error('请求标识已用于其他指令。');
      }
      if (old.thread) reconcile(runner, old.thread);
      const current = get(key);
      if (current.state !== 'failed') return receipt(current);
    }

    let cwd;
    if (action === 'new') {
      cwd = projectDir(args.cwd, defaultCwd);
    } else {
      const extMap = external?.()?.[runner] || new Map();
      if (!drv.validateId(id) || !(tasks(runner).has(id) || extMap.has(id))) throw Error('只能继续当前看板或 Antigravity 发起的任务。');
      const detail = drv.detail(id, { maxItems: 0 });
      const taskRow = db.prepare('SELECT cwd FROM tasks WHERE runner=? AND id=?').get(runner, id);
      const effectiveCwd = detail?.summary?.cwd || taskRow?.cwd || defaultCwd;
      const control = state(runner, id, detail);
      if (action === 'steer' && !drv.capabilities.steer) throw Error(`${drv.label} 不支持本轮中途补充，请改为下一轮排队。`);
      if (detail && detail.turns.length && control.action !== action && !(action === 'queue' && control.action === 'steer')) {
        throw Error('轮次状态已变化，请刷新后发送。');
      }
      cwd = projectDir(effectiveCwd, defaultCwd);
    }

    if (old) db.prepare("DELETE FROM commands WHERE key=? AND state='failed'").run(key);
    // 同目录并发串行排队策略：当显式请求 conflictPolicy='queue' 且同目录已有运行中任务时，进入 queued_cwd 队列
    const shouldQueueCwd = action === 'new' && !options?.worktree && options?.conflictPolicy === 'queue'
      && checkCwdConflicts(cwd).conflicts.length > 0;
    const initState = shouldQueueCwd ? 'queued_cwd' : (action === 'queue' ? 'queued' : 'sending');
    try {
      db.prepare('INSERT INTO commands(key,runner,thread,previous,action,cwd,text,mode,options,state,stamp) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(key, runner, id || null, turn, action, cwd, text, mode, JSON.stringify(options || {}), initState, Date.now());
    } catch (e) {
      if (/UNIQUE constraint/.test(e.message)) throw Error('已有待处理指令，请刷新后查看。');
      throw e;
    }
    if (shouldQueueCwd) {
      return { runner, id: '', key, state: 'queued_cwd', receipt: 'queued_cwd', cwd };
    }
    return action === 'queue' ? receipt(get(key)) : deliver(get(key));
  }

  function withdraw(runner, id, key) {
    reconcile(runner, id);
    const row = get(key);
    if (!row || row.runner !== runner || row.thread !== id || !['queued', 'failed', 'uncertain'].includes(row.state)) {
      throw Error('指令已经送出或正在交接，请刷新任务。');
    }
    if (!db.prepare("UPDATE commands SET state='withdrawn' WHERE key=? AND state IN ('queued','failed','uncertain')").run(key).changes) {
      throw Error('指令状态已变化。');
    }
    return { text: row.text, mode: row.mode };
  }

  async function stop(runner, id) {
    const drv = runners[runner];
    const stored = taskStore.getSession(runner, id);
    const head = db.prepare("SELECT turn FROM commands WHERE runner=? AND thread=? AND state='sent' ORDER BY stamp DESC LIMIT 1").get(runner, id);
    let stopped = false;
    if (drv?.stop) {
      stopped = Boolean(await drv.stop(id, { turnId: head?.turn || '' }));
    }
    if (!stopped && stored?.pid) {
      stopped = killProcessGroup(stored.pid, { expectedComm: stored.proc_comm || runner });
    }
    if (stopped) {
      ingestEvent({
        runner,
        sessionId: id,
        turnId: head?.turn || '',
        type: 'turn.aborted',
        payload: { stopReason: 'user_aborted' }
      });
      ingestEvent({
        runner,
        sessionId: id,
        type: 'session.ended',
        payload: { status: 'aborted', stopReason: 'user_aborted' }
      });
    }
    return { stopped };
  }

  async function tick() {
    for (const { runner, thread } of db.prepare("SELECT DISTINCT runner, thread FROM commands WHERE state='uncertain' AND thread IS NOT NULL").all()) {
      reconcile(runner, thread);
    }
    for (const cmd of db.prepare("SELECT * FROM commands WHERE state='queued'").all()) {
      const drv = runners[cmd.runner];
      if (!drv) continue;
      if (drv.isActive?.(cmd.thread)) continue;
      const stored = taskStore.getSession(cmd.runner, cmd.thread);
      if (stored?.pid && isProcessAlive(stored.pid)) continue;
      const detail = drv.detail(cmd.thread, { maxItems: 0 });
      const last = detail?.turns?.at(-1);
      if (last && !terminal.has(last.status)) continue;
      if (drv.capabilities?.turnStrict && last && cmd.previous && last.id !== cmd.previous) {
        db.prepare("UPDATE commands SET state='failed',error=? WHERE key=? AND state='queued'").run('原任务已开启其他轮次，请取回草稿核对后再发。', cmd.key);
        continue;
      }
      const claimed = db.prepare("UPDATE commands SET state='sending',stamp=? WHERE key=? AND state='queued'").run(Date.now(), cmd.key);
      if (claimed.changes) {
        try { await deliver(cmd); } catch { /* persisted */ }
      }
    }
    for (const cmd of db.prepare("SELECT * FROM commands WHERE state='queued_cwd' ORDER BY stamp ASC, rowid ASC").all()) {
      if (checkCwdConflicts(cmd.cwd).conflicts.length > 0) continue;
      const claimed = db.prepare("UPDATE commands SET state='sending',stamp=? WHERE key=? AND state='queued_cwd'").run(Date.now(), cmd.key);
      if (claimed.changes) {
        try { await deliver(cmd); } catch { /* persisted */ }
      }
    }
    db.prepare("UPDATE commands SET state='uncertain',error=? WHERE state='sending' AND stamp<?")
      .run('执行器未返回明确回执，请核对日志后重新编辑。', Date.now() - 120000);
  }

  const timer = setInterval(() => tick().catch((e) => console.error(e.message)), interval);
  timer.unref();

  return {
    security,
    taskStore,
    tasks,
    listTaskRows,
    findTaskByKey,
    checkCwdConflicts,
    listQueuedCwdTasks,
    withdrawQueued,
    getTaskWorktreeMeta,
    worktreeAction,
    state,
    send,
    withdraw,
    stop,
    tick,
    ingestEvent,
    handleApprovalRequest,
    onCodexEvent,
    close() {
      clearInterval(timer);
      for (const drv of Object.values(runners)) drv.close?.();
      db.close();
      if (!injectedTaskStore) taskStore.close();
    }
  };
}

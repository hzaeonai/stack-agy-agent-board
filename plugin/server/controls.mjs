import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { taskTitle } from './codex-sessions.mjs';
import { appendProgressHint } from './progress.mjs';
import { isValidRunner } from './runners/registry.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const modes = new Set(['solo', 'parallel', 'review']);
const terminal = new Set(['completed', 'aborted', 'failed']);

function projectDir(input, fallback = '') {
  const target = (typeof input === 'string' && input.trim()) ? input.trim() : fallback;
  if (!target || !path.isAbsolute(target)) throw Error('请输入项目的绝对路径。');
  const dir = fs.realpathSync(target);
  if (!fs.statSync(dir).isDirectory()) throw Error('项目路径必须是目录。');
  return dir;
}

function parseOptions(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

export function createControls({ dataDir, runners, external, defaultCwd = process.cwd(), interval = 3000, getInjectProgressHint = () => false }) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, 'dispatch.sqlite');
  const db = new DatabaseSync(file);
  fs.chmodSync(file, 0o600);
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS tasks(
      runner TEXT NOT NULL DEFAULT 'codex',
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      cwd TEXT NOT NULL,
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

  function onCodexEvent(method, { threadId, item }) {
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

  function reconcile(runner, id) {
    const drv = runners[runner];
    if (!drv?.deliveryEvidence) return;
    const evidence = drv.deliveryEvidence(id);
    if (!evidence) return;
    for (const row of db.prepare("SELECT key FROM commands WHERE runner=? AND thread=? AND state IN ('uncertain','sending')").all(runner, id)) {
      const turn = evidence.receipts.get(row.key);
      if (turn) db.prepare("UPDATE commands SET state='sent',turn=?,error=NULL WHERE key=?").run(turn, row.key);
    }
    for (const agent of evidence.agents || []) recordAgent(runner, id, agent.child, agent.title, agent.state, agent.note);
  }

  function state(runner, id, detail) {
    reconcile(runner, id);
    const drv = runners[runner];
    const last = detail?.turns?.at(-1);
    const active = last?.status === 'running' || Boolean(drv?.isActive?.(id));
    const head = db.prepare("SELECT turn FROM commands WHERE runner=? AND thread=? AND state='sent' AND action!='steer' ORDER BY stamp DESC LIMIT 1").get(runner, id);
    const ahead = Boolean(head?.turn && head.turn !== last?.id && !detail?.turns?.some((t) => t.id === head.turn) && runner === 'codex');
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
      canStop: Boolean(active && drv?.capabilities?.stop),
      pending: cmd ? { key: cmd.key, state: cmd.state, text: cmd.text, mode: cmd.mode, error: cmd.error } : null,
      agents
    };
  }

  function receipt(row) {
    if (row.state === 'failed' || row.state === 'uncertain') throw Error(row.error);
    if (row.state === 'sending') throw Error('该指令正在等待回执，请稍后重试。');
    if (row.state === 'withdrawn') throw Error('该排队指令已撤回。');
    return { runner: row.runner, id: row.thread, state: row.state, turn: row.turn };
  }

  async function deliver(cmd) {
    const drv = runners[cmd.runner];
    if (!drv) throw Error(`未知执行器：${cmd.runner}`);
    let id = cmd.thread;
    let sendingTurn = false;
    const options = parseOptions(cmd.options);
    // 只在交给底层 runner 的指令上注入进度提示；commands.text 与 tasks.title 始终保留用户原文。
    const execText = appendProgressHint(cmd.text, Boolean(getInjectProgressHint()));
    try {
      let res;
      if (cmd.action === 'new') {
        sendingTurn = true;
        res = await drv.startThread({ cwd: cmd.cwd, mode: cmd.mode, text: execText, key: cmd.key, options });
        id = res.id;
        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare("UPDATE commands SET thread=?,pid=?,state='sent',turn=?,error=NULL WHERE key=?").run(id, res.pid || null, res.turn, cmd.key);
          db.prepare('INSERT OR REPLACE INTO tasks(runner,id,title,cwd,created_at) VALUES(?,?,?,?,?)').run(
            cmd.runner, id, taskTitle(cmd.text), cmd.cwd, Date.now()
          );
          db.exec('COMMIT');
        } catch (e) { db.exec('ROLLBACK'); throw Object.assign(e, { uncertain: true }); }
      } else {
        sendingTurn = true;
        res = await drv.continueThread({ id, cwd: cmd.cwd, previous: cmd.previous, action: cmd.action, mode: cmd.mode, text: execText, key: cmd.key, options });
        db.prepare("UPDATE commands SET pid=?,state='sent',turn=?,error=NULL WHERE key=?").run(res.pid || null, res.turn, cmd.key);
      }
      return receipt(get(cmd.key));
    } catch (e) {
      const uncertain = sendingTurn && e.uncertain;
      const tid = id || e.threadId;
      if (uncertain && tid && cmd.action === 'new') {
        db.prepare('INSERT OR IGNORE INTO tasks(runner,id,title,cwd,created_at) VALUES(?,?,?,?,?)').run(
          cmd.runner, tid, taskTitle(cmd.text), cmd.cwd, Date.now()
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
    try {
      db.prepare('INSERT INTO commands(key,runner,thread,previous,action,cwd,text,mode,options,state,stamp) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(key, runner, id || null, turn, action, cwd, text, mode, JSON.stringify(options || {}), action === 'queue' ? 'queued' : 'sending', Date.now());
    } catch (e) {
      if (/UNIQUE constraint/.test(e.message)) throw Error('已有待处理指令，请刷新后查看。');
      throw e;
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

  function stop(runner, id) {
    const drv = runners[runner];
    if (!drv?.stop) return { stopped: false };
    return { stopped: Boolean(drv.stop(id)) };
  }

  async function tick() {
    for (const { runner, thread } of db.prepare("SELECT DISTINCT runner, thread FROM commands WHERE state='uncertain' AND thread IS NOT NULL").all()) {
      reconcile(runner, thread);
    }
    for (const cmd of db.prepare("SELECT * FROM commands WHERE state='queued'").all()) {
      const drv = runners[cmd.runner];
      if (!drv) continue;
      if (drv.isActive?.(cmd.thread)) continue;
      const detail = drv.detail(cmd.thread, { maxItems: 0 });
      const last = detail?.turns?.at(-1);
      if (last && !terminal.has(last.status)) continue;
      if (cmd.runner === 'codex' && last && cmd.previous && last.id !== cmd.previous) {
        db.prepare("UPDATE commands SET state='failed',error=? WHERE key=? AND state='queued'").run('原任务已开启其他轮次，请取回草稿核对后再发。', cmd.key);
        continue;
      }
      const claimed = db.prepare("UPDATE commands SET state='sending',stamp=? WHERE key=? AND state='queued'").run(Date.now(), cmd.key);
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
    tasks,
    listTaskRows,
    state,
    send,
    withdraw,
    stop,
    tick,
    onCodexEvent,
    close() {
      clearInterval(timer);
      for (const drv of Object.values(runners)) drv.close?.();
      db.close();
    }
  };
}

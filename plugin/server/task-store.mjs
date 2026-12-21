// WP-1 (FIX-25) & WP-3 (FIX-26) & WP-4 (FIX-08): 单一真源 TaskStore（sqlite WAL）与统一事件模型。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redactText } from './redact.mjs';

export const EVENT_TYPES = new Set([
  'session.started',
  'session.ended',
  'turn.started',
  'turn.completed',
  'turn.aborted',
  'turn.failed',
  'item.upserted',
  'permission.requested',
  'permission.resolved',
  'usage.updated',
  'context.updated',
  'progress.updated',
  'model.changed',
  'degraded'
]);

export function normalizeEvent(raw = {}) {
  const type = EVENT_TYPES.has(raw.type) ? raw.type : 'item.upserted';
  return {
    ts: Number.isFinite(Number(raw.ts)) ? Number(raw.ts) : Date.now(),
    runner: String(raw.runner || 'codex'),
    sessionId: String(raw.sessionId || ''),
    turnId: String(raw.turnId || ''),
    type,
    payload: raw.payload && typeof raw.payload === 'object' ? raw.payload : {}
  };
}

export function createTaskStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, 'tasks.sqlite');
  const db = new DatabaseSync(file);
  try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }

  db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS sessions(
      runner TEXT NOT NULL,
      id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      cwd TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'idle',
      source TEXT NOT NULL DEFAULT 'event',
      stop_reason TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      effort TEXT NOT NULL DEFAULT '',
      progress INTEGER,
      started_at INTEGER NOT NULL DEFAULT 0,
      last_event_at INTEGER NOT NULL DEFAULT 0,
      pid INTEGER,
      pgid INTEGER,
      proc_comm TEXT NOT NULL DEFAULT '',
      worktree_path TEXT NOT NULL DEFAULT '',
      worktree_branch TEXT NOT NULL DEFAULT '',
      base_cwd TEXT NOT NULL DEFAULT '',
      degraded_reason TEXT NOT NULL DEFAULT '',
      last_activity TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(runner, id)
    );
    CREATE TABLE IF NOT EXISTS turns(
      runner TEXT NOT NULL,
      session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      turn_number INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'running',
      source TEXT NOT NULL DEFAULT 'event',
      started_at INTEGER NOT NULL DEFAULT 0,
      ended_at INTEGER NOT NULL DEFAULT 0,
      stop_reason TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(runner, session_id, turn_id)
    );
    CREATE TABLE IF NOT EXISTS items(
      runner TEXT NOT NULL,
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      turn_id TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'other',
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      full TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      ts INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'event',
      meta TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY(runner, session_id, seq)
    );
    CREATE TABLE IF NOT EXISTS usage(
      runner TEXT NOT NULL,
      session_id TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      cost REAL NOT NULL DEFAULT 0,
      context_used INTEGER,
      context_window INTEGER,
      sampled_at INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'event',
      PRIMARY KEY(runner, session_id)
    );
    CREATE TABLE IF NOT EXISTS audit(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      runner TEXT NOT NULL,
      session_id TEXT NOT NULL DEFAULT '',
      turn_id TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL DEFAULT '',
      target TEXT NOT NULL DEFAULT '',
      decision TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'policy'
    );
    CREATE INDEX IF NOT EXISTS audit_session_idx ON audit(runner, session_id, ts DESC);
  `);
  for (const sql of [
    "ALTER TABLE sessions ADD COLUMN worktree_branch TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE sessions ADD COLUMN base_cwd TEXT NOT NULL DEFAULT ''"
  ]) {
    try { db.exec(sql); } catch { /* column exists */ }
  }

  function getSession(runner, id) {
    return db.prepare('SELECT * FROM sessions WHERE runner=? AND id=?').get(runner, id) || null;
  }

  function listSessions({ runner = 'all', days = 3, limit = 200 } = {}) {
    const cutoff = Date.now() - Math.max(1, Math.min(90, Number(days) || 3)) * 86400000;
    if (runner && runner !== 'all') {
      return db.prepare(
        'SELECT * FROM sessions WHERE runner=? AND (last_event_at >= ? OR started_at >= ?) ORDER BY last_event_at DESC LIMIT ?'
      ).all(runner, cutoff, cutoff, limit);
    }
    return db.prepare(
      'SELECT * FROM sessions WHERE last_event_at >= ? OR started_at >= ? ORDER BY last_event_at DESC LIMIT ?'
    ).all(cutoff, cutoff, limit);
  }

  function listActiveProcessSessions() {
    return db.prepare("SELECT * FROM sessions WHERE pid IS NOT NULL AND status IN ('running','idle')").all();
  }

  function upsertSessionMeta(runner, id, patch = {}, source = 'event') {
    const existing = getSession(runner, id);
    // 规则：backfill 不得覆盖已有 event 写入的权威状态
    const isBackfillBlocked = source === 'backfill' && existing && existing.source === 'event';
    const now = Date.now();
    if (!existing) {
      db.prepare(`INSERT INTO sessions(
        runner, id, title, cwd, status, source, stop_reason, error, model, effort, progress,
        started_at, last_event_at, pid, pgid, proc_comm, worktree_path, worktree_branch, base_cwd, degraded_reason, last_activity
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        runner,
        id,
        redactText(patch.title || ''),
        String(patch.cwd || ''),
        String(patch.status || 'idle'),
        source,
        String(patch.stopReason || ''),
        redactText(patch.error || ''),
        String(patch.model || ''),
        String(patch.effort || ''),
        patch.progress != null ? Number(patch.progress) : null,
        Number(patch.startedAt || now),
        Number(patch.lastEventAt || now),
        patch.pid ?? null,
        patch.pgid ?? null,
        String(patch.procComm || ''),
        String(patch.worktreePath || ''),
        String(patch.worktreeBranch || ''),
        String(patch.baseCwd || ''),
        String(patch.degradedReason || ''),
        redactText(patch.lastActivity || '')
      );
      return getSession(runner, id);
    }

    const nextStatus = isBackfillBlocked ? existing.status : (patch.status ?? existing.status);
    const nextSource = existing.source === 'event' || source === 'event' ? 'event' : 'backfill';
    const nextStopReason = isBackfillBlocked ? existing.stop_reason : (patch.stopReason !== undefined ? String(patch.stopReason) : existing.stop_reason);
    const nextError = isBackfillBlocked ? existing.error : (patch.error !== undefined ? redactText(patch.error) : existing.error);
    const nextProgress = isBackfillBlocked
      ? existing.progress
      : (patch.progress !== undefined ? (patch.progress == null ? null : Number(patch.progress)) : existing.progress);

    db.prepare(`UPDATE sessions SET
      title=?, cwd=?, status=?, source=?, stop_reason=?, error=?, model=?, effort=?, progress=?,
      started_at=?, last_event_at=?, pid=?, pgid=?, proc_comm=?, worktree_path=?, worktree_branch=?, base_cwd=?, degraded_reason=?, last_activity=?
      WHERE runner=? AND id=?`).run(
      patch.title ? redactText(patch.title) : existing.title,
      patch.cwd ? String(patch.cwd) : existing.cwd,
      nextStatus,
      nextSource,
      nextStopReason,
      nextError,
      patch.model ? String(patch.model) : existing.model,
      patch.effort ? String(patch.effort) : existing.effort,
      nextProgress,
      existing.started_at || Number(patch.startedAt || now),
      Math.max(existing.last_event_at || 0, Number(patch.lastEventAt || now)),
      patch.pid !== undefined ? patch.pid : existing.pid,
      patch.pgid !== undefined ? patch.pgid : existing.pgid,
      patch.procComm !== undefined ? String(patch.procComm) : existing.proc_comm,
      patch.worktreePath !== undefined ? String(patch.worktreePath) : existing.worktree_path,
      patch.worktreeBranch !== undefined ? String(patch.worktreeBranch) : (existing.worktree_branch || ''),
      patch.baseCwd !== undefined ? String(patch.baseCwd) : (existing.base_cwd || ''),
      patch.degradedReason !== undefined ? String(patch.degradedReason) : existing.degraded_reason,
      patch.lastActivity ? redactText(patch.lastActivity) : existing.last_activity,
      runner,
      id
    );
    return getSession(runner, id);
  }

  function recordAudit({ ts = Date.now(), runner, sessionId = '', turnId = '', action = '', target = '', decision = '', reason = '', source = 'policy' }) {
    db.prepare(`INSERT INTO audit(ts, runner, session_id, turn_id, action, target, decision, reason, source)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(
      Number(ts),
      String(runner || ''),
      String(sessionId || ''),
      String(turnId || ''),
      String(action || ''),
      redactText(String(target || '')).slice(0, 1000),
      String(decision || ''),
      redactText(String(reason || '')).slice(0, 500),
      String(source || 'policy')
    );
  }

  function listAudit({ runner, sessionId, limit = 50 } = {}) {
    if (runner && sessionId) {
      return db.prepare('SELECT * FROM audit WHERE runner=? AND session_id=? ORDER BY ts DESC, id DESC LIMIT ?')
        .all(runner, sessionId, limit);
    }
    if (runner) {
      return db.prepare('SELECT * FROM audit WHERE runner=? ORDER BY ts DESC, id DESC LIMIT ?')
        .all(runner, limit);
    }
    return db.prepare('SELECT * FROM audit ORDER BY ts DESC, id DESC LIMIT ?').all(limit);
  }

  function upsertUsage(runner, sessionId, data = {}, source = 'event') {
    const existing = db.prepare('SELECT * FROM usage WHERE runner=? AND session_id=?').get(runner, sessionId);
    if (source === 'backfill' && existing && existing.source === 'event') return existing;
    const now = Number(data.sampledAt || Date.now());
    const next = {
      input: data.input ?? existing?.input_tokens ?? 0,
      cached: data.cached ?? existing?.cached_tokens ?? 0,
      output: data.output ?? existing?.output_tokens ?? 0,
      reasoning: data.reasoning ?? existing?.reasoning_tokens ?? 0,
      total: data.total ?? existing?.total_tokens ?? 0,
      cost: data.cost ?? existing?.cost ?? 0,
      contextUsed: data.contextUsed !== undefined ? data.contextUsed : (existing?.context_used ?? null),
      contextWindow: data.contextWindow !== undefined ? data.contextWindow : (existing?.context_window ?? null)
    };
    db.prepare(`INSERT INTO usage(
      runner, session_id, input_tokens, cached_tokens, output_tokens, reasoning_tokens, total_tokens,
      cost, context_used, context_window, sampled_at, source
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(runner, session_id) DO UPDATE SET
      input_tokens=excluded.input_tokens,
      cached_tokens=excluded.cached_tokens,
      output_tokens=excluded.output_tokens,
      reasoning_tokens=excluded.reasoning_tokens,
      total_tokens=excluded.total_tokens,
      cost=excluded.cost,
      context_used=coalesce(excluded.context_used, usage.context_used),
      context_window=coalesce(excluded.context_window, usage.context_window),
      sampled_at=excluded.sampled_at,
      source=CASE WHEN usage.source='event' THEN 'event' ELSE excluded.source END`).run(
      runner, sessionId,
      Number(next.input) || 0,
      Number(next.cached) || 0,
      Number(next.output) || 0,
      Number(next.reasoning) || 0,
      Number(next.total) || 0,
      Number(next.cost) || 0,
      next.contextUsed != null ? Number(next.contextUsed) : null,
      next.contextWindow != null ? Number(next.contextWindow) : null,
      now,
      source
    );
    return db.prepare('SELECT * FROM usage WHERE runner=? AND session_id=?').get(runner, sessionId);
  }

  function getUsage(runner, sessionId) {
    return db.prepare('SELECT * FROM usage WHERE runner=? AND session_id=?').get(runner, sessionId) || null;
  }

  function getTurns(runner, sessionId) {
    return db.prepare('SELECT * FROM turns WHERE runner=? AND session_id=? ORDER BY turn_number ASC, started_at ASC').all(runner, sessionId);
  }

  function getItems(runner, sessionId, { sinceSeq = 0, limit = 120 } = {}) {
    if (sinceSeq > 0) {
      return db.prepare('SELECT * FROM items WHERE runner=? AND session_id=? AND seq > ? ORDER BY seq ASC LIMIT ?')
        .all(runner, sessionId, sinceSeq, limit);
    }
    return db.prepare('SELECT * FROM items WHERE runner=? AND session_id=? ORDER BY seq ASC LIMIT ?')
      .all(runner, sessionId, limit);
  }

  function applyEvent(rawEvent, source = 'event') {
    const ev = normalizeEvent(rawEvent);
    if (!ev.runner || !ev.sessionId) return null;
    const p = ev.payload;

    if (ev.type === 'session.started') {
      upsertSessionMeta(ev.runner, ev.sessionId, {
        title: p.title,
        cwd: p.cwd,
        status: p.status || 'running',
        model: p.model,
        effort: p.effort,
        startedAt: ev.ts,
        lastEventAt: ev.ts,
        pid: p.pid,
        pgid: p.pgid,
        procComm: p.procComm,
        worktreePath: p.worktreePath,
        worktreeBranch: p.worktreeBranch,
        baseCwd: p.baseCwd
      }, source);
    } else if (ev.type === 'session.ended') {
      upsertSessionMeta(ev.runner, ev.sessionId, {
        status: p.status || 'completed',
        stopReason: p.stopReason || p.reason || '',
        error: p.error || '',
        lastEventAt: ev.ts,
        pid: null,
        pgid: null
      }, source);
    } else if (ev.type === 'turn.started') {
      const turnId = ev.turnId || String(p.turnId || ev.ts);
      const count = db.prepare('SELECT COUNT(*) AS c FROM turns WHERE runner=? AND session_id=?').get(ev.runner, ev.sessionId)?.c || 0;
      db.prepare(`INSERT OR REPLACE INTO turns(runner, session_id, turn_id, turn_number, status, source, started_at, ended_at, stop_reason, error)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
        ev.runner, ev.sessionId, turnId, Number(p.turnNumber || count + 1), 'running', source, ev.ts, 0, '', ''
      );
      upsertSessionMeta(ev.runner, ev.sessionId, { status: 'running', lastEventAt: ev.ts }, source);
    } else if (ev.type === 'turn.completed' || ev.type === 'turn.aborted' || ev.type === 'turn.failed') {
      const status = ev.type === 'turn.completed' ? 'completed' : ev.type === 'turn.aborted' ? 'aborted' : 'failed';
      const turnId = ev.turnId || String(p.turnId || '');
      if (turnId) {
        const existingTurn = db.prepare('SELECT * FROM turns WHERE runner=? AND session_id=? AND turn_id=?').get(ev.runner, ev.sessionId, turnId);
        if (!(source === 'backfill' && existingTurn?.source === 'event')) {
          db.prepare(`INSERT OR REPLACE INTO turns(runner, session_id, turn_id, turn_number, status, source, started_at, ended_at, stop_reason, error)
            VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
            ev.runner, ev.sessionId, turnId,
            existingTurn?.turn_number || 1,
            status,
            source,
            existingTurn?.started_at || ev.ts,
            ev.ts,
            String(p.stopReason || p.reason || ''),
            redactText(p.error || '')
          );
        }
      }
      upsertSessionMeta(ev.runner, ev.sessionId, {
        status,
        stopReason: p.stopReason || p.reason || '',
        error: p.error || '',
        lastEventAt: ev.ts,
        ...(status === 'completed' ? { progress: 100 } : {})
      }, source);
    } else if (ev.type === 'item.upserted') {
      const maxRow = db.prepare('SELECT MAX(seq) AS m FROM items WHERE runner=? AND session_id=?').get(ev.runner, ev.sessionId);
      const seq = Number.isSafeInteger(p.seq) && p.seq > 0 ? p.seq : ((maxRow?.m || 0) + 1);
      const existingItem = db.prepare('SELECT source FROM items WHERE runner=? AND session_id=? AND seq=?').get(ev.runner, ev.sessionId, seq);
      if (!(source === 'backfill' && existingItem?.source === 'event')) {
        const title = redactText(p.title || '');
        const preview = redactText(p.preview || '');
        const full = redactText(p.full || '');
        db.prepare(`INSERT OR REPLACE INTO items(runner, session_id, seq, turn_id, kind, title, preview, full, status, ts, source, meta)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          ev.runner, ev.sessionId, seq, ev.turnId, String(p.kind || 'other'), title, preview, full,
          String(p.status || ''), ev.ts, source, JSON.stringify(p.meta || {})
        );
        if (title) {
          upsertSessionMeta(ev.runner, ev.sessionId, { lastActivity: title, lastEventAt: ev.ts }, source);
        }
      }
    } else if (ev.type === 'permission.requested' || ev.type === 'permission.resolved') {
      recordAudit({
        ts: ev.ts,
        runner: ev.runner,
        sessionId: ev.sessionId,
        turnId: ev.turnId,
        action: p.action || ev.type,
        target: p.target || p.command || p.path || '',
        decision: p.decision || (ev.type === 'permission.requested' ? 'requested' : ''),
        reason: p.reason || '',
        source: p.source || 'policy'
      });
      upsertSessionMeta(ev.runner, ev.sessionId, { lastEventAt: ev.ts }, source);
    } else if (ev.type === 'usage.updated') {
      upsertUsage(ev.runner, ev.sessionId, { ...p, sampledAt: ev.ts }, source);
      upsertSessionMeta(ev.runner, ev.sessionId, { lastEventAt: ev.ts }, source);
    } else if (ev.type === 'context.updated') {
      upsertUsage(ev.runner, ev.sessionId, { contextUsed: p.used, contextWindow: p.window, sampledAt: ev.ts }, source);
      upsertSessionMeta(ev.runner, ev.sessionId, { lastEventAt: ev.ts }, source);
    } else if (ev.type === 'progress.updated') {
      const pct = Number(p.percent);
      if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
        upsertSessionMeta(ev.runner, ev.sessionId, {
          progress: Math.round(pct),
          lastActivity: p.stage ? `${Math.round(pct)}% · ${p.stage}` : `${Math.round(pct)}%`,
          lastEventAt: ev.ts
        }, source);
      }
    } else if (ev.type === 'model.changed') {
      upsertSessionMeta(ev.runner, ev.sessionId, { model: p.model, effort: p.effort, lastEventAt: ev.ts }, source);
    } else if (ev.type === 'degraded') {
      upsertSessionMeta(ev.runner, ev.sessionId, {
        status: p.status || 'stale',
        degradedReason: p.reason || 'degraded',
        lastEventAt: ev.ts
      }, source);
    }
    return ev;
  }

  return {
    file,
    getSession,
    listSessions,
    listActiveProcessSessions,
    upsertSessionMeta,
    applyEvent,
    recordAudit,
    listAudit,
    upsertUsage,
    getUsage,
    getTurns,
    getItems,
    close() {
      try { db.close(); } catch { /* ignore */ }
    }
  };
}

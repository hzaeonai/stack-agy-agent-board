// 关联 Antigravity 对话中通过 run_command 发起的 Codex / OpenCode / Pi 任务。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveOpenCodeDb } from './runners/opencode.mjs';
import { listRolloutFiles, resolveCodexHome } from './codex-sessions.mjs';

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const codexPlainId = new RegExp('OpenAI Codex[^\\x00]{0,1400}?\\bsession id:\\s*(' + UUID + ')', 'i');
const codexJsonId = new RegExp('"type"\\s*:\\s*"thread\\.started"\\s*,\\s*"thread_id"\\s*:\\s*"(' + UUID + ')"', 'i');
const opencodeIdRe = /\b(ses_[A-Za-z0-9_-]{8,})\b/;
const piArgIdRe = new RegExp('(?:--session-id|--session)\\s+(' + UUID + ')', 'i');

function extractCliFlagValue(cmd, flag) {
  const re = new RegExp(`(?:^|\\s)${flag}(?:=|\\s+)(?:"((?:\\\\.|[^"\\\\])*)"|'([^']*)'|([^\\s;|&]+))`);
  const m = re.exec(cmd);
  if (!m) return '';
  if (m[1] !== undefined) return m[1].replace(/\\(["\\$`])/g, '$1').trim();
  return (m[2] ?? m[3] ?? '').trim();
}

function detectRunnerFromCmd(cmd) {
  const trimmed = cmd.trim();
  if (/(?:^|[;&|]\s*|\n\s*|\s\/[\w./-]*\/)(?:[\w./-]*\/)?codex\s+exec\b/.test(trimmed)) return 'codex';
  if (/(?:^|[;&|]\s*|\n\s*|\s\/[\w./-]*\/)(?:[\w./-]*\/)?opencode\s+run\b/.test(trimmed)) return 'opencode';
  if (/(?:^|[;&|]\s*|\n\s*|\s\/[\w./-]*\/)(?:[\w./-]*\/)?pi\s+(?:[^\n]*?(?:-p\b|--print\b|--mode\s+json\b))/.test(trimmed)) return 'pi';
  return '';
}

function launchId(runner, cmd, output) {
  if (runner === 'codex') return (codexPlainId.exec(output)?.[1] || codexJsonId.exec(output)?.[1] || '').toLowerCase();
  if (runner === 'opencode') return opencodeIdRe.exec(output)?.[1] || opencodeIdRe.exec(cmd)?.[1] || '';
  if (runner === 'pi') return (piArgIdRe.exec(cmd)?.[1] || '').toLowerCase();
  return '';
}

function readLaunch(payload) {
  const text = Buffer.from(payload).toString('utf8');
  if (!text.includes('run_command')) return null;
  const command = text.match(/"CommandLine"\s*:\s*("(?:\\.|[^"\\])*")/);
  if (!command) return null;
  let cmd;
  try { cmd = JSON.parse(command[1]); } catch { return null; }
  const runner = detectRunnerFromCmd(cmd);
  if (!runner) return null;
  const output = text.slice(command.index + command[0].length);
  const id = launchId(runner, cmd, output);
  const label = text.match(/"toolSummary"\s*:\s*("(?:\\.|[^"\\])*")/);
  let title = '';
  try {
    title = label ? JSON.parse(label[1]).replace(/^(?:后台运行|启动|调用|运行)\s*(?:Codex|OpenCode|Pi)\s*(?:执行\s*)?/i, '').trim() : '';
  } catch { /* optional title */ }
  const ocTitle = runner === 'opencode' ? extractCliFlagValue(cmd, '--title') : '';
  const logMatch = output.match(/Log:\s*file:\/\/([^\s\n\r]+)/);
  const logPath = logMatch ? logMatch[1].trim() : '';
  const redirMatch = cmd.match(/(?:^|\s)>{1,2}\s*(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/);
  const redirectPath = (redirMatch?.[1] || redirMatch?.[2] || redirMatch?.[3] || '').trim();
  return { runner, cmd, id, title: title.slice(0, 72), ocTitle, logPath, redirectPath };
}

export function readDispatch(payload) {
  const launch = readLaunch(payload);
  return launch?.id ? { runner: launch.runner, id: launch.id, title: launch.title } : null;
}

function readTaskLogId(runner, cmd, file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    if (!fs.fstatSync(fd).isFile()) return '';
    const head = Buffer.alloc(65536);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    return launchId(runner, cmd, head.toString('utf8', 0, n));
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readOpenCodeSessions(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return [];
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    return db.prepare('SELECT id, title, directory, time_created FROM session_v2 ORDER BY time_created DESC LIMIT 500').all();
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function matchOpenCodeSession(launch, logFile, sessions, usedIds) {
  const stat = fs.statSync(logFile, { throwIfNoEntry: false });
  const logTs = stat ? (stat.birthtimeMs || stat.ctimeMs || stat.mtimeMs || 0) : 0;

  if (launch.ocTitle) {
    const candidates = sessions.filter((s) => !usedIds.has(s.id) && String(s.title || '').trim() === launch.ocTitle);
    if (candidates.length === 1) return candidates[0].id;
    if (candidates.length > 1) {
      if (logTs > 0) {
        candidates.sort((a, b) => Math.abs((a.time_created || 0) - logTs) - Math.abs((b.time_created || 0) - logTs));
      }
      return candidates[0].id;
    }
  }

  if (logTs > 0) {
    const nearby = sessions.filter((s) => !usedIds.has(s.id) && s.time_created >= logTs - 15000 && s.time_created <= logTs + 60000);
    if (nearby.length === 1) return nearby[0].id;
    if (nearby.length > 1) {
      const byDir = nearby.filter((s) => s.directory && launch.cmd.includes(s.directory));
      if (byDir.length === 1) return byDir[0].id;
      const pool = byDir.length ? byDir : nearby;
      pool.sort((a, b) => Math.abs((a.time_created || 0) - logTs) - Math.abs((b.time_created || 0) - logTs));
      return pool[0].id;
    }
  }
  return '';
}

function readCodexRolloutMeta(codexHome) {
  const sessionsDir = path.join(codexHome, 'sessions');
  if (!fs.existsSync(sessionsDir)) return [];
  const files = listRolloutFiles(sessionsDir, { days: 7 });
  const out = [];
  for (const f of files.slice(0, 200)) {
    let cwd = '';
    let createdMs = f.mtimeMs || 0;
    try {
      const fd = fs.openSync(f.file, 'r');
      try {
        const buf = Buffer.alloc(2048);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        const firstLine = buf.toString('utf8', 0, n).split('\n')[0];
        const parsed = JSON.parse(firstLine);
        const p = parsed?.payload || {};
        cwd = String(p.cwd || '');
        const ts = Date.parse(p.timestamp || parsed?.timestamp || '');
        if (Number.isFinite(ts) && ts > 0) createdMs = ts;
      } finally { fs.closeSync(fd); }
    } catch { /* ignore malformed head */ }
    out.push({ id: f.id, cwd, time_created: createdMs });
  }
  return out;
}

function matchCodexSession(launch, logFile, sessions, usedIds) {
  const stat = fs.statSync(logFile, { throwIfNoEntry: false });
  const logTs = stat ? (stat.birthtimeMs || stat.ctimeMs || stat.mtimeMs || 0) : 0;
  if (logTs <= 0) return '';
  const nearby = sessions.filter((s) => !usedIds.has(s.id) && s.time_created >= logTs - 15000 && s.time_created <= logTs + 60000);
  if (nearby.length === 1) return nearby[0].id;
  if (nearby.length > 1) {
    const byDir = nearby.filter((s) => s.cwd && launch.cmd.includes(s.cwd));
    const pool = byDir.length ? byDir : nearby;
    pool.sort((a, b) => Math.abs((a.time_created || 0) - logTs) - Math.abs((b.time_created || 0) - logTs));
    return pool[0].id;
  }
  return '';
}

export function createDispatchIndex(directory = path.join(os.homedir(), '.gemini', 'antigravity', 'conversations'), opencodeDbPath = resolveOpenCodeDb(), { ttlMs = 1000, codexHome = resolveCodexHome() } = {}) {
  const databases = new Map();
  const brain = path.join(directory, '..', 'brain');
  let lastResult = null;
  let lastAt = 0;
  return () => {
    const now = Date.now();
    if (lastResult && ttlMs > 0 && now - lastAt < ttlMs) return lastResult;
    const result = { codex: new Map(), opencode: new Map(), pi: new Map() };
    const unresolvedOpenCode = [];
    const unresolvedCodex = [];
    let entries;
    try { entries = fs.readdirSync(directory); } catch (error) { if (error.code === 'ENOENT') return result; throw error; }
    for (const name of entries.filter((f) => /^[a-f0-9-]{36}\.db$/i.test(f))) {
      const file = path.join(directory, name);
      const stamp = [file, file + '-wal'].map((f) => {
        const stat = fs.statSync(f, { throwIfNoEntry: false });
        return stat ? [stat.mtimeMs, stat.size, stat.ino].join(':') : '';
      }).join('/');
      let cached = databases.get(file);
      if (cached?.stamp !== stamp) {
        const db = new DatabaseSync(file, { readOnly: true });
        try {
          const rows = db.prepare(`SELECT idx, step_payload FROM steps
            WHERE instr(step_payload, CAST('run_command' AS BLOB)) > 0
            AND (instr(step_payload, CAST('codex' AS BLOB)) > 0
              OR instr(step_payload, CAST('opencode' AS BLOB)) > 0
              OR instr(step_payload, CAST('pi ' AS BLOB)) > 0)`);
          const launches = [];
          for (const row of rows.all()) {
            const launch = readLaunch(row.step_payload);
            if (launch) launches.push({ ...launch, step: row.idx });
          }
          cached = { stamp, launches };
          databases.set(file, cached);
        } catch (error) {
          if (!String(error.message).includes('no such table: steps')) throw error;
          cached = { stamp, launches: [] };
          databases.set(file, cached);
        } finally { db.close(); }
      }
      const taskLogs = path.join(brain, path.basename(name, '.db'), '.system_generated', 'tasks');
      for (const launch of cached.launches) {
        const logFile = launch.logPath || path.join(taskLogs, 'task-' + launch.step + '.log');
        const id = launch.id
          || readTaskLogId(launch.runner, launch.cmd, logFile)
          || (launch.redirectPath && path.isAbsolute(launch.redirectPath) ? readTaskLogId(launch.runner, launch.cmd, launch.redirectPath) : '');
        if (id && result[launch.runner]) result[launch.runner].set(id, launch.title);
        else if (!id && launch.runner === 'opencode') unresolvedOpenCode.push({ launch, logFile });
        else if (!id && launch.runner === 'codex') unresolvedCodex.push({ launch, logFile });
      }
    }
    if (unresolvedOpenCode.length) {
      const sessions = readOpenCodeSessions(opencodeDbPath);
      if (sessions.length) {
        const usedIds = new Set(result.opencode.keys());
        for (const { launch, logFile } of unresolvedOpenCode) {
          const matchedId = matchOpenCodeSession(launch, logFile, sessions, usedIds);
          if (matchedId) {
            usedIds.add(matchedId);
            result.opencode.set(matchedId, launch.title || launch.ocTitle);
          }
        }
      }
    }
    if (unresolvedCodex.length) {
      const sessions = readCodexRolloutMeta(codexHome);
      if (sessions.length) {
        const usedIds = new Set(result.codex.keys());
        for (const { launch, logFile } of unresolvedCodex) {
          const matchedId = matchCodexSession(launch, logFile, sessions, usedIds);
          if (matchedId) {
            usedIds.add(matchedId);
            result.codex.set(matchedId, launch.title);
          }
        }
      }
    }
    lastResult = result;
    lastAt = now;
    return result;
  };
}

// 关联 Antigravity 对话中通过 run_command 发起的 Codex / OpenCode / Pi 任务。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const codexPlainId = new RegExp('OpenAI Codex[^\\x00]{0,1400}?\\bsession id:\\s*(' + UUID + ')', 'i');
const codexJsonId = new RegExp('"type"\\s*:\\s*"thread\\.started"\\s*,\\s*"thread_id"\\s*:\\s*"(' + UUID + ')"', 'i');
const opencodeIdRe = /\b(ses_[A-Za-z0-9_-]{8,})\b/;
const piArgIdRe = new RegExp('(?:--session-id|--session)\\s+(' + UUID + ')', 'i');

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
  return { runner, cmd, id, title: title.slice(0, 72) };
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
    const head = Buffer.alloc(8192);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    return launchId(runner, cmd, head.toString('utf8', 0, n));
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function createDispatchIndex(directory = path.join(os.homedir(), '.gemini', 'antigravity', 'conversations')) {
  const databases = new Map();
  const brain = path.join(directory, '..', 'brain');
  return () => {
    const result = { codex: new Map(), opencode: new Map(), pi: new Map() };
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
          const rows = db.prepare(`SELECT idx, step_payload FROM steps WHERE step_type = 132
            AND instr(step_payload, CAST('run_command' AS BLOB)) > 0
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
        const id = launch.id || readTaskLogId(launch.runner, launch.cmd, path.join(taskLogs, 'task-' + launch.step + '.log'));
        if (id && result[launch.runner]) result[launch.runner].set(id, launch.title);
      }
    }
    return result;
  };
}

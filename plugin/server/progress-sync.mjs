import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PROGRESS_MCP_SERVER_NAME = 'stack_agy_progress';
export const PROGRESS_BLOCK_START = '<!-- stack-agy-agent-board:progress:start -->';
export const PROGRESS_BLOCK_END = '<!-- stack-agy-agent-board:progress:end -->';

function locateBlock(text) {
  const start = text.indexOf(PROGRESS_BLOCK_START);
  if (start === -1) return null;
  const endMarker = text.indexOf(PROGRESS_BLOCK_END, start + PROGRESS_BLOCK_START.length);
  if (endMarker === -1) return null;
  return { start, end: endMarker + PROGRESS_BLOCK_END.length };
}

function trimTrailingForRemoval(text) {
  if (!text || !text.trim()) return '';
  const match = text.match(/(?:\r?\n)+$/);
  if (!match) return text;
  const lastEol = match[0].endsWith('\r\n') ? '\r\n' : '\n';
  return text.slice(0, text.length - match[0].length) + lastEol;
}

/** 精准移除受控进度汇报块及多余空行，保留用户原文。 */
export function removeProgressBlock(content) {
  const text = typeof content === 'string' ? content : String(content ?? '');
  const found = locateBlock(text);
  if (!found) return text;

  const before = text.slice(0, found.start);
  let after = text.slice(found.end);

  if (!after.trim()) {
    return trimTrailingForRemoval(before);
  }

  // 中间位置的受控块：去掉块后紧跟的换行，避免留下多余空行。
  after = after.replace(/^(?:[ \t]*\r?\n)+/, '');
  if (!after) return trimTrailingForRemoval(before);
  return before + after;
}

function resolveTargetPath(defaultPath, override) {
  let target = defaultPath;
  if (typeof override === 'string' && override.trim()) {
    target = override.trim();
  } else if (override && typeof override === 'object') {
    if (typeof override.path === 'string' && override.path.trim()) target = override.path.trim();
    else if (typeof override.file === 'string' && override.file.trim()) target = override.file.trim();
    else if (typeof override.dir === 'string' && override.dir.trim()) target = path.join(override.dir.trim(), 'AGENTS.md');
  }
  try {
    if (target && fs.existsSync(target) && fs.statSync(target).isDirectory()) {
      target = path.join(target, 'AGENTS.md');
    }
  } catch { /* 由后续流程按实际错误处理 */ }
  return target;
}

export function resolveProgressTargets({ env = process.env, targets = {} } = {}) {
  const safeEnv = env || {};
  const home = String(safeEnv.HOME || '').trim() || os.homedir();
  const defaults = {
    opencode: path.join(String(safeEnv.XDG_CONFIG_HOME || '').trim() || path.join(home, '.config'), 'opencode', 'AGENTS.md'),
    codex: path.join(String(safeEnv.CODEX_HOME || '').trim() || path.join(home, '.codex'), 'AGENTS.md'),
    pi: path.join(String(safeEnv.PI_CODING_AGENT_DIR || '').trim() || path.join(home, '.pi', 'agent'), 'AGENTS.md')
  };
  const out = {};
  for (const id of ['opencode', 'codex', 'pi']) {
    out[id] = resolveTargetPath(defaults[id], targets?.[id]);
  }
  return out;
}

function backupOnce(file) {
  try {
    if (!fs.existsSync(file)) return;
    const bak = `${file}.stack-agy.bak`;
    if (!fs.existsSync(bak)) {
      fs.copyFileSync(file, bak); // 已存在备份时不覆盖，保留最早的用户原文
    }
  } catch { /* ignore backup error */ }
}

function atomicWrite(file, text, mode) {
  const tmp = `${file}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmp, text, { mode });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore cleanup errors */ }
    throw err;
  }
}

function cleanTarget(file) {
  try {
    let st;
    try {
      st = fs.statSync(file);
    } catch (err) {
      if (err?.code === 'ENOENT') return { status: 'skipped', path: file };
      throw err;
    }
    if (!st.isFile()) return { status: 'error', path: file, message: '目标不是普通文件' };
    const current = fs.readFileSync(file, 'utf8');
    if (!locateBlock(current)) return { status: 'clean', path: file };
    const next = removeProgressBlock(current);
    if (next === current) return { status: 'clean', path: file };
    backupOnce(file);
    atomicWrite(file, next, st.mode & 0o777);
    return { status: 'removed', path: file };
  } catch (err) {
    return { status: 'error', path: file, message: String(err?.message || err) };
  }
}

function cleanOpenCodeMcp(configDir) {
  const cfgFile = path.join(configDir, 'opencode.json');
  let st;
  try {
    st = fs.statSync(cfgFile);
  } catch (err) {
    if (err?.code === 'ENOENT') return { status: 'skipped', path: cfgFile };
    throw err;
  }
  if (!st.isFile()) return { status: 'error', path: cfgFile, message: '目标不是普通文件' };
  const raw = fs.readFileSync(cfgFile, 'utf8');
  const trimmed = raw.trim();
  if (!trimmed) return { status: 'clean', path: cfgFile };
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return { status: 'clean', path: cfgFile };
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { status: 'clean', path: cfgFile };
  if (!obj.mcp?.servers?.[PROGRESS_MCP_SERVER_NAME]) return { status: 'clean', path: cfgFile };

  delete obj.mcp.servers[PROGRESS_MCP_SERVER_NAME];
  if (!Object.keys(obj.mcp.servers).length) delete obj.mcp.servers;
  if (!Object.keys(obj.mcp).length) delete obj.mcp;
  backupOnce(cfgFile);
  atomicWrite(cfgFile, JSON.stringify(obj, null, 2) + '\n', st.mode & 0o777);
  return { status: 'removed', path: cfgFile };
}

/**
 * 清理旧版“全局同步进度上报”遗留的受控进度块（OpenCode / Codex / Pi 的 AGENTS.md）
 * 与 OpenCode MCP 注册项。仅做清理，不再向任何全局配置写入进度规则。
 *
 * 进度汇报只应通过反重力派发时的单任务提示注入生效，避免终端直跑 OpenCode 被全局规则影响。
 */
export function cleanupLegacyGlobalProgress({ env = process.env, targets } = {}) {
  const resolved = resolveProgressTargets({ env, targets });
  const result = {};
  for (const id of ['opencode', 'codex', 'pi']) {
    result[id] = cleanTarget(resolved[id]);
  }
  try {
    result.opencodeMcp = cleanOpenCodeMcp(path.dirname(resolved.opencode));
  } catch (err) {
    result.opencodeMcp = {
      status: 'error',
      path: path.join(path.dirname(resolved.opencode), 'opencode.json'),
      message: String(err?.message || err)
    };
  }
  return {
    cleanedAt: new Date().toISOString(),
    targets: result
  };
}

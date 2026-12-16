import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PROGRESS_MCP_PATH = path.resolve(__dirname, 'progress-mcp.mjs');
export const PROGRESS_MCP_SERVER_NAME = 'stack_agy_progress';

export const PROGRESS_BLOCK_START = '<!-- stack-agy-agent-board:progress:start -->';
export const PROGRESS_BLOCK_END = '<!-- stack-agy-agent-board:progress:end -->';

const PROGRESS_BLOCK_LINE =
  '- 任务进度回报（由 stack-agy-agent-board 同步，可在插件设置中关闭）：开始任务时先调用 `report_progress`（OpenCode 通过 `execute` 调用 `tools.stack_agy_progress.report_progress({ percent, stage })`）上报 `10%`，每推进一个关键阶段立即同步上报最新百分比（`0..100`），完成时上报 `100%`；若无该工具，则在阶段回复中附带 `[progress: 百分比% 简短阶段说明]`。';

const PROGRESS_BLOCK = `${PROGRESS_BLOCK_START}\n${PROGRESS_BLOCK_LINE}\n${PROGRESS_BLOCK_END}`;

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

/** 插入或原地更新受控进度汇报块（幂等）。 */
export function upsertProgressBlock(content) {
  const text = typeof content === 'string' ? content : String(content ?? '');
  const found = locateBlock(text);
  if (found) {
    return text.slice(0, found.start) + PROGRESS_BLOCK + text.slice(found.end);
  }
  if (!text.trim()) return PROGRESS_BLOCK;
  if (/(?:\r?\n){2}$/.test(text)) return text + PROGRESS_BLOCK;
  if (/\r?\n$/.test(text)) return text + '\n' + PROGRESS_BLOCK;
  return text + '\n\n' + PROGRESS_BLOCK;
}

/** 精准移除受控进度汇报块及多余空行，保留其他内容。 */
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
      fs.copyFileSync(file, bak);
    }
  } catch { /* ignore backup error */ }
}

function atomicWrite(file, text, mode) {
  backupOnce(file);
  const tmp = `${file}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmp, text, { mode });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore cleanup errors */ }
    throw err;
  }
}

function syncTarget(file, enabled) {
  const dir = path.dirname(file);
  try {
    let dirStat = null;
    try { dirStat = fs.statSync(dir); } catch { /* missing directory */ }
    if (!dirStat || !dirStat.isDirectory()) {
      return { status: 'skipped', path: file };
    }

    if (enabled) {
      let current = '';
      let mode = 0o644;
      try {
        const st = fs.statSync(file);
        if (!st.isFile()) return { status: 'error', path: file, message: '目标不是普通文件' };
        current = fs.readFileSync(file, 'utf8');
        mode = st.mode & 0o777;
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      const next = upsertProgressBlock(current);
      atomicWrite(file, next, mode);
      return { status: 'synced', path: file };
    }

    let current;
    let mode = 0o644;
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) return { status: 'clean', path: file };
      current = fs.readFileSync(file, 'utf8');
      mode = st.mode & 0o777;
    } catch (err) {
      if (err?.code === 'ENOENT') return { status: 'clean', path: file };
      throw err;
    }
    if (!locateBlock(current)) return { status: 'clean', path: file };
    const next = removeProgressBlock(current);
    if (next === current) return { status: 'clean', path: file };
    atomicWrite(file, next, mode);
    return { status: 'removed', path: file };
  } catch (err) {
    return { status: 'error', path: file, message: String(err?.message || err) };
  }
}

function syncOpenCodeMcp(configDir, enabled, mcpScriptPath) {
  const cfgFile = path.join(configDir, 'opencode.json');
  let obj = {};
  let mode = 0o644;
  let exists = false;
  try {
    const st = fs.statSync(cfgFile);
    if (!st.isFile()) return;
    exists = true;
    mode = st.mode & 0o777;
    const raw = fs.readFileSync(cfgFile, 'utf8').trim();
    if (raw) obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
  } catch (err) {
    if (err?.code !== 'ENOENT') return;
  }

  if (enabled) {
    if (!obj.mcp || typeof obj.mcp !== 'object' || Array.isArray(obj.mcp)) obj.mcp = {};
    if (!obj.mcp.servers || typeof obj.mcp.servers !== 'object' || Array.isArray(obj.mcp.servers)) obj.mcp.servers = {};
    const entry = { type: 'local', command: ['node', mcpScriptPath] };
    const prev = obj.mcp.servers[PROGRESS_MCP_SERVER_NAME];
    if (JSON.stringify(prev) === JSON.stringify(entry) && exists) return;
    obj.mcp.servers[PROGRESS_MCP_SERVER_NAME] = entry;
    atomicWrite(cfgFile, JSON.stringify(obj, null, 2) + '\n', mode);
    return;
  }

  if (!exists || !obj.mcp?.servers?.[PROGRESS_MCP_SERVER_NAME]) return;
  delete obj.mcp.servers[PROGRESS_MCP_SERVER_NAME];
  if (!Object.keys(obj.mcp.servers).length) delete obj.mcp.servers;
  if (!Object.keys(obj.mcp).length) delete obj.mcp;
  atomicWrite(cfgFile, JSON.stringify(obj, null, 2) + '\n', mode);
}

/**
 * 向本机已安装 CLI 的全局规则文件同步或移除受控进度汇报块，
 * 并为 OpenCode 自动注册/清理内置 progress-mcp.mjs，确保纯工具循环也能实时上报进度。
 */
export function syncGlobalProgress({ enabled, env = process.env, targets, progressMcpPath = DEFAULT_PROGRESS_MCP_PATH } = {}) {
  const on = Boolean(enabled);
  const resolved = resolveProgressTargets({ env, targets });
  const result = {};
  for (const id of ['opencode', 'codex', 'pi']) {
    result[id] = syncTarget(resolved[id], on);
    if (id === 'opencode' && (result[id].status === 'synced' || result[id].status === 'removed' || result[id].status === 'clean')) {
      try {
        syncOpenCodeMcp(path.dirname(resolved[id]), on, progressMcpPath);
      } catch { /* 不阻断主同步 */ }
    }
  }
  return {
    enabled: on,
    updatedAt: new Date().toISOString(),
    targets: result
  };
}

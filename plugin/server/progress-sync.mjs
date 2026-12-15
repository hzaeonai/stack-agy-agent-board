import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PROGRESS_BLOCK_START = '<!-- stack-agy-agent-board:progress:start -->';
export const PROGRESS_BLOCK_END = '<!-- stack-agy-agent-board:progress:end -->';

const PROGRESS_BLOCK_LINE =
  '- 任务进度回报（由 stack-agy-agent-board 同步，可在插件设置中关闭）：推进关键阶段时，请在阶段回复末尾附带一行 `[progress: 百分比% 简短阶段说明]`（例如 `[progress: 35% 完成核心修改]`），全部完成时输出 `[progress: 100%]`。若已挂载 `report_progress` 工具也可直接调用上报。';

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

/**
 * 向本机已安装 CLI 的全局规则文件同步或移除受控进度汇报块。
 * 仅操作父目录已存在的目标，不凭空创建配置目录；单个目标失败不影响其他目标。
 */
export function syncGlobalProgress({ enabled, env = process.env, targets } = {}) {
  const on = Boolean(enabled);
  const resolved = resolveProgressTargets({ env, targets });
  const result = {};
  for (const id of ['opencode', 'codex', 'pi']) {
    result[id] = syncTarget(resolved[id], on);
  }
  return {
    enabled: on,
    updatedAt: new Date().toISOString(),
    targets: result
  };
}

// WP-3 (FIX-03/04/05/26) & WP-4 (FIX-08/22):
// env-only 安全配置、cwd allowlist、统一审批网关、危险命令拦截、三端 worktree 隔离与进程组管理。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PERMISSION_MODES = new Set(['readonly', 'workspace', 'strict']);

const FORBIDDEN_ROOTS = new Set(['/', '/Users', '/home', '/tmp', '/private/tmp']);

const DANGEROUS_COMMAND_RULES = [
  { name: 'rm_root', re: /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+){1,}(?:\/(?:\s|$|\*)|~(?:\/|\s|$)|\$HOME\b)/i },
  { name: 'mkfs', re: /\bmkfs(?:\.[a-z0-9]+)?\b/i },
  { name: 'dd_device', re: /\bdd\b[^\n]*\bof=\/dev\//i },
  { name: 'git_force_push', re: /\bgit\s+push\b[^\n]*(?:--force(?:-with-lease)?|\s-f(?:\s|$))/i },
  { name: 'pipe_to_shell', re: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh)\b/i },
  { name: 'sudo', re: /(?:^|[;&|]\s*)sudo\b/i },
  { name: 'sensitive_paths', re: /(?:>|>>|\b(?:tee|cp|mv|rm|chmod|chown)\b)[^\n]*(?:~\/\.ssh|~\/\.aws|\/\.ssh\/|\/\.aws\/|(?:^|[\s/])\.env(?:\.|$|\s))/i }
];

const SENSITIVE_FILE_RE = /(?:^|\/)(?:\.ssh\/|\.aws\/|\.env(?:\.[^/]*)?$)/i;

function safeRealpath(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function isForbiddenRoot(resolved) {
  if (!resolved) return true;
  if (FORBIDDEN_ROOTS.has(resolved)) return true;
  if (resolved === safeRealpath(os.homedir())) return true;
  if (resolved === safeRealpath(os.tmpdir())) return true;
  if (resolved === path.parse(resolved).root) return true;
  return false;
}

export function isPathInside(targetPath, rootPath) {
  const rel = path.relative(rootPath, targetPath);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

export function resolveSecurityConfig(env = process.env, defaultCwd = process.cwd()) {
  const rawMode = String(env.STACK_AGY_PERMISSION_MODE || '').trim().toLowerCase();
  const permissionMode = PERMISSION_MODES.has(rawMode) ? rawMode : 'workspace';
  const syncGlobalProgress = String(env.STACK_AGY_SYNC_GLOBAL_PROGRESS || '').trim() === '1';
  const stopCodexDaemon = String(env.STACK_AGY_STOP_CODEX_DAEMON || '').trim() === '1';

  const rawRoots = String(env.STACK_AGY_ALLOWED_ROOTS || '').trim();
  const candidates = rawRoots
    ? rawRoots.split(/[:,]/).map((s) => s.trim()).filter(Boolean)
    : (defaultCwd ? [defaultCwd] : []);

  const allowedRoots = [];
  const rejectedRoots = [];
  for (const item of candidates) {
    if (!path.isAbsolute(item)) {
      rejectedRoots.push({ path: item, reason: '非绝对路径' });
      continue;
    }
    const resolved = safeRealpath(item);
    if (isForbiddenRoot(resolved)) {
      rejectedRoots.push({ path: item, reason: '禁止将根目录/主目录/临时目录设为白名单根' });
      continue;
    }
    if (!allowedRoots.includes(resolved)) allowedRoots.push(resolved);
  }

  return {
    permissionMode,
    allowedRoots,
    rejectedRoots,
    syncGlobalProgress,
    stopCodexDaemon
  };
}

export function validateAllowedCwd(targetCwd, securityConfig) {
  if (typeof targetCwd !== 'string' || !targetCwd.trim() || !path.isAbsolute(targetCwd.trim())) {
    throw new Error('请输入项目的绝对路径。');
  }
  const resolved = fs.realpathSync(targetCwd.trim());
  if (!fs.statSync(resolved).isDirectory()) {
    throw new Error('项目路径必须是目录。');
  }
  if (isForbiddenRoot(resolved)) {
    throw new Error(`安全策略拒绝在受限目录运行：${resolved}`);
  }
  const roots = securityConfig?.allowedRoots || [];
  if (roots.length && !roots.some((root) => isPathInside(resolved, root))) {
    throw new Error(`目录不在允许的工作区白名单内（STACK_AGY_ALLOWED_ROOTS）：${resolved}`);
  }
  return resolved;
}

export function detectDangerousCommand(command) {
  const text = String(command || '').trim();
  if (!text) return null;
  for (const rule of DANGEROUS_COMMAND_RULES) {
    if (rule.re.test(text)) return rule.name;
  }
  return null;
}

/**
 * 统一审批网关（FIX-26）：
 * 根据 env 权限档位、cwd allowlist 与危险命令规则评估各端审批请求。
 */
export function evaluateApproval({
  permissionMode = 'workspace',
  action = 'command',
  command = '',
  filePath = '',
  cwd = '',
  allowedRoots = []
} = {}) {
  if (action === 'command' && command) {
    const hit = detectDangerousCommand(command);
    if (hit) {
      return { decision: 'decline', reason: `命中危险命令拦截规则：${hit}`, source: 'deny_list' };
    }
  }

  if (filePath) {
    const resolvedFile = path.isAbsolute(filePath)
      ? safeRealpath(filePath)
      : (cwd ? safeRealpath(path.resolve(cwd, filePath)) : filePath);
    if (SENSITIVE_FILE_RE.test(resolvedFile)) {
      return { decision: 'decline', reason: `禁止修改敏感路径：${filePath}`, source: 'deny_list' };
    }
    if (allowedRoots.length && path.isAbsolute(resolvedFile) && !allowedRoots.some((r) => isPathInside(resolvedFile, r))) {
      return { decision: 'decline', reason: `目标文件越出允许的工作区白名单：${filePath}`, source: 'allowlist' };
    }
  }

  if (permissionMode === 'readonly') {
    if (action === 'read') return { decision: 'accept', reason: '只读档位允许读取', source: 'policy' };
    return { decision: 'decline', reason: '只读权限档位（readonly）拒绝写入或执行命令', source: 'policy' };
  }

  if (permissionMode === 'strict') {
    return { decision: 'decline', reason: '严格权限档位（strict）默认拒绝自动批准，需人工确认', source: 'policy' };
  }

  return { decision: 'accept', reason: '工作区档位（workspace）策略放行', source: 'policy' };
}

/** 三端通用 git worktree 隔离（FIX-05） */
export function createTaskWorktree(repoDir, dataDir, taskId) {
  const top = execFileSync('git', ['-C', repoDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const safeId = String(taskId || Date.now()).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || String(Date.now());
  const worktreesDir = path.join(dataDir, 'worktrees');
  fs.mkdirSync(worktreesDir, { recursive: true, mode: 0o700 });
  const target = path.join(worktreesDir, `wt-${safeId}-${Date.now()}`);
  execFileSync('git', ['-C', top, 'worktree', 'add', '--detach', target, 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return { repoRoot: top, worktreePath: target };
}

export function removeTaskWorktree(repoDir, worktreePath) {
  if (!worktreePath || !fs.existsSync(worktreePath)) return false;
  try {
    execFileSync('git', ['-C', repoDir, 'worktree', 'remove', '--force', worktreePath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return true;
  } catch {
    return false;
  }
}

/** 进程安全辅助（FIX-08/22） */
export function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isSafeInteger(n) || n <= 1) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch {
    return false;
  }
}

export function readProcessComm(pid) {
  const n = Number(pid);
  if (!Number.isSafeInteger(n) || n <= 1) return '';
  try {
    return execFileSync('ps', ['-p', String(n), '-o', 'comm='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

let liveCliCache = { at: 0, lines: [] };

function listProcessCommands(ttlMs = 2000) {
  const now = Date.now();
  if (now - liveCliCache.at < ttlMs) return liveCliCache.lines;
  try {
    const raw = execFileSync('ps', ['-eo', 'command='], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] });
    liveCliCache = { at: now, lines: raw.split('\n') };
  } catch {
    liveCliCache = { at: now, lines: [] };
  }
  return liveCliCache.lines;
}

/** 轻量检测本机是否仍有对应 CLI 的外部执行进程存活（2s 缓存，用于修正强杀后未闭合日志的假 running 状态） */
export function hasLiveCliProcess(runner) {
  const lines = listProcessCommands();
  if (!lines.length) return true; // 无法读取进程表时保守放行，避免误判
  if (runner === 'codex') {
    return lines.some((l) => /(?:^|\s|\/)codex\s+exec\b/.test(l));
  }
  if (runner === 'opencode') {
    return lines.some((l) => /(?:^|\s|\/)opencode\s+(?:run|serve)\b/.test(l));
  }
  if (runner === 'pi') {
    return lines.some((l) => /(?:^|\s|\/)pi\s+(?:--mode\b|-p\b|--print\b|--session\b|--session-id\b)/.test(l));
  }
  return true;
}

export function killProcessGroup(pid, { expectedComm = '', graceMs = 2000 } = {}) {
  const n = Number(pid);
  if (!Number.isSafeInteger(n) || n <= 1) return false;
  if (!isProcessAlive(n)) return false;
  if (expectedComm) {
    const actual = path.basename(readProcessComm(n));
    const expected = path.basename(expectedComm);
    if (actual && expected && !actual.includes(expected) && !expected.includes(actual)) {
      return false;
    }
  }
  try {
    process.kill(-n, 'SIGTERM');
  } catch {
    try { process.kill(n, 'SIGTERM'); } catch { return false; }
  }
  const timer = setTimeout(() => {
    if (!isProcessAlive(n)) return;
    try { process.kill(-n, 'SIGKILL'); } catch {
      try { process.kill(n, 'SIGKILL'); } catch { /* ignore */ }
    }
  }, graceMs);
  timer.unref?.();
  return true;
}

// WP-3 (FIX-03/04/05/26) & WP-4 (FIX-08/22):
// env-only 安全配置、cwd allowlist、统一审批网关、危险命令拦截、三端 worktree 隔离与进程组管理。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactText } from './redact.mjs';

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
  const stopCodexDaemon = String(env.STACK_AGY_STOP_CODEX_DAEMON || '').trim() === '1';

  const rawRoots = String(env.STACK_AGY_ALLOWED_ROOTS || '').trim();
  const explicitRoots = Boolean(rawRoots);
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
    explicitRoots,
    rejectedRoots,
    stopCodexDaemon
  };
}

/**
 * 仅在未显式配置 STACK_AGY_ALLOWED_ROOTS 时，吸收 MCP 宿主通过 roots/list 宣告的合法工作区目录；
 * 仍强制执行 realpath 归一化与 FORBIDDEN_ROOTS 拦截。
 */
export function applyDynamicRoots(securityConfig, rootPaths = []) {
  if (!securityConfig || securityConfig.explicitRoots) return securityConfig;
  const accepted = [];
  for (const item of rootPaths) {
    if (typeof item !== 'string' || !item.trim()) continue;
    let candidate = item.trim();
    if (candidate.startsWith('file://')) {
      try { candidate = decodeURIComponent(new URL(candidate).pathname); } catch { continue; }
    }
    if (!path.isAbsolute(candidate)) continue;
    const resolved = safeRealpath(candidate);
    if (isForbiddenRoot(resolved)) continue;
    if (!accepted.includes(resolved)) accepted.push(resolved);
  }
  if (accepted.length) {
    const merged = [...new Set([...accepted, ...(securityConfig.allowedRoots || [])])];
    securityConfig.allowedRoots = merged;
  }
  return securityConfig;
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

/** 三端通用 git worktree 具名分支隔离（升级版：含状态巡检、安全合并与清理闭环） */
export function isGitRepository(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  try {
    execFileSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return true;
  } catch {
    return false;
  }
}

const ENV_FILE_RE = /^\.env(?:\.[A-Za-z0-9._-]+)?$/;

/** 将主仓库根目录中被 .gitignore 忽略的本地 .env* 文件安全复制到新 Worktree，避免并行跑测试缺环境变量 */
export function syncIgnoredEnvFiles(repoRoot, worktreePath) {
  const synced = [];
  if (!repoRoot || !worktreePath || !fs.existsSync(repoRoot) || !fs.existsSync(worktreePath)) return synced;
  let entries = [];
  try { entries = fs.readdirSync(repoRoot, { withFileTypes: true }); } catch { return synced; }
  for (const ent of entries) {
    if (!ent.isFile() || !ENV_FILE_RE.test(ent.name)) continue;
    const src = path.join(repoRoot, ent.name);
    const dst = path.join(worktreePath, ent.name);
    if (fs.existsSync(dst)) continue;
    try {
      // 仅同步确实被 git 忽略的本地 .env* 文件（已跟踪的 .env.example 等已有 git checkout 副本）
      execFileSync('git', ['-C', repoRoot, 'check-ignore', '-q', ent.name], { stdio: 'ignore' });
      const st = fs.statSync(src);
      fs.copyFileSync(src, dst);
      try { fs.chmodSync(dst, st.mode & 0o777); } catch { /* ignore */ }
      synced.push(ent.name);
    } catch { /* 非忽略文件或复制失败时静默跳过 */ }
  }
  return synced;
}

export function createTaskWorktree(repoDir, dataDir, taskId, runner = 'task') {
  const top = execFileSync('git', ['-C', repoDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const baseBranch = (() => {
    try {
      return execFileSync('git', ['-C', top, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    } catch { return 'HEAD'; }
  })();
  const baseDirty = (() => {
    try {
      return Boolean(execFileSync('git', ['-C', top, 'status', '--porcelain'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim());
    } catch { return false; }
  })();
  const safeRunner = String(runner || 'task').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'task';
  const safeId = String(taskId || Date.now()).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || String(Date.now());
  const suffix = Date.now().toString(36).slice(-5);
  const branchName = `agy/${safeRunner}-${safeId}-${suffix}`;
  const worktreesDir = path.join(dataDir, 'worktrees');
  fs.mkdirSync(worktreesDir, { recursive: true, mode: 0o700 });
  const target = path.join(worktreesDir, `wt-${safeRunner}-${safeId}-${suffix}`);
  execFileSync('git', ['-C', top, 'worktree', 'add', '-b', branchName, target, 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const syncedEnvFiles = syncIgnoredEnvFiles(top, target);
  return { repoRoot: top, baseBranch, branchName, worktreePath: target, baseDirty, syncedEnvFiles };
}

export function diffTaskWorktree(repoDir, worktreePath, branchName = '', baseBranch = '', { maxChars = 60000 } = {}) {
  const info = inspectTaskWorktree(repoDir, worktreePath, branchName, baseBranch);
  if (!info.exists) {
    return { ok: false, exists: false, message: '独立 Worktree 目录不存在或已清理。' };
  }
  const sections = [];
  if (info.diffStat) sections.push(`# 变更统计（${info.branchName} vs ${info.baseBranch}）\n\n\`\`\`text\n${info.diffStat}\n\`\`\``);
  let rawDiff = '';
  try {
    const committed = info.aheadCommits > 0
      ? execFileSync('git', ['-C', worktreePath, 'diff', `${info.baseBranch}...HEAD`], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
      : '';
    const working = info.dirtyCount > 0
      ? execFileSync('git', ['-C', worktreePath, 'diff', 'HEAD'], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
      : '';
    rawDiff = [committed, working].filter(Boolean).join('\n');
  } catch { /* ignore diff error */ }
  const untracked = (() => {
    try {
      return execFileSync('git', ['-C', worktreePath, 'ls-files', '--others', '--exclude-standard'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    } catch { return ''; }
  })();
  if (untracked) {
    sections.push(`# 新增未跟踪文件\n\n\`\`\`text\n${untracked}\n\`\`\``);
  }
  const safeDiff = redactText(rawDiff);
  const truncated = safeDiff.length > maxChars;
  const clippedDiff = truncated ? safeDiff.slice(0, maxChars) : safeDiff;
  if (clippedDiff) {
    sections.push(`# 详细 Diff\n\n\`\`\`diff\n${clippedDiff}\n\`\`\``);
  }
  const text = sections.length ? sections.join('\n\n') : '当前 Worktree 暂无代码变更。';
  return {
    ok: true,
    exists: true,
    branchName: info.branchName,
    baseBranch: info.baseBranch,
    diffStat: info.diffStat,
    text,
    truncated
  };
}

export function inspectTaskWorktree(repoDir, worktreePath, branchName = '', baseBranch = '') {
  const exists = Boolean(worktreePath && fs.existsSync(worktreePath));
  if (!exists) {
    return { exists: false, worktreePath: worktreePath || '', branchName, baseBranch, dirtyCount: 0, aheadCommits: 0, diffStat: '', files: [] };
  }
  const branch = branchName || (() => {
    try {
      return execFileSync('git', ['-C', worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    } catch { return ''; }
  })();
  const statusOut = (() => {
    try {
      return execFileSync('git', ['-C', worktreePath, 'status', '--porcelain'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    } catch { return ''; }
  })();
  const dirtyLines = statusOut ? statusOut.split('\n').filter(Boolean) : [];
  const base = baseBranch || (() => {
    try {
      return execFileSync('git', ['-C', repoDir, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    } catch { return 'HEAD'; }
  })();
  const aheadCommits = (() => {
    try {
      const n = Number(execFileSync('git', ['-C', worktreePath, 'rev-list', '--count', `${base}..HEAD`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim());
      return Number.isFinite(n) ? n : 0;
    } catch { return 0; }
  })();
  const diffStat = (() => {
    try {
      const committed = aheadCommits > 0
        ? execFileSync('git', ['-C', worktreePath, 'diff', '--stat', `${base}...HEAD`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
        : '';
      const working = dirtyLines.length > 0
        ? execFileSync('git', ['-C', worktreePath, 'diff', '--stat'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
        : '';
      return [committed, working].filter(Boolean).join('\n');
    } catch { return ''; }
  })();
  const files = dirtyLines.map((l) => l.slice(3).trim()).filter(Boolean);
  return {
    exists: true,
    worktreePath,
    branchName: branch,
    baseBranch: base,
    dirtyCount: dirtyLines.length,
    aheadCommits,
    diffStat,
    files
  };
}

export function mergeTaskWorktree(repoDir, worktreePath, branchName = '') {
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    return { ok: false, message: '独立 Worktree 目录不存在或已清理。' };
  }
  const top = execFileSync('git', ['-C', repoDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const branch = branchName || execFileSync('git', ['-C', worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  if (!branch || branch === 'HEAD') {
    return { ok: false, message: '无法确定 Worktree 分支名，请手动合并。' };
  }
  // 1. 保护主仓库现场：主仓库有未提交改动时拒绝合并
  const mainDirty = execFileSync('git', ['-C', top, 'status', '--porcelain'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  if (mainDirty) {
    return { ok: false, message: '主仓库存在未提交改动，请先提交或暂存后再合回 Worktree 分支。' };
  }
  // 2. 若 worktree 内还有未提交改动，自动提交到独立分支
  const wtDirty = execFileSync('git', ['-C', worktreePath, 'status', '--porcelain'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  if (wtDirty) {
    execFileSync('git', ['-C', worktreePath, 'add', '-A'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['-C', worktreePath, 'commit', '-m', `chore(agy): worktree changes from ${branch}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }
  // 3. 尝试安全合回主仓库当前分支；若冲突立即回滚
  try {
    const out = execFileSync('git', ['-C', top, 'merge', '--no-ff', branch, '-m', `merge: ${branch}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    return { ok: true, branchName: branch, message: out || `已成功将 ${branch} 合并回当前分支。` };
  } catch {
    let conflictFiles = [];
    try {
      const raw = execFileSync('git', ['-C', top, 'diff', '--name-only', '--diff-filter=U'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      conflictFiles = raw ? raw.split('\n').filter(Boolean) : [];
    } catch { /* ignore */ }
    try {
      execFileSync('git', ['-C', top, 'merge', '--abort'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch { /* ignore */ }
    return {
      ok: false,
      conflict: true,
      branchName: branch,
      conflictFiles,
      message: conflictFiles.length
        ? `合并存在冲突已自动中止（未污染主分支），冲突文件：${conflictFiles.join(', ')}`
        : '合并存在冲突已自动中止（主分支保持原状），请手动处理分支合并。'
    };
  }
}

export function removeTaskWorktree(repoDir, worktreePath, { branchName = '', force = false } = {}) {
  if (!worktreePath || !fs.existsSync(worktreePath)) return { ok: false, removed: false, message: 'Worktree 目录不存在。' };
  const top = (() => {
    try {
      return execFileSync('git', ['-C', repoDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    } catch { return repoDir; }
  })();
  const info = inspectTaskWorktree(top, worktreePath, branchName);
  if (!force && (info.dirtyCount > 0 || info.aheadCommits > 0)) {
    return {
      ok: false,
      removed: false,
      needsConfirm: true,
      message: `Worktree 仍有未合并改动（${info.aheadCommits} 个提交 / ${info.dirtyCount} 个未提交文件），确认强制清理将丢弃这些改动。`
    };
  }
  try {
    execFileSync('git', ['-C', top, 'worktree', 'remove', '--force', worktreePath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (info.branchName && info.branchName.startsWith('agy/')) {
      try {
        execFileSync('git', ['-C', top, 'branch', '-D', info.branchName], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch { /* ignore branch delete error */ }
    }
    return { ok: true, removed: true, branchName: info.branchName, message: '已清理独立 Worktree 与临时分支。' };
  } catch (err) {
    return { ok: false, removed: false, message: `清理失败：${String(err?.message || err)}` };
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

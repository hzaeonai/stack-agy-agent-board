import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GENERATED_DIRS = new Set([
  '.git', '.hg', '.svn', '.cache', '.gradle', '.next', '.turbo', '.venv', '__pycache__',
  'node_modules', 'target', 'dist', 'build', 'coverage',
]);
const MAX_ENTRIES = 30_000;
const MAX_RESPONSE_BYTES = 128 * 1024;

/** Recover existing files from shell edits using mtimes in the task's execution intervals. */
export function scanWorkspaceFiles(workspaces) {
  const files = [];
  let temporary = os.tmpdir();
  try { temporary = fs.realpathSync(temporary); } catch { /* unavailable temp directory */ }
  const roots = new Map();
  for (const { cwd, intervals } of workspaces) {
    if (!path.isAbsolute(cwd || '') || !intervals.length) continue;
    let root;
    try { root = fs.realpathSync(cwd); } catch { continue; }
    if ([path.parse(root).root, os.homedir(), temporary, '/tmp', '/private/tmp'].includes(root)) continue;
    const prior = roots.get(root);
    if (prior) prior.intervals.push(...intervals);
    else roots.set(root, { root, cwd, intervals: [...intervals] });
  }
  const directories = [...roots.values()].reverse().map(workspace => ({ directory: workspace.root, workspace }));
  const visited = new Set();
  let scanned = 0;
  let bytes = 0;
  let limited = false;
  const deadline = performance.now() + 175;
  while (directories.length) {
    const { directory, workspace } = directories.pop();
    const { root, cwd, intervals } = workspace;
    let entries;
    try {
      if (fs.realpathSync(directory) !== directory) continue;
      entries = fs.opendirSync(directory);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error;
      limited ||= error.code === 'EACCES' || error.code === 'EPERM';
      continue;
    }
    try {
      let entry;
      while ((entry = entries.readSync()) !== null) {
        if (++scanned > MAX_ENTRIES || performance.now() > deadline) return { files, limited: true };
        const absolute = path.join(entries.path, entry.name);
        if (entry.isDirectory() && !GENERATED_DIRS.has(entry.name)) directories.push({ directory: absolute, workspace });
        if (!entry.isFile() || entry.name === '.DS_Store') continue;
        const info = fs.lstatSync(absolute, { throwIfNoEntry: false });
        if (!info?.isFile() || !intervals.some(([start, end]) => info.mtimeMs >= start && info.mtimeMs <= end)) continue;
        if (visited.has(absolute)) continue;
        visited.add(absolute);
        const candidate = { path: path.join(cwd, path.relative(root, absolute)), cwd };
        bytes += Buffer.byteLength(JSON.stringify(candidate)) + 1;
        if (bytes > MAX_RESPONSE_BYTES) return { files, limited: true };
        files.push(candidate);
      }
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error;
      limited = true;
    } finally { entries.closeSync(); }
  }
  return { files, limited };
}

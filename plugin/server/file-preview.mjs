import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactText } from './redact.mjs';

const MAX_PREVIEW_BYTES = 64 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_DIR_ENTRIES = 200;
const REPLY_LINK = /(?:\]\(|^[ \t]{0,3}\[[^\]\n]+\]:)[ \t]*(?:<([^>\r\n]+)>|((?:\\[()]|\([^\s()]*\)|[^\s()])+))/gm;

const IMAGE_MIMES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.bmp', 'image/bmp'],
  ['.ico', 'image/x-icon'],
  ['.avif', 'image/avif'],
  ['.svg', 'image/svg+xml']
]);

function imageMimeFor(filePath) {
  return IMAGE_MIMES.get(path.extname(filePath).toLowerCase()) || '';
}

function decodePath(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function replyTarget(href) {
  const [target, fragment] = href.replace(/\\([()])/g, '$1').split('#', 2);
  if (!target.startsWith('/') || target.startsWith('//')) return null;
  const suffix = /:([1-9]\d*)(?::[1-9]\d*)?$/.exec(target);
  const anchor = /^L([1-9]\d*)(?:-L?[1-9]\d*)?$/i.exec(fragment || '');
  const line = Number(anchor?.[1] ?? suffix?.[1]);
  return {
    path: decodePath(suffix ? target.slice(0, suffix.index) : target),
    literal: decodePath(target),
    line: Number.isSafeInteger(line) ? line : undefined
  };
}

function inside(file, root) {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function sameOrInside(file, target) {
  return file === target || inside(file, target);
}

function matchesLink(reply, file) {
  for (const [, bracketed, bare] of String(reply || '').matchAll(REPLY_LINK)) {
    const target = replyTarget(bracketed ?? bare);
    if (!target) continue;
    const p1 = path.resolve(target.path);
    const p2 = path.resolve(target.literal);
    // 允许精确匹配，也允许钻取被引用目录内的子文件/子目录
    if (sameOrInside(file, p1) || sameOrInside(file, p2)) return true;
  }
  return false;
}

export function toPreviewState({ cwd = '', files = [], items = [], finalMessage = '', lastAgentMessage = '' } = {}) {
  const fileMap = new Map();
  if (files instanceof Map) {
    for (const [k, v] of files.entries()) fileMap.set(k, v);
  } else if (Array.isArray(files)) {
    for (const f of files) {
      if (f?.path) fileMap.set(f.path, f);
    }
  }
  return {
    meta: { cwd: String(cwd || '') },
    files: fileMap,
    items: Array.isArray(items) ? items : [],
    finalMessage: String(finalMessage || ''),
    lastAgentMessage: String(lastAgentMessage || '')
  };
}

export function previewSessionFile(state, requestedPath, replyLink) {
  if (!replyLink) return previewPath(state, requestedPath);
  const target = replyTarget(requestedPath);
  if (!target) return { error: 'outside' };
  const preview = previewPath(state, target.path);
  if (preview.error === 'unavailable' && target.literal !== target.path) {
    const literal = previewPath(state, target.literal);
    if (!literal.error) return { ...literal, path: target.literal };
  }
  return { ...preview, path: target.path, ...(target.line && { line: target.line }) };
}

// The caller must first match an exact path from this task's workspace scan.
export function previewWorkspaceFile(cwd, requestedPath) {
  if (!inside(requestedPath, cwd)) return { error: 'outside' };
  return readPreview(requestedPath, cwd);
}

function previewPath(state, requestedPath) {
  const cwd = state.meta?.cwd;
  if (typeof requestedPath !== 'string' || !requestedPath || requestedPath.includes('\0') ||
      (!path.isAbsolute(requestedPath) && !path.isAbsolute(cwd || ''))) return { error: 'unavailable' };
  const file = path.resolve(cwd || '/', requestedPath);
  const matchesChange = (name) => sameOrInside(file, path.resolve(cwd || '/', name));
  const referenced = matchesLink(state.finalMessage, file) || matchesLink(state.lastAgentMessage, file) ||
    [...state.files.keys()].some(matchesChange) ||
    state.items.some((item) => item.files?.some(({ path: name }) => matchesChange(name)));
  if (!referenced) return { error: 'outside' };

  // /tmp can differ from TMPDIR, and on macOS it resolves to /private/tmp.
  const root = [cwd, os.tmpdir(), '/tmp', '/private/tmp'].find((dir) => dir && path.isAbsolute(dir) && sameOrInside(file, dir));
  if (!root) return { error: 'outside' };
  return readPreview(file, root);
}

function readDirectoryPreview(resolvedDir, displayPath) {
  const raw = fs.readdirSync(resolvedDir, { withFileTypes: true });
  const entries = [];
  for (const dirent of raw) {
    if (dirent.name === '.DS_Store') continue;
    const full = path.join(displayPath, dirent.name);
    const realChild = path.join(resolvedDir, dirent.name);
    let stat = null;
    try { stat = fs.lstatSync(realChild); } catch { continue; }
    if (stat.isSymbolicLink()) continue;
    const isDir = stat.isDirectory();
    const isFile = stat.isFile();
    if (!isDir && !isFile) continue;
    const mimeType = isFile ? imageMimeFor(dirent.name) : '';
    entries.push({
      name: dirent.name,
      path: full,
      isDir,
      isImage: Boolean(mimeType),
      mimeType,
      sizeBytes: isFile ? stat.size : 0,
      mtimeMs: Math.round(stat.mtimeMs || 0)
    });
  }
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    if (a.isImage !== b.isImage) return a.isImage ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
  const truncated = entries.length > MAX_DIR_ENTRIES;
  return {
    kind: 'directory',
    path: displayPath,
    totalCount: entries.length,
    entries: truncated ? entries.slice(0, MAX_DIR_ENTRIES) : entries,
    truncated
  };
}

function readPreview(file, root) {
  let fd;
  try {
    const resolved = fs.realpathSync(file);
    const resolvedRoot = fs.realpathSync(root);
    if (!sameOrInside(resolved, resolvedRoot)) return { error: 'outside' };

    const st = fs.lstatSync(resolved);
    if (st.isDirectory()) {
      return readDirectoryPreview(resolved, file);
    }

    fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) return { error: 'unsupported' };

    const mimeType = imageMimeFor(resolved);
    if (mimeType) {
      if (fst.size > MAX_IMAGE_BYTES) {
        return { error: 'too_large', sizeBytes: fst.size, mimeType };
      }
      const buf = Buffer.alloc(fst.size);
      let offset = 0;
      while (offset < fst.size) {
        const count = fs.readSync(fd, buf, offset, fst.size - offset, offset);
        if (!count) break;
        offset += count;
      }
      const slice = buf.subarray(0, offset);
      return {
        kind: 'image',
        mimeType,
        sizeBytes: offset,
        dataUrl: `data:${mimeType};base64,${slice.toString('base64')}`
      };
    }

    const bytes = Buffer.alloc(MAX_PREVIEW_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = fs.readSync(fd, bytes, size, bytes.length - size, size);
      if (!count) break;
      size += count;
    }
    const truncated = size > MAX_PREVIEW_BYTES;
    const content = bytes.subarray(0, Math.min(size, MAX_PREVIEW_BYTES));
    if (content.includes(0)) return { error: 'unsupported', sizeBytes: fst.size };
    try {
      const text = redactText(new TextDecoder('utf-8', { fatal: true }).decode(content, { stream: truncated }));
      return { kind: 'text', text, truncated, sizeBytes: fst.size };
    } catch {
      return { error: 'unsupported', sizeBytes: fst.size };
    }
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EISDIR', 'ELOOP'].includes(error.code)) return { error: 'unavailable' };
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

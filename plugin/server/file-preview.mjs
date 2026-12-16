import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactText } from './redact.mjs';

const MAX_PREVIEW_BYTES = 64 * 1024;
const REPLY_LINK = /(?:\]\(|^[ \t]{0,3}\[[^\]\n]+\]:)[ \t]*(?:<([^>\r\n]+)>|((?:\\[()]|\([^\s()]*\)|[^\s()])+))/gm;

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

function matchesLink(reply, file) {
  for (const [, bracketed, bare] of reply.matchAll(REPLY_LINK)) {
    const target = replyTarget(bracketed ?? bare);
    if (target && (path.resolve(target.path) === file || path.resolve(target.literal) === file)) return true;
  }
  return false;
}

function inside(file, root) {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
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
  const matchesChange = (name) => path.resolve(cwd || '/', name) === file;
  const referenced = matchesLink(state.finalMessage, file) || matchesLink(state.lastAgentMessage, file) ||
    [...state.files.keys()].some(matchesChange) ||
    state.items.some((item) => item.files?.some(({ path: name }) => matchesChange(name)));
  if (!referenced) return { error: 'outside' };

  // /tmp can differ from TMPDIR, and on macOS it resolves to /private/tmp.
  const root = [cwd, os.tmpdir(), '/tmp', '/private/tmp'].find((dir) => dir && path.isAbsolute(dir) && inside(file, dir));
  if (!root) return { error: 'outside' };
  return readPreview(file, root);
}

function readPreview(file, root) {
  let fd;
  try {
    const resolved = fs.realpathSync(file);
    if (!inside(resolved, fs.realpathSync(root))) return { error: 'outside' };
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    if (!fs.fstatSync(fd).isFile()) return { error: 'unsupported' };
    const bytes = Buffer.alloc(MAX_PREVIEW_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = fs.readSync(fd, bytes, size, bytes.length - size, size);
      if (!count) break;
      size += count;
    }
    const truncated = size > MAX_PREVIEW_BYTES;
    const content = bytes.subarray(0, Math.min(size, MAX_PREVIEW_BYTES));
    if (content.includes(0)) return { error: 'unsupported' };
    try {
      const text = redactText(new TextDecoder('utf-8', { fatal: true }).decode(content, { stream: truncated }));
      return { text, truncated };
    } catch {
      return { error: 'unsupported' };
    }
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EISDIR', 'ELOOP'].includes(error.code)) return { error: 'unavailable' };
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

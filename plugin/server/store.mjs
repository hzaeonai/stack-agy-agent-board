import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RUNNER_IDS } from './runners/registry.mjs';

export const PLUGIN_NAME = 'stack-agy-agent-board';
export const DEFAULT_SETTINGS = {
  version: 2,
  language: 'auto',
  days: 3,
  pollSec: 3,
  defaultRunner: 'codex',
  permissionMode: 'workspace',
  injectProgressHint: false,
  syncGlobalProgress: false
};

const LANGS = new Set(['auto', 'zh-CN', 'zh-TW', 'en']);
const PERM_MODES = new Set(['readonly', 'workspace', 'strict']);

export function sanitizeSettings(raw = {}) {
  const out = { ...DEFAULT_SETTINGS };
  if (LANGS.has(raw.language)) out.language = raw.language;
  const days = Number(raw.days);
  if (Number.isFinite(days)) out.days = Math.min(30, Math.max(1, Math.round(days)));
  const poll = Number(raw.pollSec);
  if (Number.isFinite(poll)) out.pollSec = poll === 0 ? 0 : Math.min(60, Math.max(2, Math.round(poll)));
  if (RUNNER_IDS.includes(raw.defaultRunner)) out.defaultRunner = raw.defaultRunner;
  if (PERM_MODES.has(raw.permissionMode)) out.permissionMode = raw.permissionMode;
  else if (raw.permissionMode === 'auto') out.permissionMode = 'workspace';
  if (typeof raw.injectProgressHint === 'boolean') out.injectProgressHint = raw.injectProgressHint;
  if (typeof raw.syncGlobalProgress === 'boolean') out.syncGlobalProgress = raw.syncGlobalProgress;
  return out;
}

export function resolveDataDir(cliDir) {
  const raw = String(cliDir || process.env.PLUGIN_DATA || '').trim();
  if (raw) return raw;
  return path.join(os.homedir(), '.gemini', 'config', 'plugin-data', PLUGIN_NAME);
}

function atomicWrite(file, text, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
}

export function createStore(dataDir) {
  const settingsFile = path.join(dataDir, 'settings.json');
  return {
    dataDir,
    loadSettings() {
      try {
        const parsed = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
        return sanitizeSettings({ ...DEFAULT_SETTINGS, ...parsed });
      } catch {
        return { ...DEFAULT_SETTINGS };
      }
    },
    saveSettings(patch = {}) {
      const next = sanitizeSettings({ ...this.loadSettings(), ...patch });
      atomicWrite(settingsFile, JSON.stringify(next, null, 2));
      return next;
    }
  };
}

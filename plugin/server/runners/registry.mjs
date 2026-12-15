import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const RUNNER_IDS = ['codex', 'opencode', 'pi'];

export const RUNNER_META = {
  codex: {
    id: 'codex',
    label: 'Codex',
    envKey: 'STACK_AGY_CODEX_BIN',
    binName: 'codex',
    capabilities: { steer: true, queue: true, stop: false, teamMode: true, model: true, agent: false, thinking: false, worktree: false }
  },
  opencode: {
    id: 'opencode',
    label: 'OpenCode',
    envKey: 'STACK_AGY_OPENCODE_BIN',
    binName: 'opencode',
    capabilities: { steer: false, queue: true, stop: true, teamMode: false, model: true, agent: true, thinking: false, worktree: true }
  },
  pi: {
    id: 'pi',
    label: 'Pi',
    envKey: 'STACK_AGY_PI_BIN',
    binName: 'pi',
    capabilities: { steer: false, queue: true, stop: true, teamMode: false, model: true, agent: false, thinking: true, worktree: false }
  }
};

export function isValidRunner(runner) {
  return RUNNER_IDS.includes(runner);
}

export function resolveBinary(binName, envKey, env = process.env) {
  const override = String(env[envKey] || '').trim();
  if (override) {
    return { command: override, available: fs.existsSync(override) || !override.includes('/') };
  }
  const home = os.homedir();
  const candidates = [
    `/opt/homebrew/bin/${binName}`,
    `/usr/local/bin/${binName}`,
    path.join(home, '.local', 'bin', binName),
    path.join(home, '.bun', 'bin', binName),
    path.join(home, '.volta', 'bin', binName),
    path.join(home, '.npm-global', 'bin', binName)
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return { command: c, available: true };
  }
  const pathDirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const full = path.join(dir, binName);
    if (fs.existsSync(full)) return { command: full, available: true };
  }
  return { command: binName, available: false };
}

export function detectRunners(env = process.env) {
  return RUNNER_IDS.map((id) => {
    const meta = RUNNER_META[id];
    const resolved = resolveBinary(meta.binName, meta.envKey, env);
    return {
      id,
      label: meta.label,
      command: resolved.command,
      available: resolved.available,
      capabilities: meta.capabilities
    };
  });
}

export function taskKey(runner, id) {
  return `${runner}:${String(id || '').trim()}`;
}

export function parseTaskKey(raw, fallbackRunner = 'codex') {
  const text = String(raw || '').trim();
  const idx = text.indexOf(':');
  if (idx > 0) {
    const maybe = text.slice(0, idx).toLowerCase();
    if (isValidRunner(maybe)) return { runner: maybe, id: text.slice(idx + 1) };
  }
  if (/^ses_/i.test(text)) return { runner: 'opencode', id: text };
  return { runner: fallbackRunner, id: text };
}

export function redactText(value) {
  return String(value ?? '')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [redacted]')
    .replace(/(\b(?:[\w-]*[_-])?(?:password|passwd|api[_-]?key|access[_-]?token|auth[_-]?token|secret)["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi, '$1[redacted]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,})\b/g, '[redacted]');
}

function expandHome(p) {
  if (!p) return '';
  return p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}

export function parseCodexModelsFromConfig(codexHome) {
  const configPath = path.join(codexHome, 'config.toml');
  let defaultModel = '';
  const models = new Set();
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8');
    const mDefault = /^\s*model\s*=\s*"([^"]+)"/m.exec(raw);
    if (mDefault) { defaultModel = mDefault[1].trim(); models.add(defaultModel); }
    for (const m of raw.matchAll(/^\s*model\s*=\s*"([^"]+)"/gm)) {
      if (m[1]?.trim()) models.add(m[1].trim());
    }
    const mCat = /^\s*model_catalog_json\s*=\s*"([^"]+)"/m.exec(raw);
    const catalogPath = expandHome(mCat?.[1]?.trim() || '') || path.join(codexHome, 'models.json');
    if (catalogPath && fs.existsSync(catalogPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
        const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.models) ? parsed.models : []);
        for (const item of arr) {
          const id = typeof item === 'string' ? item : (item?.slug || item?.id || item?.name || '');
          if (id && typeof id === 'string') models.add(id.trim());
        }
      } catch { /* ignore invalid catalog */ }
    }
  }
  return { defaultModel, models: [...models] };
}

export function parseOpenCodeModelsOutput(stdout) {
  const models = [];
  for (const line of String(stdout || '').split('\n')) {
    const s = line.trim();
    if (!s || /\s/.test(s) || s.startsWith('─')) continue;
    if (s.includes('/')) models.push(s);
  }
  return { defaultModel: '', models: [...new Set(models)] };
}

export function parsePiModelsOutput(stdout) {
  const models = [];
  for (const line of String(stdout || '').split('\n')) {
    const s = line.trim();
    if (!s) continue;
    const cols = s.split(/\s+/);
    if (cols.length < 2) continue;
    if (cols[0].toLowerCase() === 'provider' && cols[1].toLowerCase() === 'model') continue;
    models.push(`${cols[0]}/${cols[1]}`);
  }
  return { defaultModel: '', models: [...new Set(models)] };
}

export function parseOpenCodeContextLimits(config) {
  const map = new Map();
  if (!config || typeof config !== 'object') return map;
  const providers = config.providers || config.provider || {};
  for (const [prov, pval] of Object.entries(providers)) {
    const models = pval?.models;
    if (!models) continue;
    if (Array.isArray(models)) {
      for (const m of models) {
        const ctx = Number(m?.limit?.context || m?.contextWindow || 0);
        const id = m?.modelID || m?.id;
        if (id && ctx > 0) {
          map.set(`${prov}/${id}`, ctx);
          map.set(String(id), ctx);
        }
      }
    } else if (typeof models === 'object') {
      for (const [key, m] of Object.entries(models)) {
        const ctx = Number(m?.limit?.context || m?.contextWindow || 0);
        const id = m?.modelID || m?.id || key;
        if (ctx > 0) {
          map.set(`${prov}/${key}`, ctx);
          map.set(`${prov}/${id}`, ctx);
          map.set(String(id), ctx);
        }
      }
    }
  }
  return map;
}

export function parsePiContextLimits(config) {
  const map = new Map();
  if (!config || typeof config !== 'object') return map;
  const providers = config.providers || {};
  for (const [prov, pval] of Object.entries(providers)) {
    for (const m of pval?.models || []) {
      const ctx = Number(m?.contextWindow || m?.limit?.context || 0);
      if (m?.id && ctx > 0) {
        map.set(`${prov}/${m.id}`, ctx);
        map.set(String(m.id), ctx);
      }
    }
  }
  return map;
}

export function parseOpenCodeCatalogLimits(catalog) {
  const map = new Map();
  const entries = Array.isArray(catalog) ? catalog : (catalog && typeof catalog === 'object' ? Object.values(catalog) : []);
  for (const entry of entries) {
    const fallbackProv = entry?.info?.id || entry?.id || '';
    const models = entry?.models;
    if (!models) continue;
    const list = Array.isArray(models) ? models : Object.values(models);
    for (const m of list) {
      const ctx = Number(m?.limit?.context || m?.contextWindow || 0);
      if (ctx <= 0) continue;
      const id = String(m?.modelID || m?.id || '').trim();
      if (!id) continue;
      const prov = String(m?.providerID || fallbackProv || '').trim();
      if (prov) map.set(`${prov}/${id}`, ctx);
      if (!map.has(id)) map.set(id, ctx);
    }
  }
  return map;
}

const jsonLimitCache = new Map();
const catalogLimitCache = new Map();

function readCachedLimits(file, parser) {
  try {
    const st = fs.statSync(file);
    const stamp = `${st.size}:${st.mtimeMs}`;
    const hit = jsonLimitCache.get(file);
    if (hit?.stamp === stamp) return { stamp, map: hit.map };
    const map = parser(JSON.parse(fs.readFileSync(file, 'utf8')));
    jsonLimitCache.set(file, { stamp, map });
    return { stamp, map };
  } catch {
    return { stamp: '', map: new Map() };
  }
}

function readOpenCodeCatalogLimits(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return new Map();
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const metaRow = db.prepare("SELECT key, value FROM kv WHERE key LIKE 'models-dev:%:catalog:meta' ORDER BY key DESC LIMIT 1").get();
    let stamp = '';
    if (metaRow?.value) {
      try {
        const meta = JSON.parse(metaRow.value);
        stamp = `${metaRow.key}:${meta.digest || meta.updatedAt || ''}`;
      } catch { /* ignore */ }
    }
    const cached = catalogLimitCache.get(dbPath);
    if (stamp && cached?.stamp === stamp) return cached.map;

    const row = db.prepare("SELECT key, value FROM kv WHERE key LIKE 'models-dev:%:catalog' ORDER BY key DESC LIMIT 1").get();
    if (!row?.value) return new Map();
    const obj = JSON.parse(row.value);
    const finalStamp = stamp || `${row.key}:${obj.digest || obj.updatedAt || ''}`;
    if (cached?.stamp === finalStamp) return cached.map;
    if (typeof obj.base !== 'string' || !obj.base) return new Map();

    const rawJson = zlib.gunzipSync(Buffer.from(obj.base, 'base64')).toString('utf8');
    const map = parseOpenCodeCatalogLimits(JSON.parse(rawJson));
    catalogLimitCache.set(dbPath, { stamp: finalStamp, map });
    return map;
  } catch {
    return new Map();
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export function loadOpenCodeContextLimits(env = process.env, dbPath = '') {
  const xdgConfig = String(env.XDG_CONFIG_HOME || '').trim() || path.join(os.homedir(), '.config');
  const resolvedDb = dbPath
    || String(env.STACK_AGY_OPENCODE_DB || '').trim()
    || path.join(String(env.XDG_DATA_HOME || '').trim() || path.join(os.homedir(), '.local', 'share'), 'opencode', 'opencode.db');
  const builtin = readOpenCodeCatalogLimits(resolvedDb);
  const custom = readCachedLimits(path.join(xdgConfig, 'opencode', 'opencode.json'), parseOpenCodeContextLimits).map;
  if (!builtin.size) return custom;
  if (!custom.size) return builtin;
  return new Map([...builtin, ...custom]);
}

export function loadPiContextLimits(env = process.env) {
  const dir = String(env.PI_CODING_AGENT_DIR || '').trim() || path.join(os.homedir(), '.pi', 'agent');
  return readCachedLimits(path.join(dir, 'models.json'), parsePiContextLimits).map;
}

export function lookupContextWindow(limits, model) {
  if (!limits || !model) return null;
  const raw = String(model).trim();
  if (!raw) return null;
  if (limits.has(raw)) return limits.get(raw);
  const slash = raw.indexOf('/');
  if (slash > 0) {
    const shortName = raw.slice(slash + 1);
    if (limits.has(shortName)) return limits.get(shortName);
  }
  return null;
}

const modelCache = new Map();

export async function listRunnerModels(runner, env = process.env) {
  if (!isValidRunner(runner)) return { runner, defaultModel: '', models: [] };
  const cached = modelCache.get(runner);
  if (cached && Date.now() - cached.at < 60000) return cached.data;

  let data = { runner, defaultModel: '', models: [] };
  try {
    if (runner === 'codex') {
      const codexHome = String(env.CODEX_HOME || '').trim() || path.join(os.homedir(), '.codex');
      data = { runner, ...parseCodexModelsFromConfig(codexHome) };
    } else if (runner === 'opencode') {
      const { command, available } = resolveBinary('opencode', 'STACK_AGY_OPENCODE_BIN', env);
      if (available) {
        const { stdout } = await execFileAsync(command, ['models'], { timeout: 6000, env });
        data = { runner, ...parseOpenCodeModelsOutput(stdout) };
      }
    } else if (runner === 'pi') {
      const { command, available } = resolveBinary('pi', 'STACK_AGY_PI_BIN', env);
      if (available) {
        const { stdout } = await execFileAsync(command, ['--list-models'], { timeout: 6000, env });
        data = { runner, ...parsePiModelsOutput(stdout) };
      }
    }
  } catch { /* fallback to empty list */ }

  modelCache.set(runner, { at: Date.now(), data });
  return data;
}

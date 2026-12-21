import transport from '../vendor/websocket.cjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createSessionRepo, taskTitle } from '../codex-sessions.mjs';
import { RUNNER_META, parseCodexModelsFromConfig, resolveBinary } from './registry.mjs';

const { WebSocket } = transport;
const run = promisify(execFile);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const clientInfo = { name: 'stack_agy_agent_board', title: '代理任务', version: '0.2.0' };

const VALID_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function normalizeEffort(raw) {
  const value = String(raw || '').trim().toLowerCase();
  return VALID_EFFORTS.has(value) ? value : '';
}

const TEAM_MODES = {
  solo: '',
  parallel: '请使用子智能体并行核查可独立处理的事项，分配明确的工作范围，等待实际回报，再由主智能体汇总结果。',
  review: '请主智能体完成任务后，派一名子智能体独立验收，等待实际回报，再汇总验证结论与遗留问题。'
};

function mapCodexApproval(method, params, onApprovalRequest, getPermissionMode) {
  const mode = getPermissionMode();
  const threadId = params?.threadId || params?.thread_id || '';
  const turnId = params?.turnId || params?.turn_id || '';
  const command = Array.isArray(params?.command)
    ? params.command.join(' ')
    : String(params?.command || params?.parsedCmd || '');
  const filePath = String(params?.filePath || params?.path || params?.grantRoot || '');
  const isPatch = /Patch|FileChange/i.test(method);
  const action = isPatch ? 'file_write' : (method === 'item/permissions/requestApproval' ? 'permissions' : 'command');

  const verdict = typeof onApprovalRequest === 'function'
    ? onApprovalRequest({ runner: 'codex', sessionId: threadId, turnId, action, command, filePath, cwd: params?.cwd || '' })
    : { decision: mode === 'workspace' ? 'accept' : 'decline', reason: 'default' };

  if (method === 'item/permissions/requestApproval') {
    return verdict.decision === 'accept'
      ? { permissions: params?.permissions || {}, scope: 'turn' }
      : { permissions: {} };
  }
  const decision = ['accept', 'decline', 'cancel'].includes(verdict.decision) ? verdict.decision : 'decline';
  return { decision };
}

export function createCodexClient({
  onEvent = () => {},
  getPermissionMode = () => 'workspace',
  onApprovalRequest = null,
  stopDaemonOnClose = false,
  command
} = {}) {
  const bin = command || resolveBinary('codex', 'STACK_AGY_CODEX_BIN').command;
  let proxy, ready, serial = 0;
  let connected = false;
  let lastError = '';
  const pending = new Map();

  function request(method, params) {
    const id = ++serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Object.assign(new Error('等待 Codex 回执超时，请刷新任务确认送达状态。'), { uncertain: true }));
      }, 25000);
      pending.set(id, { resolve, reject, timer });
      proxy.send(JSON.stringify({ id, method, params }));
    });
  }

  async function connect() {
    const { stdout } = await run(bin, ['app-server', 'daemon', 'start'], { timeout: 12000 });
    const info = stdout.trim().split('\n').map((line) => {
      try { return JSON.parse(line); } catch { return {}; }
    }).findLast((row) => row.socketPath);
    if (!info) throw new Error('本机 Codex 未返回执行器地址，请更新 Codex CLI。');
    const proc = new WebSocket('ws+unix://' + info.socketPath + ':/', { handshakeTimeout: 7000 });
    proxy = proc;
    const disconnect = (err) => {
      if (proxy !== proc) return;
      connected = false;
      if (err) lastError = String(err.message || err);
      ready = null;
      proxy = null;
      for (const { reject, timer } of pending.values()) {
        clearTimeout(timer);
        reject(Object.assign(new Error('Codex 执行器连接中断，请刷新任务检查回执。'), { uncertain: true }));
      }
      pending.clear();
    };
    proc.on('error', disconnect);
    proc.on('close', () => disconnect());
    proc.on('message', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.method && msg.id != null) {
        let result = null;
        if (msg.method === 'item/permissions/requestApproval' || /Approval$/i.test(msg.method)) {
          result = mapCodexApproval(msg.method, msg.params || {}, onApprovalRequest, getPermissionMode);
        }
        proc.send(JSON.stringify(result ? { id: msg.id, result } : {
          id: msg.id, error: { code: -32601, message: 'Unsupported interactive request' }
        }));
      } else if (msg.method) {
        onEvent(msg.method, msg.params || {});
      } else if (pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const err = new Error(String(msg.error.message || 'Codex 拒绝请求'));
          err.code = msg.error.code;
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
      }
    });
    await new Promise((resolve, reject) => { proc.once('open', resolve); proc.once('error', reject); });
    await request('initialize', { clientInfo });
    proc.send(JSON.stringify({ method: 'initialized' }));
    connected = true;
    lastError = '';
  }

  return {
    get status() {
      return { connected, lastError };
    },
    async call(method, params) {
      if (!ready) ready = connect().catch((e) => { proxy?.terminate(); ready = null; connected = false; lastError = String(e.message || e); throw e; });
      await ready;
      return request(method, params);
    },
    close() {
      connected = false;
      proxy?.terminate();
      if (stopDaemonOnClose) {
        run(bin, ['app-server', 'daemon', 'stop'], { timeout: 5000 }).catch(() => {});
      }
    }
  };
}

function tagSummary(summary) {
  if (!summary) return summary;
  return { ...summary, runner: 'codex' };
}

export function createCodexRunner({
  codexHome,
  onEvent,
  getPermissionMode = () => 'workspace',
  onApprovalRequest = null,
  stopDaemonOnClose = false,
  client
} = {}) {
  const repo = createSessionRepo({ codexHome });
  const rpc = client || createCodexClient({ onEvent, getPermissionMode, onApprovalRequest, stopDaemonOnClose });
  const capabilities = { ...RUNNER_META.codex.capabilities };
  const activeTurns = new Map();

  return {
    id: 'codex',
    label: RUNNER_META.codex.label,
    capabilities,
    get dataSource() { return repo.sessionsDir; },
    get connectionStatus() { return rpc.status || { connected: false, lastError: '' }; },
    exists() { return repo.exists(); },
    isActive(id) { return activeTurns.has(String(id || '').toLowerCase()); },
    list({ days, dispatches, onlyDispatched = false, query, limit } = {}) {
      if (!repo.exists()) return [];
      const rows = repo.list({ days, source: 'all', dispatches, onlyDispatched, query, limit });
      return rows.map(tagSummary);
    },
    detail(id, opts) {
      const d = repo.detail(String(id || '').toLowerCase(), opts);
      if (!d) return null;
      return { ...d, summary: tagSummary(d.summary) };
    },
    item(id, seq) {
      return repo.item(String(id || '').toLowerCase(), seq);
    },
    previewFile(id, targetPath, opts = {}) {
      return repo.filePreview(String(id || '').toLowerCase(), targetPath, Boolean(opts?.replyLink));
    },
    deliveryEvidence(id) {
      return repo.deliveryEvidence(String(id || '').toLowerCase());
    },
    validateId(id) {
      return uuid.test(String(id || ''));
    },
    async listModels(env = process.env) {
      try {
        const res = await rpc.call('model/list', {});
        const items = Array.isArray(res?.data) ? res.data : (Array.isArray(res?.models) ? res.models : []);
        const models = items.map((m) => (typeof m === 'string' ? m : (m?.id || m?.slug || m?.model || ''))).filter(Boolean);
        const def = items.find((m) => m?.isDefault)?.id || models[0] || '';
        if (models.length) return { runner: 'codex', defaultModel: def, models: [...new Set(models)] };
      } catch (e) {
        if (e?.code !== -32601) { /* fallback to config.toml */ }
      }
      const home = codexHome || String(env.CODEX_HOME || '').trim() || repo.codexHome;
      return { runner: 'codex', ...parseCodexModelsFromConfig(home) };
    },
    async startThread({ cwd, mode = 'solo', text, key, options = {} }) {
      const perm = getPermissionMode();
      const model = typeof options.model === 'string' && options.model.trim() ? options.model.trim() : '';
      const effort = normalizeEffort(options.thinking || options.effort);
      const sandbox = perm === 'readonly' ? 'read-only' : 'workspace-write';
      const approvalPolicy = perm === 'workspace' ? 'on-request' : 'on-request';
      const startParams = {
        cwd,
        threadSource: 'antigravity-board',
        ephemeral: false,
        sandbox,
        approvalPolicy,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {})
      };
      const { thread } = await rpc.call('thread/start', startParams);
      if (!uuid.test(thread?.id)) throw new Error('Codex 未返回有效的会话 ID。');
      const prompt = text + (TEAM_MODES[mode] ? '\n\n' + TEAM_MODES[mode] : '');
      const result = await rpc.call('turn/start', {
        threadId: thread.id,
        input: [{ type: 'text', text: prompt }],
        clientUserMessageId: key,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {})
      });
      const turn = result.turn?.id || result.turnId;
      if (!turn) throw Object.assign(new Error('Codex 未确认本轮 ID，请核对执行日志。'), { uncertain: true, threadId: thread.id });
      activeTurns.set(thread.id.toLowerCase(), turn);
      return { id: thread.id, turn, pid: null, receipt: 'confirmed', title: taskTitle(text) };
    },
    async continueThread({ id, cwd, previous, action, mode = 'solo', text, key, options = {} }) {
      if (action !== 'steer') {
        const { thread } = await rpc.call('thread/resume', { threadId: id, cwd });
        if (thread.turns?.at(-1)?.id !== previous) throw new Error('执行器中的轮次已变化，请取回草稿并核对。');
        if (thread.id !== id || thread.status?.type === 'active' || thread.turns?.at(-1)?.status === 'inProgress') {
          throw new Error('当前轮次正在执行，请刷新后再发指令。');
        }
      }
      const model = typeof options.model === 'string' && options.model.trim() ? options.model.trim() : '';
      const effort = normalizeEffort(options.thinking || options.effort);
      const prompt = text + (TEAM_MODES[mode] ? '\n\n' + TEAM_MODES[mode] : '');
      const params = {
        threadId: id,
        input: [{ type: 'text', text: prompt }],
        clientUserMessageId: key,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {})
      };
      const result = action === 'steer'
        ? await rpc.call('turn/steer', { ...params, expectedTurnId: previous })
        : await rpc.call('turn/start', params);
      const turn = result.turn?.id || result.turnId;
      if (!turn) throw Object.assign(new Error('Codex 未确认本轮 ID，请核对执行日志。'), { uncertain: true });
      activeTurns.set(String(id).toLowerCase(), turn);
      return { id, turn, pid: null, receipt: 'confirmed' };
    },
    async stop(id, { turnId = '' } = {}) {
      const key = String(id || '').toLowerCase();
      const targetTurn = turnId || activeTurns.get(key) || '';
      if (!targetTurn) return false;
      try {
        await rpc.call('turn/interrupt', { threadId: id, turnId: targetTurn });
        activeTurns.delete(key);
        return true;
      } catch (e) {
        if (e?.code === -32601) {
          capabilities.stop = false;
        }
        return false;
      }
    },
    close() {
      activeTurns.clear();
      rpc.close?.();
    }
  };
}

import transport from '../vendor/websocket.cjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createSessionRepo, taskTitle } from '../codex-sessions.mjs';
import { RUNNER_META, resolveBinary } from './registry.mjs';

const { WebSocket } = transport;
const run = promisify(execFile);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const clientInfo = { name: 'stack_agy_agent_board', title: '代理任务', version: '0.1.0' };

const TEAM_MODES = {
  solo: '',
  parallel: '请使用子智能体并行核查可独立处理的事项，分配明确的工作范围，等待实际回报，再由主智能体汇总结果。',
  review: '请主智能体完成任务后，派一名子智能体独立验收，等待实际回报，再汇总验证结论与遗留问题。'
};

export function createCodexClient({ onEvent = () => {}, getPermissionMode = () => 'auto', command } = {}) {
  const bin = command || resolveBinary('codex', 'STACK_AGY_CODEX_BIN').command;
  let proxy, ready, serial = 0;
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
    const disconnect = () => {
      if (proxy !== proc) return;
      ready = null;
      proxy = null;
      for (const { reject, timer } of pending.values()) {
        clearTimeout(timer);
        reject(Object.assign(new Error('Codex 执行器连接中断，请刷新任务检查回执。'), { uncertain: true }));
      }
      pending.clear();
    };
    proc.on('error', disconnect);
    proc.on('close', disconnect);
    proc.on('message', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.method && msg.id != null) {
        const autoApprove = getPermissionMode() === 'auto';
        let result;
        if (msg.method === 'item/permissions/requestApproval') {
          result = autoApprove ? { permissions: msg.params?.permissions || {}, scope: 'turn' } : { permissions: {} };
        } else if (/requestApproval$/.test(msg.method)) {
          result = { decision: autoApprove ? 'accept' : 'decline' };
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
        if (msg.error) entry.reject(new Error(String(msg.error.message || 'Codex 拒绝请求')));
        else entry.resolve(msg.result);
      }
    });
    await new Promise((resolve, reject) => { proc.once('open', resolve); proc.once('error', reject); });
    await request('initialize', { clientInfo });
    proc.send(JSON.stringify({ method: 'initialized' }));
  }

  return {
    async call(method, params) {
      if (!ready) ready = connect().catch((e) => { proxy?.terminate(); ready = null; throw e; });
      await ready;
      return request(method, params);
    },
    close() { proxy?.terminate(); }
  };
}

function tagSummary(summary) {
  if (!summary) return summary;
  return { ...summary, runner: 'codex' };
}

export function createCodexRunner({ codexHome, onEvent, getPermissionMode = () => 'auto', client } = {}) {
  const repo = createSessionRepo({ codexHome });
  const rpc = client || createCodexClient({ onEvent, getPermissionMode });

  return {
    id: 'codex',
    label: RUNNER_META.codex.label,
    capabilities: RUNNER_META.codex.capabilities,
    get dataSource() { return repo.sessionsDir; },
    exists() { return repo.exists(); },
    list({ days, dispatches, query, limit } = {}) {
      if (!repo.exists()) return [];
      const rows = repo.list({ days, source: 'exec', dispatches, query, limit });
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
    previewFile(id, targetPath, opts) {
      return repo.previewFile(String(id || '').toLowerCase(), targetPath, opts);
    },
    deliveryEvidence(id) {
      return repo.deliveryEvidence(String(id || '').toLowerCase());
    },
    validateId(id) {
      return uuid.test(String(id || ''));
    },
    async startThread({ cwd, mode = 'solo', text, key, options = {} }) {
      const autoApprove = getPermissionMode() === 'auto';
      const model = typeof options.model === 'string' && options.model.trim() ? options.model.trim() : '';
      const startParams = {
        cwd,
        threadSource: 'antigravity-board',
        ephemeral: false,
        ...(model ? { model } : {}),
        ...(autoApprove ? { sandbox: 'workspace-write', approvalPolicy: 'never' } : {})
      };
      const { thread } = await rpc.call('thread/start', startParams);
      if (!uuid.test(thread?.id)) throw new Error('Codex 未返回有效的会话 ID。');
      const prompt = text + (TEAM_MODES[mode] ? '\n\n' + TEAM_MODES[mode] : '');
      const result = await rpc.call('turn/start', {
        threadId: thread.id,
        input: [{ type: 'text', text: prompt }],
        clientUserMessageId: key,
        ...(model ? { model } : {})
      });
      const turn = result.turn?.id || result.turnId;
      if (!turn) throw Object.assign(new Error('Codex 未确认本轮 ID，请核对执行日志。'), { uncertain: true, threadId: thread.id });
      return { id: thread.id, turn, title: taskTitle(text) };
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
      const prompt = text + (TEAM_MODES[mode] ? '\n\n' + TEAM_MODES[mode] : '');
      const params = { threadId: id, input: [{ type: 'text', text: prompt }], clientUserMessageId: key, ...(model ? { model } : {}) };
      const result = action === 'steer'
        ? await rpc.call('turn/steer', { ...params, expectedTurnId: previous })
        : await rpc.call('turn/start', params);
      const turn = result.turn?.id || result.turnId;
      if (!turn) throw Object.assign(new Error('Codex 未确认本轮 ID，请核对执行日志。'), { uncertain: true });
      return { id, turn };
    },
    stop() {
      return false;
    },
    close() {
      rpc.close?.();
    }
  };
}

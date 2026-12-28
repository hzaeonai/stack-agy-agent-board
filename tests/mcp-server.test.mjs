import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createRuntime, handleToolCall, APP_MIME_TYPE, APP_RESOURCE_URI } from '../plugin/server/index.mjs';

function isolatedEnv(tmp) {
  return {
    ...process.env,
    HOME: path.join(tmp, 'home'),
    XDG_CONFIG_HOME: path.join(tmp, 'home', '.config'),
    CODEX_HOME: path.join(tmp, 'home', '.codex'),
    PI_CODING_AGENT_DIR: path.join(tmp, 'home', '.pi', 'agent')
  };
}

test('MCP 协议端到端握手、工具清单与 UI 资源读取', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-mcp-'));
  const serverPath = path.resolve('plugin/server/index.mjs');
  const child = spawn(process.execPath, [serverPath, `--data-dir=${tmp}`], { stdio: ['pipe', 'pipe', 'pipe'], env: isolatedEnv(tmp) });
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id != null && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  const call = (id, method, params = {}) => new Promise((resolve) => {
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  try {
    const init = await call(1, 'initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'stack-agy-agent-board');

    const toolsRes = await call(2, 'tools/list');
    const tools = toolsRes.result.tools;
    const modelVisible = tools.filter((t) => !t._meta?.ui?.visibility?.includes('app')).map((t) => t.name);
    assert.deepEqual(modelVisible, ['open_agent_board', 'dispatch_agent_task', 'get_agent_task']);

    const openTool = tools.find((t) => t.name === 'open_agent_board');
    assert.equal(openTool._meta.ui.resourceUri, APP_RESOURCE_URI);
    assert.equal(openTool._meta['com.google.antigravity/ui'].entrypoints.length, 2);
    assert.equal(openTool._meta['com.google.antigravity/ui'].entrypoints[0].hideFloatingComposer, true);

    const resRead = await call(3, 'resources/read', { uri: APP_RESOURCE_URI });
    assert.equal(resRead.result.contents[0].mimeType, APP_MIME_TYPE);
    assert.ok(resRead.result.contents[0].text.includes('<html'));
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('通过软链接路径启动 MCP server 也能正常响应 initialize（回归测试）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-symlink-'));
  const linkDir = path.join(tmp, 'linked-plugin');
  fs.symlinkSync(path.resolve('plugin'), linkDir);
  const child = spawn(process.execPath, [path.join(linkDir, 'server', 'index.mjs'), `--data-dir=${path.join(tmp, 'data')}`], { stdio: ['pipe', 'pipe', 'pipe'], env: isolatedEnv(tmp) });
  const rl = readline.createInterface({ input: child.stdout });
  try {
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('软链启动 initialize 超时')), 5000);
      rl.once('line', (line) => { clearTimeout(timer); resolve(JSON.parse(line)); });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`软链启动提前退出: ${code}`)); });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n');
    });
    assert.equal(reply.result.serverInfo.name, 'stack-agy-agent-board');
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('dispatch_agent_task 默认使用当前工作区、不写死模型，并支持多引擎路由与中止', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-ctrl-'));
  const calls = [];
  const makeFakeRunner = (id, canStop = true) => ({
    id,
    label: id,
    capabilities: { steer: id === 'codex', queue: true, stop: canStop, teamMode: id === 'codex', model: true },
    exists: () => true,
    isActive: () => true,
    list: () => [],
    detail: () => null,
    item: () => null,
    previewFile: () => null,
    validateId: () => true,
    async startThread(params) {
      calls.push({ runner: id, params });
      return { id: id === 'opencode' ? 'ses_mock123456' : '01a24e42-66c0-73c3-9a09-5bb2129f5d58', turn: 't1', pid: 999, title: params.text.slice(0, 20) };
    },
    async continueThread(params) {
      calls.push({ runner: id, continue: true, params });
      return { id: params.id, turn: 't2', pid: 1000 };
    },
    stop: () => canStop,
    close: () => {}
  });

  const ctx = createRuntime({
    dataDir: tmp,
    defaultCwd: tmp,
    env: isolatedEnv(tmp),
    runners: { codex: makeFakeRunner('codex', false), opencode: makeFakeRunner('opencode', true), pi: makeFakeRunner('pi', true) },
    dispatches: () => ({ codex: new Map(), opencode: new Map(), pi: new Map() })
  });

  try {
    // 1. 不传 cwd 和 model，验证默认工作区且不注入写死模型
    const r1 = await handleToolCall('dispatch_agent_task', { runner: 'opencode', prompt: '跑一次检查' }, ctx);
    assert.ok(!r1.isError);
    assert.equal(calls[0].runner, 'opencode');
    assert.equal(calls[0].params.cwd, fs.realpathSync(tmp));
    assert.equal(calls[0].params.options.model, undefined);

    // 2. 显式指定模型给 Codex，验证准确透传
    const r2 = await handleToolCall('dispatch_agent_task', { runner: 'codex', prompt: '写单测', model: 'deepseek-flash' }, ctx);
    assert.ok(!r2.isError);
    assert.equal(calls[1].params.options.model, 'deepseek-flash');

    // 3. 刚派发的任务立即在看板列表中可见（占位卡片）
    const listRes = await handleToolCall('app_list_sessions', { days: 3, runner: 'all' }, ctx);
    assert.equal(listRes.structuredContent.sessions.length, 2);

    // 4. 中止 OpenCode 任务
    const stopRes = await handleToolCall('app_stop_task', { runner: 'opencode', id: 'ses_mock123456' }, ctx);
    assert.equal(stopRes.structuredContent.stopped, true);
  } finally {
    ctx.controls.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('dispatch_agent_task 支持 taskKey 自动复用会话、跨目录/跨执行器隔离与 forceNew 强开', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-taskkey-'));
  const dirA = path.join(tmp, 'proj-a');
  const dirB = path.join(tmp, 'proj-b');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });

  const calls = [];
  let seq = 0;
  const active = new Map();
  const lastTurn = new Map();
  const makeFakeRunner = (id) => ({
    id,
    label: id,
    capabilities: { steer: id === 'codex', queue: true, stop: true, teamMode: id === 'codex', model: true },
    exists: () => true,
    isActive: (sid) => Boolean(active.get(sid)),
    list: () => [],
    detail: (sid) => ({
      summary: { id: sid, cwd: dirA, status: active.get(sid) ? 'running' : 'idle' },
      turns: [{ id: lastTurn.get(sid) || 't1', status: active.get(sid) ? 'running' : 'completed' }],
      items: [],
      files: []
    }),
    item: () => null,
    previewFile: () => null,
    validateId: () => true,
    async startThread(params) {
      seq += 1;
      const sid = id === 'opencode'
        ? `ses_mock_${seq}`
        : `01a24e42-66c0-73c3-9a09-5bb2129f5d0${seq}`;
      active.set(sid, false);
      lastTurn.set(sid, `t${seq}`);
      calls.push({ kind: 'start', runner: id, sid, params });
      return { id: sid, turn: `t${seq}`, pid: null, title: params.text.slice(0, 20) };
    },
    async continueThread(params) {
      const t = `t_cont_${calls.length + 1}`;
      lastTurn.set(params.id, t);
      calls.push({ kind: 'continue', runner: id, sid: params.id, action: params.action, params });
      return { id: params.id, turn: t, pid: null };
    },
    stop: () => true,
    close: () => {}
  });

  const ctx = createRuntime({
    dataDir: path.join(tmp, 'data'),
    defaultCwd: tmp,
    env: isolatedEnv(tmp),
    runners: { codex: makeFakeRunner('codex'), opencode: makeFakeRunner('opencode'), pi: makeFakeRunner('pi') },
    dispatches: () => ({ codex: new Map(), opencode: new Map(), pi: new Map() })
  });

  try {
    // 1. 首次带 taskKey 派发：新建会话
    const r1 = await handleToolCall('dispatch_agent_task', {
      runner: 'codex',
      cwd: dirA,
      taskKey: 'fix-login',
      prompt: '排查登录问题'
    }, ctx);
    assert.ok(!r1.isError);
    assert.equal(r1.structuredContent.reused, false);
    assert.equal(r1.structuredContent.taskKey, 'fix-login');
    const firstId = r1.structuredContent.id;
    assert.equal(calls.length, 1);
    assert.equal(calls[0].kind, 'start');

    // 2. 运行中相同 runner + cwd + taskKey 再次派发：自动复用会话（steer 纠偏），不开新会话
    const r2 = await handleToolCall('dispatch_agent_task', {
      runner: 'codex',
      cwd: dirA,
      taskKey: '  fix-login  ',
      prompt: '顺便把验证码逻辑也看下'
    }, ctx);
    assert.ok(!r2.isError);
    assert.equal(r2.structuredContent.reused, true);
    assert.equal(r2.structuredContent.reuseSource, 'taskKey');
    assert.equal(r2.structuredContent.id, firstId);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].kind, 'continue');
    assert.equal(calls[1].sid, firstId);
    assert.equal(calls[1].action, 'steer');
    assert.ok(r2.content[0].text.includes('按 taskKey 复用会话'));

    // 2b. 上一轮完成后再次用相同 taskKey 派发：自动复用会话（resume 续轮）
    ctx.controls.ingestEvent({ runner: 'codex', sessionId: firstId, turnId: 't1', type: 'turn.completed', payload: {} }, 'event');
    const r2b = await handleToolCall('dispatch_agent_task', {
      runner: 'codex',
      cwd: dirA,
      taskKey: 'fix-login',
      prompt: '再补一个边界单测'
    }, ctx);
    assert.ok(!r2b.isError);
    assert.equal(r2b.structuredContent.reused, true);
    assert.equal(r2b.structuredContent.id, firstId);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].kind, 'continue');
    assert.equal(calls[2].sid, firstId);
    assert.equal(calls[2].action, 'resume');

    // 3. 不同目录使用相同 taskKey：隔离，新建独立会话
    const r3 = await handleToolCall('dispatch_agent_task', {
      runner: 'codex',
      cwd: dirB,
      taskKey: 'fix-login',
      prompt: '另一个项目的登录问题'
    }, ctx);
    assert.ok(!r3.isError);
    assert.equal(r3.structuredContent.reused, false);
    assert.notEqual(r3.structuredContent.id, firstId);
    assert.equal(calls[3].kind, 'start');

    // 4. 不同 runner 使用相同 cwd + taskKey：隔离，新建独立会话
    const r4 = await handleToolCall('dispatch_agent_task', {
      runner: 'opencode',
      cwd: dirA,
      taskKey: 'fix-login',
      prompt: '让 OpenCode 也看下'
    }, ctx);
    assert.ok(!r4.isError);
    assert.equal(r4.structuredContent.reused, false);
    assert.equal(calls[4].kind, 'start');

    // 5. 传 forceNew: true：强制新开会话，并接管该 taskKey
    const r5 = await handleToolCall('dispatch_agent_task', {
      runner: 'codex',
      cwd: dirA,
      taskKey: 'fix-login',
      forceNew: true,
      prompt: '从头重新排查登录问题'
    }, ctx);
    assert.ok(!r5.isError);
    assert.equal(r5.structuredContent.reused, false);
    const secondId = r5.structuredContent.id;
    assert.notEqual(secondId, firstId);
    assert.equal(calls[5].kind, 'start');

    // 6. 再次使用该 taskKey：复用最新接管的 secondId
    ctx.controls.ingestEvent({ runner: 'codex', sessionId: secondId, turnId: 't4', type: 'turn.completed', payload: {} }, 'event');
    const r6 = await handleToolCall('dispatch_agent_task', {
      runner: 'codex',
      cwd: dirA,
      taskKey: 'fix-login',
      prompt: '继续刚才的新排查'
    }, ctx);
    assert.ok(!r6.isError);
    assert.equal(r6.structuredContent.reused, true);
    assert.equal(r6.structuredContent.id, secondId);
    assert.equal(calls[6].kind, 'continue');
    assert.equal(calls[6].sid, secondId);
    assert.equal(calls[6].action, 'resume');

    // 7. 看板列表与详情均透传 taskKey
    const listRes = await handleToolCall('app_list_sessions', { days: 3, runner: 'codex' }, ctx);
    const listed = listRes.structuredContent.sessions.find((s) => s.id === secondId);
    assert.equal(listed?.taskKey, 'fix-login');
    const detailRes = await handleToolCall('app_get_session', { runner: 'codex', id: secondId }, ctx);
    assert.equal(detailRes.structuredContent.summary.taskKey, 'fix-login');
  } finally {
    ctx.controls.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

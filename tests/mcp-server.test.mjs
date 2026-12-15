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

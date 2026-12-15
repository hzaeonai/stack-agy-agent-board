import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  PROGRESS_HINT_PROMPT,
  appendProgressHint,
  calcChecklistProgress,
  extractTextProgress
} from '../plugin/server/progress.mjs';
import {
  applyRecord,
  createSessionState,
  normalizeItem,
  taskTitle
} from '../plugin/server/codex-sessions.mjs';
import { parseOpenCodeSession } from '../plugin/server/runners/opencode.mjs';
import { parsePiJsonl } from '../plugin/server/runners/pi.mjs';
import { createStore, DEFAULT_SETTINGS, sanitizeSettings } from '../plugin/server/store.mjs';
import { createRuntime, handleToolCall } from '../plugin/server/index.mjs';
import {
  PROGRESS_BLOCK_END,
  PROGRESS_BLOCK_START,
  PROGRESS_MCP_SERVER_NAME,
  removeProgressBlock,
  syncGlobalProgress,
  upsertProgressBlock
} from '../plugin/server/progress-sync.mjs';

function isolatedEnv(tmp) {
  return {
    ...process.env,
    HOME: path.join(tmp, 'home'),
    XDG_CONFIG_HOME: path.join(tmp, 'home', '.config'),
    CODEX_HOME: path.join(tmp, 'home', '.codex'),
    PI_CODING_AGENT_DIR: path.join(tmp, 'home', '.pi', 'agent')
  };
}

test('extractTextProgress 解析括号与 HTML 注释标记，忽略代码示例并取最后有效值', () => {
  assert.deepEqual(extractTextProgress('开始\n[progress: 45%]'), { percent: 45, stage: '' });
  assert.deepEqual(extractTextProgress('阶段完成 [progress: 45% 编写单测]'), { percent: 45, stage: '编写单测' });
  assert.deepEqual(extractTextProgress('<!-- progress: 45 -->'), { percent: 45, stage: '' });
  assert.deepEqual(extractTextProgress('说明\n<!-- progress: 60 打包验证 -->'), { percent: 60, stage: '打包验证' });
  assert.deepEqual(
    extractTextProgress('先前 [progress: 20% 初始化] 然后 [progress: 70% 核心实现]'),
    { percent: 70, stage: '核心实现' }
  );
  assert.deepEqual(
    extractTextProgress('先 [progress: 70% 核心实现]\n<!-- progress: 90 验收 -->'),
    { percent: 90, stage: '验收' }
  );
  // 非法百分比被忽略，回落到前一个合法标记
  assert.deepEqual(extractTextProgress('[progress: 30% 合法]\n[progress: 120% 越界]'), { percent: 30, stage: '合法' });
  assert.equal(extractTextProgress('[progress: 150%]'), null);
  assert.equal(extractTextProgress('[progress: -1%]'), null);
  assert.equal(extractTextProgress('没有进度标记'), null);

  // 围栏代码块与行内反引号中的示例必须忽略
  assert.equal(extractTextProgress('示例：\n```md\n[progress: 99% 示例]\n```\n'), null);
  assert.equal(extractTextProgress('示例 `[progress: 88%]` 不是真实上报'), null);
  assert.equal(extractTextProgress('示例 ``[progress: 88%]`` 不是真实上报'), null);
  assert.deepEqual(
    extractTextProgress('真实 [progress: 35% 实现] 之前还有 `[progress: 90%]` 和\n```\n<!-- progress: 95 -->\n```'),
    { percent: 35, stage: '实现' }
  );
});

test('calcChecklistProgress 按状态折算并限制在 0..100', () => {
  assert.equal(calcChecklistProgress([]), null);
  assert.equal(calcChecklistProgress(null), null);
  assert.equal(calcChecklistProgress('not-array'), null);
  assert.equal(calcChecklistProgress([{ status: 'completed' }, { status: 'DONE' }]), 100);
  assert.equal(calcChecklistProgress([
    { status: 'Completed' },
    { status: 'IN_PROGRESS' },
    { status: 'pending' },
    { status: 'done' }
  ]), 63);
  assert.equal(calcChecklistProgress([
    { status: 'running' },
    { status: 'active' },
    { status: 'done' },
    { status: 'pending' }
  ]), 50);
  assert.equal(calcChecklistProgress([{ status: 'unknown' }, {}, null]), 0);
});

test('appendProgressHint 仅在启用、非空且未包含 progress 标记时追加', () => {
  assert.ok(PROGRESS_HINT_PROMPT.includes('[progress: 百分比% 简短阶段说明]'));
  assert.ok(PROGRESS_HINT_PROMPT.includes('[progress: 100%]'));
  const prompt = '实现进度体系';
  assert.equal(appendProgressHint(prompt), `${prompt}\n${PROGRESS_HINT_PROMPT}`);
  assert.equal(appendProgressHint(prompt, true), `${prompt}\n${PROGRESS_HINT_PROMPT}`);
  assert.equal(appendProgressHint(prompt, false), prompt);
  assert.equal(appendProgressHint('', true), '');
  assert.equal(appendProgressHint('   ', true), '   ');
  const withMarker = '完成任务 [progress: 30% 进行中]';
  assert.equal(appendProgressHint(withMarker, true), withMarker);
});

test('Codex 解析器支持任意 server 的 report_progress、update_plan 与文本标记', () => {
  const state = createSessionState('/tmp/codex-progress.jsonl', { keepItems: true });
  applyRecord(state, {
    type: 'event_msg',
    timestamp: '2026-12-15T01:00:00.000Z',
    payload: { type: 'task_started', turn_id: 't1' }
  });

  const norm = normalizeItem({
    type: 'McpToolCall',
    server: 'my_custom_progress',
    tool: 'report_progress',
    arguments: { percent: 42.6, stage: '编写单测' },
    status: 'completed',
    result: { content: [] }
  });
  assert.deepEqual(norm, { kind: 'progress', percent: 43, title: '43% · 编写单测', full: '' });

  applyRecord(state, {
    type: 'event_msg',
    timestamp: '2026-12-15T01:00:01.000Z',
    payload: {
      type: 'item_completed',
      turn_id: 't1',
      item: {
        type: 'McpToolCall',
        server: 'another_server',
        tool: 'report_progress',
        arguments: { percent: 42.6, stage: '编写单测' },
        status: 'completed',
        result: { content: [] }
      }
    }
  });
  assert.equal(state.progress, 43);
  assert.equal(state.items.find((it) => it.kind === 'progress')?.title, '43% · 编写单测');

  // update_plan 工具调用
  applyRecord(state, {
    type: 'event_msg',
    timestamp: '2026-12-15T01:00:02.000Z',
    payload: {
      type: 'item_completed',
      turn_id: 't1',
      item: {
        type: 'McpToolCall',
        server: 'codex',
        tool: 'update_plan',
        arguments: {
          plan: [
            { step: '实现', status: 'completed' },
            { step: '测试', status: 'in_progress' },
            { step: '构建', status: 'pending' }
          ]
        },
        status: 'completed',
        result: { content: [] }
      }
    }
  });
  assert.equal(state.progress, 50);

  // plan_update 事件
  applyRecord(state, {
    type: 'event_msg',
    timestamp: '2026-12-15T01:00:03.000Z',
    payload: {
      type: 'plan_update',
      plan: [
        { status: 'completed' },
        { status: 'completed' },
        { status: 'in_progress' },
        { status: 'pending' }
      ]
    }
  });
  assert.equal(state.progress, 63);

  // AgentMessage 文本标记
  applyRecord(state, {
    type: 'event_msg',
    timestamp: '2026-12-15T01:00:04.000Z',
    payload: {
      type: 'item_completed',
      turn_id: 't1',
      item: {
        type: 'AgentMessage',
        phase: 'commentary',
        content: [{ type: 'text', text: '阶段完成，继续验收 [progress: 77% 收尾]' }]
      }
    }
  });
  assert.equal(state.progress, 77);
});

function baseOpenCodeSession() {
  const now = 1797310325000;
  return {
    row: {
      id: 'ses_progress12345',
      directory: '/tmp/demo-project',
      title: '进度测试',
      version: '1.0.0',
      time_created: now - 10000,
      time_updated: now - 1000,
      time_busy: now - 5000,
      time_idle: now - 1000,
      idle_outcome: 'completed'
    },
    messages: [
      { id: 'msg_1', type: 'user', seq: 1, time_created: now - 9000, time_updated: now - 9000, data: '{}' },
      {
        id: 'msg_2', type: 'assistant', seq: 2, time_created: now - 8000, time_updated: now - 1000,
        data: JSON.stringify({ time: { created: now - 8000, completed: now - 1000 } })
      }
    ],
    baseParts: [
      {
        message_id: 'msg_1', ordinal: 0, type: 'text', time_created: now - 9000,
        data: JSON.stringify({ type: 'text', text: '实现进度体系' })
      }
    ]
  };
}

test('OpenCode 解析器支持任意 server report_progress、todowrite 与文本标记', () => {
  const { row, messages, baseParts } = baseOpenCodeSession();

  const reportParsed = parseOpenCodeSession(row, messages, [
    ...baseParts,
    {
      message_id: 'msg_2', ordinal: 0, type: 'tool', time_created: 1797310320000,
      data: JSON.stringify({
        name: 'mcp__custom_progress__report_progress',
        state: { status: 'completed', input: { percent: 35, stage: '实现核心' }, content: [] }
      })
    }
  ], { active: false });
  assert.equal(reportParsed.summary.progress, 35);
  assert.equal(reportParsed.items.find((it) => it.kind === 'progress')?.title, '35% · 实现核心');

  const todoParsed = parseOpenCodeSession(row, messages, [
    ...baseParts,
    {
      message_id: 'msg_2', ordinal: 0, type: 'tool', time_created: 1797310321000,
      data: JSON.stringify({
        name: 'todowrite',
        state: {
          status: 'completed',
          input: {
            todos: [
              { content: 'A', status: 'completed' },
              { content: 'B', status: 'in_progress' },
              { content: 'C', status: 'pending' }
            ]
          },
          content: []
        }
      })
    }
  ], { active: false });
  assert.equal(todoParsed.summary.progress, 50);

  const textParsed = parseOpenCodeSession(row, messages, [
    ...baseParts,
    {
      message_id: 'msg_2', ordinal: 0, type: 'text', time_created: 1797310322000,
      data: JSON.stringify({ type: 'text', text: '已完成阶段 [progress: 64% 验证中]' })
    }
  ], { active: false });
  assert.equal(textParsed.summary.progress, 64);
});

test('OpenCode 解析 execute 嵌套 state.metadata.toolCalls 的 report_progress 与 todowrite', () => {
  const { row, messages, baseParts } = baseOpenCodeSession();

  const nestedProgress = parseOpenCodeSession(row, messages, [
    ...baseParts,
    {
      message_id: 'msg_2', ordinal: 0, type: 'tool', time_created: 1797310320000,
      data: JSON.stringify({
        name: 'execute',
        state: {
          status: 'completed',
          input: { code: 'await tools.stack_agy_progress.report_progress({ percent: 43, stage: "实现核心" })' },
          metadata: {
            toolCalls: [{
              tool: 'stack_agy_progress_report_progress',
              status: 'completed',
              input: { percent: 43, stage: '实现核心' }
            }]
          },
          content: []
        }
      })
    }
  ], { active: false });
  assert.equal(nestedProgress.summary.progress, 43);
  const progressItem = nestedProgress.items.find((it) => it.kind === 'progress');
  assert.equal(progressItem?.title, '43% · 实现核心');
  // 纯嵌套进度调用的 execute 外层不再重复生成 other 条目
  assert.equal(nestedProgress.items.filter((it) => it.kind === 'other').length, 0);

  const nestedTodo = parseOpenCodeSession(row, messages, [
    ...baseParts,
    {
      message_id: 'msg_2', ordinal: 0, type: 'tool', time_created: 1797310330000,
      data: JSON.stringify({
        name: 'execute',
        state: {
          status: 'completed',
          input: { code: 'await tools.todowrite({ todos: [...] })' },
          metadata: {
            toolCalls: [{
              tool: 'todowrite',
              status: 'completed',
              input: {
                todos: [
                  { content: 'A', status: 'completed' },
                  { content: 'B', status: 'in_progress' },
                  { content: 'C', status: 'pending' }
                ]
              }
            }]
          },
          content: []
        }
      })
    }
  ], { active: false });
  assert.equal(nestedTodo.summary.progress, 50);
  assert.equal(nestedTodo.items.find((it) => it.kind === 'progress')?.title, '50%');
});

function piLines(extra) {
  return [
    JSON.stringify({
      type: 'session', version: 3, id: '01a24e42-66c0-73c3-9a09-5bb2129f5d58',
      timestamp: '2026-12-15T01:00:00.000Z', cwd: '/tmp/pi-proj'
    }),
    JSON.stringify({
      type: 'message', id: 'u1', timestamp: '2026-12-15T01:00:01.000Z',
      message: { role: 'user', content: [{ type: 'text', text: '实现进度体系' }] }
    }),
    ...extra
  ].join('\n');
}

test('Pi 解析器支持任意 report_progress、todowrite/update_plan 与文本标记', () => {
  const report = parsePiJsonl(piLines([
    JSON.stringify({
      type: 'message', id: 'a1', timestamp: '2026-12-15T01:00:02.000Z',
      message: {
        role: 'assistant', stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'c1', name: 'mcp__custom__report_progress', arguments: { percent: 55, stage: '构建' } }]
      }
    }),
    JSON.stringify({
      type: 'message', id: 'tr1', timestamp: '2026-12-15T01:00:03.000Z',
      message: { role: 'toolResult', toolCallId: 'c1', toolName: 'mcp__custom__report_progress', content: [{ type: 'text', text: 'ok' }], isError: false }
    })
  ]), { active: false });
  assert.equal(report.summary.progress, 55);
  assert.equal(report.items.find((it) => it.kind === 'progress')?.title, '55% · 构建');

  const todo = parsePiJsonl(piLines([
    JSON.stringify({
      type: 'message', id: 'a1', timestamp: '2026-12-15T01:00:02.000Z',
      message: {
        role: 'assistant', stopReason: 'toolUse',
        content: [{
          type: 'toolCall', id: 'c1', name: 'todowrite',
          arguments: {
            todos: [
              { status: 'completed' },
              { status: 'in_progress' },
              { status: 'pending' }
            ]
          }
        }]
      }
    }),
    JSON.stringify({
      type: 'message', id: 'tr1', timestamp: '2026-12-15T01:00:03.000Z',
      message: { role: 'toolResult', toolCallId: 'c1', toolName: 'todowrite', content: [{ type: 'text', text: 'ok' }], isError: false }
    })
  ]), { active: false });
  assert.equal(todo.summary.progress, 50);

  const plan = parsePiJsonl(piLines([
    JSON.stringify({
      type: 'message', id: 'a1', timestamp: '2026-12-15T01:00:02.000Z',
      message: {
        role: 'assistant', stopReason: 'toolUse',
        content: [{
          type: 'toolCall', id: 'c1', name: 'update_plan',
          arguments: {
            plan: [
              { status: 'completed' },
              { status: 'completed' },
              { status: 'running' },
              { status: 'pending' }
            ]
          }
        }]
      }
    }),
    JSON.stringify({
      type: 'message', id: 'tr1', timestamp: '2026-12-15T01:00:03.000Z',
      message: { role: 'toolResult', toolCallId: 'c1', toolName: 'update_plan', content: [{ type: 'text', text: 'ok' }], isError: false }
    })
  ]), { active: false });
  assert.equal(plan.summary.progress, 63);

  const text = parsePiJsonl(piLines([
    JSON.stringify({
      type: 'message', id: 'a1', timestamp: '2026-12-15T01:00:02.000Z',
      message: {
        role: 'assistant', stopReason: 'stop',
        content: [{ type: 'text', text: '阶段完成 [progress: 73% 收尾]' }]
      }
    })
  ]), { active: false });
  assert.equal(text.summary.progress, 73);
});

test('progress-mcp.mjs 真实子进程 stdio JSON-RPC 端到端测试', async () => {
  const script = path.resolve('plugin/server/progress-mcp.mjs');
  const child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id != null && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  const call = (id, method, params = {}) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`等待 JSON-RPC 响应超时：${method}`));
    }, 5000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    const init = await call(1, 'initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'progress-mcp');
    assert.equal(init.result.protocolVersion, '2024-11-05');

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const pong = await call(2, 'ping');
    assert.deepEqual(pong.result, {});

    const list = await call(3, 'tools/list');
    const tool = list.result.tools.find((t) => t.name === 'report_progress');
    assert.ok(tool);
    assert.deepEqual(tool.inputSchema, {
      type: 'object',
      required: ['percent'],
      properties: {
        percent: { type: 'integer', minimum: 0, maximum: 100 },
        stage: { type: 'string', maxLength: 120 }
      }
    });

    const ok = await call(4, 'tools/call', {
      name: 'report_progress',
      arguments: { percent: 45, stage: '编写单测' }
    });
    assert.ok(!ok.result.isError);
    assert.equal(ok.result.content[0].type, 'text');
    assert.ok(ok.result.content[0].text.includes('45%'));
    assert.ok(ok.result.content[0].text.includes('编写单测'));

    const over = await call(5, 'tools/call', {
      name: 'report_progress',
      arguments: { percent: 150 }
    });
    assert.equal(over.result.isError, true);
    assert.equal(over.result.content[0].type, 'text');

    const negative = await call(6, 'tools/call', {
      name: 'report_progress',
      arguments: { percent: -1 }
    });
    assert.equal(negative.result.isError, true);

    const nonInt = await call(7, 'tools/call', {
      name: 'report_progress',
      arguments: { percent: 50.5 }
    });
    assert.equal(nonInt.result.isError, true);

    const missing = await call(8, 'tools/call', {
      name: 'report_progress',
      arguments: {}
    });
    assert.equal(missing.result.isError, true);
  } finally {
    child.kill('SIGTERM');
  }
});

test('store 的 injectProgressHint 默认开启并持久化布尔值', () => {
  assert.equal(DEFAULT_SETTINGS.injectProgressHint, true);
  assert.equal(sanitizeSettings({}).injectProgressHint, true);
  assert.equal(sanitizeSettings({ injectProgressHint: false }).injectProgressHint, false);
  assert.equal(sanitizeSettings({ injectProgressHint: true }).injectProgressHint, true);
  assert.equal(sanitizeSettings({ injectProgressHint: 'false' }).injectProgressHint, true);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-settings-'));
  try {
    const store = createStore(tmp);
    assert.equal(store.loadSettings().injectProgressHint, true);
    const off = store.saveSettings({ injectProgressHint: false });
    assert.equal(off.injectProgressHint, false);
    assert.equal(createStore(tmp).loadSettings().injectProgressHint, false);
    const on = store.saveSettings({ injectProgressHint: true });
    assert.equal(on.injectProgressHint, true);
    assert.equal(createStore(tmp).loadSettings().injectProgressHint, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('派发时仅向 runner 注入提示词，命令草稿与任务标题保留原始输入，且设置可关闭注入', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-inject-'));
  const calls = [];
  let turns = [{ id: 't1', status: 'running' }];
  let active = true;
  const threadId = '11111111-2222-3333-4444-555555555555';
  const fakeRunner = {
    id: 'codex',
    label: 'codex',
    capabilities: { steer: true, queue: true, stop: false, teamMode: true, model: true },
    exists: () => true,
    isActive: () => active,
    list: () => [],
    detail: () => ({ summary: { cwd: fs.realpathSync(tmp) }, turns }),
    item: () => null,
    previewFile: () => null,
    validateId: () => true,
    async startThread(params) {
      calls.push({ kind: 'start', params });
      // 故意返回带提示词截断的 title，验证 tasks.title 不使用被污染的标题
      return { id: threadId, turn: 't1', pid: 999, title: params.text.slice(0, 20) };
    },
    async continueThread(params) {
      calls.push({ kind: 'continue', params });
      return { id: params.id, turn: 't2', pid: 1000 };
    },
    stop: () => false,
    close: () => {}
  };

  const ctx = createRuntime({
    dataDir: tmp,
    defaultCwd: tmp,
    env: isolatedEnv(tmp),
    runners: { codex: fakeRunner, opencode: fakeRunner, pi: fakeRunner },
    dispatches: () => ({ codex: new Map(), opencode: new Map(), pi: new Map() })
  });

  try {
    // 1. 默认开启：dispatch_agent_task(new) 注入提示词，但标题与 commands.text 保持原文
    const prompt1 = '实现三层进度体系';
    const r1 = await handleToolCall('dispatch_agent_task', { runner: 'codex', prompt: prompt1 }, ctx);
    assert.ok(!r1.isError);
    assert.equal(calls[0].kind, 'start');
    assert.equal(calls[0].params.text, `${prompt1}\n${PROGRESS_HINT_PROMPT}`);
    assert.equal(ctx.controls.tasks('codex').get(threadId), taskTitle(prompt1));
    assert.equal(ctx.controls.tasks('codex').get(threadId), prompt1);

    // 2. queue：排队展示草稿保留原文；真正投递时再注入
    const queueKey = crypto.randomUUID();
    const prompt2 = '下一轮原文';
    await ctx.controls.send({
      key: queueKey,
      runner: 'codex',
      id: threadId,
      action: 'queue',
      turn: 't1',
      text: prompt2,
      mode: 'solo'
    });
    assert.equal(ctx.controls.state('codex', threadId, fakeRunner.detail(threadId)).pending.text, prompt2);
    turns = [{ id: 't1', status: 'completed' }];
    active = false;
    await ctx.controls.tick();
    const queuedCall = calls.find((c) => c.kind === 'continue');
    assert.ok(queuedCall);
    assert.equal(queuedCall.params.text, `${prompt2}\n${PROGRESS_HINT_PROMPT}`);

    // 3. 关闭设置后不再注入
    ctx.store.saveSettings({ injectProgressHint: false });
    const prompt3 = '关闭注入后的原文';
    const r3 = await handleToolCall('dispatch_agent_task', { runner: 'codex', prompt: prompt3 }, ctx);
    assert.ok(!r3.isError);
    const starts = calls.filter((c) => c.kind === 'start');
    assert.equal(starts.at(-1).params.text, prompt3);

    // 4. 所有持久化命令文本都保留用户原文，不含进度提示词
    const db = new DatabaseSync(path.join(tmp, 'dispatch.sqlite'), { readOnly: true });
    try {
      const texts = db.prepare('SELECT text FROM commands ORDER BY stamp ASC, rowid ASC').all().map((row) => row.text);
      assert.deepEqual(texts, [prompt1, prompt2, prompt3]);
      for (const text of texts) assert.ok(!text.includes('[progress:'));
    } finally {
      db.close();
    }
  } finally {
    ctx.controls.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('app_get_state 返回内置 progress-mcp.mjs 的绝对路径', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-state-'));
  const ctx = createRuntime({ dataDir: tmp, defaultCwd: tmp, env: isolatedEnv(tmp) });
  try {
    const res = await handleToolCall('app_get_state', {}, ctx);
    const mcpPath = res.structuredContent.progressMcpPath;
    assert.ok(path.isAbsolute(mcpPath));
    assert.ok(mcpPath.endsWith('progress-mcp.mjs'));
    assert.ok(fs.existsSync(mcpPath));
    assert.ok('globalProgressSync' in res.structuredContent);
  } finally {
    ctx.controls.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('progress-sync: upsertProgressBlock 幂等，removeProgressBlock 精准保留用户原文', () => {
  const original = '# 用户规则\n\n- 保留这条规则\n';
  const once = upsertProgressBlock(original);
  assert.ok(once.startsWith(original));
  assert.ok(once.includes(PROGRESS_BLOCK_START));
  assert.ok(once.includes(PROGRESS_BLOCK_END));
  assert.ok(once.includes('[progress: 百分比% 简短阶段说明]'));

  const twice = upsertProgressBlock(once);
  assert.equal(twice, once);
  assert.equal(twice.split(PROGRESS_BLOCK_START).length - 1, 1);
  assert.equal(twice.split(PROGRESS_BLOCK_END).length - 1, 1);

  // 已存在受控块时原地替换为最新内容，不重复追加
  const stale = once.replace('任务进度回报', '旧内容');
  const refreshed = upsertProgressBlock(stale);
  assert.equal(refreshed, once);
  assert.equal(refreshed.split(PROGRESS_BLOCK_START).length - 1, 1);

  assert.equal(removeProgressBlock(once), original);
  assert.equal(removeProgressBlock(original), original);

  const emptyAdded = upsertProgressBlock('');
  assert.ok(emptyAdded.startsWith(PROGRESS_BLOCK_START));
  assert.equal(removeProgressBlock(emptyAdded), '');
});

test('syncGlobalProgress 仅同步已存在的 CLI 目录并支持关闭时精准移除', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-global-sync-'));
  try {
    const env = isolatedEnv(tmp);
    const ocDir = path.join(env.XDG_CONFIG_HOME, 'opencode');
    const codexDir = env.CODEX_HOME;
    const piDir = env.PI_CODING_AGENT_DIR;
    fs.mkdirSync(ocDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });
    const ocFile = path.join(ocDir, 'AGENTS.md');
    const codexFile = path.join(codexDir, 'AGENTS.md');
    const ocUser = '# OpenCode 全局规则\n\n- 保留我\n';
    const codexUser = '# Codex 全局规则\n';
    fs.writeFileSync(ocFile, ocUser, 'utf8');
    fs.writeFileSync(codexFile, codexUser, 'utf8');

    const on = syncGlobalProgress({ enabled: true, env });
    assert.equal(on.enabled, true);
    assert.ok(Date.parse(on.updatedAt) > 0);
    assert.equal(on.targets.opencode.status, 'synced');
    assert.equal(on.targets.codex.status, 'synced');
    assert.equal(on.targets.pi.status, 'skipped');
    assert.equal(fs.existsSync(piDir), false);
    assert.equal(fs.readFileSync(ocFile, 'utf8'), upsertProgressBlock(ocUser));
    assert.equal(fs.readFileSync(codexFile, 'utf8'), upsertProgressBlock(codexUser));

    const again = syncGlobalProgress({ enabled: true, env });
    assert.equal(again.targets.opencode.status, 'synced');
    assert.equal(fs.readFileSync(ocFile, 'utf8').split(PROGRESS_BLOCK_START).length - 1, 1);
    assert.equal(fs.readFileSync(codexFile, 'utf8').split(PROGRESS_BLOCK_START).length - 1, 1);

    const off = syncGlobalProgress({ enabled: false, env });
    assert.equal(off.enabled, false);
    assert.equal(off.targets.opencode.status, 'removed');
    assert.equal(off.targets.codex.status, 'removed');
    assert.equal(off.targets.pi.status, 'skipped');
    assert.equal(fs.readFileSync(ocFile, 'utf8'), ocUser);
    assert.equal(fs.readFileSync(codexFile, 'utf8'), codexUser);

    const offAgain = syncGlobalProgress({ enabled: false, env });
    assert.equal(offAgain.targets.opencode.status, 'clean');
    assert.equal(offAgain.targets.codex.status, 'clean');

    // targets 覆盖：不存在的父目录仍跳过，已存在目录写入受控块
    const customDir = path.join(tmp, 'custom-cli');
    fs.mkdirSync(customDir, { recursive: true });
    const customFile = path.join(customDir, 'AGENTS.md');
    const custom = syncGlobalProgress({
      enabled: true,
      env,
      targets: { opencode: customFile, codex: path.join(tmp, 'missing-cli', 'AGENTS.md') }
    });
    assert.equal(custom.targets.opencode.status, 'synced');
    assert.equal(custom.targets.codex.status, 'skipped');
    assert.equal(custom.targets.pi.status, 'skipped');
    assert.ok(fs.readFileSync(customFile, 'utf8').includes(PROGRESS_BLOCK_START));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('syncGlobalProgress 自动写入并清理 opencode.json 的 mcp.servers.stack_agy_progress', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-oc-mcp-sync-'));
  try {
    const env = isolatedEnv(tmp);
    const ocDir = path.join(env.XDG_CONFIG_HOME, 'opencode');
    fs.mkdirSync(ocDir, { recursive: true });
    fs.writeFileSync(path.join(ocDir, 'AGENTS.md'), '# OpenCode 规则\n', 'utf8');
    const cfgFile = path.join(ocDir, 'opencode.json');
    fs.writeFileSync(cfgFile, JSON.stringify({
      theme: 'dark',
      mcp: { servers: { other: { type: 'local', command: ['node', 'other.mjs'] } } }
    }, null, 2) + '\n', 'utf8');
    const customMcpPath = path.join(tmp, 'custom-progress-mcp.mjs');

    const on = syncGlobalProgress({ enabled: true, env, progressMcpPath: customMcpPath });
    assert.equal(on.targets.opencode.status, 'synced');
    const onCfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.equal(onCfg.theme, 'dark');
    assert.deepEqual(onCfg.mcp.servers.other, { type: 'local', command: ['node', 'other.mjs'] });
    assert.deepEqual(onCfg.mcp.servers[PROGRESS_MCP_SERVER_NAME], {
      type: 'local',
      command: ['node', customMcpPath]
    });

    // 幂等重复开启
    syncGlobalProgress({ enabled: true, env, progressMcpPath: customMcpPath });
    const onAgain = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.equal(onAgain.mcp.servers[PROGRESS_MCP_SERVER_NAME].command[1], customMcpPath);

    const off = syncGlobalProgress({ enabled: false, env });
    assert.equal(off.targets.opencode.status, 'removed');
    const offCfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.equal(offCfg.theme, 'dark');
    assert.equal('stack_agy_progress' in offCfg.mcp.servers, false);
    assert.deepEqual(offCfg.mcp.servers.other, { type: 'local', command: ['node', 'other.mjs'] });

    // 只有受控条目时，关闭后清理空的 mcp/servers 层级
    const soloDir = path.join(tmp, 'solo-opencode');
    fs.mkdirSync(soloDir, { recursive: true });
    const soloAgents = path.join(soloDir, 'AGENTS.md');
    fs.writeFileSync(soloAgents, '# solo\n', 'utf8');
    const soloCfg = path.join(soloDir, 'opencode.json');
    fs.writeFileSync(soloCfg, JSON.stringify({ theme: 'light' }, null, 2) + '\n', 'utf8');
    syncGlobalProgress({ enabled: true, env, targets: { opencode: soloAgents }, progressMcpPath: customMcpPath });
    assert.ok(JSON.parse(fs.readFileSync(soloCfg, 'utf8')).mcp.servers[PROGRESS_MCP_SERVER_NAME]);
    syncGlobalProgress({ enabled: false, env, targets: { opencode: soloAgents } });
    assert.deepEqual(JSON.parse(fs.readFileSync(soloCfg, 'utf8')), { theme: 'light' });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('store 的 syncGlobalProgress 默认开启并持久化布尔值', () => {
  assert.equal(DEFAULT_SETTINGS.syncGlobalProgress, true);
  assert.equal(sanitizeSettings({}).syncGlobalProgress, true);
  assert.equal(sanitizeSettings({ syncGlobalProgress: false }).syncGlobalProgress, false);
  assert.equal(sanitizeSettings({ syncGlobalProgress: true }).syncGlobalProgress, true);
  assert.equal(sanitizeSettings({ syncGlobalProgress: 'false' }).syncGlobalProgress, true);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-sync-settings-'));
  try {
    const store = createStore(tmp);
    assert.equal(store.loadSettings().syncGlobalProgress, true);
    const off = store.saveSettings({ syncGlobalProgress: false });
    assert.equal(off.syncGlobalProgress, false);
    assert.equal(createStore(tmp).loadSettings().syncGlobalProgress, false);
    const on = store.saveSettings({ syncGlobalProgress: true });
    assert.equal(on.syncGlobalProgress, true);
    assert.equal(createStore(tmp).loadSettings().syncGlobalProgress, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('createRuntime 启动自动同步，app_save_settings 切换 syncGlobalProgress 并返回 globalProgressSync', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-sync-runtime-'));
  try {
    const env = isolatedEnv(tmp);
    const ocDir = path.join(env.XDG_CONFIG_HOME, 'opencode');
    const codexDir = env.CODEX_HOME;
    fs.mkdirSync(ocDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });
    const ocFile = path.join(ocDir, 'AGENTS.md');
    const codexFile = path.join(codexDir, 'AGENTS.md');
    const ocUser = '# 已有 OpenCode 规则\n';
    fs.writeFileSync(ocFile, ocUser, 'utf8');

    const ctx = createRuntime({ dataDir: path.join(tmp, 'data'), defaultCwd: tmp, env });
    try {
      // 默认开启：初始化时即自动同步到已存在的 执行器 目录
      assert.equal(ctx.globalProgressSync?.enabled, true);
      assert.equal(ctx.globalProgressSync?.targets.opencode.status, 'synced');
      assert.equal(ctx.globalProgressSync?.targets.codex.status, 'synced');
      assert.equal(ctx.globalProgressSync?.targets.pi.status, 'skipped');
      assert.ok(fs.readFileSync(ocFile, 'utf8').includes(PROGRESS_BLOCK_START));
      assert.ok(fs.readFileSync(codexFile, 'utf8').includes(PROGRESS_BLOCK_START));

      const state = await handleToolCall('app_get_state', {}, ctx);
      assert.equal(state.structuredContent.settings.syncGlobalProgress, true);
      assert.equal(state.structuredContent.globalProgressSync.enabled, true);
      assert.equal(state.structuredContent.globalProgressSync.targets.codex.status, 'synced');

      const savedOff = await handleToolCall('app_save_settings', { settings: { syncGlobalProgress: false } }, ctx);
      assert.equal(savedOff.structuredContent.settings.syncGlobalProgress, false);
      assert.equal(savedOff.structuredContent.globalProgressSync.enabled, false);
      assert.equal(savedOff.structuredContent.globalProgressSync.targets.opencode.status, 'removed');
      assert.equal(savedOff.structuredContent.globalProgressSync.targets.codex.status, 'removed');
      assert.equal(savedOff.structuredContent.globalProgressSync.targets.pi.status, 'skipped');
      assert.equal(fs.readFileSync(ocFile, 'utf8'), ocUser);
      assert.ok(!fs.readFileSync(codexFile, 'utf8').includes(PROGRESS_BLOCK_START));
      assert.equal(createStore(ctx.store.dataDir).loadSettings().syncGlobalProgress, false);

      const savedOn = await handleToolCall('app_save_settings', { settings: { syncGlobalProgress: true } }, ctx);
      assert.equal(savedOn.structuredContent.settings.syncGlobalProgress, true);
      assert.equal(savedOn.structuredContent.globalProgressSync.enabled, true);
      assert.equal(savedOn.structuredContent.globalProgressSync.targets.opencode.status, 'synced');
      assert.equal(savedOn.structuredContent.globalProgressSync.targets.codex.status, 'synced');
      assert.ok(fs.readFileSync(ocFile, 'utf8').includes(PROGRESS_BLOCK_START));
      assert.equal(ctx.globalProgressSync.enabled, true);
    } finally {
      ctx.controls.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

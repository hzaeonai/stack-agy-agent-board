import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  PROGRESS_HINT_PROMPT,
  appendProgressHint,
  calcChecklistProgress,
  cleanIntentSnippet,
  deriveExecutionPhase,
  extractTextProgress
} from '../plugin/server/progress.mjs';
import {
  createTaskWorktree,
  diffTaskWorktree,
  inspectTaskWorktree,
  mergeTaskWorktree,
  removeTaskWorktree
} from '../plugin/server/security.mjs';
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
  cleanupLegacyGlobalProgress,
  removeProgressBlock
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

test('deriveExecutionPhase 零侵入四段式阶段推导（调研 -> 修改 -> 验证 -> 迭代 -> 完成）', () => {
  const explore = deriveExecutionPhase([
    { kind: 'command', title: 'grep -rn "login" src/' }
  ], { status: 'running', currentIntent: '**Checking** login route first. Next I will edit it.' });
  assert.equal(explore.stage, 'explore');
  assert.equal(explore.stageIndex, 0);
  assert.equal(explore.verifyState, 'idle');
  assert.equal(explore.currentIntent, 'Checking login route first.');

  const impl = deriveExecutionPhase([
    { kind: 'command', title: 'cat src/app.ts' },
    { kind: 'file', title: 'edit: src/app.ts' }
  ], { status: 'running', filesTouched: 1 });
  assert.equal(impl.stage, 'implement');
  assert.equal(impl.stageIndex, 1);
  assert.equal(impl.editRounds, 1);

  const verifyFail = deriveExecutionPhase([
    { kind: 'file', title: 'edit: src/app.ts' },
    { kind: 'command', title: 'npm test', status: 'failed', exitCode: 1 }
  ], { status: 'running', filesTouched: 1 });
  assert.equal(verifyFail.stage, 'verify');
  assert.equal(verifyFail.stageIndex, 2);
  assert.equal(verifyFail.verifyState, 'failed');

  const secondRound = deriveExecutionPhase([
    { kind: 'file', title: 'edit: src/app.ts' },
    { kind: 'command', title: 'npm test', status: 'failed', exitCode: 1 },
    { kind: 'file', title: 'edit: src/app.ts' },
    { kind: 'command', title: 'npm test', status: 'completed', exitCode: 0 }
  ], { status: 'completed', filesTouched: 1 });
  assert.equal(secondRound.stage, 'finalize');
  assert.equal(secondRound.stageIndex, 3);
  assert.equal(secondRound.verifyState, 'passed');
  assert.equal(secondRound.editRounds, 2);
});

test('OpenCode 解析器提取 reasoning 作为实时意图摘要且不污染步骤计数', () => {
  const parsed = parseOpenCodeSession(
    { id: 'ses_reason_1', title: '前端集成', directory: '/tmp/proj', time_created: 1000, time_updated: 5000, time_busy: 5000, time_idle: 0 },
    [{ id: 'm1', type: 'assistant', time_created: 1100, data: JSON.stringify({ time: { created: 1100 } }) }],
    [
      { id: 'p1', message_id: 'm1', type: 'reasoning', time_created: 1200, data: JSON.stringify({ text: 'Now let me inspect PROTOCOL.md error codes and verify response format.' }) },
      { id: 'p2', message_id: 'm1', type: 'tool', time_created: 1300, data: JSON.stringify({ name: 'shell', state: { status: 'completed', input: { command: 'sed -n 1,50p PROTOCOL.md' } } }) }
    ],
    { active: true }
  );
  assert.equal(parsed.summary.steps, 1);
  assert.equal(parsed.summary.phaseState.stage, 'explore');
  assert.equal(parsed.summary.phaseState.currentIntent, 'Now let me inspect PROTOCOL.md error codes and verify response format.');
  assert.equal(cleanIntentSnippet(''), '');
});

test('派发时始终保留用户原文（不注入进度提示），且 app_get_state 不再暴露 progressMcpPath', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-clean-dispatch-'));
  const calls = [];
  const threadId = '11111111-2222-3333-4444-555555555555';
  const fakeRunner = {
    id: 'codex',
    label: 'codex',
    capabilities: { steer: true, queue: true, stop: false, teamMode: true, model: true, worktree: true },
    exists: () => true,
    isActive: () => false,
    list: () => [{
      id: 'local-cli-session-1',
      runner: 'codex',
      cwd: fs.realpathSync(tmp),
      project: path.basename(tmp),
      title: '终端直跑任务',
      status: 'running',
      startedAt: new Date().toISOString(),
      lastEventAt: new Date().toISOString(),
      elapsedMs: 1000,
      progress: null,
      turns: 1,
      counts: { commands: 1, failedCommands: 0, fileChanges: 0, mcp: 0, web: 0, messages: 0, subagents: 0, filesTouched: 0 },
      tokens: { input: 0, cached: 0, output: 0, total: 0 },
      context: null,
      compactions: 0,
      lastActivity: 'cat README.md'
    }],
    detail: (id) => ({
      summary: { id, runner: 'codex', cwd: fs.realpathSync(tmp), title: '终端直跑任务', status: 'running', counts: { commands: 0, failedCommands: 0, fileChanges: 0, mcp: 0, web: 0, messages: 0, subagents: 0, filesTouched: 0 }, tokens: { input: 0, cached: 0, output: 0, total: 0 } },
      turns: [{ id: 't1', status: 'running' }],
      files: [],
      items: [],
      promptSeq: 0,
      omittedBefore: 0,
      lastSeq: 0
    }),
    item: () => null,
    previewFile: () => null,
    validateId: () => true,
    async startThread(params) {
      calls.push({ kind: 'start', params });
      return { id: threadId, turn: 't1', pid: 999999, title: params.text.slice(0, 20) };
    },
    async continueThread(params) {
      calls.push({ kind: 'continue', params });
      return { id: params.id, turn: 't2', pid: 999998 };
    },
    stop: () => false,
    close: () => {}
  };

  const ctx = createRuntime({
    dataDir: tmp,
    defaultCwd: tmp,
    env: isolatedEnv(tmp),
    runners: { codex: fakeRunner, opencode: { ...fakeRunner, id: 'opencode', list: () => [] }, pi: { ...fakeRunner, id: 'pi', list: () => [] } },
    dispatches: () => ({ codex: new Map(), opencode: new Map(), pi: new Map() })
  });

  try {
    // 1. app_get_state 不再返回废弃的 progressMcpPath 与 injectProgressHint
    const st = await handleToolCall('app_get_state', {}, ctx);
    assert.equal(st.structuredContent.progressMcpPath, undefined);
    assert.equal(DEFAULT_SETTINGS.injectProgressHint, undefined);
    assert.equal(sanitizeSettings({ injectProgressHint: true }).injectProgressHint, undefined);

    // 2. 默认仅展示 AGY 派活，但显式 onlyDispatched=false 时可包含本机任务，且查详情不受白名单拦截
    const listRes = await handleToolCall('app_list_sessions', { onlyDispatched: false }, ctx);
    assert.ok(listRes.structuredContent.sessions.some((s) => s.id === 'local-cli-session-1' && s.dispatchedBy === 'local'));
    const detailRes = await handleToolCall('app_get_session', { runner: 'codex', id: 'local-cli-session-1' }, ctx);
    assert.ok(!detailRes.isError);
    assert.equal(detailRes.structuredContent.summary.id, 'local-cli-session-1');

    // 3. 同目录并发检测能发现本机正在运行的任务，并支持 queued_cwd 串行排队与撤回
    const conflictRes = await handleToolCall('app_check_cwd_conflicts', { cwd: tmp }, ctx);
    assert.equal(conflictRes.structuredContent.conflicts.length, 1);
    assert.equal(conflictRes.structuredContent.conflicts[0].id, 'local-cli-session-1');

    const queuedKey = crypto.randomUUID();
    const queuedRes = await handleToolCall('app_send_command', {
      key: queuedKey,
      runner: 'codex',
      action: 'new',
      cwd: tmp,
      text: '等前一个任务跑完再执行',
      mode: 'solo',
      options: { conflictPolicy: 'queue' }
    }, ctx);
    assert.equal(queuedRes.structuredContent.state, 'queued_cwd');
    assert.equal(calls.length, 0);
    const listWithQueue = await handleToolCall('app_list_sessions', {}, ctx);
    assert.equal(listWithQueue.structuredContent.queuedTasks.length, 1);
    await handleToolCall('app_withdraw_queued', { key: queuedKey }, ctx);
    assert.equal(ctx.controls.listQueuedCwdTasks().length, 0);

    // 4. 正常派发时保留用户原文，绝不追加进度提示词
    const prompt1 = '重构状态机';
    const r1 = await handleToolCall('dispatch_agent_task', { runner: 'codex', prompt: prompt1 }, ctx);
    assert.ok(!r1.isError);
    assert.equal(calls[0].params.text, prompt1);
    assert.ok(!calls[0].params.text.includes('[progress:'));
  } finally {
    ctx.controls.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Git Worktree 具名分支隔离：创建、巡检、安全合并、冲突回滚与未合并保护清理', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-wt-repo-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-wt-data-'));
  const git = (dir, args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git(root, ['init']);
    git(root, ['config', 'user.email', 'test@example.com']);
    git(root, ['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(root, '.gitignore'), '.env.local\n');
    fs.writeFileSync(path.join(root, 'a.txt'), 'line1\n');
    git(root, ['add', '.gitignore', 'a.txt']);
    git(root, ['commit', '-m', 'init']);
    // 被 .gitignore 忽略的本地环境文件，创建 worktree 时应自动同步
    fs.writeFileSync(path.join(root, '.env.local'), 'API_BASE=http://localhost:8080\n');

    // 1. 正常创建具名分支、自动同步 .env.local、修改、查看脱敏 Diff、巡检、合并与清理
    const wt1 = createTaskWorktree(root, dataDir, 'task1', 'opencode');
    assert.ok(wt1.branchName.startsWith('agy/opencode-task1-'));
    assert.deepEqual(wt1.syncedEnvFiles, ['.env.local']);
    assert.equal(fs.readFileSync(path.join(wt1.worktreePath, '.env.local'), 'utf8'), 'API_BASE=http://localhost:8080\n');
    fs.writeFileSync(path.join(wt1.worktreePath, 'b.txt'), 'from worktree\n');
    fs.writeFileSync(path.join(wt1.worktreePath, 'a.txt'), 'line1\nline2-added\n');
    const diffRes = diffTaskWorktree(root, wt1.worktreePath, wt1.branchName, wt1.baseBranch);
    assert.equal(diffRes.ok, true);
    assert.ok(diffRes.text.includes('line2-added'));
    assert.ok(diffRes.text.includes('b.txt'));
    const st1 = inspectTaskWorktree(root, wt1.worktreePath, wt1.branchName, wt1.baseBranch);
    assert.equal(st1.exists, true);
    assert.equal(st1.dirtyCount, 2);
    // 非 force 清理未合并改动时拒绝
    const guard = removeTaskWorktree(root, wt1.worktreePath, { branchName: wt1.branchName, force: false });
    assert.equal(guard.ok, false);
    assert.equal(guard.needsConfirm, true);

    const merged = mergeTaskWorktree(root, wt1.worktreePath, wt1.branchName);
    assert.equal(merged.ok, true);
    assert.equal(fs.readFileSync(path.join(root, 'b.txt'), 'utf8'), 'from worktree\n');
    const cleaned = removeTaskWorktree(root, wt1.worktreePath, { branchName: wt1.branchName, force: true });
    assert.equal(cleaned.removed, true);

    // 2. 冲突场景：主分支与 worktree 改同一行，合并自动 abort 且不污染主分支
    const wt2 = createTaskWorktree(root, dataDir, 'task2', 'codex');
    fs.writeFileSync(path.join(wt2.worktreePath, 'a.txt'), 'wt2-change\n');
    fs.writeFileSync(path.join(root, 'a.txt'), 'main-change\n');
    git(root, ['add', 'a.txt']);
    git(root, ['commit', '-m', 'main change']);

    const conflict = mergeTaskWorktree(root, wt2.worktreePath, wt2.branchName);
    assert.equal(conflict.ok, false);
    assert.equal(conflict.conflict, true);
    assert.ok(conflict.conflictFiles.includes('a.txt'));
    assert.equal(git(root, ['status', '--porcelain']), '');
    assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'main-change\n');
    removeTaskWorktree(root, wt2.worktreePath, { branchName: wt2.branchName, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

const BLOCK = `${PROGRESS_BLOCK_START}\n- 旧进度规则\n${PROGRESS_BLOCK_END}`;

test('removeProgressBlock 精准移除受控块并保留用户原文', () => {
  const original = '# 用户规则\n\n- 保留这条规则\n';
  const withBlock = `${original}${BLOCK}\n`;
  assert.equal(removeProgressBlock(withBlock), original);
  assert.equal(removeProgressBlock(original), original);

  // 已不存在受控块时不改动
  assert.equal(removeProgressBlock('没有任何进度块'), '没有任何进度块');

  // 中间位置的受控块：去掉块及多余空行
  const mid = `# 标题\n\n${BLOCK}\n\n- 保留我\n`;
  assert.equal(removeProgressBlock(mid), '# 标题\n\n- 保留我\n');

  // 仅包含受控块时清理为空
  assert.equal(removeProgressBlock(`${BLOCK}\n`), '');
});

test('cleanupLegacyGlobalProgress 清理旧版全局进度块与 MCP 注册且保留用户其他配置', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-global-cleanup-'));
  try {
    const env = isolatedEnv(tmp);
    const ocDir = path.join(env.XDG_CONFIG_HOME, 'opencode');
    const codexDir = env.CODEX_HOME;
    const piDir = env.PI_CODING_AGENT_DIR;
    fs.mkdirSync(ocDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(piDir, { recursive: true });
    const ocFile = path.join(ocDir, 'AGENTS.md');
    const codexFile = path.join(codexDir, 'AGENTS.md');
    const piFile = path.join(piDir, 'AGENTS.md');
    const ocUser = '# OpenCode 全局规则\n\n- 保留我\n';
    const codexUser = '# Codex 全局规则\n';
    const piUser = '# Pi 全局规则\n';
    fs.writeFileSync(ocFile, `${ocUser}${BLOCK}\n`, 'utf8');
    fs.writeFileSync(codexFile, `${codexUser}${BLOCK}\n`, 'utf8');
    fs.writeFileSync(piFile, `${BLOCK}\n${piUser}`, 'utf8');
    const cfgFile = path.join(ocDir, 'opencode.json');
    fs.writeFileSync(cfgFile, JSON.stringify({
      theme: 'dark',
      mcp: {
        servers: {
          other: { type: 'local', command: ['node', 'other.mjs'] },
          [PROGRESS_MCP_SERVER_NAME]: { type: 'local', command: ['node', 'progress-mcp.mjs'] }
        }
      }
    }, null, 2) + '\n', 'utf8');

    const first = cleanupLegacyGlobalProgress({ env });
    assert.ok(Date.parse(first.cleanedAt) > 0);
    assert.equal(first.targets.opencode.status, 'removed');
    assert.equal(first.targets.codex.status, 'removed');
    assert.equal(first.targets.pi.status, 'removed');
    assert.equal(first.targets.opencodeMcp.status, 'removed');
    assert.equal(fs.readFileSync(ocFile, 'utf8'), ocUser);
    assert.equal(fs.readFileSync(codexFile, 'utf8'), codexUser);
    assert.equal(fs.readFileSync(piFile, 'utf8'), piUser);
    const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.equal(cfg.theme, 'dark');
    assert.equal(PROGRESS_MCP_SERVER_NAME in cfg.mcp.servers, false);
    assert.deepEqual(cfg.mcp.servers.other, { type: 'local', command: ['node', 'other.mjs'] });
    // 清理前已备份原始文件
    assert.ok(fs.existsSync(`${ocFile}.stack-agy.bak`));
    assert.ok(fs.existsSync(`${cfgFile}.stack-agy.bak`));

    // 幂等：再次清理不产生改动
    const second = cleanupLegacyGlobalProgress({ env });
    assert.equal(second.targets.opencode.status, 'clean');
    assert.equal(second.targets.codex.status, 'clean');
    assert.equal(second.targets.pi.status, 'clean');
    assert.equal(second.targets.opencodeMcp.status, 'clean');

    // 只有受控 MCP 条目时，清理后不留下空 mcp/servers 层级
    const soloDir = path.join(tmp, 'solo-opencode');
    fs.mkdirSync(soloDir, { recursive: true });
    const soloAgents = path.join(soloDir, 'AGENTS.md');
    fs.writeFileSync(soloAgents, `${BLOCK}\n`, 'utf8');
    const soloCfg = path.join(soloDir, 'opencode.json');
    fs.writeFileSync(soloCfg, JSON.stringify({
      theme: 'light',
      mcp: { servers: { [PROGRESS_MCP_SERVER_NAME]: { type: 'local', command: ['node', 'progress-mcp.mjs'] } } }
    }, null, 2) + '\n', 'utf8');
    const solo = cleanupLegacyGlobalProgress({ env, targets: { opencode: soloAgents } });
    assert.equal(solo.targets.opencode.status, 'removed');
    assert.equal(solo.targets.opencodeMcp.status, 'removed');
    assert.equal(fs.readFileSync(soloAgents, 'utf8'), '');
    assert.deepEqual(JSON.parse(fs.readFileSync(soloCfg, 'utf8')), { theme: 'light' });

    // 不存在的目录直接跳过
    const missing = cleanupLegacyGlobalProgress({
      env,
      targets: {
        opencode: path.join(tmp, 'missing-opencode', 'AGENTS.md'),
        codex: path.join(tmp, 'missing-codex', 'AGENTS.md'),
        pi: path.join(tmp, 'missing-pi', 'AGENTS.md')
      }
    });
    assert.equal(missing.targets.opencode.status, 'skipped');
    assert.equal(missing.targets.codex.status, 'skipped');
    assert.equal(missing.targets.pi.status, 'skipped');
    assert.equal(missing.targets.opencodeMcp.status, 'skipped');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('createRuntime 启动时清理遗留全局进度配置，且 STACK_AGY_SYNC_GLOBAL_PROGRESS=1 也不再写入（仅派单生效）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-sync-runtime-'));
  try {
    const env = {
      ...isolatedEnv(tmp),
      STACK_AGY_SYNC_GLOBAL_PROGRESS: '1'
    };
    const ocDir = path.join(env.XDG_CONFIG_HOME, 'opencode');
    const codexDir = env.CODEX_HOME;
    const piDir = env.PI_CODING_AGENT_DIR;
    fs.mkdirSync(ocDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(piDir, { recursive: true });
    const ocFile = path.join(ocDir, 'AGENTS.md');
    const codexFile = path.join(codexDir, 'AGENTS.md');
    const piFile = path.join(piDir, 'AGENTS.md');
    const ocUser = '# 已有 OpenCode 规则\n';
    const codexUser = '# 已有 Codex 规则\n';
    const piUser = '# 已有 Pi 规则\n';
    fs.writeFileSync(ocFile, `${ocUser}${BLOCK}\n`, 'utf8');
    fs.writeFileSync(codexFile, `${codexUser}${BLOCK}\n`, 'utf8');
    fs.writeFileSync(piFile, `${piUser}${BLOCK}\n`, 'utf8');
    const cfgFile = path.join(ocDir, 'opencode.json');
    fs.writeFileSync(cfgFile, JSON.stringify({
      theme: 'dark',
      mcp: {
        servers: {
          other: { type: 'local', command: ['node', 'other.mjs'] },
          [PROGRESS_MCP_SERVER_NAME]: { type: 'local', command: ['node', 'progress-mcp.mjs'] }
        }
      }
    }, null, 2) + '\n', 'utf8');

    const ctx = createRuntime({ dataDir: path.join(tmp, 'data'), defaultCwd: tmp, env, cleanupLegacyProgress: true });
    try {
      assert.equal(ctx.legacyProgressCleanup?.targets?.opencode?.status, 'removed');
      assert.equal(ctx.legacyProgressCleanup?.targets?.codex?.status, 'removed');
      assert.equal(ctx.legacyProgressCleanup?.targets?.pi?.status, 'removed');
      assert.equal(ctx.legacyProgressCleanup?.targets?.opencodeMcp?.status, 'removed');
      assert.equal(fs.readFileSync(ocFile, 'utf8'), ocUser);
      assert.equal(fs.readFileSync(codexFile, 'utf8'), codexUser);
      assert.equal(fs.readFileSync(piFile, 'utf8'), piUser);
      const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      assert.equal(cfg.theme, 'dark');
      assert.equal(PROGRESS_MCP_SERVER_NAME in cfg.mcp.servers, false);
      assert.deepEqual(cfg.mcp.servers.other, { type: 'local', command: ['node', 'other.mjs'] });

      const state = await handleToolCall('app_get_state', {}, ctx);
      assert.equal('syncGlobalProgress' in state.structuredContent.settings, false);
      assert.equal('globalProgressSync' in state.structuredContent, false);
      const savedAttempt = await handleToolCall('app_save_settings', { settings: { syncGlobalProgress: true } }, ctx);
      assert.equal('syncGlobalProgress' in savedAttempt.structuredContent.settings, false);
      // 即使用户再次保存设置，也不会写回任何全局进度规则
      assert.equal(fs.readFileSync(ocFile, 'utf8'), ocUser);
      assert.equal(PROGRESS_MCP_SERVER_NAME in JSON.parse(fs.readFileSync(cfgFile, 'utf8')).mcp.servers, false);
    } finally {
      ctx.controls.close();
    }

    // 干净环境：不创建新文件、不写入任何受控块
    const cleanTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-sync-clean-'));
    try {
      const cleanEnv = {
        ...isolatedEnv(cleanTmp),
        STACK_AGY_SYNC_GLOBAL_PROGRESS: '1'
      };
      const cleanOcDir = path.join(cleanEnv.XDG_CONFIG_HOME, 'opencode');
      fs.mkdirSync(cleanOcDir, { recursive: true });
      const cleanOcFile = path.join(cleanOcDir, 'AGENTS.md');
      fs.writeFileSync(cleanOcFile, '# 干净规则\n', 'utf8');
      const cleanCtx = createRuntime({ dataDir: path.join(cleanTmp, 'data'), defaultCwd: cleanTmp, env: cleanEnv, cleanupLegacyProgress: true });
      try {
        assert.equal(cleanCtx.legacyProgressCleanup?.targets?.opencode?.status, 'clean');
        assert.equal(fs.readFileSync(cleanOcFile, 'utf8'), '# 干净规则\n');
        assert.equal(fs.existsSync(`${cleanOcFile}.stack-agy.bak`), false);
        assert.equal(fs.existsSync(path.join(cleanOcDir, 'opencode.json')), false);
        assert.equal(fs.existsSync(path.join(cleanEnv.CODEX_HOME, 'AGENTS.md')), false);
        assert.equal(fs.existsSync(path.join(cleanEnv.PI_CODING_AGENT_DIR, 'AGENTS.md')), false);
      } finally {
        cleanCtx.controls.close();
      }
    } finally {
      fs.rmSync(cleanTmp, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

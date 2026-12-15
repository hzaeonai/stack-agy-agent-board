import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { parseOpenCodeSession } from '../plugin/server/runners/opencode.mjs';
import { parsePiJsonl } from '../plugin/server/runners/pi.mjs';
import { applyRecord, createSessionState, summarize } from '../plugin/server/codex-sessions.mjs';
import { computeTokenMetrics } from '../plugin/server/progress.mjs';
import {
  loadOpenCodeContextLimits,
  lookupContextWindow,
  parseCodexModelsFromConfig,
  parseOpenCodeCatalogLimits,
  parseOpenCodeContextLimits,
  parseOpenCodeModelsOutput,
  parsePiContextLimits,
  parsePiModelsOutput,
  parseTaskKey
} from '../plugin/server/runners/registry.mjs';
import { createDispatchIndex, readDispatch } from '../plugin/server/dispatches.mjs';

test('parseOpenCodeSession 归一化消息、工具调用与费用', () => {
  const now = 1797310325000;
  const sessionRow = {
    id: 'ses_abc123456',
    directory: '/tmp/demo-project',
    title: '修复登录校验',
    version: '1.2.0',
    model: 'deepseek/deepseek-flash',
    agent: 'build',
    cost: 0.0123,
    tokens_input: 1200,
    tokens_output: 400,
    tokens_reasoning: 100,
    tokens_cache_read: 300,
    time_created: now - 10000,
    time_updated: now - 1000,
    time_busy: now - 5000,
    time_idle: now - 1000,
    idle_outcome: 'completed',
    summary_diffs: JSON.stringify([{ file: 'src/auth.ts', status: 'update' }])
  };
  const messages = [
    { id: 'msg_1', type: 'user', seq: 1, time_created: now - 9000, time_updated: now - 9000, data: '{}' },
    { id: 'msg_2', type: 'assistant', seq: 2, time_created: now - 8000, time_updated: now - 1000, data: JSON.stringify({ time: { created: now - 8000, completed: now - 1000 }, model: { providerID: 'deepseek', id: 'deepseek-flash' }, tokens: { input: 1400, output: 400, cache: { read: 8000, write: 0 } } }) }
  ];
  const parts = [
    { message_id: 'msg_1', ordinal: 0, type: 'text', time_created: now - 9000, data: JSON.stringify({ type: 'text', text: '修复登录校验' }) },
    { message_id: 'msg_2', ordinal: 0, type: 'tool', time_created: now - 7000, data: JSON.stringify({ name: 'shell', state: { status: 'completed', input: { command: 'npm test' }, content: [{ type: 'text', text: 'PASS' }] } }) },
    { message_id: 'msg_2', ordinal: 1, type: 'tool', time_created: now - 5000, data: JSON.stringify({ name: 'edit', state: { status: 'completed', input: { filePath: 'src/auth.ts' } } }) },
    { message_id: 'msg_2', ordinal: 2, type: 'text', time_created: now - 1000, data: JSON.stringify({ type: 'text', text: '已修复并验证通过。' }) }
  ];

  const ocLimits = parseOpenCodeContextLimits({ providers: { deepseek: { models: { 'deepseek-flash': { limit: { context: 131072 } } } } } });
  const parsed = parseOpenCodeSession(sessionRow, messages, parts, { active: false, now, contextLimits: ocLimits });
  assert.equal(parsed.summary.runner, 'opencode');
  assert.equal(parsed.summary.status, 'completed');
  assert.equal(parsed.summary.counts.commands, 1);
  assert.equal(parsed.summary.counts.fileChanges, 1);
  // OpenCode tokens_input 为非缓存输入，总输入 = 1200 + 300(cache_read) + 0(cache_write)
  assert.equal(parsed.summary.tokens.input, 1500);
  assert.equal(parsed.summary.tokens.cached, 300);
  assert.equal(parsed.summary.tokens.output, 400);
  assert.equal(parsed.summary.tokens.reasoning, 100);
  assert.equal(parsed.summary.tokens.total, 2000);
  assert.equal(parsed.summary.tokens.cacheHitRate, 20);
  // (400 + 100) / (7000ms / 1000) = 71.428... -> 71.4
  assert.equal(parsed.summary.tokens.tokensPerSec, 71.4);
  assert.equal(parsed.summary.tokens.reported, true);
  assert.equal(parsed.summary.cost, 0.0123);
  assert.equal(parsed.files.length, 1);
  assert.equal(parsed.files[0].path, 'src/auth.ts');
  assert.equal(parsed.summary.finalMessage, '已修复并验证通过。');
  assert.equal(parsed.summary.context?.used, 9400);
  assert.equal(parsed.summary.context?.window, 131072);
  assert.equal(parsed.summary.progress, 100);
  const cmdItem = parsed.items.find((it) => it.kind === 'command');
  assert.ok(parsed.fullBySeq.get(cmdItem.seq).includes('PASS'));
});

test('parsePiJsonl 解析模型、thinking、命令与改文件记录', () => {
  const lines = [
    JSON.stringify({ type: 'session', version: 3, id: '01a24e42-66c0-73c3-9a09-5bb2129f5d58', timestamp: '2026-12-15T01:00:00.000Z', cwd: '/tmp/pi-proj' }),
    JSON.stringify({ type: 'model_change', provider: 'haier-test', modelId: 'DeepSeek-V4-Flash', timestamp: '2026-12-15T01:00:01.000Z' }),
    JSON.stringify({ type: 'thinking_level_change', thinkingLevel: 'high', timestamp: '2026-12-15T01:00:01.000Z' }),
    JSON.stringify({ type: 'message', id: 'u1', timestamp: '2026-12-15T01:00:02.000Z', message: { role: 'user', content: [{ type: 'text', text: '补充单元测试' }] } }),
    JSON.stringify({
      type: 'message', id: 'a1', timestamp: '2026-12-15T01:00:05.000Z',
      message: {
        role: 'assistant', provider: 'haier-test', model: 'DeepSeek-V4-Flash', durationMs: 1200, stopReason: 'toolUse',
        usage: { input: 500, output: 100, cacheRead: 0, totalTokens: 600, cost: { total: 0.001 } },
        content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'npm test' } }]
      }
    }),
    JSON.stringify({
      type: 'message', id: 'tr1', timestamp: '2026-12-15T01:00:06.000Z',
      message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: 'PASS' }], isError: false }
    }),
    JSON.stringify({
      type: 'message', id: 'a2', timestamp: '2026-12-15T01:00:08.000Z',
      message: {
        role: 'assistant', durationMs: 800, stopReason: 'stop',
        usage: { input: 300, output: 50, cacheRead: 0, totalTokens: 350 },
        content: [{ type: 'text', text: '全部测试已通过。' }]
      }
    })
  ].join('\n');

  const piLimits = parsePiContextLimits({ providers: { 'haier-test': { models: [{ id: 'DeepSeek-V4-Flash', contextWindow: 307200 }] } } });
  const parsed = parsePiJsonl(lines, { active: false, contextLimits: piLimits });
  assert.equal(parsed.summary.runner, 'pi');
  assert.equal(parsed.summary.id, '01a24e42-66c0-73c3-9a09-5bb2129f5d58');
  assert.equal(parsed.summary.model, 'haier-test/DeepSeek-V4-Flash');
  assert.equal(parsed.summary.effort, 'high');
  assert.equal(parsed.summary.status, 'completed');
  assert.equal(parsed.summary.counts.commands, 1);
  assert.equal(parsed.summary.tokens.input, 800);
  assert.equal(parsed.summary.tokens.cached, 0);
  assert.equal(parsed.summary.tokens.output, 150);
  assert.equal(parsed.summary.tokens.reasoning, 0);
  assert.equal(parsed.summary.tokens.total, 950);
  assert.equal(parsed.summary.tokens.cacheHitRate, 0);
  assert.equal(parsed.summary.tokens.tokensPerSec, 75);
  assert.equal(parsed.summary.tokens.reported, true);
  assert.equal(parsed.summary.elapsedMs, 2000);
  assert.equal(parsed.summary.finalMessage, '全部测试已通过。');
  assert.equal(parsed.summary.context?.used, 300);
  assert.equal(parsed.summary.context?.window, 307200);
  assert.equal(parsed.summary.progress, 100);
});

test('三端 Token 指标精确归一化与零耗时/无缓存边界（无 NaN/Infinity）', () => {
  // Codex：input_tokens 已包含 cached_input_tokens
  const state = createSessionState('/tmp/codex-metrics.jsonl');
  applyRecord(state, {
    type: 'session_meta',
    timestamp: '2026-12-15T01:00:00.000Z',
    payload: { id: '11111111-2222-3333-4444-555555555555', cwd: '/tmp/codex-metrics' }
  });
  applyRecord(state, {
    type: 'event_msg',
    timestamp: '2026-12-15T01:00:00.000Z',
    payload: { type: 'task_started', turn_id: 't1' }
  });
  applyRecord(state, {
    type: 'event_msg',
    timestamp: '2026-12-15T01:00:01.000Z',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: 1000,
          cached_input_tokens: 400,
          output_tokens: 200,
          reasoning_output_tokens: 50,
          total_tokens: 1250
        }
      }
    }
  });
  applyRecord(state, {
    type: 'event_msg',
    timestamp: '2026-12-15T01:00:02.000Z',
    payload: { type: 'task_complete', turn_id: 't1' }
  });
  const codexTokens = summarize(state, Date.parse('2026-12-15T01:00:03.000Z')).tokens;
  assert.deepEqual(codexTokens, {
    input: 1000,
    cached: 400,
    output: 200,
    reasoning: 50,
    total: 1250,
    cacheHitRate: 40,
    tokensPerSec: 100,
    reported: true
  });

  // Codex：0 耗时边界 -> tokensPerSec 为 null，不出现 Infinity
  const zeroMs = createSessionState('/tmp/codex-zero.jsonl');
  applyRecord(zeroMs, { type: 'event_msg', timestamp: '2026-12-15T01:00:00.000Z', payload: { type: 'task_started', turn_id: 't1' } });
  applyRecord(zeroMs, {
    type: 'event_msg',
    timestamp: '2026-12-15T01:00:00.000Z',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20, total_tokens: 120 } }
    }
  });
  applyRecord(zeroMs, { type: 'event_msg', timestamp: '2026-12-15T01:00:00.000Z', payload: { type: 'task_complete', turn_id: 't1' } });
  const zeroTokens = summarize(zeroMs, Date.parse('2026-12-15T01:00:00.000Z')).tokens;
  assert.equal(zeroTokens.cacheHitRate, 0);
  assert.equal(zeroTokens.tokensPerSec, null);
  assert.equal(Number.isFinite(zeroTokens.tokensPerSec), false);

  // OpenCode：优先使用 firstToken 到 completed 的真实生成耗时，并计入 cache_write
  const now = 1797310325000;
  const ocRow = {
    id: 'ses_metrics_12345',
    directory: '/tmp/oc-metrics',
    title: '指标测试',
    tokens_input: 200,
    tokens_cache_read: 300,
    tokens_cache_write: 100,
    tokens_output: 100,
    tokens_reasoning: 50,
    time_created: now - 10000,
    time_updated: now - 1000,
    time_busy: now - 5000,
    time_idle: now - 1000,
    idle_outcome: 'completed'
  };
  const ocMessages = [
    { id: 'msg_1', type: 'user', seq: 1, time_created: now - 9000, time_updated: now - 9000, data: '{}' },
    {
      id: 'msg_2', type: 'assistant', seq: 2, time_created: now - 10000, time_updated: now - 4000,
      data: JSON.stringify({ time: { created: now - 10000, firstToken: now - 6000, completed: now - 4000 } })
    }
  ];
  const ocParsed = parseOpenCodeSession(ocRow, ocMessages, [], { active: false, now });
  assert.equal(ocParsed.summary.tokens.input, 600);
  assert.equal(ocParsed.summary.tokens.cached, 300);
  assert.equal(ocParsed.summary.tokens.output, 100);
  assert.equal(ocParsed.summary.tokens.reasoning, 50);
  assert.equal(ocParsed.summary.tokens.total, 750);
  assert.equal(ocParsed.summary.tokens.cacheHitRate, 50);
  // (100 + 50) / (2000ms / 1000) = 75 tok/s
  assert.equal(ocParsed.summary.tokens.tokensPerSec, 75);

  // OpenCode：真实生成耗时为 0 时兜底 elapsedMs，无缓存时命中率为 0
  const ocFallbackRow = { ...ocRow, tokens_input: 100, tokens_cache_read: 0, tokens_cache_write: 0, tokens_output: 10, tokens_reasoning: 0, time_created: now - 4000, time_updated: now - 1000 };
  const ocFallbackMsgs = [
    { id: 'msg_1', type: 'user', seq: 1, time_created: now - 4000, time_updated: now - 4000, data: '{}' },
    {
      id: 'msg_2', type: 'assistant', seq: 2, time_created: now - 5000, time_updated: now - 5000,
      data: JSON.stringify({ time: { created: now - 5000, completed: now - 5000 } })
    }
  ];
  const ocFallback = parseOpenCodeSession(ocFallbackRow, ocFallbackMsgs, [], { active: false, now });
  assert.equal(ocFallback.summary.tokens.input, 100);
  assert.equal(ocFallback.summary.tokens.total, 110);
  assert.equal(ocFallback.summary.tokens.cacheHitRate, 0);
  assert.equal(ocFallback.summary.tokens.tokensPerSec, 3.3);

  // OpenCode：全零数据无 NaN/Infinity
  const ocEmpty = parseOpenCodeSession({ id: 'ses_empty_12345', directory: '/tmp/empty' }, [], [], { active: false, now });
  assert.equal(ocEmpty.summary.tokens.cacheHitRate, null);
  assert.equal(ocEmpty.summary.tokens.tokensPerSec, null);
  for (const v of Object.values(ocEmpty.summary.tokens)) {
    if (typeof v === 'number') assert.equal(Number.isFinite(v), true);
  }

  // Pi：input 为非缓存输入，总输入归一化包含 cacheRead + cacheWrite
  const piLine = (usage, durationMs) => JSON.stringify({
    type: 'message', id: 'a1', timestamp: '2026-12-15T01:00:02.000Z',
    message: {
      role: 'assistant', durationMs, stopReason: 'stop',
      usage,
      content: [{ type: 'text', text: 'ok' }]
    }
  });
  const piHead = JSON.stringify({
    type: 'session', version: 3, id: '01a24e42-66c0-73c3-9a09-5bb2129f5d58',
    timestamp: '2026-12-15T01:00:00.000Z', cwd: '/tmp/pi-metrics'
  });
  const piUser = JSON.stringify({
    type: 'message', id: 'u1', timestamp: '2026-12-15T01:00:01.000Z',
    message: { role: 'user', content: [{ type: 'text', text: '指标测试' }] }
  });
  const piParsed = parsePiJsonl([piHead, piUser, piLine({
    input: 100, cacheRead: 300, cacheWrite: 50, output: 40, totalTokens: 0, cost: { total: 0.002 }
  }, 1000)].join('\n'), { active: false });
  assert.equal(piParsed.summary.tokens.input, 450);
  assert.equal(piParsed.summary.tokens.cached, 300);
  assert.equal(piParsed.summary.tokens.output, 40);
  assert.equal(piParsed.summary.tokens.reasoning, 0);
  assert.equal(piParsed.summary.tokens.total, 490);
  assert.equal(piParsed.summary.tokens.cacheHitRate, 66.7);
  assert.equal(piParsed.summary.tokens.tokensPerSec, 40);
  assert.equal(piParsed.summary.tokens.reported, true);

  // Pi：0 耗时边界 -> tokensPerSec 为 null
  const piZero = parsePiJsonl([piHead, piUser, piLine({
    input: 100, cacheRead: 0, cacheWrite: 0, output: 40, totalTokens: 140
  }, 0)].join('\n'), { active: false });
  assert.equal(piZero.summary.tokens.cacheHitRate, 0);
  assert.equal(piZero.summary.tokens.tokensPerSec, null);

  // 纯函数边界：无输入/无输出/非法数值绝不产生 NaN 或 Infinity
  const empty = computeTokenMetrics({ input: 0, cached: 0, output: 0, durationMs: 0 });
  assert.equal(empty.cacheHitRate, null);
  assert.equal(empty.tokensPerSec, null);
  const clamped = computeTokenMetrics({ input: 100, cached: 200, output: 10, durationMs: 1000 });
  assert.equal(clamped.cacheHitRate, 100);
  assert.equal(clamped.tokensPerSec, 10);
  const invalid = computeTokenMetrics({ input: Number.NaN, cached: Number.POSITIVE_INFINITY, output: -5, durationMs: Number.NaN });
  assert.deepEqual(invalid, {
    input: 0,
    cached: 0,
    output: 0,
    reasoning: 0,
    total: 0,
    cacheHitRate: null,
    tokensPerSec: null,
    reported: false
  });
});

test('动态模型列表解析（Codex / OpenCode / Pi）绝不写死模型', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-models-'));
  try {
    fs.writeFileSync(path.join(tmp, 'models.json'), JSON.stringify({ models: [{ slug: 'deepseek-flash' }, { slug: 'deepseek-v4-pro' }] }));
    fs.writeFileSync(path.join(tmp, 'config.toml'), `model = "deepseek-flash"\nmodel_catalog_json = "${path.join(tmp, 'models.json')}"\n`);
    const codex = parseCodexModelsFromConfig(tmp);
    assert.equal(codex.defaultModel, 'deepseek-flash');
    assert.deepEqual(codex.models, ['deepseek-flash', 'deepseek-v4-pro']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const oc = parseOpenCodeModelsOutput('deepseek/deepseek-flash\nhaier-test/DeepSeek-V4-Flash\n');
  assert.deepEqual(oc.models, ['deepseek/deepseek-flash', 'haier-test/DeepSeek-V4-Flash']);

  const pi = parsePiModelsOutput('provider    model              context\nhaier-test  DeepSeek-V4-Flash  307.2K\n');
  assert.deepEqual(pi.models, ['haier-test/DeepSeek-V4-Flash']);
});

test('readDispatch 识别三种 CLI 外部派单与 parseTaskKey', () => {
  const ocPayload = Buffer.from(JSON.stringify({ tool: 'run_command', CommandLine: 'opencode run --format json "hello"', toolSummary: '调用 OpenCode 检查代码' }) + ' {"sessionID":"ses_987654321"}');
  const oc = readDispatch(ocPayload);
  assert.equal(oc?.runner, 'opencode');
  assert.equal(oc?.id, 'ses_987654321');

  const piPayload = Buffer.from(JSON.stringify({ tool: 'run_command', CommandLine: 'pi -p --session-id 01a24e42-66c0-73c3-9a09-5bb2129f5d58 "check"', toolSummary: '运行 Pi 审查' }));
  const pi = readDispatch(piPayload);
  assert.equal(pi?.runner, 'pi');
  assert.equal(pi?.id, '01a24e42-66c0-73c3-9a09-5bb2129f5d58');

  assert.deepEqual(parseTaskKey('pi:01a24e42-66c0-73c3-9a09-5bb2129f5d58'), { runner: 'pi', id: '01a24e42-66c0-73c3-9a09-5bb2129f5d58' });
  assert.deepEqual(parseTaskKey('ses_abc123456'), { runner: 'opencode', id: 'ses_abc123456' });
});

test('createDispatchIndex 兜底关联纯文本模式的 opencode run 任务', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-dispatch-'));
  try {
    const convDir = path.join(tmp, 'conversations');
    const convId = '11111111-2222-3333-4444-555555555555';
    const taskDir = path.join(tmp, 'brain', convId, '.system_generated', 'tasks');
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(taskDir, { recursive: true });

    const convDb = new DatabaseSync(path.join(convDir, `${convId}.db`));
    convDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
    const payload = Buffer.from(JSON.stringify({
      tool: 'run_command',
      CommandLine: 'opencode run -m opencode/deepseek-v4.1-flash-free --auto --archived --title "Harnex M4.1 连接器双模式透传" "执行切片"',
      toolSummary: 'opencode 派活 M4.1：连接器双模式透传'
    }));
    convDb.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (10, 132, ?)').run(payload);
    convDb.close();

    fs.writeFileSync(path.join(taskDir, 'task-10.log'), '> build · deepseek-v4.1-flash-free\n无 session id 的纯文本输出\n', 'utf8');

    const ocDbPath = path.join(tmp, 'opencode.db');
    const ocDb = new DatabaseSync(ocDbPath);
    ocDb.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER)');
    ocDb.prepare('INSERT INTO session_v2 (id, title, directory, time_created) VALUES (?, ?, ?, ?)')
      .run('ses_textmode_12345', 'Harnex M4.1 连接器双模式透传', '/tmp/harnex', Date.now());
    ocDb.close();

    const index = createDispatchIndex(convDir, ocDbPath)();
    assert.equal(index.opencode.get('ses_textmode_12345'), 'opencode 派活 M4.1：连接器双模式透传');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('loadOpenCodeContextLimits 合并内置 models-dev 目录与自定义 opencode.json', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-oc-limits-'));
  try {
    const ocDbPath = path.join(tmp, 'opencode.db');
    const db = new DatabaseSync(ocDbPath);
    db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)');
    const catalog = [
      {
        info: { id: 'opencode' },
        models: [
          { id: 'deepseek-v4.1-flash-free', providerID: 'opencode', limit: { context: 200000, output: 32000 } }
        ]
      }
    ];
    const base = zlib.gzipSync(Buffer.from(JSON.stringify(catalog), 'utf8')).toString('base64');
    db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('models-dev:v7:catalog:meta', JSON.stringify({ digest: 'd1', updatedAt: 1 }));
    db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('models-dev:v7:catalog', JSON.stringify({ digest: 'd1', base }));
    db.close();

    const cfgDir = path.join(tmp, 'cfg', 'opencode');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'opencode.json'), JSON.stringify({
      providers: {
        'haier-test': { models: { 'DeepSeek-V4-Flash': { limit: { context: 307200 } } } }
      }
    }));

    const limits = loadOpenCodeContextLimits({ XDG_CONFIG_HOME: path.join(tmp, 'cfg') }, ocDbPath);
    assert.equal(lookupContextWindow(limits, 'opencode/deepseek-v4.1-flash-free'), 200000);
    assert.equal(lookupContextWindow(limits, 'haier-test/DeepSeek-V4-Flash'), 307200);
    assert.equal(parseOpenCodeCatalogLimits(catalog).get('opencode/deepseek-v4.1-flash-free'), 200000);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

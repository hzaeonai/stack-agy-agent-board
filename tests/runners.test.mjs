import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseOpenCodeSession } from '../plugin/server/runners/opencode.mjs';
import { parsePiJsonl } from '../plugin/server/runners/pi.mjs';
import {
  parseCodexModelsFromConfig,
  parseOpenCodeContextLimits,
  parseOpenCodeModelsOutput,
  parsePiContextLimits,
  parsePiModelsOutput,
  parseTaskKey
} from '../plugin/server/runners/registry.mjs';
import { readDispatch } from '../plugin/server/dispatches.mjs';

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
  assert.equal(parsed.summary.tokens.total, 1700);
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
  assert.equal(parsed.summary.tokens.total, 950);
  assert.equal(parsed.summary.elapsedMs, 2000);
  assert.equal(parsed.summary.finalMessage, '全部测试已通过。');
  assert.equal(parsed.summary.context?.used, 300);
  assert.equal(parsed.summary.context?.window, 307200);
  assert.equal(parsed.summary.progress, 100);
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

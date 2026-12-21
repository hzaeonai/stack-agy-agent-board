import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRuntime, getToolsList, handleToolCall, describeTask } from '../plugin/server/index.mjs';
import { previewSessionFile, toPreviewState } from '../plugin/server/file-preview.mjs';
import { scanWorkspaceFiles } from '../plugin/server/workspace-files.mjs';
import { redactText } from '../plugin/server/redact.mjs';
import { applyDynamicRoots, evaluateApproval, resolveSecurityConfig, validateAllowedCwd } from '../plugin/server/security.mjs';
import { normalizeOpenCodeModelOptions } from '../plugin/server/runners/opencode.mjs';
import { createCodexRunner } from '../plugin/server/runners/codex.mjs';
import { createTaskStore } from '../plugin/server/task-store.mjs';

test('FIX-01 & FIX-06: toPreviewState 适配 previewSessionFile 且强制脱敏与越界拦截', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-preview-'));
  try {
    const file = path.join(dir, 'demo.txt');
    const secretFile = path.join(dir, 'unreferenced.txt');
    fs.writeFileSync(file, 'Authorization: Bearer my_secret_token_12345\nhello', 'utf8');
    fs.writeFileSync(secretFile, 'top secret', 'utf8');

    const state = toPreviewState({
      cwd: dir,
      files: [{ path: file, type: 'update' }],
      finalMessage: `请看 [demo](${file}#L1)`
    });

    const ok = previewSessionFile(state, file, false);
    assert.ok(!ok.error);
    assert.ok(ok.text.includes('Bearer [redacted]'));
    assert.ok(!ok.text.includes('my_secret_token_12345'));

    const linkOk = previewSessionFile(state, `${file}#L1`, true);
    assert.ok(!linkOk.error);
    assert.equal(linkOk.line, 1);

    // 未在消息或改动列表中引用的同目录文件必须被拒绝（防止 replyLink 越权读盘）
    const denied = previewSessionFile(state, secretFile, true);
    assert.equal(denied.error, 'outside');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FIX-02: scanWorkspaceFiles 接收 [{ cwd, intervals }] 正确扫描工作区改动', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-scan-'));
  try {
    const before = Date.now() - 1000;
    const f = path.join(dir, 'changed.js');
    fs.writeFileSync(f, 'console.log(1);\n', 'utf8');
    const after = Date.now() + 2000;

    const res = scanWorkspaceFiles([{ cwd: dir, intervals: [[before, after]] }]);
    assert.equal(res.limited, false);
    assert.equal(res.files.length, 1);
    assert.ok(res.files[0].path.endsWith('changed.js'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FIX-03/04/05/26: 安全配置拒绝受限根目录、强制 cwd allowlist、拦截危险命令并落审计', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-sec-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-other-'));
  try {
    const sec = resolveSecurityConfig({
      STACK_AGY_PERMISSION_MODE: 'readonly',
      STACK_AGY_ALLOWED_ROOTS: `/:${os.homedir()}:${dir}`
    }, dir);
    assert.equal(sec.permissionMode, 'readonly');
    assert.deepEqual(sec.allowedRoots, [fs.realpathSync(dir)]);
    assert.equal(sec.rejectedRoots.length, 2);

    assert.equal(validateAllowedCwd(dir, sec), fs.realpathSync(dir));
    assert.throws(() => validateAllowedCwd(other, sec), /白名单/);
    assert.throws(() => validateAllowedCwd('/', sec), /受限目录/);

    const rmDenied = evaluateApproval({ permissionMode: 'workspace', action: 'command', command: 'rm -rf /' });
    assert.equal(rmDenied.decision, 'decline');
    assert.equal(rmDenied.source, 'deny_list');

    const forcePushDenied = evaluateApproval({ permissionMode: 'workspace', action: 'command', command: 'git push --force origin main' });
    assert.equal(forcePushDenied.decision, 'decline');

    const envWriteDenied = evaluateApproval({ permissionMode: 'workspace', action: 'file_write', filePath: path.join(dir, '.env'), cwd: dir, allowedRoots: sec.allowedRoots });
    assert.equal(envWriteDenied.decision, 'decline');

    const readonlyDenied = evaluateApproval({ permissionMode: 'readonly', action: 'command', command: 'npm test' });
    assert.equal(readonlyDenied.decision, 'decline');

    const strictDenied = evaluateApproval({ permissionMode: 'strict', action: 'command', command: 'npm test' });
    assert.equal(strictDenied.decision, 'decline');

    const workspaceOk = evaluateApproval({ permissionMode: 'workspace', action: 'command', command: 'npm test' });
    assert.equal(workspaceOk.decision, 'accept');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test('FIX-06: redactText 覆盖多类敏感凭证与 describeTask', () => {
  const sample = 'token=abc1234567890 sk-ant-1234567890123456789012345 https://user:secretpass@example.com/repo';
  const out = redactText(sample);
  assert.ok(!out.includes('abc1234567890'));
  assert.ok(!out.includes('sk-ant-1234567890123456789012345'));
  assert.ok(!out.includes('secretpass'));

  const desc = describeTask({
    summary: {
      id: 's1', runner: 'codex', status: 'completed', title: 'Bearer super_secret_xyz',
      cwd: '/tmp/a', startedAt: '', lastEventAt: '', elapsedMs: 1000, turns: 1,
      counts: { commands: 0, failedCommands: 0, filesTouched: 0, mcp: 0, web: 0 },
      tokens: { total: 0, reported: false }, finalMessage: 'api_key="my_secret_key_999"'
    },
    items: [],
    files: []
  });
  assert.ok(!desc.includes('super_secret_xyz'));
  assert.ok(!desc.includes('my_secret_key_999'));
});

test('FIX-25 & FIX-22: TaskStore 事件优先于回填；assumed 回执落 uncertain 且事件到达后对账升级为 sent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-v4-'));
  try {
    const store = createTaskStore(dir);
    store.applyEvent({ runner: 'pi', sessionId: 's1', turnId: 't1', type: 'turn.aborted', payload: { stopReason: 'user_aborted' } }, 'event');
    // backfill 尝试把状态改回 running，必须被事件记录压制
    store.upsertSessionMeta('pi', 's1', { status: 'running', stopReason: '' }, 'backfill');
    assert.equal(store.getSession('pi', 's1').status, 'aborted');
    assert.equal(store.getSession('pi', 's1').stop_reason, 'user_aborted');
    store.close();

    const assumedRunner = {
      id: 'opencode',
      label: 'OpenCode',
      capabilities: { steer: false, queue: true, stop: true, turnStrict: false },
      exists: () => true,
      isActive: () => true,
      list: () => [],
      detail: () => null,
      item: () => null,
      previewFile: () => null,
      validateId: () => true,
      async startThread() {
        return { id: 'ses_assumed_01', turn: 't1', pid: process.pid, receipt: 'assumed' };
      },
      async continueThread() {
        return { id: 'ses_assumed_01', turn: 't2', pid: process.pid, receipt: 'assumed' };
      },
      stop: async () => true,
      close: () => {}
    };

    const ctx = createRuntime({
      dataDir: path.join(dir, 'rt'),
      defaultCwd: dir,
      env: { STACK_AGY_ALLOWED_ROOTS: dir, STACK_AGY_PERMISSION_MODE: 'strict' },
      runners: { codex: assumedRunner, opencode: assumedRunner, pi: assumedRunner },
      dispatches: () => ({ codex: new Map(), opencode: new Map(), pi: new Map() })
    });
    try {
      // app_save_settings 不得修改 env-only permissionMode
      const saveRes = await handleToolCall('app_save_settings', { settings: { permissionMode: 'workspace' } }, ctx);
      assert.equal(saveRes.structuredContent.settings.permissionMode, 'strict');

      const key = crypto.randomUUID();
      const sendRes = await ctx.controls.send({ key, runner: 'opencode', action: 'new', cwd: dir, text: '测试 assumed 回执', mode: 'solo' });
      assert.equal(sendRes.state, 'uncertain');
      assert.equal(sendRes.receipt, 'assumed');

      // 模拟事件到达，对账升级
      ctx.controls.ingestEvent({ runner: 'opencode', sessionId: 'ses_assumed_01', turnId: 't1', type: 'turn.started', payload: {} }, 'event');
      const again = await ctx.controls.send({ key, runner: 'opencode', action: 'new', cwd: dir, text: '测试 assumed 回执', mode: 'solo' });
      assert.equal(again.state, 'sent');
      assert.equal(again.receipt, 'confirmed');
    } finally {
      ctx.controls.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FIX-13 & FIX-23: 会话 ID 歧义报错，且工具列表不包含废弃 _meta["ui/resourceUri"]', async () => {
  const tools = getToolsList('zh-CN');
  const openBoard = tools.find((t) => t.name === 'open_agent_board');
  assert.equal(openBoard._meta.ui.resourceUri, 'ui://stack-agy-agent-board/app.html');
  assert.equal(openBoard._meta['ui/resourceUri'], undefined);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-ambig-'));
  const sameId = '11111111-2222-3333-4444-555555555555';
  const stub = {
    capabilities: { steer: false, queue: true, stop: true, turnStrict: false },
    exists: () => true,
    list: () => [],
    detail: () => null,
    item: () => null,
    previewFile: () => null,
    validateId: () => true,
    close: () => {}
  };
  const ctx = createRuntime({
    dataDir: dir,
    defaultCwd: dir,
    env: { STACK_AGY_ALLOWED_ROOTS: dir },
    runners: { codex: stub, opencode: stub, pi: stub },
    dispatches: () => ({
      codex: new Map([[sameId, 'Codex 任务']]),
      opencode: new Map(),
      pi: new Map([[sameId, 'Pi 任务']])
    })
  });
  try {
    const res = await handleToolCall('get_agent_task', { sessionId: sameId }, ctx);
    assert.equal(res.isError, true);
    assert.ok(res.content[0].text.includes('runner:id'));
  } finally {
    ctx.controls.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('app_preview_file 直接展平返回 text/truncated/path，与 FilePreview 前端契约一致', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-app-preview-'));
  const sid = '22222222-3333-4444-5555-666666666666';
  const stub = {
    capabilities: { steer: false, queue: true, stop: true, turnStrict: false },
    exists: () => true,
    list: () => [],
    detail: () => null,
    item: () => null,
    previewFile: (_id, p) => ({ path: p, text: 'hello preview', truncated: false }),
    validateId: () => true,
    close: () => {}
  };
  const ctx = createRuntime({
    dataDir: dir,
    defaultCwd: dir,
    env: { STACK_AGY_ALLOWED_ROOTS: dir },
    runners: { codex: stub, opencode: stub, pi: stub },
    dispatches: () => ({ codex: new Map([[sid, '测试任务']]), opencode: new Map(), pi: new Map() })
  });
  try {
    const res = await handleToolCall('app_preview_file', { runner: 'codex', id: sid, path: '/tmp/a.txt' }, ctx);
    assert.ok(!res.isError);
    assert.equal(res.structuredContent.text, 'hello preview');
    assert.equal(res.structuredContent.truncated, false);
    assert.equal(res.structuredContent.path, '/tmp/a.txt');
  } finally {
    ctx.controls.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('previewSessionFile 支持图片 DataURL 预览与目录列表浏览及子图片钻取', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-img-dir-'));
  try {
    const sub = path.join(dir, 'screenshots');
    fs.mkdirSync(sub, { recursive: true });
    // 1x1 透明 PNG
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
      'base64'
    );
    const imgFile = path.join(sub, 'comparison.png');
    fs.writeFileSync(imgFile, pngBytes);
    fs.writeFileSync(path.join(sub, 'note.txt'), 'hello', 'utf8');

    const state = toPreviewState({
      cwd: dir,
      finalMessage: `截图目录见 [screenshots](${sub})`
    });

    // 1. 预览目录返回 directory 列表
    const dirRes = previewSessionFile(state, sub, true);
    assert.equal(dirRes.kind, 'directory');
    assert.equal(dirRes.totalCount, 2);
    assert.equal(dirRes.entries[0].name, 'comparison.png');
    assert.equal(dirRes.entries[0].isImage, true);

    // 2. 从被引用目录钻取内部图片，返回 image dataUrl
    const imgRes = previewSessionFile(state, imgFile, true);
    assert.equal(imgRes.kind, 'image');
    assert.equal(imgRes.mimeType, 'image/png');
    assert.ok(imgRes.dataUrl.startsWith('data:image/png;base64,'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('外部 CLI 强杀后超过 20s 无更新且无存活进程时，立即修正假 running 为 aborted', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-stale-proc-'));
  const sid = '01a27de5-1eb0-7902-ae3c-93bbf3b93bd4';
  const staleIso = new Date(Date.now() - 120_000).toISOString();
  const stub = {
    capabilities: { steer: true, queue: true, stop: true, turnStrict: true },
    exists: () => true,
    isActive: () => false,
    list: () => [{
      id: sid, runner: 'codex', status: 'running', title: '外部强杀任务', cwd: dir,
      startedAt: staleIso, lastEventAt: staleIso, elapsedMs: 60_000, turns: 1,
      counts: { commands: 0, failedCommands: 0, fileChanges: 0, mcp: 0, web: 0, messages: 0, subagents: 0, filesTouched: 0 },
      tokens: { input: 0, cached: 0, output: 0, total: 0, reported: false }
    }],
    detail: () => ({
      summary: {
        id: sid, runner: 'codex', status: 'running', title: '外部强杀任务', cwd: dir,
        startedAt: staleIso, lastEventAt: staleIso, elapsedMs: 60_000, turns: 1,
        counts: { commands: 0, failedCommands: 0, fileChanges: 0, mcp: 0, web: 0, messages: 0, subagents: 0, filesTouched: 0 },
        tokens: { input: 0, cached: 0, output: 0, total: 0, reported: false }
      },
      turns: [{ id: 't1', number: 1, status: 'running' }],
      files: [], items: [], promptSeq: 0, omittedBefore: 0, lastSeq: 0
    }),
    item: () => null,
    previewFile: () => null,
    validateId: () => true,
    close: () => {}
  };
  const ctx = createRuntime({
    dataDir: dir,
    defaultCwd: dir,
    env: { STACK_AGY_ALLOWED_ROOTS: dir },
    runners: { codex: stub, opencode: stub, pi: stub },
    dispatches: () => ({ codex: new Map([[sid, '外部强杀任务']]), opencode: new Map(), pi: new Map() })
  });
  ctx.checkLiveProcess = () => false;
  try {
    const listRes = await handleToolCall('app_list_sessions', { runner: 'codex' }, ctx);
    assert.equal(listRes.structuredContent.sessions[0].status, 'aborted');
    assert.ok(listRes.structuredContent.sessions[0].stopReason.includes('进程已退出'));

    const detailRes = await handleToolCall('app_get_session', { runner: 'codex', id: sid }, ctx);
    assert.equal(detailRes.structuredContent.summary.status, 'aborted');
  } finally {
    ctx.controls.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('UPGRADE: OpenCode variant 与 Codex effort 透传及动态 roots/list 白名单边界', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-roots-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-roots-other-'));
  try {
    assert.deepEqual(normalizeOpenCodeModelOptions({ model: 'opencode-go/deepseek-v4.1-flash', thinking: 'max' }), {
      baseModel: 'opencode-go/deepseek-v4.1-flash',
      variant: 'max',
      cliModel: 'opencode-go/deepseek-v4.1-flash#max',
      modelRef: { providerID: 'opencode-go', modelID: 'deepseek-v4.1-flash' }
    });
    assert.deepEqual(normalizeOpenCodeModelOptions({ model: 'opencode-go/deepseek-v4.1-flash#high' }), {
      baseModel: 'opencode-go/deepseek-v4.1-flash',
      variant: 'high',
      cliModel: 'opencode-go/deepseek-v4.1-flash#high',
      modelRef: { providerID: 'opencode-go', modelID: 'deepseek-v4.1-flash' }
    });

    const calls = [];
    const codex = createCodexRunner({
      codexHome: dir,
      client: {
        status: { connected: true, lastError: '' },
        async call(method, params) {
          calls.push({ method, params });
          if (method === 'thread/start') return { thread: { id: '00000000-0000-4000-8000-000000000001' } };
          if (method === 'turn/start') return { turn: { id: 'turn-1' } };
          return {};
        },
        close() {}
      }
    });
    await codex.startThread({ cwd: dir, text: 'test', key: 'k1', options: { model: 'gpt-6.2-sol', thinking: 'high' } });
    assert.equal(calls.find((c) => c.method === 'thread/start').params.effort, 'high');
    assert.equal(calls.find((c) => c.method === 'turn/start').params.effort, 'high');

    const dynamicSec = resolveSecurityConfig({}, dir);
    assert.equal(dynamicSec.explicitRoots, false);
    applyDynamicRoots(dynamicSec, [`file://${other}`, 'file:///', `file://${os.homedir()}`]);
    assert.equal(validateAllowedCwd(other, dynamicSec), fs.realpathSync(other));
    assert.throws(() => validateAllowedCwd('/', dynamicSec), /受限目录/);

    const lockedSec = resolveSecurityConfig({ STACK_AGY_ALLOWED_ROOTS: dir }, dir);
    assert.equal(lockedSec.explicitRoots, true);
    applyDynamicRoots(lockedSec, [`file://${other}`]);
    assert.throws(() => validateAllowedCwd(other, lockedSec), /白名单/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

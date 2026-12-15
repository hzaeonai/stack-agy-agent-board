#!/usr/bin/env node
// 自研内置纯 Node.js Progress MCP Server：零第三方依赖，行分隔 JSON-RPC 2.0（stdin/stdout）。
import fs from 'node:fs';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const SERVER_INFO = { name: 'progress-mcp', title: '内置进度 MCP', version: '0.1.0' };
export const PROGRESS_TOOL = {
  name: 'report_progress',
  description: '上报当前任务进度百分比与可选阶段说明（0..100 的整数）。',
  inputSchema: {
    type: 'object',
    required: ['percent'],
    properties: {
      percent: { type: 'integer', minimum: 0, maximum: 100 },
      stage: { type: 'string', maxLength: 120 }
    }
  }
};

function toolError(text) {
  return { isError: true, content: [{ type: 'text', text }] };
}

export function callProgressTool(name, args = {}) {
  if (name !== 'report_progress') {
    return toolError(`未知工具：${String(name)}`);
  }
  const input = args && typeof args === 'object' ? args : {};
  const percent = input.percent;
  if (typeof percent !== 'number' || !Number.isInteger(percent) || percent < 0 || percent > 100) {
    return toolError('percent 必须是 0 到 100 之间的整数。');
  }
  let stage = '';
  if (input.stage !== undefined && input.stage !== null) {
    if (typeof input.stage !== 'string' || input.stage.length > 120) {
      return toolError('stage 必须是不超过 120 个字符的字符串。');
    }
    stage = input.stage.trim();
  }
  const text = stage ? `已上报进度：${percent}% · ${stage}` : `已上报进度：${percent}%`;
  return { content: [{ type: 'text', text }] };
}

export function handleRpcMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return null;
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const { id, method, params = {} } = msg;
  if (method === 'notifications/initialized' || (!hasId && typeof method === 'string' && method.startsWith('notifications/'))) {
    return null;
  }
  if (!hasId) return null;
  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO
        }
      };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: [PROGRESS_TOOL] } };
    }
    if (method === 'tools/call') {
      const result = callProgressTool(params?.name, params?.arguments || {});
      return { jsonrpc: '2.0', id, result };
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method: ${String(method)}` } };
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id,
      result: toolError(String(err?.message || err))
    };
  }
}

function startStdioServer() {
  const send = (obj) => { if (obj) process.stdout.write(`${JSON.stringify(obj)}\n`); };
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    send(handleRpcMessage(msg));
  });
  rl.on('close', () => { /* stdin 关闭后自然退出 */ });
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isMain) {
  startStdioServer();
}

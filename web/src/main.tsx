import React from 'react';
import { createRoot } from 'react-dom/client';
import { App as McpApp, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { UI } from './App';
import './styles/global.css';

const app = new McpApp({ name: 'stack-agy-codex-board', version: '0.1.0' }, {});
const root = createRoot(document.getElementById('root')!);

function applyHost() {
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

let latest: Record<string, unknown> = {};
const render = () => root.render(<UI app={app} initial={latest} />);

// 先注册处理器，再 connect，避免漏通知
app.ontoolresult = (result) => { latest = (result.structuredContent as Record<string, unknown>) || {}; render(); };
app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  render();
};

app.connect().then(() => { applyHost(); render(); }).catch((e) => {
  root.render(<pre style={{ padding: 16 }}>连接宿主失败：{String(e)}</pre>);
});

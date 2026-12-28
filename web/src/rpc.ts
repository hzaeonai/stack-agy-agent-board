import type { App } from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';

const ToggleAuxPaneResult = z.object({ isError: z.boolean().optional() }).passthrough();

export async function callTool<R>(app: App, name: string, args: Record<string, unknown> = {}): Promise<R> {
  const r = await app.callServerTool({ name, arguments: args });
  if (r.isError) {
    const msg = (r.content || []).map((c) => ('text' in c ? c.text : '')).join(' ');
    throw new Error(msg || name);
  }
  return (r.structuredContent || {}) as R;
}

export function toFileUri(filePath: string): string | null {
  const clean = String(filePath || '').trim();
  if (!clean) return null;
  if (/^file:\/\//i.test(clean)) return clean;
  if (/^[A-Za-z]:[\\/]/.test(clean)) {
    const normalized = clean.replace(/\\/g, '/');
    return `file:///${normalized.split('/').map(encodeURIComponent).join('/')}`;
  }
  if (!clean.startsWith('/')) return null;
  return `file://${clean.split('/').map(encodeURIComponent).join('/')}`;
}

export async function openFileInHostPane(app: App, filePath: string): Promise<boolean> {
  const uri = toFileUri(filePath);
  if (!uri) return false;
  try {
    const req = {
      method: 'com.google.antigravity/toggle-aux-pane',
      params: { tabType: 'fileView', uri },
    } as unknown as Parameters<App['request']>[0];
    const res = await app.request(req, ToggleAuxPaneResult);
    return !res?.isError;
  } catch {
    return false;
  }
}

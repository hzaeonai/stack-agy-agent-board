import type { App } from '@modelcontextprotocol/ext-apps';

export async function callTool<R>(app: App, name: string, args: Record<string, unknown> = {}): Promise<R> {
  const r = await app.callServerTool({ name, arguments: args });
  if (r.isError) {
    const msg = (r.content || []).map((c) => ('text' in c ? c.text : '')).join(' ');
    throw new Error(msg || name);
  }
  return (r.structuredContent || {}) as R;
}

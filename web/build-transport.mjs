// Ship the Node transport with the plugin so an installed plugin needs no npm install.
import { build } from 'esbuild';
import fs from 'node:fs';

const out = new URL('../plugin/server/vendor/', import.meta.url);
fs.mkdirSync(out, { recursive: true });
await build({
  entryPoints: [import.meta.resolve('ws').replace(/^file:\/\//, '')],
  outfile: new URL('websocket.cjs', out).pathname,
  bundle: true, platform: 'node', format: 'cjs', minify: true,
  external: ['bufferutil', 'utf-8-validate']
});
fs.copyFileSync(new URL('node_modules/ws/LICENSE', import.meta.url), new URL('ws-LICENSE', out));

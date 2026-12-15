import { detectRunners, listRunnerModels } from '../plugin/server/runners/registry.mjs';
import { createOpenCodeRunner } from '../plugin/server/runners/opencode.mjs';
import { createPiRunner } from '../plugin/server/runners/pi.mjs';

const runners = detectRunners();
console.log('检测到本机执行器：');
for (const r of runners) {
  const catalog = await listRunnerModels(r.id);
  console.log(`- ${r.label} (${r.id}): ${r.available ? '可用' : '未安装'} [${r.command}] | 模型数 ${catalog.models.length}${catalog.defaultModel ? ` | 默认 ${catalog.defaultModel}` : ''}`);
}

const oc = createOpenCodeRunner();
const pi = createPiRunner();
console.log(`OpenCode DB: ${oc.exists() ? '存在' : '不存在'} (${oc.dataSource})`);
console.log(`Pi Sessions: ${pi.exists() ? '存在' : '不存在'} (${pi.dataSource})`);
oc.close();
pi.close();

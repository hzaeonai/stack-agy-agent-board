// 零侵入被动观测与进度推导纯函数：
// - 四段式执行阶段状态机（调研阅读 -> 编码修改 -> 构建验证 -> 完成收尾）
// - reasoning 实时意图摘要清洗
// - 兼容原生待办/计划清单折算（Codex update_plan / OpenCode todowrite）
// - 三端统一 Token 指标归一化

export const PROGRESS_HINT_PROMPT =
  '（进度约定：每完成一个阶段，请在阶段回复末尾附带一行 [progress: 百分比% 简短阶段说明]，例如 [progress: 40% 完成核心实现]，全部完成时输出 [progress: 100%]。）';

const STAGE_INDEX = { explore: 0, implement: 1, verify: 2, finalize: 3 };
const VERIFY_CMD_RE = /\b(test|vitest|jest|mocha|pytest|unittest|cargo\s+(?:test|check|build)|go\s+(?:test|build|vet)|npm\s+(?:test|run\s+(?:test|build|lint|check|typecheck))|pnpm\s+(?:test|build|lint|check|typecheck|run\s+(?:test|build|lint|check|typecheck))|yarn\s+(?:test|build|lint|check)|tsc\b|eslint\b|prettier\b|mvn\s+(?:test|verify|compile|package)|gradle\w*\s+(?:test|check|build)|make\s+(?:test|check|build)|playwright\b|cypress\b|ruff\b|mypy\b|flake8\b)\b/i;

/** 清洗 reasoning / 思考片段为单行简短意图摘要（≤ 120 字）。 */
export function cleanIntentSnippet(text, maxLen = 120) {
  if (typeof text !== 'string' || !text.trim()) return '';
  const cleaned = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  // 优先截取第一句自然句（中英文句号/问号/叹号），避免半截长句
  const firstSentence = cleaned.match(/^(.{12,}?[。！？.!?])(?:\s|$)/)?.[1] || cleaned;
  if (firstSentence.length <= maxLen) return firstSentence;
  return `${firstSentence.slice(0, maxLen - 1).trimEnd()}…`;
}

/** 计算原生待办清单汇总（含 done / total / percent）。 */
export function summarizeChecklist(items) {
  if (!Array.isArray(items) || items.length === 0) return null;
  let total = 0;
  let done = 0;
  let score = 0;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    total += 1;
    const status = String(item.status ?? '').trim().toLowerCase();
    if (status === 'completed' || status === 'done') {
      done += 1;
      score += 1;
    } else if (status === 'in_progress' || status === 'running' || status === 'active') {
      score += 0.5;
    }
  }
  if (!total) return null;
  const percent = Math.max(0, Math.min(100, Math.round((score / total) * 100)));
  return { done, total, percent };
}

/**
 * 零侵入四段式阶段状态机（三端通用）。
 * - explore(0): 调研阅读（read / grep / glob / webfetch / 只读 shell）
 * - implement(1): 编码修改（edit / write / apply_patch / 产生文件变更）
 * - verify(2): 构建验证（修改后执行测试、构建、类型检查、Lint 等命令）
 * - finalize(3): 完成收尾（任务已完成）
 */
export function deriveExecutionPhase(items = [], {
  status = 'running',
  filesTouched = 0,
  currentIntent = '',
  checklist = null
} = {}) {
  let stage = 'explore';
  let hasEdited = false;
  let verifyState = 'idle';
  let editRounds = 0;
  let inVerifyAfterEdit = false;

  if (Array.isArray(items)) {
    for (const it of items) {
      if (!it || typeof it !== 'object') continue;
      if (it.kind === 'file') {
        if (!hasEdited || inVerifyAfterEdit) {
          editRounds += 1;
          inVerifyAfterEdit = false;
        }
        hasEdited = true;
        stage = 'implement';
      } else if (it.kind === 'command') {
        const title = String(it.title || '');
        if (VERIFY_CMD_RE.test(title)) {
          if (hasEdited || Number(filesTouched) > 0) {
            stage = 'verify';
            inVerifyAfterEdit = true;
          }
          if (it.status === 'failed' || (typeof it.exitCode === 'number' && it.exitCode !== 0)) {
            verifyState = 'failed';
          } else if (it.status === 'running' || it.status === 'in_progress') {
            verifyState = 'running';
          } else {
            verifyState = 'passed';
          }
        }
      }
    }
  }

  if ((hasEdited || Number(filesTouched) > 0) && stage === 'explore') {
    stage = 'implement';
    if (editRounds === 0) editRounds = 1;
  }
  if (status === 'completed') {
    stage = 'finalize';
  }

  return {
    stage,
    stageIndex: STAGE_INDEX[stage] ?? 0,
    verifyState,
    editRounds,
    currentIntent: cleanIntentSnippet(currentIntent),
    checklist: checklist && typeof checklist === 'object' ? checklist : null
  };
}

function stripCodeExamples(text) {
  return String(text ?? '')
    // Markdown 围栏代码块（``` 或 ~~~），包括未闭合的尾块
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/```[\s\S]*$/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/~~~[\s\S]*$/g, ' ')
    // 行内反引号示例（含多反引号包裹）
    .replace(/`+[^`\n]*`+/g, ' ');
}

const PERCENT_RE = String.raw`([+-]?\d+(?:\.\d+)?)`;
const BRACKET_RE = new RegExp(String.raw`\[progress:\s*${PERCENT_RE}\s*%?(?:\s+([^\]\n]*))?\]`, 'gi');
const COMMENT_RE = new RegExp(String.raw`<!--\s*progress:\s*${PERCENT_RE}\s*%?(?:\s+([\s\S]*?))?\s*-->`, 'gi');

function validPercent(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 100) return null;
  return n;
}

/**
 * 从文本中提取最后一次出现的有效进度标记。
 * 支持 [progress: 45% 阶段说明] 与 <!-- progress: 45 阶段说明 -->，忽略代码块与行内代码。
 */
export function extractTextProgress(text) {
  if (typeof text !== 'string' || !text) return null;
  const cleaned = stripCodeExamples(text);
  const found = [];

  for (const m of cleaned.matchAll(BRACKET_RE)) {
    found.push({ index: m.index ?? 0, percent: validPercent(m[1]), stage: String(m[2] ?? '').trim() });
  }
  for (const m of cleaned.matchAll(COMMENT_RE)) {
    found.push({ index: m.index ?? 0, percent: validPercent(m[1]), stage: String(m[2] ?? '').trim() });
  }
  found.sort((a, b) => a.index - b.index);

  const valid = found.filter((item) => item.percent !== null);
  if (!valid.length) return null;
  const last = valid[valid.length - 1];
  return { percent: last.percent, stage: last.stage };
}

/**
 * 通用待办/计划列表进度折算。
 * completed/done = 1，in_progress/running/active = 0.5，其余 = 0。
 */
export function calcChecklistProgress(items) {
  if (!Array.isArray(items) || items.length === 0) return null;
  let score = 0;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const status = String(item.status ?? '').trim().toLowerCase();
    if (status === 'completed' || status === 'done') score += 1;
    else if (status === 'in_progress' || status === 'running' || status === 'active') score += 0.5;
  }
  return Math.max(0, Math.min(100, Math.round((score / items.length) * 100)));
}

function finiteNonNeg(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * 三端统一的 Token 指标归一化纯函数。
 * - cacheHitRate：缓存读取 / 总输入百分比（0..100，保留 1 位小数；无输入时为 null）
 * - tokensPerSec：生成 Token / 耗时秒数（tok/s，保留 1 位小数；无输出或耗时 <= 0 时为 null）
 * 任何非法/缺失值都不会产生 NaN 或 Infinity。
 */
export function computeTokenMetrics({
  input = 0,
  cached = 0,
  output = 0,
  reasoning = 0,
  total = null,
  genTokens = null,
  durationMs = 0,
  fallbackDurationMs = 0,
  reported = false
} = {}) {
  const safeInput = finiteNonNeg(input);
  const safeCached = finiteNonNeg(cached);
  const safeOutput = finiteNonNeg(output);
  const safeReasoning = finiteNonNeg(reasoning);
  const rawTotal = Number(total);
  const safeTotal = Number.isFinite(rawTotal) && rawTotal >= 0
    ? rawTotal
    : safeInput + safeOutput + safeReasoning;
  const cacheHitRate = safeInput > 0
    ? Math.max(0, Math.min(100, Number(((Math.min(safeCached, safeInput) / safeInput) * 100).toFixed(1))))
    : null;
  const generated = genTokens === null || genTokens === undefined ? safeOutput : finiteNonNeg(genTokens);
  let ms = Number(durationMs);
  if (!Number.isFinite(ms) || ms <= 0) {
    const fallback = Number(fallbackDurationMs);
    ms = Number.isFinite(fallback) && fallback > 0 ? fallback : 0;
  }
  const tokensPerSec = generated > 0 && ms > 0
    ? Number((generated / (ms / 1000)).toFixed(1))
    : null;
  return {
    input: safeInput,
    cached: safeCached,
    output: safeOutput,
    reasoning: safeReasoning,
    total: safeTotal,
    cacheHitRate,
    tokensPerSec: tokensPerSec !== null && Number.isFinite(tokensPerSec) ? tokensPerSec : null,
    reported: Boolean(reported)
  };
}

/** 在派发给底层 runner 的指令末尾追加极简进度汇报约定。 */
export function appendProgressHint(text, enabled = true) {
  if (!enabled) return text;
  if (typeof text !== 'string' || !text.trim()) return text;
  if (text.includes('[progress:')) return text;
  return `${text}\n${PROGRESS_HINT_PROMPT}`;
}

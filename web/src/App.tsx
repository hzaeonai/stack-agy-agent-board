import { NewTask, TaskComposer, AgentReports } from './TaskCommands';
import { callTool } from './rpc';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { App } from '@modelcontextprotocol/ext-apps';
import { Select } from './Select';
import * as Toggle from '@radix-ui/react-switch';
import { MarkdownText, ResultText } from './ResultText';
import type { FileTarget } from './FilePreview';
import { TaskReader, type ReaderContent } from './TaskReader';
import logo from '../../plugin/assets/logo.svg?inline';
import {
  AlertTriangle, Activity, Bot, Clock3, Folder, GitBranch, X, Gauge, ListChecks, ListTree, SlidersHorizontal, Route, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, CircleDot, Copy, ExternalLink,
  FileCode, Globe, Hash, Image as ImageIcon, Languages, Layers, MessageSquare, PauseCircle, Play, RefreshCw, Search, Settings as Gear,
  Sparkles, Target, Terminal, Trash2, User, Users, Wrench, XCircle, Zap
} from 'lucide-react';
import { makeT, pickLang, type Lang, type MsgKey, type T } from './i18n';
import type { PermissionMode, QueuedTask, RunnerFilter, RunnerId, RunnerInfo, SessionDetail, SessionSummary, Settings, Status, TimelineItem } from './types';

const RUNNER_LABELS: Record<RunnerId, string> = { codex: 'Codex', opencode: 'OpenCode', pi: 'Pi' };
const RUNNER_FILTERS: RunnerFilter[] = ['all', 'codex', 'opencode', 'pi'];
function makeKey(s: { runner?: RunnerId; id: string }) { return `${s.runner || 'codex'}:${s.id}`; }

type Props = { app: App; initial: Record<string, unknown> };


const DAY_OPTIONS = [1, 3, 7, 14, 30];
const POLL_OPTIONS = [0, 2, 3, 5, 10, 30];

// ---------- 工具函数 ----------
function errText(e: unknown) { return String((e as Error)?.message || e); }


function fmtDuration(ms: number) {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function relTime(iso: string, now: number, t: T) {
  const ms = Date.parse(iso);
  if (!ms) return '-';
  const d = Math.max(0, now - ms) / 1000;
  if (d < 45) return t('justNow');
  if (d < 3600) return t('minAgo', { n: Math.round(d / 60) });
  if (d < 86400) return t('hourAgo', { n: Math.round(d / 3600) });
  return t('dayAgo', { n: Math.round(d / 86400) });
}

function clockTime(iso: string, lang: Lang) {
  const ms = Date.parse(iso);
  if (!ms) return '';
  return new Date(ms).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

function dateTime(iso: string, lang: Lang) {
  const ms = Date.parse(iso);
  if (!ms) return '-';
  return new Date(ms).toLocaleString(lang, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}

async function copyText(text: string) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* iframe 可能无剪贴板权限 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    (document.querySelector('[role=dialog]') || document.body).appendChild(ta); ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

function usePageVisible() {
  const [v, setV] = useState(document.visibilityState !== 'hidden');
  useEffect(() => {
    const on = () => setV(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', on);
    return () => document.removeEventListener('visibilitychange', on);
  }, []);
  return v;
}

function useWidth() {
  const [w, setW] = useState(window.innerWidth);
  useEffect(() => {
    const on = () => setW(window.innerWidth);
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return w;
}

function useInterval(fn: () => void, ms: number, enabled: boolean) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!enabled || ms <= 0) return undefined;
    const id = window.setInterval(() => ref.current(), ms);
    return () => window.clearInterval(id);
  }, [ms, enabled]);
}

// ---------- 小组件 ----------
function StatusBadge({ status, t }: { status: Status; t: T }) {
  const Icon = status === 'running' ? CircleDot : status === 'completed' ? CheckCircle2 : status === 'aborted' || status === 'failed' ? XCircle : status === 'stale' ? AlertTriangle : PauseCircle;
  return (
    <span className={`badge st-${status}`}>
      <Icon size={12} className={status === 'running' ? 'pulse' : ''} />
      {t(`st_${status}` as MsgKey)}
    </span>
  );
}

function Toast({ text }: { text: string }) {
  if (!text) return null;
  return <div className="toast" role="status">{text}</div>;
}

// ---------- 会话列表 ----------
function sessionTitle(s: SessionSummary, t: T) {
  return s.title === '(无提示词)' ? (s.agentPath || t('noPrompt')) : s.title;
}

function SessionCard({ s, active, onClick, now, t }: {
  s: SessionSummary; active: boolean; onClick: () => void; now: number; t: T;
}) {
  return (
    <button type="button" className={`session ${active ? 'active' : ''}`} onClick={onClick} aria-current={active ? 'true' : undefined}>
      <span className="session-first"><span className="session-title" title={sessionTitle(s, t)}>{sessionTitle(s, t)}</span>
        <StatusBadge status={s.status} t={t} /></span>
      <span className="session-foot">
        <span className={`runner-badge r-${s.runner || 'codex'}`}>{RUNNER_LABELS[s.runner || 'codex']}</span>
        {s.worktreeBranch && <span className="wt-pill" title={s.worktreeBranch}><GitBranch size={11} />WT</span>}
        {s.taskKey && <span className="task-key-pill" title={`${t('taskKey')}: ${s.taskKey}`}>#{s.taskKey}</span>}
        <Folder size={12} /><span className="row-project">{s.project || '—'}</span>
        {s.status === 'running' && (s.phaseState?.checklist ? <span className="row-progress">{s.phaseState.checklist.percent}%</span>
          : s.progress != null && <span className="row-progress">{s.progress}%</span>)}
        <time>{relTime(s.lastEventAt, now, t)}</time></span>
    </button>
  );
}

// ---------- 时间线 ----------
const KIND_ICON: Record<string, typeof Terminal> = {
  user: User, agent: MessageSquare, progress: Activity, command: Terminal, mcp: Wrench, file: FileCode, web: Globe,
  image: ImageIcon, subagent: Users, compaction: Layers, turn_start: Play, turn_end: CheckCircle2, turn_abort: XCircle,
  error: AlertTriangle, other: CircleDot
};

const FILTERS = ['all', 'step', 'command', 'progress', 'agent', 'file', 'mcp', 'compaction', 'failed'] as const;
type Filter = typeof FILTERS[number];

function isTurnMarker(it: TimelineItem) { return it.kind.startsWith('turn_') && !it.size; }

function matchFilter(it: TimelineItem, f: Filter) {
  if (f === 'all') return true;
  if (f === 'step') return it.step === true;
  if (f === 'failed') return it.kind === 'command' && it.status === 'failed';
  if (f === 'agent') return it.kind === 'agent' || it.kind === 'user' || (it.kind === 'turn_end' && it.size > 0);
  if (f === 'mcp') return it.kind === 'mcp' || it.kind === 'web' || it.kind === 'subagent';
  return it.kind === f;
}

function ItemRow({ it, focused, sessionId, app, t, lang, onOpenFile, notify }: {
  it: TimelineItem; focused: boolean; sessionId: string; app: App; t: T; lang: Lang;
  onOpenFile: (target: FileTarget, trigger: HTMLButtonElement) => void; notify: (s: string) => void;
}) {
  const [open, setOpen] = useState(focused);
  useEffect(() => { if (focused) setOpen(true); }, [focused]);
  const [full, setFull] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const Icon = KIND_ICON[it.kind] || CircleDot;
  const marker = isTurnMarker(it) || it.kind === 'compaction';
  const expandable = it.size > 0 || Boolean(it.files?.length);

  const loadFull = async () => {
    setLoading(true);
    try {
      const r = await callTool<{ item: { full: string } }>(app, 'app_get_item', { id: sessionId, seq: it.seq });
      setFull(r.item.full);
    } catch (e) { notify(t('loadFail', { e: errText(e) })); }
    setLoading(false);
  };

  if (marker) {
    return (
      <div data-seq={it.seq} data-focused={focused} tabIndex={-1} className={`marker k-${it.kind}`}>
        <Icon size={12} />
        <span>{t(`k_${it.kind}` as MsgKey)}{it.title ? ` · ${it.title}` : ''}{it.durationMs ? ` · ${fmtDuration(it.durationMs)}` : ''}</span>
        <span className="faint">{clockTime(it.ts, lang)}</span>
      </div>
    );
  }

  const body = full ?? it.preview;
  const needsFull = it.truncated ?? (it.size > it.preview.length);
  return (
    <div data-seq={it.seq} data-focused={focused} tabIndex={-1} className={`item k-${it.kind} ${it.status === 'failed' ? 'is-failed' : ''} ${it.phase === 'final_answer' ? 'is-final' : ''}`}>
      <button type="button" className="item-head" disabled={!expandable} onClick={() => expandable && setOpen((o) => !o)} aria-expanded={expandable ? open : undefined}>
        <span className="item-icon"><Icon size={14} /></span>
        <span className="item-kind">{t(`k_${it.kind}` as MsgKey)}{it.kind === 'agent' && it.phase ? <em> · {it.phase === 'commentary' ? t('phase_commentary') : t('phase_final')}</em> : null}</span>
        <span className={`item-title ${it.kind === 'command' ? 'mono' : ''}`}>{it.title}</span>
        <span className="item-tail">
          {it.exitCode != null && it.exitCode !== 0 && <span className="badge exit-code">{t('exit', { n: it.exitCode })}</span>}
          {it.durationMs ? <span className="faint item-duration">{fmtDuration(it.durationMs)}</span> : null}
          <span className="faint">{clockTime(it.ts, lang)}</span>
          {expandable && (open ? <ChevronDown size={13} /> : <ChevronRight size={13} />)}
        </span>
      </button>
      {open && (
        <div className="item-body">
          {it.files && it.files.length > 0 && (
            <ul className="file-list compact">
              {it.files.map((f) => (
                <li key={f.path}><span className={`ftype t-${f.type}`}>{f.type}</span>
                  <button type="button" className="link mono" onClick={event => onOpenFile({ path: f.path }, event.currentTarget)}>{f.path}</button></li>
              ))}
            </ul>
          )}
          {body && <pre className={it.kind === 'command' || it.kind === 'mcp' || it.kind === 'file' ? 'mono' : ''}>{body}</pre>}
          <div className="item-actions">
            {full === null && needsFull && (
              <button type="button" className="btn small" disabled={loading} onClick={() => void loadFull()}>{loading ? t('loading') : t('showFull')}</button>
            )}
            {body && (
              <button type="button" className="btn small" onClick={async () => {
                let text = full;
                if (text === null && needsFull) {
                  try { text = (await callTool<{ item: { full: string } }>(app, 'app_get_item', { id: sessionId, seq: it.seq })).item.full; } catch { notify(t('copyFail')); return; }
                }
                notify((await copyText(text ?? it.preview)) ? t('copied') : t('copyFail'));
              }}><Copy size={12} />{t('copy')}</button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- 会话详情 ----------
type DetailTab = 'overview' | 'timeline' | 'files' | 'prompt';
const TAB_ICONS = { overview: Gauge, timeline: ListTree, files: FileCode, prompt: SlidersHorizontal };
const compactTokens = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 2 });

function UsageStat({ icon: Icon, label, value, description, onClick }: {
  icon: typeof Terminal; label: string; value: string | null; description?: string; onClick?: () => void;
}) {
  const body = <><span><Icon size={13}/>{label}</span>
    <strong className={value === null ? 'no-value' : ''}>{value ?? '—'}{onClick && <ChevronRight size={13}/>}</strong></>;
  return onClick
    ? <button type="button" className="metric" title={description} onClick={onClick}>{body}</button>
    : <div className="metric" title={description}>{body}</div>;
}

function SessionView({ app, id, t, lang, pollMs, visible, narrow, refreshKey, onBack, notify }: {
  app: App; id: string; t: T; lang: Lang; pollMs: number; visible: boolean; narrow: boolean; refreshKey: number;
  onBack: () => void; notify: (s: string) => void;
}) {
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<DetailTab>('overview');
  const [filter, setFilter] = useState<Filter>('all');
  const [focusSeq, setFocusSeq] = useState<number | null>(null);
  const [info, setInfo] = useState<'request' | 'runInfo'>('runInfo');
  const [olderBusy, setOlderBusy] = useState(false);
  const [follow, setFollow] = useState(true);
  const [promptError, setPromptError] = useState('');
  const [prompt, setPrompt] = useState<string | null>(null);
  const [reader, setReader] = useState<ReaderContent | null>(null);
  const readerTrigger = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const lastSeq = useRef(0);
  const busy = useRef(false);
  const refreshPending = useRef(false);
  const previousRefresh = useRef(refreshKey);
  const load = useCallback(async (reset: boolean) => {
    if (busy.current) { refreshPending.current = true; return; }
    busy.current = true;
    try {
      const since = reset ? 0 : lastSeq.current;
      const d = await callTool<SessionDetail>(app, 'app_get_session', { id, sinceSeq: since });
      lastSeq.current = d.lastSeq;
      // When a burst outgrows the response window, keep a contiguous tail for paging.
      setDetail(prev => reset || !prev || d.lastSeq < since || d.omittedBefore > 0
        ? { ...d, omittedBefore: Math.max(0, d.lastSeq - d.items.length) }
        : { ...d, items: [...prev.items, ...d.items], omittedBefore: prev.omittedBefore });
      setError('');
    } catch (e) {
      setError(errText(e));
    } finally {
      busy.current = false;
      if (refreshPending.current) {
        refreshPending.current = false;
        void load(false);
      }
    }
  }, [app, id]);

  useEffect(() => {
    lastSeq.current = 0;
    setDetail(null); setError(''); setTab('overview'); setFilter('all'); setPrompt(null);
    void load(true);
  }, [id, load]);

  useEffect(() => {
    if (refreshKey !== previousRefresh.current) void load(false);
    previousRefresh.current = refreshKey;
  }, [refreshKey, load]);

  const loadEarlier = async () => {
    const beforeSeq = detail?.items[0]?.seq;
    if (!beforeSeq || olderBusy) return;
    setOlderBusy(true);
    setFollow(false);
    setFocusSeq(null);
    try {
      const older = await callTool<SessionDetail>(app, 'app_get_session', { id, beforeSeq });
      if (!older.items.length || older.items.at(-1)?.seq !== beforeSeq - 1) throw Error(t('noEvents'));
      setDetail(prev => !prev || prev.items[0]?.seq !== beforeSeq ? prev : {
        ...prev, items: [...older.items, ...prev.items], omittedBefore: older.omittedBefore,
      });
    } catch (e) { notify(t('loadFail', { e: errText(e) })); }
    finally { setOlderBusy(false); }
  };

  const running = detail?.summary.status === 'running' || detail?.control?.action === 'steer';
  // First dispatch can be accepted before its rollout is visible on disk.
  useInterval(() => void load(true), 1500, visible && !detail && Boolean(error));
  // FIX-12: 运行中按 pollMs（默认 3s）轮询，无运行中时降频至 30s
  useInterval(() => void load(false), running ? pollMs : Math.max(pollMs, 30000), visible && pollMs > 0 && Boolean(detail));

  const { groups, count } = useMemo(() => {
    const rows = new Map<number, TimelineItem[]>();
    let count = 0;
    for (const it of detail?.items ?? []) {
      if (!matchFilter(it, filter) || (it.kind === 'agent' && !it.title.trim() && !it.preview.trim())) continue;
      const number = it.turnNumber ?? 0;
      const group = rows.get(number);
      if (group) group.push(it);
      else rows.set(number, [it]);
      count += 1;
    }
    return { groups: [...rows].sort(([a], [b]) => a - b), count };
  }, [detail?.items, filter]);

  useEffect(() => {
    if (tab !== 'timeline') return;
    if (focusSeq != null) {
      const frame = requestAnimationFrame(() => {
        const row = listRef.current?.querySelector<HTMLElement>(`[data-seq="${focusSeq}"]`);
        row?.scrollIntoView({ block: 'center' });
        row?.focus({ preventScroll: true });
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [tab, focusSeq]);

  useEffect(() => {
    if (tab !== 'timeline' || !follow || focusSeq != null) return;
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [count, follow, tab, focusSeq, filter]);

  const openReader = useCallback((content: ReaderContent, trigger: HTMLButtonElement) => {
    readerTrigger.current = trigger;
    setReader(content);
  }, []);

  const openFile = useCallback(({ path, replyLink }: FileTarget, trigger: HTMLButtonElement) => {
    if (!path.startsWith('/') && !detail?.summary.cwd) { notify(t('previewUnavailable')); return; }
    const p = path.startsWith('/') ? path : (detail?.summary.cwd || '').replace(/\/$/, '') + '/' + path;
    openReader({ kind: 'file', target: { path: p, replyLink } }, trigger);
  }, [detail?.summary.cwd, notify, openReader, t]);

  const loadPrompt = useCallback(async () => {
    if (!detail) return;
    setPromptError('');
    const seq = detail.promptSeq;
    if (!seq) { setPrompt(''); return; }
    try {
      const r = await callTool<{ item: { full: string } }>(app, 'app_get_item', { id, seq });
      setPrompt(r.item.full);
    } catch (e) { setPromptError(t('loadFail', { e: errText(e) })); }
  }, [app, detail, id, t]);

  const [wtBusy, setWtBusy] = useState(false);

  useEffect(() => { if (tab === 'prompt' && info === 'request' && !promptError && prompt === null) void loadPrompt(); }, [tab, info, prompt, promptError, loadPrompt]);

  if (error && !detail) {
    return <div className="pane-center">{narrow && <button type="button" className="btn subtle back" onClick={onBack}><ChevronLeft size={13} />{t('listHeading')}</button>}<div className="state danger">{t('loadFail', { e: error })}<button className="btn" onClick={() => void load(true)}>{t('retry')}</button></div></div>;
  }
  if (!detail) return <div className="pane-center"><div className="state muted"><RefreshCw size={14} className="spin" />{t('loading')}</div></div>;

  const waiting = detail.control?.action === 'steer' && detail.control.turn && detail.control.turn !== detail.turns.at(-1)?.id;
  const s: SessionSummary = waiting ? { ...detail.summary, status: 'running', progress: null,
    finalMessage: '', lastAgentMessage: '', lastActivity: '' } : detail.summary;
  const numberFormat = new Intl.NumberFormat(lang);
  const context = s.context;
  const ctxPct = context?.window ? Math.round((context.used / context.window) * 100) : null;
  const ctxFill = ctxPct === null ? null : Math.min(100, ctxPct);
  const ctxTokens = context ? numberFormat.format(context.used) : '';
  const ctxLimit = context?.window ? numberFormat.format(context.window) : '';
  const ctxSample = context?.sampledAt ? t('contextSampled', { time: dateTime(context.sampledAt, lang) }) : '';
  const tokens = s.tokens;
  const fmtTokens = (value?: number) => numberFormat.format(Number(value) || 0);
  const totalTokens = (tokens.reported ?? (tokens.total > 0)) ? numberFormat.format(tokens.total) : null;
  const compactionCount = s.compactions ?? null;
  const compactions = compactionCount === null ? null : numberFormat.format(compactionCount);
  const turns = s.turns ? numberFormat.format(s.turns) : t('noRecord');
  const cacheHitRate = typeof tokens.cacheHitRate === 'number' && Number.isFinite(tokens.cacheHitRate) ? tokens.cacheHitRate : null;
  const tokensPerSec = typeof tokens.tokensPerSec === 'number' && Number.isFinite(tokens.tokensPerSec) ? tokens.tokensPerSec : null;
  const cacheHitValue = cacheHitRate === null ? null : `${cacheHitRate.toFixed(1)}%`;
  const speedValue = tokensPerSec === null ? null : `${tokensPerSec.toFixed(1)} tok/s`;
  const cacheDetail = `${t('tokenCache')} ${fmtTokens(tokens.cached)} / ${t('tokenInput')} ${fmtTokens(tokens.input)}`;
  const tokenBreakdownText = `${t('tokenInput')} ${fmtTokens(tokens.input)} / ${t('tokenCache')} ${fmtTokens(tokens.cached)} / ${t('tokenOutput')} ${fmtTokens(tokens.output)}`;
  const turnsStepsText = t('turnsAndSteps', { turns: numberFormat.format(s.turns || 0), steps: numberFormat.format(s.steps ?? 0) });

  const latestTurn = detail.turns.at(-1);
  const activityParts = /^([a-z_]+):([\s\S]*)$/.exec(s.lastActivity);
  const activityKind = activityParts?.[1] ?? '';
  const activityText = activityKind === 'agent' ? '' : (activityParts?.[2] ?? s.lastActivity).trim();
  const activityEvent = activityText && s.lastActivitySeq ? detail.items.find(it => it.seq === s.lastActivitySeq) : undefined;
  const ActivityIcon = KIND_ICON[activityKind] || Activity;
  const failure = s.status === 'failed' ? [...detail.items].reverse().find(it => it.kind === 'error' && (!it.turnId || it.turnId === latestTurn?.id))?.title : '';
  const openLog = (next: Filter, seq: number | null = null) => {
    setFocusSeq(seq); setFilter(next); setFollow(seq === null && next !== 'failed'); setTab('timeline');
  };
  const copy = async (value: string) => notify((await copyText(value)) ? t('copied') : t('copyFail'));
  const progress = s.phaseState?.checklist?.percent ?? s.progress;
  const phaseState = s.phaseState;
  const currentIntent = phaseState?.currentIntent || '';
  const openWorktreeDiff = async (trigger: HTMLButtonElement) => {
    if (wtBusy) return;
    setWtBusy(true);
    try {
      const res = await callTool<{ ok?: boolean; text?: string; branchName?: string; truncated?: boolean; message?: string }>(
        app, 'app_worktree_action', { runner: s.runner, id: s.id, action: 'diff' }
      );
      if (res.ok && res.text) {
        openReader({ kind: 'reply', text: res.text, title: `${res.branchName || 'Worktree'} · ${t('worktreeDiff')}`, truncated: res.truncated }, trigger);
      } else {
        notify(res.message || t('noRecord'));
      }
    } catch (e) {
      notify(errText(e));
    } finally {
      setWtBusy(false);
    }
  };
  const runWorktreeAction = async (action: 'merge' | 'cleanup', force = false) => {
    if (wtBusy) return;
    setWtBusy(true);
    try {
      const res = await callTool<{ ok?: boolean; needsConfirm?: boolean; message?: string }>(
        app, 'app_worktree_action', { runner: s.runner, id: s.id, action, force }
      );
      if (res.needsConfirm && action === 'cleanup') {
        if (window.confirm(res.message || '确认强制清理未合并的 Worktree？')) {
          const forced = await callTool<{ message?: string }>(app, 'app_worktree_action', { runner: s.runner, id: s.id, action: 'cleanup', force: true });
          notify(forced.message || t('worktreeCleanup'));
        }
      } else {
        notify(res.message || 'OK');
      }
      void load(true);
    } catch (e) {
      notify(errText(e));
    } finally {
      setWtBusy(false);
    }
  };
  const fileName = (path: string) => path.split('/').at(-1) || path;
  const fileType = (value: string) => ({ add: t('fileAdd'), update: t('fileUpdate'), delete: t('fileDelete') })[value] || value;
  const recent = detail.items.filter(it => !isTurnMarker(it) && (it.kind !== 'agent' || it.title.trim() || it.preview.trim())).slice(-3).reverse();
  const resultText = s.finalMessage || '';

  const runFields: [string, string][] = [
    [t('runner'), RUNNER_LABELS[s.runner || 'codex']],
    ...(s.agentNickname ? [[t('agentRole'), s.agentNickname] as [string, string]] : []),
    [t('model'), [s.model, s.effort].filter(Boolean).join(' · ')],
    [t('cwd'), s.cwd], [t('started'), dateTime(s.startedAt, lang)],
    [t('elapsed'), s.turns ? fmtDuration(s.elapsedMs) : '—'], [t('sandbox'), [s.sandbox, s.approval].filter(Boolean).join(' · ')],
    [t('cmds'), String(s.counts.commands)],
    [t('turnsAndStepsLabel'), turnsStepsText],
    [t('cacheHitRate'), cacheHitRate === null ? t('noRecord') : `${cacheHitRate.toFixed(1)}% · ${cacheDetail}`],
    [t('tokenSpeed'), tokensPerSec === null ? '—' : `${tokensPerSec.toFixed(1)} tok/s`],
    [t('tokenBreakdown'), tokenBreakdownText],
    ...(typeof s.cost === 'number' && s.cost > 0 ? [[t('cost'), `$${s.cost.toFixed(4)}`] as [string, string]] : []),
    [t('compactions'), compactions ?? t('noRecord')],
    [t('totalTokens'), totalTokens ?? t('noRecord')],
    [t('context'), context ? [[ctxTokens, ctxLimit].filter(Boolean).join(' / '), ctxSample].filter(Boolean).join(' · ') : t('noRecord')],
    [t('sourceLabel'), s.panelTask ? t('panel') : (s.source === 'exec' ? `${RUNNER_LABELS[s.runner || 'codex']} · ${t('srcLong_exec')}` : t(`srcLong_${s.source}` as MsgKey))],
    ...(s.taskKey ? [[t('taskKey'), s.taskKey] as [string, string]] : []),
    [t('sessionId'), s.id]
  ];
  return (
    <div className="detail">
      <div className="detail-head">
        {narrow && <button type="button" className="btn subtle back" onClick={onBack}><ChevronLeft size={13} />{t('listHeading')}</button>}
        <div className="detail-heading"><div className="detail-path"><span className={`runner-badge r-${s.runner || 'codex'}`}>{RUNNER_LABELS[s.runner || 'codex']}</span><Folder size={13}/>{s.project || '—'}<ChevronRight size={12}/><span>{s.panelTask ? t('panel') : 'Antigravity'}</span></div>
          <StatusBadge status={s.status} t={t}/></div>
        <h2 className="detail-title" title={sessionTitle(s, t)}>{sessionTitle(s, t)}</h2>
        <div className="detail-meta"><span title={t('elapsedHint')}><Clock3 size={13}/>{t('workTime', { n: s.turns ? fmtDuration(s.elapsedMs) : '—' })}</span>
          {(s.turns > 0 || (s.steps ?? 0) > 0) && <span><ListChecks size={13}/>{turnsStepsText}</span>}
          <span>{t('updated')} {dateTime(s.lastEventAt, lang)}</span></div>
      </div>

      <div className="detail-nav">
        <nav className="segmented" aria-label={t('runInfo')}>
          {(['overview', 'timeline', 'files', 'prompt'] as DetailTab[]).map(k => { const Icon = TAB_ICONS[k]; return (
            <button type="button" key={k} aria-current={tab === k ? 'page' : undefined} className={`seg-btn ${tab === k ? 'active' : ''}`} onClick={() => setTab(k)}>
              <Icon size={13} />{k === 'overview' ? t(k) : t(`tab_${k}` as MsgKey)}
              {k === 'files' && detail.files.length > 0 && <span className="count">{detail.files.length}</span>}
            </button>
          ); })}
        </nav>
      </div>
      {error && <div className="state danger">{t('loadFail', { e: error })}<button className="btn" onClick={() => void load(false)}>{t('retry')}</button></div>}
      {s.unsupported && <div className="state warning">{t('zstNote')}</div>}
      {s.degradedReason && <div className="state warning">{s.degradedReason}</div>}
      {s.stopReason && s.status !== 'running' && s.status !== 'completed' && (
        <div className="state warning">停止原因：{s.stopReason}{s.error ? `（${s.error}）` : ''}</div>
      )}
      {(detail.audit || []).filter((a) => a.decision === 'decline' || a.decision === 'cancel').length > 0 && (
        <div className="state warning" role="alert">
          已拦截 {(detail.audit || []).filter((a) => a.decision === 'decline' || a.decision === 'cancel').length} 条越权/危险操作：
          {(detail.audit || []).filter((a) => a.decision === 'decline' || a.decision === 'cancel').slice(0, 3).map((a) => `${a.target || a.action}（${a.reason || a.decision}）`).join('；')}
        </div>
      )}
      {tab === 'overview' && (
        <div className="tab-body overview-body">
          {s.status === 'stale' && <p className="scope-note warning">{t('pausedHint')}</p>}
          {detail.worktreeStatus?.exists && (
            <div className="worktree-bar">
              <div className="wt-bar-info">
                <GitBranch size={14} />
                <strong className="mono">{detail.worktreeStatus.branchName}</strong>
                <span className="wt-meta">
                  {detail.worktreeStatus.aheadCommits > 0 ? `+${detail.worktreeStatus.aheadCommits} commits` : ''}
                  {detail.worktreeStatus.dirtyCount > 0 ? ` · ${detail.worktreeStatus.dirtyCount} 未提交` : ''}
                </span>
              </div>
              <div className="wt-bar-actions">
                <button type="button" className="btn small subtle" disabled={wtBusy} onClick={(e) => void openWorktreeDiff(e.currentTarget)}>
                  <FileCode size={12} />{t('worktreeDiff')}
                </button>
                {s.status !== 'running' && (
                  <>
                    <button type="button" className="btn small" disabled={wtBusy} onClick={() => void runWorktreeAction('merge')}>
                      <GitBranch size={12} />{t('worktreeMerge')}
                    </button>
                    <button type="button" className="btn small subtle" disabled={wtBusy} onClick={() => void runWorktreeAction('cleanup')}>
                      <Trash2 size={12} />{t('worktreeCleanup')}
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
          <div className="task-metrics">
            <section className="exec-hero" aria-labelledby="execution-metrics-heading">
              <div className="exec-hero-top">
                <div className="exec-hero-title">
                  <h3 id="execution-metrics-heading"><Activity size={14}/>{t('executionMetrics')}</h3>
                </div>
                <button type="button" className={`exec-progress-btn${progress == null ? ' is-pill' : ''}`} onClick={() => openLog(progress == null ? 'step' : 'progress')}>
                  {progress != null ? (
                    <>
                      <span className="exec-progress-label">{t('lastProgress')}</span>
                      <strong>
                        {phaseState?.checklist
                          ? `${phaseState.checklist.done}/${phaseState.checklist.total} · ${phaseState.checklist.percent}%`
                          : `${progress}%`}
                      </strong>
                    </>
                  ) : (
                    <>
                      {s.status === 'running' && <span className="exec-live-dot" aria-hidden="true" />}
                      <strong className="no-value">
                        {s.status === 'running'
                          ? `${t('st_running')} · ${s.steps ?? 0} ${t('executionSteps')}`
                          : `${t(`st_${s.status}` as MsgKey)} · ${s.steps ?? 0} ${t('executionSteps')}`}
                      </strong>
                    </>
                  )}
                  <ChevronRight size={13}/>
                </button>
              </div>
              {progress != null ? (
                <div className="exec-bar-wrap" role="progressbar" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
                  <div className="exec-bar">
                    <span className="exec-bar-fill" style={{ width: `${Math.max(2, progress)}%` }}/>
                  </div>
                  <span className="exec-bar-bot" style={{ left: `${progress}%` }} aria-hidden="true">
                    <Bot size={14}/>
                  </span>
                </div>
              ) : s.status === 'running' && (
                <div className="exec-bar-indeterminate" aria-label={t('st_running')}>
                  <span className="exec-bar-shimmer" />
                </div>
              )}
              <div className="exec-kpis">
                <button type="button" className="kpi-chip" onClick={() => openLog('command')}>
                  <span className="kpi-label"><Terminal size={13}/>{t('cmds')}</span>
                  <strong className="kpi-val">{s.counts.commands}<ChevronRight size={12}/></strong>
                </button>
                <button type="button" className="kpi-chip" onClick={() => setTab('files')}>
                  <span className="kpi-label"><FileCode size={13}/>{t('activityFiles')}</span>
                  <strong className={`kpi-val${s.counts.filesTouched ? '' : ' no-value'}`}>{s.counts.filesTouched || t('noRecord')}<ChevronRight size={12}/></strong>
                </button>
                <button type="button" className={`kpi-chip${s.counts.failedCommands ? ' is-warn' : ''}`} title={t('exitScope')} onClick={() => openLog('failed')}>
                  <span className="kpi-label"><AlertTriangle size={13}/>{t('cmdOutcome')}</span>
                  <strong className="kpi-val">{s.counts.failedCommands}<ChevronRight size={12}/></strong>
                </button>
                <button type="button" className="kpi-chip" title={t('stepsScope')} onClick={() => openLog('step')}>
                  <span className="kpi-label"><ListChecks size={13}/>{t('executionSteps')}</span>
                  <strong className={`kpi-val${s.steps == null ? ' no-value' : ''}`}>
                    {s.turns ? `${turns} · ${s.steps ?? 0}` : (s.steps == null ? t('noRecord') : numberFormat.format(s.steps))}
                    <ChevronRight size={12}/>
                  </strong>
                </button>
              </div>
            </section>
            <section className="usage-strip" aria-labelledby="session-metrics-heading">
              <div className="usage-strip-head">
                <h3 id="session-metrics-heading"><Gauge size={13}/>{t('sessionMetrics')}</h3>
                {s.context === undefined && <small className="usage-reload">{t('usageReload')}</small>}
              </div>
              <div className="usage-strip-body">
                <div className="context-pill" title={ctxSample || undefined}>
                  <span className="context-ring-sm" aria-hidden="true"
                    style={ctxFill === null ? undefined : { backgroundImage: `conic-gradient(var(--accent) ${ctxFill}%, var(--ring-track) 0)` }}/>
                  <div className="context-pill-meta">
                    <span className="context-pill-label">{t('contextUsed')}</span>
                    <div className="context-pill-nums">
                      {ctxFill === null ? <strong className="context-pill-pct">{context ? compactTokens.format(context.used) : '—'}</strong> :
                        <strong className="context-pill-pct" role="meter" aria-label={t('contextUsed')}
                          aria-valuemin={0} aria-valuemax={100} aria-valuenow={ctxFill} aria-valuetext={`${ctxPct}%`}>{ctxPct}%</strong>}
                      {context && <span className="context-pill-detail">{ctxTokens}{ctxLimit ? ` / ${ctxLimit}` : ''}</span>}
                    </div>
                  </div>
                </div>
                <div className="usage-mini-grid">
                  <UsageStat icon={Target} label={t('cacheHitRate')} value={cacheHitValue}
                    description={cacheHitRate === null ? undefined : cacheDetail}/>
                  <UsageStat icon={Zap} label={t('tokenSpeed')} value={speedValue}/>
                  <UsageStat icon={Layers} label={t('compactions')} value={compactions} onClick={compactionCount ? () => openLog('compaction') : undefined}/>
                  <UsageStat icon={Hash} label={t('totalTokens')} description={tokenBreakdownText}
                    value={totalTokens === null ? null : compactTokens.format(tokens.total)}/>
                </div>
              </div>
            </section>
          </div>
          <div className="result-panel"><div className="section-head"><h3><MessageSquare size={16}/>{s.finalMessage || (s.status === 'completed' && !s.lastAgentMessage) ? t('result') : t('lastReply')}</h3>
            {resultText && <button className="btn small" onClick={() => void copy(resultText)}><Copy size={13}/>{t('copy')}</button>}
          </div>
          {resultText ? <ResultText text={resultText} truncated={s.finalTruncated} t={t} openFile={openFile}
            openReply={trigger => openReader({ kind: 'reply', text: resultText, title: sessionTitle(s, t), truncated: s.finalTruncated }, trigger)}/>
            : waiting ? <p className="muted">{t('syncTurn')}</p> : <>
            {failure && <p className="bad">{t('taskError')} · {failure}</p>}
            {currentIntent && s.status === 'running' && !s.lastAgentMessage && (
              <div className="intent-callout">
                <div className="intent-callout-head">
                  <Sparkles size={12} aria-hidden="true" />
                  <span>{t('currentIntent')}</span>
                </div>
                <p className="intent-callout-body">{currentIntent}</p>
              </div>
            )}
            {s.lastAgentMessage ? <MarkdownText text={s.lastAgentMessage} openFile={openFile} /> : !activityText && !currentIntent && !failure && <p className="muted">{t(s.status === 'completed' ? 'noFinal' : 'noActivity')}</p>}
            {activityText && <div className="reply-activity">
              <button type="button" onClick={() => openLog(!activityEvent && activityKind === 'command' ? 'command' : 'all', activityEvent?.seq)}>
                <ActivityIcon size={14} aria-hidden="true"/>
                <span>{t('latestAction')}</span>
                <span className={activityKind === 'command' ? 'activity-command' : 'activity-text'} title={activityEvent?.title || activityText}>{activityText}</span>
                <ChevronRight size={13} aria-hidden="true"/>
              </button>
            </div>}
          </>}
          </div>
          {detail.control && <AgentReports agents={detail.control.agents} t={t}/>}
          <div className="recent-panel"><div className="section-head"><h3><ListTree size={16}/>{t('activity')}</h3>
            <button className="link" onClick={() => openLog('all')}>{t('viewLog')}<ChevronRight size={13}/></button></div>
            {!recent.length && <p className="muted">{t('noActivity')}</p>}
            {recent.map(it => {
              const Icon = KIND_ICON[it.kind] || Activity;
              const title = it.title || it.preview || t(`k_${it.kind}` as MsgKey);
              return <button key={it.seq} className="recent-event" onClick={() => openLog('all', it.seq)}><Icon size={14}/>
                <span title={title}>{title}</span>{it.turnNumber != null && <small>{t('turnNumber', { n: it.turnNumber })}</small>}
                <time dateTime={it.ts}>{clockTime(it.ts, lang)}</time><ChevronRight size={12}/></button>;
            })}
          </div>
        </div>
      )}
      {tab === 'timeline' && (
        <>
          <div className="filters">
            <label>{t('logType')} <Select label={t('logType')} value={filter} onChange={v => { setFocusSeq(null); setFilter(v); if (v === 'failed') setFollow(false); if (listRef.current) listRef.current.scrollTop = 0; }}
              options={FILTERS.map(f => ({ value: f, label: t(`f_${f}` as MsgKey) }))} /></label>
            <span className="log-count">{t('logCount', { n: count })}</span>
            <label className="follow"><Toggle.Root className="switch" checked={follow} onCheckedChange={v => { setFollow(v); setFocusSeq(null); }} aria-label={t('follow')}><Toggle.Thumb /></Toggle.Root>{t('follow')}</label>
          </div>
          <div className="timeline" ref={listRef}
            onWheel={e => { if (e.deltaY < 0 && follow) setFollow(false); }}
            onKeyDown={e => { if (['PageUp', 'Home', 'ArrowUp'].includes(e.key)) setFollow(false); }}>
            {filter === 'failed' && <p className="scope-note">{t('exitScope')}</p>}
            {detail.omittedBefore > 0 && <button className="link older-link" disabled={olderBusy} onClick={() => void loadEarlier()}>
              {olderBusy ? t('loading') : t('older') + ' · ' + detail.omittedBefore}
            </button>}
            {!count && <p className="muted">{t('noEvents')}</p>}
            {groups.map(([number, events]) => {
              const turn = detail.turns[number - 1];
              return <section className="timeline-turn" key={number} aria-labelledby={`turn-${number}`}>
                <div className="turn-heading"><h3 id={`turn-${number}`}>{number ? t('turnNumber', { n: number }) : t('unassignedTurn')}</h3>
                  {turn && <StatusBadge status={turn.status} t={t}/>}
                </div>
                {events.map(it => <ItemRow key={it.seq} it={it} focused={it.seq === focusSeq} sessionId={id} app={app} t={t} lang={lang} onOpenFile={openFile} notify={notify} />)}
              </section>;
            })}
            {running && <div className="marker live"><RefreshCw size={12} className="spin" />{t('running')}</div>}
          </div>
        </>
      )}

      {tab === 'files' && (
        <div className="tab-body">
          <div className="reading file-panel">
            <div className="section-head">
              <h3><FileCode size={15}/>{t('tab_files')} <span className="count">{detail.files.length}</span></h3>
              <button className="link" onClick={() => openLog('command')}>{t('seeCommands')}<ChevronRight size={13}/></button>
            </div>
            <p className="scope-note">{t('fileScope')}</p>
            {detail.workspaceScanLimited && <p className="scope-note warning">{t('fileScanLimited')}</p>}
            {detail.files.length === 0 ? <p className="muted">{t('noFiles')}</p> : <ul className="file-list">
              {detail.files.map(f => {
                const name = fileName(f.path);
                const relative = s.cwd && f.path.startsWith(s.cwd + '/') ? f.path.slice(s.cwd.length + 1) : f.path;
                const dir = relative.slice(0, -name.length);
                return <li key={f.path}>
                  <span className={`ftype ${f.source === 'workspace' ? '' : `t-${f.type}`}`}>{f.source === 'workspace' ? t('fileWorkspace') : fileType(f.type)}</span>
                  <div className="file-path" title={f.path}><span>{name}</span>{dir && <small>{dir}</small>}
                    {f.source === 'subagent' && <small>{t('fileSubagent')}</small>}
                  </div>
                  <button className="btn icon" title={t('copyPath')} aria-label={t('copyPath') + ' ' + name} onClick={() => void copy(f.path.startsWith('/') || !s.cwd ? f.path : s.cwd.replace(/\/$/, '') + '/' + f.path)}><Copy size={14}/></button>
                  {f.type !== 'delete' && <button className="btn icon" title={t('previewFile')} aria-label={t('previewFile') + ' ' + name} onClick={event => openFile({ path: f.path }, event.currentTarget)}><ExternalLink size={14}/></button>}
                </li>;
              })}
            </ul>}
          </div>
        </div>
      )}

      {tab === 'prompt' && (
        <div className="tab-body"><div className="reading">
          <div className="section-head info-head"><div className="info-selector">{(['runInfo','request'] as const).map(k => <button className={info === k ? 'on' : ''} aria-pressed={info === k} key={k} onClick={() => setInfo(k)}>{t(k)}</button>)}</div>
            {info === 'request' && prompt && <button className="btn small" onClick={() => void copy(prompt)}><Copy size={13}/>{t('copy')}</button>}
          </div>
          {info === 'runInfo' ? <div className="run-info"><dl>
            {runFields.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value || '—'}
              {(label === t('sessionId') || (label === t('cwd') && value)) && <button className="btn icon" aria-label={label === t('cwd') ? t('copyPath') : t('copyId')} onClick={() => void copy(value)}><Copy size={13} /></button>}
            </dd></div>)}
          </dl></div> : promptError ? <p className="state danger">{promptError}<button className="btn" onClick={() => setPromptError('')}>{t('retry')}</button></p> : prompt === null ? <p className="muted">{t('loading')}</p> : <pre className="original">{prompt || t('noPrompt')}</pre>}
        </div></div>
      )}
      {detail.control && <TaskComposer app={app} t={t} cwd={s.cwd} runner={s.runner || 'codex'} id={s.id} control={detail.control}
        done={() => void load(false)} onStopped={() => { notify(t('taskStopped')); void load(false); }} />}
      {reader && <TaskReader app={app} id={id} content={reader} t={t} copy={value => void copy(value)}
        onClose={() => setReader(null)} restoreFocus={() => readerTrigger.current?.focus({ preventScroll: true })}/>}
    </div>
  );
}

// ---------- 设置 ----------
function SettingsPage({ settings, runners, hostedPane, t, onChange, onBack }: {
  settings: Settings | null;
  runners: RunnerInfo[];
  hostedPane: boolean;
  t: T;
  onChange: (patch: Partial<Settings>) => void;
  onBack: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const pollOptions = settings && !POLL_OPTIONS.includes(settings.pollSec)
    ? [...POLL_OPTIONS, settings.pollSec].sort((a, b) => a - b)
    : POLL_OPTIONS;
  useEffect(() => { heading.current?.focus(); }, []);

  return (
    <section className="settings-page" aria-labelledby="settings-heading">
      <header className={`top-header ${hostedPane ? 'hosted-top-header' : ''}`}>
        <h2 id="settings-heading" ref={heading} tabIndex={-1}>{t('settings')}</h2>
        <div className="header-actions">
          <button type="button" className="btn subtle" onClick={onBack}>
            <ChevronLeft size={13} aria-hidden="true" />{t('backToBoard')}
          </button>
        </div>
      </header>
      {settings ? (
        <div className="settings-preferences">
          <div className="settings-row">
            <Languages size={17} aria-hidden="true" />
            <div className="settings-label">
              <h3>{t('lang')}</h3>
              <p>{t('languageHelp')}</p>
            </div>
            <Select label={t('lang')} value={settings.language} onChange={v => onChange({ language: v })}
              options={[{ value: 'auto', label: t('langAuto') }, { value: 'zh-CN', label: '简体中文' }, { value: 'zh-TW', label: '繁體中文' }, { value: 'en', label: 'English' }]} />
          </div>
          <div className="settings-row">
            <RefreshCw size={17} aria-hidden="true" />
            <div className="settings-label">
              <h3>{t('poll')}</h3>
              <p>{t('pollHelp')}</p>
            </div>
            <Select label={t('poll')} value={settings.pollSec} onChange={v => onChange({ pollSec: v })}
              options={pollOptions.map(n => ({ value: n, label: n === 0 ? t('pollOff') : t('pollN', { n }) }))} />
          </div>
          <div className="settings-row">
            <Bot size={17} aria-hidden="true" />
            <div className="settings-label">
              <h3>{t('defaultRunner')}</h3>
              <p>{t('defaultRunnerHelp')}</p>
            </div>
            <Select label={t('defaultRunner')} value={settings.defaultRunner} onChange={v => onChange({ defaultRunner: v as RunnerId })}
              options={(['codex', 'opencode', 'pi'] as RunnerId[]).map(r => ({ value: r, label: RUNNER_LABELS[r] }))} />
          </div>
          <div className="settings-row">
            <SlidersHorizontal size={17} aria-hidden="true" />
            <div className="settings-label">
              <h3>{t('permissionMode')}</h3>
              <p>{t('permissionHelp')}（仅由环境变量 STACK_AGY_PERMISSION_MODE 控制：readonly / workspace / strict）</p>
            </div>
            <span className="badge">{settings.permissionMode}</span>
          </div>
          {runners.length > 0 && <div className="settings-row runner-status-row">
            <Terminal size={17} aria-hidden="true" />
            <div className="settings-label">
              <h3>{t('runnerStatus')}</h3>
              <div className="runner-status-list">
                {runners.map(r => <div key={r.id} className="runner-status-item">
                  <span className={`runner-badge r-${r.id}`}>{r.label}</span>
                  <span className="mono">{r.command}</span>
                  <span className={r.available ? 'ok-tag' : 'bad-tag'}>{r.available ? t('installed') : t('notInstalled')}</span>
                </div>)}
              </div>
            </div>
          </div>}
        </div>
      ) : <p className="state" role="status">{t('loading')}</p>}
    </section>
  );
}

// ---------- 根组件 ----------
export function UI({ app, initial }: Props) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [serverLang, setServerLang] = useState<string>('');

  const [days, setDays] = useState(3);
  const [runnerFilter, setRunnerFilter] = useState<RunnerFilter>('all');
  const [runners, setRunners] = useState<RunnerInfo[]>([]);
  const [queuedTasks, setQueuedTasks] = useState<QueuedTask[]>([]);
  const [defaultCwd, setDefaultCwd] = useState('');
  const [query, setQuery] = useState('');
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState('');
  const [linked, setLinked] = useState(false);
  const [status, setStatus] = useState<Status | 'all'>('all');
  const [refreshKey, setRefreshKey] = useState(0);
  const [activePage, setActivePage] = useState<'tasks' | 'settings'>('tasks');
  const settingsButton = useRef<HTMLButtonElement>(null);
  const returningFromSettings = useRef(false);
  const [toast, setToast] = useState('');
  const [now, setNow] = useState(Date.now());
  const visible = usePageVisible();
  const width = useWidth();
  const narrow = width < 760;
  const toastTimer = useRef<number>(0);
  const listRequest = useRef(0);
  const settingsRequest = useRef(0);

  const lang = pickLang(settings?.language, app.getHostContext()?.locale, serverLang);
  const t = useMemo(() => makeT(lang), [lang]);
  useEffect(() => { document.documentElement.lang = lang; }, [lang]);
  const pollMs = (settings?.pollSec ?? 3) * 1000;
  const hostedPane = app.getHostVersion?.()?.name === 'Antigravity' &&
    app.getHostContext()?.containerDimensions === undefined;
  useEffect(() => {
    if (activePage === 'tasks' && returningFromSettings.current) {
      returningFromSettings.current = false;
      settingsButton.current?.focus();
    }
  }, [activePage]);

  const notify = useCallback((text: string) => {
    setToast(text);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), 1800);
  }, []);

  // 初始状态与入口参数
  useEffect(() => {
    void (async () => {
      try {
        const st = await callTool<{ settings: Settings; lang?: string; runners?: RunnerInfo[]; defaultCwd?: string }>(app, 'app_get_state');
        setSettings(st.settings);
        if (st.lang) setServerLang(st.lang);
        if (st.runners) setRunners(st.runners);
        if (st.defaultCwd) setDefaultCwd(st.defaultCwd);
        setDays(st.settings.days);

      } catch (e) {
        setError(errText(e));
        setSettings({ version: 2, language: 'auto', days: 3, pollSec: 3, defaultRunner: 'codex', permissionMode: 'workspace' });
      }
    })();
  }, [app]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (typeof initial.initialRunner === 'string' && RUNNER_FILTERS.includes(initial.initialRunner as RunnerFilter)) {
      setRunnerFilter(initial.initialRunner as RunnerFilter);
    }
    if (typeof initial.initialSessionId === 'string' && initial.initialSessionId) { setLinked(true); setSelected(initial.initialSessionId); }
  }, [initial]);

  const loadList = useCallback(async (silent = false) => {
    const request = ++listRequest.current;
    if (!silent) setLoading(true);
    try {
      const r = await callTool<{ sessions: SessionSummary[]; queuedTasks?: QueuedTask[]; runners?: RunnerInfo[]; defaultCwd?: string }>(app, 'app_list_sessions', { days, runner: runnerFilter, query });
      if (request !== listRequest.current) return;
      setSessions(r.sessions);
      setQueuedTasks(r.queuedTasks || []);
      if (r.runners) setRunners(r.runners);
      if (r.defaultCwd) setDefaultCwd(r.defaultCwd);
      setError('');
      setNow(Date.now());
    } catch (e) {
      if (request === listRequest.current) setError(errText(e));
    } finally {
      if (request === listRequest.current) setLoading(false);
    }
  }, [app, days, runnerFilter, query]);

  useEffect(() => {
    if (!settings) return undefined;
    listRequest.current++;
    const h = window.setTimeout(() => void loadList(), query ? 250 : 0);
    return () => window.clearTimeout(h);
  }, [settings, loadList, query]);

  // FIX-12: 有 running 任务时按 pollMs（默认 3s），无 running 时降至 30s
  useInterval(() => void loadList(true), sessions?.some((s) => s.status === 'running') ? Math.max(pollMs, 2000) : Math.max(pollMs, 30000), visible && pollMs > 0 && Boolean(settings));

  const rows = sessions?.filter(s => status === 'all' || s.status === status) ?? [];
  const chosen = linked || narrow ? selected : (rows.some(row => makeKey(row) === selected) ? selected : (rows[0] ? makeKey(rows[0]) : ''));
  const pick = (key: string) => { setLinked(false); setSelected(key); };

  const saveSettings = useCallback(async (patch: Partial<Settings>) => {
    const request = ++settingsRequest.current;
    const previous = settings;
    setSettings(p => p ? { ...p, ...patch } : p);
    try {
      const r = await callTool<{ settings: Settings; lang: string }>(app, 'app_save_settings', { settings: patch });
      if (request !== settingsRequest.current) return;
      setSettings(r.settings);
      setServerLang(r.lang);
      notify(makeT(pickLang(r.settings.language, app.getHostContext()?.locale, r.lang))('saved'));
    } catch (e) {
      if (request !== settingsRequest.current) return;
      setSettings(previous);
      if (previous) setDays(previous.days);
      notify(t('loadFail', { e: errText(e) }));
    }
  }, [app, t, notify, settings]);

  const changeDays = (v: number) => { setLinked(false); setDays(v); void saveSettings({ days: v }); };

  const activeFilters = Boolean(query || status !== 'all' || runnerFilter !== 'all');
  const states: (Status | 'all')[] = ['all', 'running', 'completed', 'failed', 'aborted', 'stale', 'idle'];
  const projectList = [...new Set([defaultCwd, ...(sessions || []).map(s => s.cwd)].filter(Boolean))];
  const preferredCwd = defaultCwd || sessions?.find(s => makeKey(s) === chosen)?.cwd || sessions?.[0]?.cwd || '';
  const header = (
    <header className={`top-header ${hostedPane ? 'hosted-top-header' : ''}`} hidden={activePage === 'settings'}>
      {!hostedPane && <div className="brand-mark"><img src={logo} alt="" /><h1 className="brand-title">{t('title')}</h1></div>}
      <span className="sync">{pollMs > 0 && visible ? t('refreshOn') : t('refreshOff')}</span>
      <div className="header-actions">
        <NewTask app={app} t={t} cwd={preferredCwd} projects={projectList} runners={runners} defaultRunner={settings?.defaultRunner || 'codex'}
          done={key => { setQuery(''); setStatus('all'); setRunnerFilter('all'); setSelected(key); setLinked(true); setRefreshKey(n => n + 1); void loadList(true); notify(t('accepted')); }} />
        <button type="button" className="btn subtle" onClick={() => { setRefreshKey(n => n + 1); void loadList(); }} disabled={loading}>
          <RefreshCw size={13} className={loading ? 'spin' : ''} />{t('refresh')}
        </button>
        <button type="button" ref={settingsButton} className="btn subtle" onClick={() => setActivePage('settings')}>
          <Gear size={13} aria-hidden="true" />{t('settings')}
        </button>
      </div>
    </header>
  );
  const list = (
    <aside className="list">
      <div className="list-controls">
        <div className="section-head"><h2><Route size={14}/>{t('sourceExec')} <small>{rows.length}</small></h2>
        </div>
        <div className="search"><Search size={15} /><input value={query} aria-label={t('searchPh')} placeholder={t('searchPh')} onChange={e => { setLinked(false); setQuery(e.target.value); }} />
          {query && <button className="btn icon" aria-label={t('clearSearch')} onClick={() => setQuery('')}><X size={14} /></button>}
        </div>
        <div className="runner-pills" role="group" aria-label={t('runner')}>
          {RUNNER_FILTERS.map(rf => (
            <button key={rf} type="button" className={`runner-pill ${runnerFilter === rf ? 'on' : ''}`}
              aria-pressed={runnerFilter === rf} onClick={() => { setLinked(false); setRunnerFilter(rf); }}>
              {rf === 'all' ? t('allRunners') : RUNNER_LABELS[rf]}
            </button>
          ))}
        </div>
        <div className="list-filters">
          <Select value={days} onChange={changeDays} label={t('days')} options={DAY_OPTIONS.map(n => ({ value: n, label: t('daysN', { n }) }))} />
          <Select label={t('statusLabel')} value={status} onChange={v => { setLinked(false); setStatus(v); }} options={states.map(v => ({ value: v, label: v === 'all' ? t('allStates') : t(`st_${v}` as MsgKey) }))} />
        </div>
      </div>
      <div className="list-body">
        {error && <div className="state danger">{t('loadFail', { e: error })}<button className="btn" onClick={() => void loadList()}>{t('retry')}</button></div>}
        {!sessions && !error && <div className="state muted"><RefreshCw size={14} className="spin" />{t('loading')}</div>}
        {sessions && rows.length === 0 && <div className="state muted">{t('empty')}{activeFilters && <button className="btn" onClick={() => { setQuery(''); setStatus('all'); setRunnerFilter('all'); }}>{t('resetFilters')}</button>}</div>}
        {queuedTasks.map((qt) => (
          <div key={qt.key} className="queued-card">
            <div className="session-first">
              <span className="session-title" title={qt.title}>{qt.title}</span>
              <span className="badge st-idle">{t('queuedCwdBadge')}</span>
            </div>
            <div className="session-foot">
              <span className={`runner-badge r-${qt.runner}`}>{RUNNER_LABELS[qt.runner]}</span>
              <Folder size={12} /><span className="row-project">{qt.project || '—'}</span>
              <button type="button" className="link withdraw-queued-btn" onClick={async () => {
                try {
                  await callTool(app, 'app_withdraw_queued', { key: qt.key });
                  void loadList(true);
                } catch (e) { notify(errText(e)); }
              }}>{t('withdrawQueued')}</button>
            </div>
          </div>
        ))}
        {rows.map((s) => {
          const k = makeKey(s);
          return <SessionCard key={k} s={s} active={k === chosen} now={now} t={t} onClick={() => pick(k)} />;
        })}
      </div>
    </aside>
  );

  const view = chosen ? (
    <SessionView key={chosen} app={app} id={chosen} refreshKey={refreshKey} t={t} lang={lang} pollMs={pollMs} visible={visible} narrow={narrow}
      onBack={() => pick('')} notify={notify} />
  ) : (
    <div className="pane-center"><div className="state muted">{t('pickOne')}</div></div>
  );

  return (
    <main aria-label={hostedPane ? t('title') : undefined} className={`app-shell${narrow ? ' narrow' : ''}`}>
      {header}
      <div className="task-workspace" hidden={activePage === 'settings'}>
        {narrow ? (chosen ? view : list) : (
          <div className="split">{list}<section className="pane">{view}</section></div>
        )}
      </div>
      {activePage === 'settings' && <SettingsPage settings={settings} runners={runners} hostedPane={hostedPane} t={t}
        onChange={patch => void saveSettings(patch)}
        onBack={() => {
          returningFromSettings.current = true;
          setActivePage('tasks');
        }} />}
      <Toast text={toast} />
    </main>
  );
}

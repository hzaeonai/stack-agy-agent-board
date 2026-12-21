import { useEffect, useId, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import * as Switch from '@radix-ui/react-switch';
import type { App } from '@modelcontextprotocol/ext-apps';
import {
  ChevronDown, ChevronUp, CircleAlert, CircleCheck, CircleDot, CirclePause, CornerDownRight,
  Folder, GitFork, ListChecks, LoaderCircle, MessageSquarePlus, Network, Send, SlidersHorizontal,
  Square, SquarePen, Timer, Undo2, X
} from 'lucide-react';
import { Select } from './Select';
import { MarkdownText } from './ResultText';
import { callTool } from './rpc';
import type { T } from './i18n';
import type { RunnerId, RunnerInfo, TaskControl, TeamMode } from './types';

type Draft = {
  runner: RunnerId;
  text: string;
  mode: TeamMode;
  cwd: string;
  model: string;
  agent: string;
  thinking: string;
  worktree: boolean;
  key: string;
};

const drafts = new Map<string, Draft>();
function fresh(cwd: string, runner: RunnerId): Draft {
  return { runner, text: '', mode: 'solo', cwd, model: '', agent: '', thinking: '', worktree: false, key: crypto.randomUUID() };
}

function useDraft(keyId: string, cwd: string, runner: RunnerId) {
  const [draft, setDraft] = useState(() => {
    const existing = drafts.get(keyId);
    if (existing) return existing.cwd ? existing : { ...existing, cwd };
    return fresh(cwd, runner);
  });
  const change = (patch: Partial<Draft>) => {
    const next = { ...draft, ...patch, key: crypto.randomUUID() };
    drafts.set(keyId, next);
    setDraft(next);
  };
  const reset = () => {
    drafts.delete(keyId);
    setDraft(fresh(cwd, draft.runner));
  };
  return { draft, change, reset };
}

function ProjectField({ cwd, projects, onChange, t }: {
  cwd: string; projects: string[]; onChange: (cwd: string) => void; t: T;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [custom, setCustom] = useState(!projects.includes(cwd));
  const paths = !custom && cwd && !projects.includes(cwd) ? [cwd, ...projects] : projects;
  const options = paths.map((p) => ({
    value: p, label: p.split('/').filter(Boolean).at(-1) || p, detail: p,
  }));
  return <div className="project-field">
    <div className="command-row">
      <span><Folder size={15} />{t('projectDir')}</span>
      {paths.length > 0 && <Select
        label={t('projectDir')}
        value={custom ? 'custom' : cwd}
        options={[...options, { value: 'custom', label: t('customPath') }]}
        onChange={(p) => {
          const edit = p === 'custom';
          setCustom(edit);
          if (!edit) onChange(p);
        }}
        onCloseAutoFocus={(event) => {
          if (input.current) {
            event.preventDefault();
            input.current.focus();
            input.current.select();
          }
        }}
      />}
    </div>
    {custom && <input ref={input} aria-label={t('projectDir')} value={cwd}
      placeholder="/path/to/project" spellCheck={false}
      onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }}
      onChange={(e) => onChange(e.target.value)} />}
  </div>;
}

function TeamOptions({ value, onChange, t }: { value: TeamMode; onChange: (v: TeamMode) => void; t: T }) {
  const id = useId();
  return <div className="team-options">
    <div className="command-row">
      <label htmlFor={id}><Network size={15} />{t('team')}</label>
      <Switch.Root id={id} className="switch" checked={value !== 'solo'}
        onCheckedChange={(on) => onChange(on ? 'parallel' : 'solo')}><Switch.Thumb /></Switch.Root>
    </div>
    {value !== 'solo' && <div className="team-choices">
      <div className="info-selector" role="group" aria-label={t('team')}>
        {(['parallel', 'review'] as const).map((mode) => {
          const Icon = mode === 'parallel' ? GitFork : ListChecks;
          return <button key={mode} type="button" className={value === mode ? 'on' : ''}
            aria-pressed={value === mode} onClick={() => onChange(mode)}>
            <Icon size={14} />{t(mode)}
          </button>;
        })}
      </div>
      <p>{t(value === 'parallel' ? 'parallelHelp' : 'reviewHelp')}</p>
    </div>}
  </div>;
}

type EditorProps = {
  app: App; t: T; id?: string; runner?: RunnerId; runners?: RunnerInfo[]; defaultRunner?: RunnerId;
  control?: TaskControl; cwd: string; projects?: string[];
  done: (key: string) => void; dismiss?: () => void; onStopped?: () => void;
};

const THINKING_LEVELS = ['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function Editor({ app, t, id, runner, runners = [], defaultRunner = 'codex', control, cwd, projects, done, dismiss, onStopped }: EditorProps) {
  const action = id ? control!.action : 'new';
  const lockedRunner: RunnerId = id ? (runner || control?.runner || 'codex') : defaultRunner;
  const { draft, change, reset } = useDraft(id ? `${lockedRunner}:${id}` : 'new', cwd, lockedRunner);
  const activeRunner: RunnerId = id ? lockedRunner : draft.runner;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [showAdv, setShowAdv] = useState(false);
  const [modelCatalog, setModelCatalog] = useState<{ defaultModel: string; models: string[] }>({ defaultModel: '', models: [] });
  const [conflictInfo, setConflictInfo] = useState<{ isGitRepo: boolean; conflicts: { runner: RunnerId; id: string; title: string }[] }>({ isGitRepo: true, conflicts: [] });
  const [conflictPolicy, setConflictPolicy] = useState<'worktree' | 'queue' | 'force'>('worktree');
  const lock = useRef(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const inputId = useId();
  const modelListId = useId();
  const [editing, setEditing] = useState(!id);
  const pending = control?.pending;
  const actionText = t(action === 'new' ? 'dispatch' : action === 'queue' ? 'nextTurn' : action === 'steer' ? 'steer' : 'continueTask');

  useEffect(() => {
    let alive = true;
    setModelCatalog({ defaultModel: '', models: [] });
    void callTool<{ defaultModel?: string; models?: string[] }>(app, 'app_list_models', { runner: activeRunner })
      .then((res) => { if (alive) setModelCatalog({ defaultModel: res.defaultModel || '', models: res.models || [] }); })
      .catch(() => { /* ignore */ });
    return () => { alive = false; };
  }, [app, activeRunner]);

  useEffect(() => {
    if (id || !draft.cwd.trim()) {
      setConflictInfo({ isGitRepo: true, conflicts: [] });
      return;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      void callTool<{ isGitRepo?: boolean; conflicts?: { runner: RunnerId; id: string; title: string }[] }>(
        app, 'app_check_cwd_conflicts', { cwd: draft.cwd.trim() }
      ).then((res) => {
        if (!alive) return;
        const list = res.conflicts || [];
        const isGitRepo = res.isGitRepo !== false;
        setConflictInfo({ isGitRepo, conflicts: list });
        if (list.length > 0) {
          setConflictPolicy(isGitRepo ? 'worktree' : 'queue');
        }
      }).catch(() => { /* ignore */ });
    }, 220);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [app, id, draft.cwd]);

  const runnerInfo = runners.find((r) => r.id === activeRunner);
  const unavailable = Boolean(runnerInfo && !runnerInfo.available);

  const submit = async () => {
    if (lock.current) return;
    if (!draft.text.trim()) { setError(t('needText')); area.current?.focus(); return; }
    if (!id && !draft.cwd.trim()) { setError(t('needProject')); return; }
    lock.current = true; setBusy(true); setError('');
    try {
      const options: Record<string, unknown> = {};
      if (draft.model.trim()) options.model = draft.model.trim();
      if (activeRunner === 'opencode' && draft.agent.trim()) options.agent = draft.agent.trim();
      if (activeRunner === 'pi' && draft.thinking) options.thinking = draft.thinking;
      const hasConflicts = !id && conflictInfo.conflicts.length > 0;
      const useWorktree = !id && (draft.worktree || (hasConflicts && conflictPolicy === 'worktree' && conflictInfo.isGitRepo));
      if (useWorktree) options.worktree = true;
      if (hasConflicts && !useWorktree) options.conflictPolicy = conflictPolicy;
      const res = await callTool<{ runner: RunnerId; id: string; state: string }>(app, 'app_send_command', {
        key: draft.key, runner: activeRunner, id, action, turn: control?.turn || '',
        cwd: draft.cwd, text: draft.text, mode: activeRunner === 'codex' ? draft.mode : 'solo', options
      });
      reset(); setEditing(false); done(res.id ? `${res.runner}:${res.id}` : '');
    } catch (e) { setError(String((e as Error).message)); }
    finally { setBusy(false); lock.current = false; }
  };

  const withdraw = async () => {
    if (!pending || lock.current) return;
    lock.current = true; setBusy(true); setError('');
    try {
      const data = await callTool<{ text: string; mode: TeamMode }>(app, 'app_withdraw_command', { runner: activeRunner, id, key: pending.key });
      change(data); setEditing(true); done(`${activeRunner}:${id}`);
    } catch (e) { setError(String((e as Error).message)); }
    finally { setBusy(false); lock.current = false; }
  };

  const stopTask = async () => {
    if (!id || lock.current) return;
    lock.current = true; setBusy(true); setError('');
    try {
      await callTool(app, 'app_stop_task', { runner: activeRunner, id });
      onStopped?.();
    } catch (e) { setError(String((e as Error).message)); }
    finally { setBusy(false); lock.current = false; }
  };

  if (pending) {
    return <div className="command-dock pending"><div className="dock-title"><Timer size={15} /><strong>{t(pending.state === 'queued' ? 'queued' : pending.state === 'sending' ? 'sending' : pending.state === 'failed' ? 'sendFailed' : 'unknownDelivery')}</strong></div>
      <p>{pending.text}</p>{pending.error && <small role="alert">{pending.error}</small>}
      {['queued', 'failed', 'uncertain'].includes(pending.state) && <button className="link" disabled={busy} onClick={() => void withdraw()}><Undo2 size={13} />{t(pending.state === 'uncertain' ? 'checkedDelivery' : 'toDraft')}</button>}
      {error && <small role="alert">{error}</small>}</div>;
  }

  if (id && !editing) {
    return <div className="command-dock closed">
      <div className="dock-closed-row">
        <button className="compose-trigger" onClick={() => setEditing(true)}><MessageSquarePlus size={16} /><strong>{actionText}</strong>
          <span>{draft.text.trim() ? t('draft') : t(action === 'queue' ? 'afterCurrent' : action === 'steer' ? 'thisTurn' : 'sameContext')}</span><ChevronUp size={14} /></button>
        {control?.canStop && <button type="button" className="btn subtle stop-btn" disabled={busy} onClick={() => void stopTask()}>
          <Square size={12} />{t('stopTask')}
        </button>}
      </div>
    </div>;
  }

  return <form className={id ? 'command-dock editing' : 'dispatch-form'}
    onSubmit={(e) => { e.preventDefault(); void submit(); }}>
    <div className="command-body">
      <fieldset disabled={busy}>
        {id && <div className="dock-title">
          <label htmlFor={inputId}>{actionText}</label>
          <button type="button" className="btn icon" onClick={() => setEditing(false)} aria-label={t('collapse')}><X size={14} /></button>
        </div>}
        {!id && (
          <div className="runner-picker">
            <div className="command-row">
              <span>{t('runner')}</span>
              <div className="info-selector" role="group" aria-label={t('runner')}>
                {(['codex', 'opencode', 'pi'] as RunnerId[]).map((rid) => {
                  const info = runners.find((r) => r.id === rid);
                  const disabled = Boolean(info && !info.available);
                  const label = info?.label || (rid === 'opencode' ? 'OpenCode' : rid === 'pi' ? 'Pi' : 'Codex');
                  return <button key={rid} type="button" className={activeRunner === rid ? 'on' : ''}
                    aria-pressed={activeRunner === rid} disabled={disabled}
                    title={disabled ? t('runnerUnavailable') : label}
                    onClick={() => { change({ runner: rid, model: '' }); setError(''); }}>
                    {label}
                  </button>;
                })}
              </div>
            </div>
            {unavailable && <small className="bad">{t('runnerUnavailable')}</small>}
          </div>
        )}
        <textarea id={inputId} ref={area} aria-label={id ? actionText : t('instruction')}
          autoFocus rows={id ? 2 : 5} maxLength={24000} value={draft.text}
          placeholder={t(id ? 'replyHint' : 'taskHint')}
          onChange={(e) => { change({ text: e.target.value }); setError(''); }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }} />
        {!id && <ProjectField cwd={draft.cwd} projects={projects || []} t={t}
          onChange={(p) => { change({ cwd: p }); setError(''); }} />}
        {!id && conflictInfo.conflicts.length > 0 && (
          <div className="conflict-banner" role="status">
            <div className="conflict-head">
              <CircleAlert size={14} />
              <span>{t('cwdConflictTitle', { n: conflictInfo.conflicts.length })}</span>
            </div>
            <ul className="conflict-list">
              {conflictInfo.conflicts.slice(0, 3).map((c) => (
                <li key={`${c.runner}:${c.id}`}><strong>[{c.runner}]</strong> {c.title}</li>
              ))}
            </ul>
            <div className="conflict-policies" role="radiogroup">
              {conflictInfo.isGitRepo && (
                <label className={conflictPolicy === 'worktree' ? 'on' : ''}>
                  <input type="radio" name="conflictPolicy" checked={conflictPolicy === 'worktree'} onChange={() => setConflictPolicy('worktree')} />
                  <span>{t('policyWorktree')}</span>
                </label>
              )}
              <label className={conflictPolicy === 'queue' ? 'on' : ''}>
                <input type="radio" name="conflictPolicy" checked={conflictPolicy === 'queue'} onChange={() => setConflictPolicy('queue')} />
                <span>{t('policyQueue')}</span>
              </label>
              <label className={conflictPolicy === 'force' ? 'on' : ''}>
                <input type="radio" name="conflictPolicy" checked={conflictPolicy === 'force'} onChange={() => setConflictPolicy('force')} />
                <span>{t('policyForce')}</span>
              </label>
            </div>
          </div>
        )}
        {activeRunner === 'codex' && action !== 'steer' && <TeamOptions value={draft.mode} onChange={(mode) => change({ mode })} t={t} />}
        <div className="advanced-opts">
          <button type="button" className="link adv-toggle" onClick={() => setShowAdv((v) => !v)}>
            <SlidersHorizontal size={13} />{t('advancedOptions')}
            {showAdv ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </button>
          {showAdv && <div className="adv-fields">
            <input list={modelListId} aria-label={t('optModel')}
              placeholder={modelCatalog.defaultModel ? `${t('optModel')} · ${modelCatalog.defaultModel}` : t('optModel')}
              value={draft.model} onChange={(e) => change({ model: e.target.value })} />
            <datalist id={modelListId}>
              {modelCatalog.models.map((m) => <option key={m} value={m} />)}
            </datalist>
            {activeRunner === 'opencode' && (
              <input aria-label={t('optAgent')} placeholder={t('optAgent')} value={draft.agent}
                onChange={(e) => change({ agent: e.target.value })} />
            )}
            {!id && <label className="adv-check">
              <input type="checkbox" checked={draft.worktree} onChange={(e) => change({ worktree: e.target.checked })} />
              <span>{t('optWorktree')}</span>
            </label>}
            {activeRunner === 'pi' && <div className="command-row">
              <span>{t('optThinking')}</span>
              <Select label={t('optThinking')} value={draft.thinking} onChange={(v) => change({ thinking: v })}
                options={THINKING_LEVELS.map((lv) => ({ value: lv, label: lv || 'default' }))} />
            </div>}
          </div>}
        </div>
      </fieldset>
    </div>
    {error && <p role="alert" className="command-error">{error}</p>}
    <div className="command-actions">
      {id ? <small>{t(action === 'queue' ? 'afterCurrent' : action === 'steer' ? 'thisTurn' : 'sameContext')}</small>
        : <button className="btn cancel-command" type="button" disabled={busy} onClick={dismiss}>{t('cancel')}</button>}
      <button type="submit" className="btn dispatch-primary" disabled={busy || unavailable || !draft.text.trim() || (!id && !draft.cwd.trim())}>
        {busy ? <LoaderCircle className="spin" size={14} /> : <Send size={14} />}
        {busy ? t('sending') : t(action === 'new' ? 'dispatch' : action === 'queue' ? 'queueSend' : 'send')}
        {!id && !busy && <kbd aria-hidden="true">{navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'} ↵</kbd>}
      </button>
    </div>
  </form>;
}

export function NewTask({ app, t, cwd, projects, runners, defaultRunner, done }: {
  app: App; t: T; cwd: string; projects: string[]; runners: RunnerInfo[]; defaultRunner: RunnerId; done: (key: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return <Dialog.Root open={open} onOpenChange={setOpen}>
    <Dialog.Trigger className="btn subtle">
      <SquarePen size={13} />{t('dispatch')}
    </Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Overlay className="dialog-overlay" />
      <Dialog.Content className="reply-dialog dispatch-dialog" aria-describedby={undefined}>
        <div className="section-head">
          <Dialog.Title><SquarePen size={16} />{t('dispatch')}</Dialog.Title>
          <Dialog.Close className="btn icon" aria-label={t('close')}><X size={16} /></Dialog.Close>
        </div>
        <Editor app={app} t={t} cwd={cwd} projects={projects} runners={runners} defaultRunner={defaultRunner}
          dismiss={() => setOpen(false)} done={(key) => { setOpen(false); done(key); }} />
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

export function TaskComposer(props: EditorProps) { return <Editor {...props} />; }

const AGENT_STATUS = {
  completed: 'completed', started: 'running', running: 'running', interacted: 'running',
  interrupted: 'aborted', aborted: 'aborted', failed: 'failed'
} as const;
const AGENT_STATUS_ICON = { completed: CircleCheck, running: CircleDot, aborted: CirclePause, failed: CircleAlert };

export function AgentReports({ agents, t }: { agents: TaskControl['agents']; t: T }) {
  const [open, setOpen] = useState(new Set<string>());
  if (!agents.length) return null;
  const toggle = (id: string) => setOpen((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  return <div className="agent-panel">
    <div className="section-head"><h3><Network size={16} />{t('agentReports')} <small>{agents.length}</small></h3></div>
    {agents.map((a) => {
      const st = AGENT_STATUS[a.state as keyof typeof AGENT_STATUS] || 'running';
      const Icon = AGENT_STATUS_ICON[st];
      const expanded = open.has(a.child);
      return <div key={a.child} className="agent-item">
        <button type="button" className="agent-head" aria-expanded={expanded} onClick={() => toggle(a.child)}>
          <CornerDownRight size={13} /><Icon size={13} className={`st-${st}`} />
          <span>{a.title || a.child.slice(0, 8)}</span>
          {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
        </button>
        {expanded && <div className="agent-note">{a.note ? <MarkdownText text={a.note} /> : <p className="muted">{t('noAgentReport')}</p>}</div>}
      </div>;
    })}
  </div>;
}

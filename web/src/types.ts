export type RunnerId = 'codex' | 'opencode' | 'pi';
export type RunnerFilter = 'all' | RunnerId;
export type PermissionMode = 'readonly' | 'workspace' | 'strict';
export type Source = 'all' | 'exec' | 'interactive' | 'subagent';
export type Status = 'running' | 'completed' | 'aborted' | 'stale' | 'idle' | 'failed';

export type RunnerCapabilities = {
  steer: boolean; queue: boolean; stop: boolean; turnStrict?: boolean; teamMode: boolean;
  model: boolean; agent: boolean; thinking: boolean; worktree: boolean;
};

export type RunnerInfo = {
  id: RunnerId;
  label: string;
  command: string;
  available: boolean;
  capabilities: RunnerCapabilities;
};

export type Counts = {
  commands: number; failedCommands: number; fileChanges: number; mcp: number; web: number;
  messages: number; subagents: number; filesTouched: number;
};

export type SessionSummary = {
  id: string; runner: RunnerId; file: string; cwd: string; project: string; source: Exclude<Source, 'all'>; originator: string; cliVersion: string;
  parentThreadId: string; agentNickname: string; agentPath: string;
  model: string; effort: string; sandbox: string; approval: string;
  title: string; status: Status; stopReason?: string; error?: string; degradedReason?: string; startedAt: string; lastEventAt: string; elapsedMs: number; progress: number | null; turns: number;
  currentTurnStartedAt: string; counts: Counts;
  tokens: { input: number; cached: number; output: number; total: number; reasoning?: number; cacheHitRate?: number | null; tokensPerSec?: number | null; reported?: boolean };
  cost?: number;
  context: { used: number; window: number | null; sampledAt: string } | null;
  compactions: number; steps?: number; lastActivity: string; lastActivitySeq?: number; finalMessage: string; lastAgentMessage: string;
  panelTask?: boolean; finalTruncated?: boolean;
  unsupported: boolean; sizeBytes: number;
};

export type TimelineItem = {
  seq: number; ts: string; turnId: string; turnNumber: number | null; kind: string; title: string; phase?: string; status?: string;
  exitCode?: number | null; durationMs?: number | null; cwd?: string; files?: { path: string; type: string }[];
  agentThreadId?: string; preview: string; size: number; truncated?: boolean; step?: boolean;
};

export type TeamMode = 'solo' | 'parallel' | 'review';
export type TaskControl = {
  runner: RunnerId;
  action: 'queue' | 'resume' | 'steer';
  turn: string;
  canStop?: boolean;
  pending: { key: string; state: string; text: string; mode: TeamMode; error?: string } | null;
  agents: { child: string; title: string; state: string; note: string }[];
};

export type AuditEntry = {
  id: number;
  ts: number;
  runner: RunnerId;
  session_id: string;
  turn_id: string;
  action: string;
  target: string;
  decision: string;
  reason: string;
  source: string;
};

export type SessionDetail = {
  control?: TaskControl;
  summary: SessionSummary;
  turns: { id: string; number: number; startedAt: string; endedAt: string; status: Status; reason: string }[];
  files: { path: string; type: string; source?: 'subagent' | 'workspace' }[];
  workspaceScanLimited?: boolean;
  items: TimelineItem[];
  audit?: AuditEntry[];
  promptSeq: number; omittedBefore: number;
  lastSeq: number;
};

export type Settings = {
  version: number;
  language: string;
  days: number;
  pollSec: number;
  defaultRunner: RunnerId;
  permissionMode: PermissionMode;
  injectProgressHint: boolean;
  syncGlobalProgress: boolean;
};

export type GlobalProgressSyncTargetStatus = 'synced' | 'removed' | 'clean' | 'skipped' | 'error';

export type GlobalProgressSyncTarget = {
  status: GlobalProgressSyncTargetStatus;
  path: string;
  message?: string;
};

export type GlobalProgressSync = {
  enabled: boolean;
  updatedAt: string;
  targets: Partial<Record<RunnerId, GlobalProgressSyncTarget>>;
};

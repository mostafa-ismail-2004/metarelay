import type { HarnessProcessInvocation, HarnessProcessResult } from "./process.js";

export const THINKING_EFFORT_ORDER = [
  "none",
  "minimal",
  "low",
  "default",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type ThinkingEffort = (typeof THINKING_EFFORT_ORDER)[number];
export const DEFAULT_THINKING_EFFORT: ThinkingEffort = "medium";

export const HARNESS_IDS = [
  "codex",
  "claude",
  "openclaw",
  "antigravity",
  "cursor",
  "opencode",
  "hermes",
  "vscode",
] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];
export type RelayHarness = HarnessId;
export type RelaySessionRoots = Partial<Record<HarnessId, string>>;

export interface RelayTurn {
  role: "user" | "assistant";
  text: string;
  timestamp?: string;
}

export interface RelaySessionSummary {
  harness: RelayHarness | (string & {});
  sessionId: string;
  title: string;
  cwd?: string;
  filePath: string;
  updatedAt: string;
  mtimeMs: number;
  turnCount: number;
  sizeBytes: number;
}

/** One native record, including unfamiliar event types. No tool schema is required. */
export interface RelayEvent {
  kind: string;
  data: unknown;
  /** Zero-based associated chat turn (or next turn for a chat record), for keeping a recent tail intact. */
  turnStart: number;
}

export interface ExtractedRelaySession {
  session: RelaySessionSummary;
  turns: RelayTurn[];
  events?: RelayEvent[];
}

export type HarnessSessionFormat = "jsonl" | "sqlite" | "json" | "markdown" | "custom";

export interface HarnessSessionAdapter {
  format: HarnessSessionFormat;
  listSessions(root: string, limit: number): Promise<RelaySessionSummary[]>;
  extractSession(root: string, sessionId?: string): Promise<ExtractedRelaySession | null>;
}

export const NATIVE_COMPACTION_HARNESSES = [
  "codex",
  "claude",
  "agy",
  "cursor",
  "opencode",
] as const;
export type NativeCompactionHarnessId =
  (typeof NATIVE_COMPACTION_HARNESSES)[number];

export type HarnessHealthStatus =
  | "ready"
  | "not_installed"
  | "auth_required"
  | "error";

export interface HarnessModelOption {
  id: string;
  label?: string;
  effortLevels: string[];
  effortModelIds?: Record<string, string>;
}

export interface HarnessHealthReport {
  id: NativeCompactionHarnessId;
  label: string;
  provider: string;
  status: HarnessHealthStatus;
  models: string[];
  modelOptions?: HarnessModelOption[];
  reason?: string;
  fixHint?: string;
  checkedAt: string;
}

export interface ProbeCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  errorCode?: string;
}

export type ProbeRunner = (
  command: string,
  args: string[],
  timeoutMs: number,
) => Promise<ProbeCommandResult>;

export interface DetectedHarness {
  id: HarnessId | (string & {});
  name: string;
  configPath: string;
  detected: boolean;
  synced: boolean;
}

export interface HarnessSyncResult extends DetectedHarness {
  changed: boolean;
  error?: string;
}

export interface UnifiedHarnessStatus extends DetectedHarness {
  installed: boolean;
  label: string;
  provider: string;
  supportsCompaction: boolean;
  supportsWorkflow: boolean;
  compactionId?: NativeCompactionHarnessId;
  status: HarnessHealthStatus;
  ready: boolean;
  models: string[];
  modelOptions?: HarnessModelOption[];
  reason?: string;
  fixHint?: string;
  checkedAt: string;
}

export interface CompactionInvocation extends HarnessProcessInvocation {
  harness: NativeCompactionHarnessId;
}

export interface HarnessProbeContext {
  homeDir: string;
  runner: ProbeRunner;
  now: () => number;
}

export interface HarnessCompactionAdapter {
  compactionId: NativeCompactionHarnessId;
  probeAuth(ctx: HarnessProbeContext): Promise<HarnessHealthReport>;
  buildInvocation(params: {
    model?: string;
    effort: string;
    effortModelIds?: Record<string, string>;
    prompt: string;
  }): CompactionInvocation;
}

export interface WorkflowInvocation extends HarnessProcessInvocation {
  harness: string;
}

export type HarnessExecutionPurpose = "compaction" | "workflow";

export interface HarnessExecutionPolicy {
  prepare(invocation: HarnessProcessInvocation, purpose: HarnessExecutionPurpose): HarnessProcessInvocation;
  interpret(result: HarnessProcessResult, purpose: HarnessExecutionPurpose): HarnessProcessResult;
}

export interface HarnessWorkflowAdapter {
  buildInvocation(params: { prompt: string; model?: string }): WorkflowInvocation;
}

export interface HarnessAdapter {
  id: string;
  aliases?: readonly string[];
  name: string;
  label: string;
  provider: string;
  defaultConfigPath(homeDir: string): string;
  defaultSessionRoot?(homeDir: string): string;
  detectConfig(configPath: string): boolean;
  checkSynced(configPath: string, mcpUrl: string): Promise<boolean>;
  syncConfig(configPath: string, mcpUrl: string): Promise<HarnessSyncResult>;
  probeCli?(ctx: HarnessProbeContext): Promise<{
    status: HarnessHealthStatus;
    reason?: string;
    fixHint?: string;
    checkedAt: string;
  }>;
  compaction?: HarnessCompactionAdapter;
  sessions?: HarnessSessionAdapter;
  workflow?: HarnessWorkflowAdapter;
  execution?: HarnessExecutionPolicy;
}

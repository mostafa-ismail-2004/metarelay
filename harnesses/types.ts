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

export interface ExtractedRelaySession {
  session: RelaySessionSummary;
  turns: RelayTurn[];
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

/** Prepares a compaction invocation and interprets its result for one harness CLI. */
export interface HarnessExecutionPolicy {
  prepare(invocation: HarnessProcessInvocation): HarnessProcessInvocation;
  interpret(result: HarnessProcessResult): HarnessProcessResult;
}

/** Where a harness config keeps MetaRelay's MCP server entry, e.g. JSON `mcpServers.metarelay`. */
export interface HarnessMcpEntryLocation {
  format: "json" | "yaml" | "toml";
  /** Key path ending at the entry itself (last key is always "metarelay"). */
  keys: readonly string[];
}

/** The harness's always-on, user-level instruction file, where the MetaRelay snippet goes. */
export interface HarnessGlobalInstructions {
  path(homeDir: string): string;
  /**
   * Set when the whole file belongs to MetaRelay (a rules folder with one file per tool, like
   * Cursor's): setup writes `render(snippet)` as the file and `--remove` deletes it. Without it,
   * the snippet is a marked block inside a file the user shares with other tools.
   */
  ownedFile?: { render(snippet: string): string };
  /**
   * Whether setup may create the file when it does not exist yet (default true). OpenCode uses
   * this to avoid hiding ~/.claude/CLAUDE.md, which it only reads when its own file is absent.
   */
  mayCreate?(homeDir: string): boolean;
  /** Why setup skipped a missing file it may not create (defaults to the OpenCode explanation). */
  missingNote?: string;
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
  mcpEntry: HarnessMcpEntryLocation;
  /** Absent when the harness has no file-based global instructions (setup reports why). */
  globalInstructions?: HarnessGlobalInstructions;
  /** Why the snippet cannot be installed, for harnesses without `globalInstructions`. */
  globalInstructionsUnsupported?: string;
  probeCli?(ctx: HarnessProbeContext): Promise<{
    status: HarnessHealthStatus;
    reason?: string;
    fixHint?: string;
    checkedAt: string;
  }>;
  compaction?: HarnessCompactionAdapter;
  sessions?: HarnessSessionAdapter;
  execution?: HarnessExecutionPolicy;
}

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import {
  MAX_RAW_RELAY_CHARS,
  updateUserRelayConfig,
  type MetaRelayConfig,
  type RelayCompactionHarness,
  type RelayConfig,
  type RelayMode,
} from "../mcp/config.js";

export { MAX_RAW_RELAY_CHARS };
import {
  extractSessionTurns,
  listNativeSessions,
  type RelayHarness,
  type RelaySessionRoots,
  type RelaySessionSummary,
  type RelayTurn,
} from "./extractors.js";
import {
  DEFAULT_THINKING_EFFORT,
  HarnessHealthTracker,
  THINKING_EFFORT_ORDER,
  classifyHarnessFailure,
  type HarnessHealthReport,
  type NativeCompactionHarnessId,
  type ProbeRunner,
} from "./health.js";
import { RelayHandoffStore } from "./handoffs.js";

export { DEFAULT_THINKING_EFFORT, THINKING_EFFORT_ORDER };

export interface CompactionInvocation {
  harness: NativeCompactionHarnessId;
  command: string;
  args: string[];
  stdin?: string;
}

export type RelayExecutor = (
  invocation: CompactionInvocation,
  timeoutMs: number,
) => Promise<{ exitCode: number | null; output: string }>;

export interface RelayExtractResult {
  session: RelaySessionSummary;
  mode: RelayMode;
  cached: boolean;
  content: string;
  turnCount: number;
  charCount: number;
  tokenCount: number;
  tokenCountExact: boolean;
  exceedsRawCap: boolean;
  maxRawChars: number;
  compactionHarness?: Exclude<RelayCompactionHarness, "auto">;
  compactionModel?: string;
  compactionEffort?: string;
}

export interface ReadyCompactionHarnessInfo {
  id: NativeCompactionHarnessId;
  label: string;
  provider: string;
  models: string[];
}

export class RawContextTooLargeError extends Error {
  readonly code = "RAW_CONTEXT_TOO_LARGE";
  readonly charCount: number;
  readonly tokenCount: number;
  readonly tokenCountExact: boolean;
  readonly maxRawChars: number;
  readonly readyHarnesses: ReadyCompactionHarnessInfo[];

  constructor(params: {
    charCount: number;
    tokenCount: number;
    tokenCountExact: boolean;
    maxRawChars: number;
    readyHarnesses: ReadyCompactionHarnessInfo[];
  }) {
    const tokenLabel = `${params.tokenCountExact ? "" : "~"}${params.tokenCount.toLocaleString()} tokens`;
    super(
      `Session exceeds the ${params.maxRawChars.toLocaleString()}-character raw limit (${params.charCount.toLocaleString()} chars / ${tokenLabel}) and must be compacted first. Choose one of the ready compaction harnesses below (or ask the user which one to use) and call relay_extract with mode: "compact", compactionHarness, and optional compactionModel.`,
    );
    this.name = "RawContextTooLargeError";
    this.charCount = params.charCount;
    this.tokenCount = params.tokenCount;
    this.tokenCountExact = params.tokenCountExact;
    this.maxRawChars = params.maxRawChars;
    this.readyHarnesses = params.readyHarnesses;
  }
}

function isExactGptTokenCount(harness: RelayHarness, model?: string): boolean {
  return harness === "codex" || (typeof model === "string" && /\bgpt/i.test(model));
}

function formatTurnsMarkdown(turns: RelayTurn[]): string {
  return turns
    .map((t) => `**${t.role === "user" ? "User" : "Assistant"}:**\n${t.text}`)
    .join("\n\n---\n\n");
}

function formatSessionHeader(session: RelaySessionSummary, modeLabel: string): string {
  const lines = [
    `# MetaRelay Context Transfer (${modeLabel})`,
    `- **Source Harness:** ${session.harness}`,
    `- **Session ID:** \`${session.sessionId}\``,
    `- **Title:** ${session.title}`,
  ];
  if (session.cwd) {
    lines.push(`- **Working Directory:** \`${session.cwd}\``);
  }
  lines.push(`- **Last Updated:** ${session.updatedAt}`);
  return lines.join("\n");
}

/**
 * Formats all extracted conversation turns verbatim without dropping or truncating turns.
 */
export function renderRawRelay(
  session: RelaySessionSummary,
  turns: RelayTurn[],
): string {
  const header = formatSessionHeader(session, "Raw Verbatim");
  if (turns.length === 0) {
    return `${header}\n\n_(No user or assistant turns recorded in this session.)_`;
  }

  return `${header}\n\n${formatTurnsMarkdown(turns)}`;
}

export function buildCompactionInvocation(params: {
  harness: NativeCompactionHarnessId;
  model?: string;
  effort?: string;
  effortModelIds?: Record<string, string>;
  prompt: string;
}): CompactionInvocation {
  const model = params.model?.trim();
  const rawEffort = params.effort?.trim().toLowerCase();
  const effort = rawEffort || DEFAULT_THINKING_EFFORT;

  if (params.harness === "codex") {
    const args = ["exec"];
    if (model) {
      args.push("-c", `model="${model}"`);
    }
    args.push("-c", `model_reasoning_effort="${effort}"`, "-");
    return { harness: "codex", command: "codex", args, stdin: params.prompt };
  }

  if (params.harness === "claude") {
    const args = ["-p"];
    if (model) {
      args.push("--model", model);
    }
    args.push("--effort", effort);
    return { harness: "claude", command: "claude", args, stdin: params.prompt };
  }

  let resolvedModel = model;
  if (model && params.effortModelIds && Object.keys(params.effortModelIds).length > 0) {
    resolvedModel =
      params.effortModelIds[effort] ??
      params.effortModelIds[DEFAULT_THINKING_EFFORT] ??
      Object.values(params.effortModelIds)[0];
  }
  const args = ["-p"];
  if (resolvedModel) {
    args.push("--model", resolvedModel);
  }
  return { harness: "agy", command: "agy", args, stdin: params.prompt };
}

async function defaultRelayExecutor(
  invocation: CompactionInvocation,
  timeoutMs: number,
): Promise<{ exitCode: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(invocation.command, invocation.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    child.stdout.on("data", (d: Buffer) => stdoutChunks.push(d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => stderrChunks.push(d.toString("utf8")));

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);

    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.once("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({
          exitCode: 124,
          output: `${stdoutChunks.join("")}\n[metarelay] Compaction timed out after ${timeoutMs}ms`,
        });
        return;
      }
      const stdout = stdoutChunks.join("").trim();
      resolve({
        exitCode: code,
        output: stdout || stderrChunks.join("").trim(),
      });
    });

    if (invocation.stdin !== undefined) {
      child.stdin.write(invocation.stdin);
    }
    child.stdin.end();
  });
}

function buildCompactionPrompt(session: RelaySessionSummary, olderTurns: RelayTurn[]): string {
  return [
    "You are compacting a coding-agent conversation so another AI harness can continue seamlessly.",
    "Preserve concrete details: exact file paths, symbol names, commands/errors, architectural decisions, user preferences, and remaining steps.",
    "Do NOT invent details not in the transcript.",
    "",
    "Output concise Markdown with these exact sections:",
    "## Goal",
    "## Decisions & Constraints",
    "## State & Touched Files",
    "## Open Issues & Next Steps",
    "",
    `Source harness: ${session.harness} | Session: ${session.sessionId}`,
    ...(session.cwd ? [`Working directory: ${session.cwd}`] : []),
    "",
    "--- CONVERSATION HISTORY TO COMPACT ---",
    formatTurnsMarkdown(olderTurns),
  ].join("\n");
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
  await fsp.rename(tmp, filePath);
}

export class RelayService {
  private readonly config: MetaRelayConfig;
  private readonly roots?: RelaySessionRoots;
  private readonly executor: RelayExecutor;
  readonly health: HarnessHealthTracker;
  readonly handoffs: RelayHandoffStore;

  constructor(options: {
    config: MetaRelayConfig;
    roots?: RelaySessionRoots;
    executor?: RelayExecutor;
    health?: HarnessHealthTracker;
    handoffs?: RelayHandoffStore;
    probeRunner?: ProbeRunner;
  }) {
    this.config = options.config;
    this.roots = options.roots;
    this.executor = options.executor ?? defaultRelayExecutor;
    this.health =
      options.health ??
      new HarnessHealthTracker({
        stateFile: options.config.harnessHealthFile,
        runner: options.probeRunner,
      });
    this.handoffs =
      options.handoffs ??
      new RelayHandoffStore({
        dir: options.config.relayHandoffsDir,
      });
  }

  getConfig(): RelayConfig {
    return { ...this.config.relay };
  }

  async updateConfig(patch: Partial<RelayConfig>): Promise<RelayConfig> {
    const updated = await updateUserRelayConfig(
      this.config.userConfigFile,
      patch,
      this.config.relay,
    );
    this.config.relay = updated;
    return { ...updated };
  }

  async getHarnessHealth(): Promise<HarnessHealthReport[]> {
    return this.health.probeAll();
  }

  async resetHarnessHealth(id: NativeCompactionHarnessId): Promise<HarnessHealthReport[]> {
    await this.health.clearCooldown(id);
    return this.health.probeAll();
  }

  async listSessions(opts?: {
    harness?: RelayHarness | "all";
    limit?: number;
  }): Promise<RelaySessionSummary[]> {
    return listNativeSessions({
      harness: opts?.harness,
      limit: opts?.limit,
      roots: this.roots,
    });
  }

  async extract(opts: {
    harness: RelayHarness;
    sessionId?: string;
    mode?: RelayMode;
    compactionHarness?: RelayCompactionHarness;
    compactionModel?: string;
    compactionEffort?: string;
    keepRecentTurns?: number;
    timeoutMs?: number;
    enforceRawCap?: boolean;
  }): Promise<RelayExtractResult> {
    const mode = opts.mode ?? this.config.relay.mode;
    const { session, turns } = await extractSessionTurns(
      opts.harness,
      opts.sessionId,
      this.roots,
    );

    if (mode === "raw") {
      const content = renderRawRelay(session, turns);
      const charCount = content.length;
      const tokenCount = countTokens(content);
      const tokenCountExact = isExactGptTokenCount(session.harness, undefined);
      const exceedsRawCap = charCount > MAX_RAW_RELAY_CHARS;

      if (exceedsRawCap && opts.enforceRawCap !== false) {
        const reports = await this.health.probeAll();
        const readyHarnesses: ReadyCompactionHarnessInfo[] = reports
          .filter((r) => r.status === "ready")
          .map((r) => ({
            id: r.id,
            label: r.label,
            provider: r.provider,
            models: r.models,
          }));
        throw new RawContextTooLargeError({
          charCount,
          tokenCount,
          tokenCountExact,
          maxRawChars: MAX_RAW_RELAY_CHARS,
          readyHarnesses,
        });
      }

      return {
        session,
        mode: "raw",
        cached: false,
        content,
        turnCount: turns.length,
        charCount,
        tokenCount,
        tokenCountExact,
        exceedsRawCap,
        maxRawChars: MAX_RAW_RELAY_CHARS,
      };
    }

    const chosenHarness = opts.compactionHarness;
    if (!chosenHarness) {
      throw new Error(
        'Compact mode requires selecting an explicit ready native harness ("codex", "claude", or "agy").',
      );
    }

    const keepRecent = Math.max(
      0,
      opts.keepRecentTurns ?? this.config.relay.keepRecentTurns,
    );
    const chosenModel = (opts.compactionModel ?? "").trim();
    const requestedEffort = (opts.compactionEffort ?? "").trim().toLowerCase();

    if (turns.length <= keepRecent) {
      const shortEffort = requestedEffort || (chosenHarness !== "agy" ? DEFAULT_THINKING_EFFORT : "");
      const header = formatSessionHeader(session, "Compacted — Short Session");
      const content =
        turns.length === 0
          ? `${header}\n\n_(No user or assistant turns recorded in this session.)_`
          : `${header}\n\n${formatTurnsMarkdown(turns)}`;
      return {
        session,
        mode: "compact",
        cached: false,
        content,
        turnCount: turns.length,
        charCount: content.length,
        tokenCount: countTokens(content),
        tokenCountExact: isExactGptTokenCount(session.harness, chosenModel),
        exceedsRawCap: false,
        maxRawChars: MAX_RAW_RELAY_CHARS,
        compactionHarness: chosenHarness,
        ...(chosenModel ? { compactionModel: chosenModel } : {}),
        ...(shortEffort ? { compactionEffort: shortEffort } : {}),
      };
    }

    const reports = await this.health.probeAll();
    const report = reports.find((r) => r.id === chosenHarness);
    if (!report || report.status !== "ready") {
      const reason = report?.reason ?? "Unavailable";
      const hint = report?.fixHint ? ` (${report.fixHint})` : "";
      throw new Error(
        `Compaction harness "${chosenHarness}" is ${report?.status ?? "unavailable"}: ${reason}${hint}`,
      );
    }

    const modelOpt = chosenModel
      ? report.modelOptions?.find((m) => m.id === chosenModel)
      : undefined;

    let effectiveEffort: string | undefined;
    if (modelOpt) {
      if (modelOpt.effortLevels.length > 0) {
        effectiveEffort = modelOpt.effortLevels.includes(requestedEffort)
          ? requestedEffort
          : modelOpt.effortLevels.includes(DEFAULT_THINKING_EFFORT)
            ? DEFAULT_THINKING_EFFORT
            : modelOpt.effortLevels[0];
      } else {
        effectiveEffort = undefined;
      }
    } else if (chosenHarness === "agy") {
      effectiveEffort = requestedEffort || undefined;
    } else {
      effectiveEffort = requestedEffort || DEFAULT_THINKING_EFFORT;
    }

    const splitIndex = Math.max(0, turns.length - keepRecent);
    const olderTurns = turns.slice(0, splitIndex);
    const recentTurns = turns.slice(splitIndex);
    const prompt = buildCompactionPrompt(session, olderTurns);

    const cacheKey = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          harness: session.harness,
          sessionId: session.sessionId,
          mtimeMs: session.mtimeMs,
          compactionHarness: chosenHarness,
          model: chosenModel,
          effort: effectiveEffort ?? "",
          keepRecent,
          turnCount: turns.length,
        }),
      )
      .digest("hex")
      .slice(0, 20);

    const cacheFile = path.join(this.config.relayCacheDir, `${cacheKey}.json`);
    try {
      const cachedRaw = await fsp.readFile(cacheFile, "utf8");
      const cached = JSON.parse(cachedRaw) as { content: string };
      if (typeof cached.content === "string" && cached.content) {
        return {
          session,
          mode: "compact",
          cached: true,
          content: cached.content,
          turnCount: turns.length,
          charCount: cached.content.length,
          tokenCount: countTokens(cached.content),
          tokenCountExact: isExactGptTokenCount(session.harness, chosenModel),
          exceedsRawCap: false,
          maxRawChars: MAX_RAW_RELAY_CHARS,
          compactionHarness: chosenHarness,
          ...(chosenModel ? { compactionModel: chosenModel } : {}),
          ...(effectiveEffort ? { compactionEffort: effectiveEffort } : {}),
        };
      }
    } catch {
      // Cache miss
    }

    const invocation = buildCompactionInvocation({
      harness: chosenHarness,
      model: chosenModel || undefined,
      effort: effectiveEffort,
      effortModelIds: modelOpt?.effortModelIds,
      prompt,
    });

    let result: { exitCode: number | null; output: string };
    try {
      result = await this.executor(invocation, opts.timeoutMs ?? 180_000);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.health.recordFailure(chosenHarness, "error", msg);
      throw new Error(`AI compaction via "${chosenHarness}" failed: ${msg}`);
    }

    if (result.exitCode !== 0 || !result.output.trim()) {
      const detail = result.output.trim() || `exit ${result.exitCode ?? "null"}`;
      const kind = classifyHarnessFailure(detail);
      if (kind === "quota_exhausted" || kind === "auth_required") {
        await this.health.recordFailure(chosenHarness, kind, detail);
      }
      throw new Error(
        `AI compaction via "${chosenHarness}" failed (${kind}): ${detail}`,
      );
    }

    const header = formatSessionHeader(
      session,
      `AI Compacted via ${chosenHarness}${chosenModel ? `/${chosenModel}` : ""}${effectiveEffort ? ` (${effectiveEffort})` : ""}`,
    );
    const parts = [header, "", result.output.trim()];
    if (recentTurns.length > 0) {
      parts.push(
        "",
        `## Recent Turns Verbatim (last ${recentTurns.length})`,
        "",
        formatTurnsMarkdown(recentTurns),
      );
    }
    const content = parts.join("\n");

    await atomicWriteJson(cacheFile, {
      cacheKey,
      sessionId: session.sessionId,
      harness: session.harness,
      compactionHarness: chosenHarness,
      compactionModel: chosenModel,
      ...(effectiveEffort ? { compactionEffort: effectiveEffort } : {}),
      content,
      createdAt: new Date().toISOString(),
    });

    return {
      session,
      mode: "compact",
      cached: false,
      content,
      turnCount: turns.length,
      charCount: content.length,
      tokenCount: countTokens(content),
      tokenCountExact: isExactGptTokenCount(session.harness, chosenModel),
      exceedsRawCap: false,
      maxRawChars: MAX_RAW_RELAY_CHARS,
      compactionHarness: chosenHarness,
      ...(chosenModel ? { compactionModel: chosenModel } : {}),
      ...(effectiveEffort ? { compactionEffort: effectiveEffort } : {}),
    };
  }
}

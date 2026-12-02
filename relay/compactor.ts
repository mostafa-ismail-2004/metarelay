import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import {
  updateUserRelayConfig,
  type MetaRelayConfig,
  type RelayCompactionHarness,
  type RelayConfig,
  type RelayMode,
} from "../mcp/config.js";
import {
  extractSessionTurns,
  listNativeSessions,
  type RelayHarness,
  type RelaySessionRoots,
  type RelaySessionSummary,
  type RelayTurn,
} from "./extractors.js";
import {
  HarnessHealthTracker,
  classifyHarnessFailure,
  type HarnessHealthReport,
  type NativeCompactionHarnessId,
  type ProbeRunner,
} from "./health.js";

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
  compactionHarness?: Exclude<RelayCompactionHarness, "auto">;
  compactionModel?: string;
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
 * Formats extracted conversation turns verbatim, preserving the opening goal and newest turns
 * if total length exceeds `maxRawChars`.
 */
export function renderRawRelay(
  session: RelaySessionSummary,
  turns: RelayTurn[],
  maxRawChars = 48_000,
): string {
  const header = formatSessionHeader(session, "Raw Verbatim");
  if (turns.length === 0) {
    return `${header}\n\n_(No user or assistant turns recorded in this session.)_`;
  }

  const fullBody = formatTurnsMarkdown(turns);
  const full = `${header}\n\n${fullBody}`;
  if (full.length <= maxRawChars) {
    return full;
  }

  const firstTurnBlock = `**${turns[0].role === "user" ? "User" : "Assistant"}:**\n${turns[0].text}`;
  const budget = Math.max(1_000, maxRawChars - header.length - firstTurnBlock.length - 160);
  const tailBlocks: string[] = [];
  let used = 0;

  for (let i = turns.length - 1; i >= 1; i--) {
    const block = `**${turns[i].role === "user" ? "User" : "Assistant"}:**\n${turns[i].text}`;
    if (used + block.length + 7 > budget && tailBlocks.length > 0) {
      break;
    }
    tailBlocks.unshift(block);
    used += block.length + 7;
  }

  const omittedCount = Math.max(0, turns.length - 1 - tailBlocks.length);
  const middle =
    omittedCount > 0
      ? `\n\n> _[${omittedCount} intermediate turn(s) omitted to stay within maxRawChars=${maxRawChars}]_\n\n`
      : "\n\n---\n\n";

  const combined = `${header}\n\n${firstTurnBlock}${middle}${tailBlocks.join("\n\n---\n\n")}`;
  return combined.length <= maxRawChars ? combined : combined.slice(0, maxRawChars);
}

export function buildCompactionInvocation(params: {
  harness: NativeCompactionHarnessId;
  model?: string;
  prompt: string;
}): CompactionInvocation {
  const model = params.model?.trim();

  if (params.harness === "codex") {
    const args = ["exec"];
    if (model) {
      args.push("-c", `model="${model}"`);
    }
    args.push("-");
    return { harness: "codex", command: "codex", args, stdin: params.prompt };
  }

  if (params.harness === "claude") {
    const args = ["-p"];
    if (model) {
      args.push("--model", model);
    }
    return { harness: "claude", command: "claude", args, stdin: params.prompt };
  }

  const args = ["-p"];
  if (model) {
    args.push("--model", model);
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

  constructor(options: {
    config: MetaRelayConfig;
    roots?: RelaySessionRoots;
    executor?: RelayExecutor;
    health?: HarnessHealthTracker;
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
    keepRecentTurns?: number;
    timeoutMs?: number;
  }): Promise<RelayExtractResult> {
    const mode = opts.mode ?? this.config.relay.mode;
    const { session, turns } = await extractSessionTurns(
      opts.harness,
      opts.sessionId,
      this.roots,
    );

    if (mode === "raw") {
      const content = renderRawRelay(session, turns, this.config.relay.maxRawChars);
      return {
        session,
        mode: "raw",
        cached: false,
        content,
        turnCount: turns.length,
        charCount: content.length,
        tokenCount: countTokens(content),
        tokenCountExact: isExactGptTokenCount(session.harness, undefined),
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

    if (turns.length <= keepRecent) {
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
        compactionHarness: chosenHarness,
        ...(chosenModel ? { compactionModel: chosenModel } : {}),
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
          compactionHarness: chosenHarness,
          ...(chosenModel ? { compactionModel: chosenModel } : {}),
        };
      }
    } catch {
      // Cache miss
    }

    const invocation = buildCompactionInvocation({
      harness: chosenHarness,
      model: chosenModel || undefined,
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
      `AI Compacted via ${chosenHarness}${chosenModel ? `/${chosenModel}` : ""}`,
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
      compactionHarness: chosenHarness,
      ...(chosenModel ? { compactionModel: chosenModel } : {}),
    };
  }
}

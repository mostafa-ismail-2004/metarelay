import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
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

export interface CompactionInvocation {
  harness: Exclude<RelayCompactionHarness, "auto">;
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
  compactionHarness?: Exclude<RelayCompactionHarness, "auto">;
  compactionModel?: string;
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
  harness: Exclude<RelayCompactionHarness, "auto">;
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

  if (params.harness === "agy") {
    const args = ["-p"];
    if (model) {
      args.push("--model", model);
    }
    return { harness: "agy", command: "agy", args, stdin: params.prompt };
  }

  const args = ["agent", "--local"];
  if (model) {
    args.push("--model", model);
  }
  args.push("-m", params.prompt);
  return { harness: "openclaw", command: "openclaw", args };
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

  constructor(options: {
    config: MetaRelayConfig;
    roots?: RelaySessionRoots;
    executor?: RelayExecutor;
  }) {
    this.config = options.config;
    this.roots = options.roots;
    this.executor = options.executor ?? defaultRelayExecutor;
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

  resolveCompactionHarness(
    override?: RelayCompactionHarness,
  ): Exclude<RelayCompactionHarness, "auto"> {
    const requested = override ?? this.config.relay.compactionHarness;
    if (requested !== "auto") return requested;
    return this.config.defaultWorkflowHarness;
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
      };
    }

    const keepRecent = Math.max(
      0,
      opts.keepRecentTurns ?? this.config.relay.keepRecentTurns,
    );
    const resolvedHarness = this.resolveCompactionHarness(opts.compactionHarness);
    const model = (opts.compactionModel ?? this.config.relay.compactionModel).trim();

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
        compactionHarness: resolvedHarness,
        ...(model ? { compactionModel: model } : {}),
      };
    }

    const cacheKey = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          harness: session.harness,
          sessionId: session.sessionId,
          mtimeMs: session.mtimeMs,
          compactionHarness: resolvedHarness,
          model,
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
          compactionHarness: resolvedHarness,
          ...(model ? { compactionModel: model } : {}),
        };
      }
    } catch {
      // Cache miss
    }

    const splitIndex = Math.max(0, turns.length - keepRecent);
    const olderTurns = turns.slice(0, splitIndex);
    const recentTurns = turns.slice(splitIndex);

    const prompt = buildCompactionPrompt(session, olderTurns);
    const invocation = buildCompactionInvocation({
      harness: resolvedHarness,
      model: model || undefined,
      prompt,
    });

    const result = await this.executor(invocation, opts.timeoutMs ?? 180_000);
    if (result.exitCode !== 0 || !result.output.trim()) {
      throw new Error(
        `AI compaction via "${resolvedHarness}" failed (exit ${result.exitCode ?? "null"}): ${result.output || "no output"}`,
      );
    }

    const header = formatSessionHeader(
      session,
      `AI Compacted via ${resolvedHarness}${model ? `/${model}` : ""}`,
    );
    const parts = [
      header,
      "",
      result.output.trim(),
    ];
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
      compactionHarness: resolvedHarness,
      compactionModel: model,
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
      compactionHarness: resolvedHarness,
      ...(model ? { compactionModel: model } : {}),
    };
  }
}

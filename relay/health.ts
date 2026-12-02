import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";

export const NATIVE_COMPACTION_HARNESSES = ["codex", "claude", "agy"] as const;
export type NativeCompactionHarnessId = (typeof NATIVE_COMPACTION_HARNESSES)[number];

export type HarnessHealthStatus =
  | "ready"
  | "not_installed"
  | "auth_required"
  | "quota_exhausted"
  | "error";

export interface HarnessHealthReport {
  id: NativeCompactionHarnessId;
  label: string;
  provider: string;
  status: HarnessHealthStatus;
  models: string[];
  reason?: string;
  fixHint?: string;
  cooldownUntil?: string;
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

interface CooldownEntry {
  kind: "quota_exhausted" | "auth_required" | "error";
  detail: string;
  cooldownUntilMs?: number;
  recordedAtMs: number;
}

type CooldownMap = Partial<Record<NativeCompactionHarnessId, CooldownEntry>>;

const DEFAULT_PROBE_TIMEOUT_MS = 4_000;
const DEFAULT_QUOTA_COOLDOWN_MS = 15 * 60_000;

const HARNESS_META: Record<
  NativeCompactionHarnessId,
  { label: string; provider: string }
> = {
  codex: { label: "Codex CLI", provider: "OpenAI / ChatGPT" },
  claude: { label: "Claude Code", provider: "Anthropic" },
  agy: { label: "Antigravity", provider: "Google" },
};

export function classifyHarnessFailure(
  output: string,
): "quota_exhausted" | "auth_required" | "error" {
  const lower = output.toLowerCase();
  if (
    /\b429\b|insufficient_quota|quota[_\s-]*exceeded|usage[_\s-]*limit|rate[_\s-]*limit|credit[_\s-]*balance|too many requests|hit your limit/i.test(
      lower,
    )
  ) {
    return "quota_exhausted";
  }
  if (
    /\b401\b|unauthorized|not logged in|login required|token expired|re-authenticate|could not authenticate|run `claude`.*\/login|codex login/i.test(
      lower,
    )
  ) {
    return "auth_required";
  }
  return "error";
}

async function defaultProbeRunner(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<ProbeCommandResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: ProbeCommandResult) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    child.stdout.on("data", (d: Buffer) => stdoutChunks.push(d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => stderrChunks.push(d.toString("utf8")));

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish({
        exitCode: 124,
        stdout: stdoutChunks.join(""),
        stderr: stderrChunks.join("") || "Probe timed out",
        errorCode: "ETIMEDOUT",
      });
    }, timeoutMs);

    child.once("error", (err) => {
      clearTimeout(timer);
      finish({
        exitCode: null,
        stdout: "",
        stderr: err.message,
        errorCode: (err as NodeJS.ErrnoException).code,
      });
    });

    child.once("close", (code) => {
      clearTimeout(timer);
      finish({
        exitCode: code,
        stdout: stdoutChunks.join(""),
        stderr: stderrChunks.join(""),
      });
    });
  });
}

function parseAgyModels(output: string): string[] {
  const models: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^fetching /i.test(trimmed)) continue;
    const [id] = trimmed.split(/\s+/);
    if (id) models.push(id);
  }
  return models;
}

function parseClaudeAuth(output: string): { loggedIn: boolean; subscription?: string } | null {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(output.slice(start, end + 1)) as Record<string, unknown>;
    return {
      loggedIn: Boolean(parsed.loggedIn),
      subscription:
        typeof parsed.subscriptionType === "string" ? parsed.subscriptionType : undefined,
    };
  } catch {
    return null;
  }
}

export class HarnessHealthTracker {
  readonly stateFile: string;
  private readonly runner: ProbeRunner;
  private readonly now: () => number;

  constructor(options: {
    stateFile: string;
    runner?: ProbeRunner;
    now?: () => number;
  }) {
    this.stateFile = path.resolve(options.stateFile);
    this.runner = options.runner ?? defaultProbeRunner;
    this.now = options.now ?? (() => Date.now());
  }

  private async readState(): Promise<CooldownMap> {
    try {
      const raw = await fsp.readFile(this.stateFile, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as CooldownMap;
      }
      return {};
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return {};
      }
      return {};
    }
  }

  private async writeState(state: CooldownMap): Promise<void> {
    await fsp.mkdir(path.dirname(this.stateFile), { recursive: true });
    const tmp = `${this.stateFile}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
    await fsp.rename(tmp, this.stateFile);
  }

  async recordFailure(
    id: NativeCompactionHarnessId,
    kind: "quota_exhausted" | "auth_required" | "error",
    detail: string,
    cooldownMs = DEFAULT_QUOTA_COOLDOWN_MS,
  ): Promise<void> {
    const state = await this.readState();
    const nowMs = this.now();
    state[id] = {
      kind,
      detail: detail.slice(0, 300),
      ...(kind === "quota_exhausted" ? { cooldownUntilMs: nowMs + cooldownMs } : {}),
      recordedAtMs: nowMs,
    };
    await this.writeState(state);
  }

  async clearCooldown(id: NativeCompactionHarnessId): Promise<void> {
    const state = await this.readState();
    if (id in state) {
      delete state[id];
      await this.writeState(state);
    }
  }

  private async probeSingle(id: NativeCompactionHarnessId): Promise<HarnessHealthReport> {
    const meta = HARNESS_META[id];
    const checkedAt = new Date(this.now()).toISOString();

    if (id === "codex") {
      const res = await this.runner("codex", ["login", "status"], DEFAULT_PROBE_TIMEOUT_MS);
      if (res.errorCode === "ENOENT") {
        return {
          id,
          ...meta,
          status: "not_installed",
          models: [],
          reason: "codex binary not found on PATH",
          fixHint: "Install Codex CLI",
          checkedAt,
        };
      }
      const combined = `${res.stdout}\n${res.stderr}`.trim();
      if (res.exitCode === 0 && /logged in/i.test(combined)) {
        return {
          id,
          ...meta,
          status: "ready",
          models: ["default"],
          reason: combined,
          checkedAt,
        };
      }
      return {
        id,
        ...meta,
        status: "auth_required",
        models: [],
        reason: combined || "Codex CLI is not authenticated",
        fixHint: "Run `codex login`",
        checkedAt,
      };
    }

    if (id === "claude") {
      const res = await this.runner("claude", ["auth", "status"], DEFAULT_PROBE_TIMEOUT_MS);
      if (res.errorCode === "ENOENT") {
        return {
          id,
          ...meta,
          status: "not_installed",
          models: [],
          reason: "claude binary not found on PATH",
          fixHint: "Install Claude Code CLI",
          checkedAt,
        };
      }
      const auth = parseClaudeAuth(`${res.stdout}\n${res.stderr}`);
      if (res.exitCode === 0 && auth?.loggedIn) {
        return {
          id,
          ...meta,
          status: "ready",
          models: ["default", "sonnet", "opus", "haiku"],
          reason: auth.subscription
            ? `Logged in (${auth.subscription})`
            : "Authenticated",
          checkedAt,
        };
      }
      return {
        id,
        ...meta,
        status: "auth_required",
        models: [],
        reason: res.stderr.trim() || "Claude Code is not logged in",
        fixHint: "Run `claude` and execute `/login`",
        checkedAt,
      };
    }

    // agy
    const res = await this.runner("agy", ["models"], DEFAULT_PROBE_TIMEOUT_MS);
    if (res.errorCode === "ENOENT") {
      return {
        id,
        ...meta,
        status: "not_installed",
        models: [],
        reason: "agy binary not found on PATH",
        fixHint: "Install Antigravity CLI (`agy`)",
        checkedAt,
      };
    }
    const models = parseAgyModels(res.stdout);
    if (res.exitCode === 0 && models.length > 0) {
      return {
        id,
        ...meta,
        status: "ready",
        models,
        reason: `${models.length} models available`,
        checkedAt,
      };
    }
    return {
      id,
      ...meta,
      status: "auth_required",
      models: [],
      reason: res.stderr.trim() || res.stdout.trim() || "Antigravity CLI authentication required",
      fixHint: "Sign in to Antigravity CLI",
      checkedAt,
    };
  }

  async probeAll(): Promise<HarnessHealthReport[]> {
    const [rawReports, cooldowns] = await Promise.all([
      Promise.all(NATIVE_COMPACTION_HARNESSES.map((id) => this.probeSingle(id))),
      this.readState(),
    ]);

    const nowMs = this.now();
    let mutated = false;
    const reports = rawReports.map((report): HarnessHealthReport => {
      const entry = cooldowns[report.id];
      if (!entry) return report;

      if (entry.kind === "quota_exhausted" && entry.cooldownUntilMs !== undefined) {
        if (entry.cooldownUntilMs <= nowMs) {
          delete cooldowns[report.id];
          mutated = true;
          return report;
        }
        // Auth / not-installed errors from live probe take precedence over older quota cooldowns
        if (report.status !== "ready") {
          return report;
        }
        const minsLeft = Math.max(1, Math.ceil((entry.cooldownUntilMs - nowMs) / 60_000));
        return {
          ...report,
          status: "quota_exhausted",
          reason: `Quota exhausted (${minsLeft}m cooldown remaining): ${entry.detail}`,
          fixHint: "Switch to another ready harness or reset cooldown manually",
          cooldownUntil: new Date(entry.cooldownUntilMs).toISOString(),
        };
      }
      return report;
    });

    if (mutated) {
      await this.writeState(cooldowns);
    }

    return reports;
  }
}

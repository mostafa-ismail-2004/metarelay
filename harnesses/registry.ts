import { hasMcpEntry } from "./mcp-entry.js";
import { parseCursorModelOptions } from "./cursor-models.js";
import { codexExecution, claudeExecution, antigravityExecution, cursorExecution, opencodeExecution } from "./execution.js";
import { harnessErrorMessage, runHarnessProcess } from "./process.js";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import {
  antigravitySessionAdapter,
  claudeSessionAdapter,
  codexSessionAdapter,
  cursorSessionAdapter,
  hermesSessionAdapter,
  openclawSessionAdapter,
  opencodeSessionAdapter,
  vscodeSessionAdapter,
} from "./sessions.js";
import {
  DEFAULT_THINKING_EFFORT,
  THINKING_EFFORT_ORDER,
  type CompactionInvocation,
  type DetectedHarness,
  type HarnessAdapter,
  type HarnessCompactionAdapter,
  type HarnessHealthReport,
  type HarnessHealthStatus,
  type HarnessId,
  type HarnessModelOption,
  type HarnessProbeContext,
  type HarnessSessionAdapter,
  type HarnessSyncResult,
  type ProbeCommandResult,
  type ProbeRunner,
  type UnifiedHarnessStatus,
} from "./types.js";

const DEFAULT_PROBE_TIMEOUT_MS = 4_000;
const MODEL_DISCOVERY_TIMEOUT_MS = 20_000;

export async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  let mode: number | undefined;
  try {
    const stat = await fsp.stat(filePath);
    mode = stat.mode & 0o777;
  } catch {
    // new file
  }
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, content, { encoding: "utf8", ...(mode ? { mode } : {}) });
  if (mode) {
    await fsp.chmod(tmp, mode);
  }
  await fsp.rename(tmp, filePath);
}

async function readJsonObject(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    // An empty config file (e.g. VS Code's untouched mcp.json) means "no settings yet".
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Surgically upserts `[mcp_servers.metarelay]` with `url = "<mcpUrl>"` in Codex's config.toml
 * without touching any other sections or comments.
 */
export function upsertCodexToml(
  content: string,
  mcpUrl: string,
): { next: string; changed: boolean } {
  const desiredUrlLine = `url = "${mcpUrl}"`;
  const lines = content.split(/\r?\n/);
  const headerRegex = /^\s*\[mcp_servers\.metarelay\]\s*$/;
  const anySectionRegex = /^\s*\[/;

  const startIdx = lines.findIndex((line) => headerRegex.test(line));
  if (startIdx === -1) {
    const trimmedEnd = content.replace(/\s*$/, "");
    const prefix = trimmedEnd.length > 0 ? `${trimmedEnd}\n\n` : "";
    const next = `${prefix}[mcp_servers.metarelay]\n${desiredUrlLine}\n`;
    return { next, changed: next !== content };
  }

  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (anySectionRegex.test(lines[i])) {
      endIdx = i;
      break;
    }
  }

  let foundUrl = false;
  for (let i = startIdx + 1; i < endIdx; i++) {
    if (/^\s*url\s*=/.test(lines[i])) {
      lines[i] = desiredUrlLine;
      foundUrl = true;
      break;
    }
  }
  if (!foundUrl) {
    lines.splice(startIdx + 1, 0, desiredUrlLine);
  }

  const next = lines.join("\n").replace(/\n*$/, "\n");
  return { next, changed: next !== content };
}

function vscodeLikeUserDir(appName: string, homeDir: string): string {
  const customHome = homeDir !== os.homedir();
  if (process.platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", appName, "User");
  }
  if (process.platform === "win32") {
    const appData =
      !customHome && process.env.APPDATA
        ? process.env.APPDATA
        : path.join(homeDir, "AppData", "Roaming");
    return path.join(appData, appName, "User");
  }
  const configHome =
    !customHome && process.env.XDG_CONFIG_HOME
      ? process.env.XDG_CONFIG_HOME
      : path.join(homeDir, ".config");
  return path.join(configHome, appName, "User");
}

function xdgDataDir(appName: string, homeDir: string): string {
  const customHome = homeDir !== os.homedir();
  const dataHome =
    !customHome && process.env.XDG_DATA_HOME
      ? process.env.XDG_DATA_HOME
      : path.join(homeDir, ".local", "share");
  return path.join(dataHome, appName);
}

function xdgConfigDir(appName: string, homeDir: string): string {
  const customHome = homeDir !== os.homedir();
  const configHome =
    !customHome && process.env.XDG_CONFIG_HOME
      ? process.env.XDG_CONFIG_HOME
      : path.join(homeDir, ".config");
  return path.join(configHome, appName);
}

function getNestedRecord(
  root: Record<string, unknown> | null,
  keys: readonly string[],
): Record<string, unknown> | null {
  let cur: Record<string, unknown> | null = root;
  for (const k of keys) {
    const next = cur?.[k];
    if (!next || typeof next !== "object" || Array.isArray(next)) return null;
    cur = next as Record<string, unknown>;
  }
  return cur;
}

function ensureNestedRecord(
  root: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  let cur = root;
  for (const k of keys) {
    const existing = cur[k];
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      cur[k] = {};
    }
    cur = cur[k] as Record<string, unknown>;
  }
  return cur;
}

async function checkYamlMcpSynced(
  configPath: string,
  containerKey: string,
  expectedEntry: Record<string, unknown>,
): Promise<boolean> {
  if (!fs.existsSync(configPath)) return false;
  try {
    const raw = await fsp.readFile(configPath, "utf8");
    const parsed = YAML.parse(raw) as unknown;
    const servers = getNestedRecord(
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null,
      [containerKey],
    );
    const entry = getNestedRecord(servers, ["metarelay"]);
    if (!entry) return false;
    return Object.entries(expectedEntry).every(([k, v]) => entry[k] === v);
  } catch {
    return false;
  }
}

async function syncYamlMcpConfig(options: {
  id: HarnessId;
  name: string;
  configPath: string;
  containerKey: string;
  entry: Record<string, unknown>;
}): Promise<HarnessSyncResult> {
  const detected =
    fs.existsSync(options.configPath) || fs.existsSync(path.dirname(options.configPath));
  if (!detected) {
    return {
      id: options.id,
      name: options.name,
      configPath: options.configPath,
      detected: false,
      synced: false,
      changed: false,
    };
  }
  try {
    const raw = fs.existsSync(options.configPath)
      ? await fsp.readFile(options.configPath, "utf8")
      : "";
    const parsedRaw = raw.trim() ? (YAML.parse(raw) as unknown) : {};
    const parsed =
      parsedRaw && typeof parsedRaw === "object" && !Array.isArray(parsedRaw)
        ? (parsedRaw as Record<string, unknown>)
        : {};
    const servers = ensureNestedRecord(parsed, [options.containerKey]);
    const prev = getNestedRecord(servers, ["metarelay"]);
    const alreadySynced =
      prev !== null &&
      Object.entries(options.entry).every(([k, v]) => prev[k] === v);
    if (alreadySynced) {
      return {
        id: options.id,
        name: options.name,
        configPath: options.configPath,
        detected: true,
        synced: true,
        changed: false,
      };
    }
    servers.metarelay = { ...options.entry };
    await atomicWriteFile(options.configPath, YAML.stringify(parsed));
    return {
      id: options.id,
      name: options.name,
      configPath: options.configPath,
      detected: true,
      synced: true,
      changed: true,
    };
  } catch (err) {
    return {
      id: options.id,
      name: options.name,
      configPath: options.configPath,
      detected: true,
      synced: false,
      changed: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function syncJsonConfig(options: {
  id: HarnessId;
  name: string;
  configPath: string;
  detectDir?: string;
  apply: (obj: Record<string, unknown>) => boolean;
}): Promise<HarnessSyncResult> {
  const detected =
    fs.existsSync(options.configPath) ||
    (options.detectDir ? fs.existsSync(options.detectDir) : false);
  if (!detected) {
    return {
      id: options.id,
      name: options.name,
      configPath: options.configPath,
      detected: false,
      synced: false,
      changed: false,
    };
  }

  try {
    const raw = fs.existsSync(options.configPath)
      ? await fsp.readFile(options.configPath, "utf8")
      : "{}";
    // An empty config file (e.g. VS Code's untouched mcp.json) means "no settings yet".
    const parsed = ((raw.trim() ? JSON.parse(raw) : {}) ?? {}) as Record<string, unknown>;
    const changed = options.apply(parsed);
    if (changed) {
      await atomicWriteFile(options.configPath, JSON.stringify(parsed, null, 2) + "\n");
    }
    return {
      id: options.id,
      name: options.name,
      configPath: options.configPath,
      detected: true,
      synced: true,
      changed,
    };
  } catch (err) {
    return {
      id: options.id,
      name: options.name,
      configPath: options.configPath,
      detected: true,
      synced: false,
      changed: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function defaultProbeRunner(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<ProbeCommandResult> {
  return runHarnessProcess({ command, args }, timeoutMs);
}

export async function probeCompactionHarness(
  adapter: HarnessAdapter & { compaction: HarnessCompactionAdapter },
  ctx: HarnessProbeContext,
): Promise<HarnessHealthReport> {
  try {
    return await adapter.compaction.probeAuth(ctx);
  } catch (error) {
    return {
      id: adapter.compaction.compactionId,
      label: adapter.label,
      provider: adapter.provider,
      status: "error",
      models: [],
      reason: harnessErrorMessage(error),
      checkedAt: new Date(ctx.now()).toISOString(),
    };
  }
}

function sortEffortLevels(raw: Iterable<unknown>): string[] {
  const allowed = new Set<string>(THINKING_EFFORT_ORDER);
  const found = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const norm = item.trim().toLowerCase();
    if (allowed.has(norm)) {
      found.add(norm);
    }
  }
  return THINKING_EFFORT_ORDER.filter((lvl) => found.has(lvl));
}

export function parseAgyModelOptions(output: string): HarnessModelOption[] {
  const byBase = new Map<
    string,
    { id: string; label?: string; efforts: Set<string>; effortModelIds: Record<string, string> }
  >();

  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^fetching /i.test(trimmed)) continue;
    const match = trimmed.match(/^(\S+)(?:\s+(.+))?$/);
    if (!match) continue;
    const rawId = match[1];
    const rawLabel = match[2]?.trim();
    if (!rawId || rawId.toLowerCase() === "default") continue;

    const effMatch = rawId.match(/^(.+)-(low|medium|high|xhigh|max)$/i);
    if (effMatch) {
      const baseId = effMatch[1];
      const effort = effMatch[2].toLowerCase();
      const baseLabel = rawLabel
        ? rawLabel.replace(/\s*\((low|medium|high|xhigh|max)\)\s*$/i, "").trim()
        : undefined;
      let entry = byBase.get(baseId);
      if (!entry) {
        entry = { id: baseId, label: baseLabel, efforts: new Set(), effortModelIds: {} };
        byBase.set(baseId, entry);
      }
      entry.efforts.add(effort);
      entry.effortModelIds[effort] = rawId;
    } else if (!byBase.has(rawId)) {
      byBase.set(rawId, {
        id: rawId,
        label: rawLabel,
        efforts: new Set(),
        effortModelIds: {},
      });
    }
  }

  return [...byBase.values()].map((entry) => ({
    id: entry.id,
    ...(entry.label ? { label: entry.label } : {}),
    effortLevels: sortEffortLevels(entry.efforts),
    ...(Object.keys(entry.effortModelIds).length > 0
      ? { effortModelIds: entry.effortModelIds }
      : {}),
  }));
}

export async function readCodexCachedModelOptions(
  homeDir = os.homedir(),
): Promise<HarnessModelOption[]> {
  try {
    const raw = await fsp.readFile(path.join(homeDir, ".codex", "models_cache.json"), "utf8");
    const parsed = JSON.parse(raw) as {
      models?: Array<{
        slug?: unknown;
        display_name?: unknown;
        visibility?: unknown;
        supported_reasoning_levels?: Array<{ effort?: unknown }>;
      }>;
    };
    if (!Array.isArray(parsed.models)) return [];
    const seen = new Set<string>();
    const out: HarnessModelOption[] = [];
    for (const m of parsed.models) {
      if (typeof m?.slug !== "string") continue;
      const slug = m.slug.trim();
      if (!slug || slug.toLowerCase() === "default") continue;
      if (m.visibility === "hide") continue;
      if (seen.has(slug)) continue;
      seen.add(slug);
      const effortLevels = Array.isArray(m.supported_reasoning_levels)
        ? sortEffortLevels(m.supported_reasoning_levels.map((r) => r?.effort))
        : [];
      out.push({
        id: slug,
        ...(typeof m.display_name === "string" && m.display_name.trim()
          ? { label: m.display_name.trim() }
          : {}),
        effortLevels,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export async function readClaudeCachedModelOptions(
  homeDir = os.homedir(),
): Promise<HarnessModelOption[]> {
  const fallback: HarnessModelOption[] = [
    { id: "sonnet", label: "Sonnet", effortLevels: ["low", "medium", "high"] },
    { id: "opus", label: "Opus", effortLevels: ["low", "medium", "high"] },
    { id: "haiku", label: "Haiku", effortLevels: ["low", "medium", "high"] },
  ];
  const catalogDir = path.join(homeDir, ".claude", "cache", "model-catalog");
  try {
    const entries = await fsp.readdir(catalogDir, { withFileTypes: true });
    const jsonFiles: Array<{ fullPath: string; mtimeMs: number }> = [];
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
      const fullPath = path.join(catalogDir, ent.name);
      const stat = await fsp.stat(fullPath).catch(() => null);
      if (stat) jsonFiles.push({ fullPath, mtimeMs: stat.mtimeMs });
    }
    if (jsonFiles.length === 0) return fallback;
    jsonFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const raw = await fsp.readFile(jsonFiles[0].fullPath, "utf8");
    const parsed = JSON.parse(raw) as {
      catalog?: {
        config?: {
          models?: Array<{
            id?: unknown;
            name?: unknown;
            section?: unknown;
            runtime?: { effort_levels?: unknown[] };
          }>;
        };
      };
    };
    const items = parsed?.catalog?.config?.models;
    if (!Array.isArray(items) || items.length === 0) return fallback;

    const mainOpts: HarnessModelOption[] = [];
    const otherOpts: HarnessModelOption[] = [];
    const seen = new Set<string>();
    for (const m of items) {
      if (typeof m?.id !== "string") continue;
      const id = m.id.trim();
      if (!id || id.toLowerCase() === "default" || seen.has(id)) continue;
      seen.add(id);
      const opt: HarnessModelOption = {
        id,
        ...(typeof m.name === "string" && m.name.trim() ? { label: m.name.trim() } : {}),
        effortLevels: Array.isArray(m.runtime?.effort_levels)
          ? sortEffortLevels(m.runtime.effort_levels)
          : [],
      };
      if (m.section === "main") {
        mainOpts.push(opt);
      } else {
        otherOpts.push(opt);
      }
    }
    const merged = [...mainOpts, ...otherOpts];
    return merged.length > 0 ? merged : fallback;
  } catch {
    return fallback;
  }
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

const codexAdapter: HarnessAdapter = {
  execution: codexExecution,
  id: "codex",
  name: "Codex",
  label: "Codex CLI",
  provider: "OpenAI / ChatGPT",
  defaultConfigPath: (homeDir) => path.join(homeDir, ".codex", "config.toml"),
  defaultSessionRoot: (homeDir) => path.join(homeDir, ".codex", "sessions"),
  detectConfig: (configPath) =>
    fs.existsSync(configPath) || fs.existsSync(path.dirname(configPath)),
  checkSynced: async (configPath, mcpUrl) => {
    if (!fs.existsSync(configPath)) return false;
    try {
      const raw = await fsp.readFile(configPath, "utf8");
      return !upsertCodexToml(raw, mcpUrl).changed;
    } catch {
      return false;
    }
  },
  mcpEntry: { format: "toml", keys: ["mcp_servers", "metarelay"] },
  globalInstructions: { path: (homeDir) => path.join(homeDir, ".codex", "AGENTS.md") },
  syncConfig: async (configPath, mcpUrl) => {
    const detected = fs.existsSync(configPath) || fs.existsSync(path.dirname(configPath));
    if (!detected) {
      return {
        id: "codex",
        name: "Codex",
        configPath,
        detected: false,
        synced: false,
        changed: false,
      };
    }
    try {
      const raw = fs.existsSync(configPath) ? await fsp.readFile(configPath, "utf8") : "";
      const { next, changed } = upsertCodexToml(raw, mcpUrl);
      if (changed) {
        await atomicWriteFile(configPath, next);
      }
      return {
        id: "codex",
        name: "Codex",
        configPath,
        detected: true,
        synced: true,
        changed,
      };
    } catch (err) {
      return {
        id: "codex",
        name: "Codex",
        configPath,
        detected: true,
        synced: false,
        changed: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
  compaction: {
    compactionId: "codex",
    probeAuth: async (ctx): Promise<HarnessHealthReport> => {
      const checkedAt = new Date(ctx.now()).toISOString();
      const res = await ctx.runner("codex", ["login", "status"], DEFAULT_PROBE_TIMEOUT_MS);
      if (res.errorCode === "ENOENT") {
        return {
          id: "codex",
          label: "Codex CLI",
          provider: "OpenAI / ChatGPT",
          status: "not_installed",
          models: [],
          reason: "codex binary not found on PATH",
          fixHint: "Install Codex CLI",
          checkedAt,
        };
      }
      const combined = `${res.stdout}\n${res.stderr}`.trim();
      if (res.exitCode === 0 && /logged in/i.test(combined)) {
        const modelOptions = await readCodexCachedModelOptions(ctx.homeDir);
        return {
          id: "codex",
          label: "Codex CLI",
          provider: "OpenAI / ChatGPT",
          status: "ready",
          models: modelOptions.map((m) => m.id),
          modelOptions,
          reason: combined,
          checkedAt,
        };
      }
      return {
        id: "codex",
        label: "Codex CLI",
        provider: "OpenAI / ChatGPT",
        status: "auth_required",
        models: [],
        reason: combined || "Codex CLI is not authenticated",
        fixHint: "Run `codex login`",
        checkedAt,
      };
    },
    buildInvocation: ({ model, effort, prompt }): CompactionInvocation => {
      const args = ["exec"];
      if (model) {
        args.push("-c", `model="${model}"`);
      }
      args.push("-c", `model_reasoning_effort="${effort}"`, "-");
      return { harness: "codex", command: "codex", args, stdin: prompt };
    },
  },
  sessions: codexSessionAdapter,
};

const claudeAdapter: HarnessAdapter = {
  execution: claudeExecution,
  id: "claude",
  name: "Claude Code",
  label: "Claude Code",
  provider: "Anthropic",
  defaultConfigPath: (homeDir) => path.join(homeDir, ".claude.json"),
  defaultSessionRoot: (homeDir) => path.join(homeDir, ".claude", "projects"),
  detectConfig: (configPath) =>
    fs.existsSync(configPath) ||
    fs.existsSync(path.join(path.dirname(configPath), ".claude")),
  checkSynced: async (configPath, mcpUrl) => {
    if (!fs.existsSync(configPath)) return false;
    const obj = await readJsonObject(configPath);
    const servers =
      obj?.mcpServers && typeof obj.mcpServers === "object" && !Array.isArray(obj.mcpServers)
        ? (obj.mcpServers as Record<string, unknown>)
        : null;
    const entry =
      servers?.metarelay &&
      typeof servers.metarelay === "object" &&
      !Array.isArray(servers.metarelay)
        ? (servers.metarelay as Record<string, unknown>)
        : null;
    return entry?.type === "http" && entry?.url === mcpUrl;
  },
  mcpEntry: { format: "json", keys: ["mcpServers", "metarelay"] },
  globalInstructions: { path: (homeDir) => path.join(homeDir, ".claude", "CLAUDE.md") },
  syncConfig: (configPath, mcpUrl) =>
    syncJsonConfig({
      id: "claude",
      name: "Claude Code",
      configPath,
      // Same rule as detectConfig: the harness folder counts even before its config file exists.
      detectDir: path.join(path.dirname(configPath), ".claude"),
      apply: (obj) => {
        const servers =
          obj.mcpServers && typeof obj.mcpServers === "object" && !Array.isArray(obj.mcpServers)
            ? (obj.mcpServers as Record<string, unknown>)
            : {};
        const prev = servers.metarelay as Record<string, unknown> | undefined;
        const next = { type: "http", url: mcpUrl };
        if (prev?.type === next.type && prev?.url === next.url) {
          return false;
        }
        servers.metarelay = next;
        obj.mcpServers = servers;
        return true;
      },
    }),
  compaction: {
    compactionId: "claude",
    probeAuth: async (ctx): Promise<HarnessHealthReport> => {
      const checkedAt = new Date(ctx.now()).toISOString();
      const res = await ctx.runner("claude", ["auth", "status"], DEFAULT_PROBE_TIMEOUT_MS);
      if (res.errorCode === "ENOENT") {
        return {
          id: "claude",
          label: "Claude Code",
          provider: "Anthropic",
          status: "not_installed",
          models: [],
          reason: "claude binary not found on PATH",
          fixHint: "Install Claude Code CLI",
          checkedAt,
        };
      }
      const auth = parseClaudeAuth(`${res.stdout}\n${res.stderr}`);
      if (res.exitCode === 0 && auth?.loggedIn) {
        const modelOptions = await readClaudeCachedModelOptions(ctx.homeDir);
        return {
          id: "claude",
          label: "Claude Code",
          provider: "Anthropic",
          status: "ready",
          models: modelOptions.map((m) => m.id),
          modelOptions,
          reason: auth.subscription
            ? `Logged in (${auth.subscription})`
            : "Authenticated",
          checkedAt,
        };
      }
      return {
        id: "claude",
        label: "Claude Code",
        provider: "Anthropic",
        status: "auth_required",
        models: [],
        reason: res.stderr.trim() || "Claude Code is not logged in",
        fixHint: "Run `claude` and execute `/login`",
        checkedAt,
      };
    },
    buildInvocation: ({ model, effort, prompt }): CompactionInvocation => {
      const args = ["-p"];
      if (model) {
        args.push("--model", model);
      }
      args.push("--effort", effort);
      return { harness: "claude", command: "claude", args, stdin: prompt };
    },
  },
  sessions: claudeSessionAdapter,
};

const openclawAdapter: HarnessAdapter = {
  id: "openclaw",
  name: "OpenClaw",
  label: "OpenClaw",
  provider: "Local Gateway",
  defaultConfigPath: (homeDir) => path.join(homeDir, ".openclaw", "openclaw.json"),
  defaultSessionRoot: (homeDir) => path.join(homeDir, ".openclaw", "agents"),
  detectConfig: (configPath) =>
    fs.existsSync(configPath) || fs.existsSync(path.dirname(configPath)),
  checkSynced: async (configPath, mcpUrl) => {
    if (!fs.existsSync(configPath)) return false;
    const obj = await readJsonObject(configPath);
    const mcp =
      obj?.mcp && typeof obj.mcp === "object" && !Array.isArray(obj.mcp)
        ? (obj.mcp as Record<string, unknown>)
        : null;
    const servers =
      mcp?.servers && typeof mcp.servers === "object" && !Array.isArray(mcp.servers)
        ? (mcp.servers as Record<string, unknown>)
        : null;
    const entry =
      servers?.metarelay &&
      typeof servers.metarelay === "object" &&
      !Array.isArray(servers.metarelay)
        ? (servers.metarelay as Record<string, unknown>)
        : null;
    return entry?.transport === "streamable-http" && entry?.url === mcpUrl;
  },
  mcpEntry: { format: "json", keys: ["mcp", "servers", "metarelay"] },
  globalInstructions: { path: (homeDir) => path.join(homeDir, ".openclaw", "workspace", "AGENTS.md") },
  syncConfig: (configPath, mcpUrl) =>
    syncJsonConfig({
      id: "openclaw",
      name: "OpenClaw",
      configPath,
      // Same rule as detectConfig: the harness folder counts even before its config file exists.
      detectDir: path.dirname(configPath),
      apply: (obj) => {
        const mcp =
          obj.mcp && typeof obj.mcp === "object" && !Array.isArray(obj.mcp)
            ? (obj.mcp as Record<string, unknown>)
            : {};
        const servers =
          mcp.servers && typeof mcp.servers === "object" && !Array.isArray(mcp.servers)
            ? (mcp.servers as Record<string, unknown>)
            : {};
        const prev = servers.metarelay as Record<string, unknown> | undefined;
        const next = { transport: "streamable-http", url: mcpUrl };
        if (prev?.transport === next.transport && prev?.url === next.url) {
          return false;
        }
        servers.metarelay = next;
        mcp.servers = servers;
        obj.mcp = mcp;
        return true;
      },
    }),
  probeCli: async (ctx) => {
    const checkedAt = new Date(ctx.now()).toISOString();
    const res = await ctx.runner("openclaw", ["--version"], DEFAULT_PROBE_TIMEOUT_MS);
    if (res.errorCode === "ENOENT") {
      return {
        status: "not_installed",
        reason: "openclaw binary not found on PATH",
        fixHint: "Install OpenClaw CLI",
        checkedAt,
      };
    }
    if (res.exitCode === 0) {
      const ver = res.stdout.trim().split(/\r?\n/)[0]?.trim();
      return {
        status: "ready",
        reason: ver ? `Installed (${ver})` : "Installed and available",
        checkedAt,
      };
    }
    return {
      status: "error",
      reason: res.stderr.trim() || res.stdout.trim() || "OpenClaw CLI check failed",
      checkedAt,
    };
  },
  sessions: openclawSessionAdapter,
};

const antigravityAdapter: HarnessAdapter = {
  execution: antigravityExecution,
  id: "antigravity",
  aliases: ["agy"],
  name: "Antigravity",
  label: "Antigravity",
  provider: "Google",
  defaultConfigPath: (homeDir) =>
    path.join(homeDir, ".gemini", "config", "mcp_config.json"),
  defaultSessionRoot: (homeDir) =>
    path.join(homeDir, ".gemini", "antigravity", "brain"),
  detectConfig: (configPath) =>
    fs.existsSync(configPath) || fs.existsSync(path.dirname(configPath)),
  checkSynced: async (configPath, mcpUrl) => {
    if (!fs.existsSync(configPath)) return false;
    const obj = await readJsonObject(configPath);
    const servers =
      obj?.mcpServers && typeof obj.mcpServers === "object" && !Array.isArray(obj.mcpServers)
        ? (obj.mcpServers as Record<string, unknown>)
        : null;
    const entry =
      servers?.metarelay &&
      typeof servers.metarelay === "object" &&
      !Array.isArray(servers.metarelay)
        ? (servers.metarelay as Record<string, unknown>)
        : null;
    return entry?.serverUrl === mcpUrl;
  },
  mcpEntry: { format: "json", keys: ["mcpServers", "metarelay"] },
  // Shared with Gemini CLI, which reads the same file.
  globalInstructions: { path: (homeDir) => path.join(homeDir, ".gemini", "GEMINI.md") },
  syncConfig: (configPath, mcpUrl) =>
    syncJsonConfig({
      id: "antigravity",
      name: "Antigravity",
      configPath,
      // Same rule as detectConfig: the harness folder counts even before its config file exists.
      detectDir: path.dirname(configPath),
      apply: (obj) => {
        const servers =
          obj.mcpServers && typeof obj.mcpServers === "object" && !Array.isArray(obj.mcpServers)
            ? (obj.mcpServers as Record<string, unknown>)
            : {};
        const prev = servers.metarelay as Record<string, unknown> | undefined;
        const next = { serverUrl: mcpUrl };
        if (prev?.serverUrl === next.serverUrl) {
          return false;
        }
        servers.metarelay = next;
        obj.mcpServers = servers;
        return true;
      },
    }),
  compaction: {
    compactionId: "agy",
    probeAuth: async (ctx): Promise<HarnessHealthReport> => {
      const checkedAt = new Date(ctx.now()).toISOString();
      const res = await ctx.runner("agy", ["models"], DEFAULT_PROBE_TIMEOUT_MS);
      if (res.errorCode === "ENOENT") {
        return {
          id: "agy",
          label: "Antigravity",
          provider: "Google",
          status: "not_installed",
          models: [],
          reason: "agy binary not found on PATH",
          fixHint: "Install Antigravity CLI (`agy`)",
          checkedAt,
        };
      }
      const modelOptions = parseAgyModelOptions(res.stdout);
      const models = modelOptions.map((m) => m.id);
      if (res.exitCode === 0) {
        return {
          id: "agy",
          label: "Antigravity",
          provider: "Google",
          status: "ready",
          models,
          modelOptions,
          reason: models.length > 0 ? `${models.length} models available` : "Authenticated",
          checkedAt,
        };
      }
      return {
        id: "agy",
        label: "Antigravity",
        provider: "Google",
        status: "auth_required",
        models: [],
        reason:
          res.stderr.trim() || res.stdout.trim() || "Antigravity CLI authentication required",
        fixHint: "Sign in to Antigravity CLI",
        checkedAt,
      };
    },
    buildInvocation: ({ model, effort, effortModelIds, prompt }): CompactionInvocation => {
      let resolvedModel = model;
      if (model && effortModelIds && Object.keys(effortModelIds).length > 0) {
        resolvedModel =
          effortModelIds[effort] ??
          effortModelIds[DEFAULT_THINKING_EFFORT] ??
          Object.values(effortModelIds)[0];
      }
      const args = ["-p"];
      if (resolvedModel) {
        args.push("--model", resolvedModel);
      }
      return { harness: "agy", command: "agy", args, stdin: prompt };
    },
  },
  sessions: antigravitySessionAdapter,
};

const cursorAdapter: HarnessAdapter = {
  execution: cursorExecution,
  id: "cursor",
  aliases: ["cursor-agent"],
  name: "Cursor",
  label: "Cursor",
  provider: "Cursor",
  defaultConfigPath: (homeDir) => path.join(homeDir, ".cursor", "mcp.json"),
  defaultSessionRoot: (homeDir) =>
    path.join(vscodeLikeUserDir("Cursor", homeDir), "globalStorage"),
  detectConfig: (configPath) =>
    fs.existsSync(configPath) || fs.existsSync(path.dirname(configPath)),
  checkSynced: async (configPath, mcpUrl) => {
    if (!fs.existsSync(configPath)) return false;
    const obj = await readJsonObject(configPath);
    const entry = getNestedRecord(obj, ["mcpServers", "metarelay"]);
    return entry?.url === mcpUrl;
  },
  mcpEntry: { format: "json", keys: ["mcpServers", "metarelay"] },
  // Cursor documents user rules only in its settings UI; an always-apply rule in the home-level
  // ~/.cursor/rules/ folder is what other tools (lean-ctx) rely on, and is harmless if ignored.
  globalInstructions: {
    path: (homeDir) => path.join(homeDir, ".cursor", "rules", "metarelay.mdc"),
    ownedFile: {
      render: (snippet) =>
        [
          "---",
          'description: "MetaRelay: shared memory, skills, and session relay through the metarelay MCP tools."',
          "globs: **/*",
          "alwaysApply: true",
          "---",
          "",
          snippet,
          "",
        ].join("\n"),
    },
  },
  syncConfig: (configPath, mcpUrl) =>
    syncJsonConfig({
      id: "cursor",
      name: "Cursor",
      configPath,
      // Same rule as detectConfig: the harness folder counts even before its config file exists.
      detectDir: path.dirname(configPath),
      apply: (obj) => {
        const servers = ensureNestedRecord(obj, ["mcpServers"]);
        const prev = getNestedRecord(servers, ["metarelay"]);
        if (prev?.url === mcpUrl) return false;
        servers.metarelay = { url: mcpUrl };
        return true;
      },
    }),
  compaction: {
    compactionId: "cursor",
    probeAuth: async (ctx): Promise<HarnessHealthReport> => {
      const checkedAt = new Date(ctx.now()).toISOString();
      const res = await ctx.runner("cursor-agent", ["status"], DEFAULT_PROBE_TIMEOUT_MS);
      if (res.errorCode === "ENOENT") {
        return {
          id: "cursor",
          label: "Cursor",
          provider: "Cursor",
          status: "not_installed",
          models: [],
          reason: "cursor-agent binary not found on PATH",
          fixHint: "Install Cursor Agent CLI (`agent` / `cursor-agent`)",
          checkedAt,
        };
      }
      const combined = `${res.stdout}\n${res.stderr}`.trim();
      if (res.exitCode === 0 && /login successful|logged in/i.test(combined)) {
        const modelsRes = await ctx.runner(
          "cursor-agent",
          ["--list-models"],
          MODEL_DISCOVERY_TIMEOUT_MS,
        );
        const modelOptions =
          modelsRes.exitCode === 0 ? parseCursorModelOptions(modelsRes.stdout) : [];
        const modelDiagnostic = `${modelsRes.stderr}\n${modelsRes.stdout}`.trim();
        if (modelsRes.exitCode !== 0 && /authentication required|not logged in|unauthenticated|invalid.{0,20}token|token.{0,20}expired/i.test(modelDiagnostic)) {
          return {
            id: "cursor",
            label: "Cursor",
            provider: "Cursor",
            status: "auth_required",
            models: [],
            reason: modelDiagnostic,
            fixHint: "Run `cursor-agent login` to refresh Cursor CLI authentication",
            checkedAt,
          };
        }
        const discoveryError = modelsRes.exitCode !== 0
          ? modelsRes.errorCode === "ETIMEDOUT"
            ? "Model discovery timed out after 20 seconds"
            : `Model discovery failed: ${modelsRes.stderr.trim() || modelsRes.stdout.trim() || `exit ${modelsRes.exitCode ?? "unknown"}`}`
          : modelOptions.length === 0
            ? "Cursor returned no recognized models"
            : undefined;
        return {
          id: "cursor",
          label: "Cursor",
          provider: "Cursor",
          status: "ready",
          models: modelOptions.map((m) => m.id),
          modelOptions,
          reason: discoveryError ? `Logged in. ${discoveryError}` : "Logged in",
          ...(discoveryError ? { fixHint: "Check `cursor-agent --list-models` in your terminal" } : {}),
          checkedAt,
        };
      }
      return {
        id: "cursor",
        label: "Cursor",
        provider: "Cursor",
        status: "auth_required",
        models: [],
        reason: combined || "Cursor Agent CLI authentication required",
        fixHint: "Run `cursor-agent login`",
        checkedAt,
      };
    },
    buildInvocation: ({ model, effort, effortModelIds, prompt }): CompactionInvocation => {
      const args = ["-p", "--mode", "ask"];
      let resolvedModel = model;
      if (model && effortModelIds && Object.keys(effortModelIds).length > 0) {
        resolvedModel = effortModelIds[effort];
        if (!resolvedModel) {
          throw new Error(`Cursor model "${model}" does not support thinking effort "${effort}".`);
        }
      }
      if (resolvedModel) args.push("--model", resolvedModel);
      return { harness: "cursor", command: "cursor-agent", args, stdin: prompt };
    },
  },
  sessions: cursorSessionAdapter,
};

const opencodeAdapter: HarnessAdapter = {
  execution: opencodeExecution,
  id: "opencode",
  name: "OpenCode",
  label: "OpenCode",
  provider: "OpenCode",
  defaultConfigPath: (homeDir) => path.join(xdgConfigDir("opencode", homeDir), "opencode.json"),
  defaultSessionRoot: (homeDir) => xdgDataDir("opencode", homeDir),
  detectConfig: (configPath) =>
    fs.existsSync(configPath) || fs.existsSync(path.dirname(configPath)),
  checkSynced: async (configPath, mcpUrl) => {
    if (!fs.existsSync(configPath)) return false;
    const obj = await readJsonObject(configPath);
    const entry = getNestedRecord(obj, ["mcp", "metarelay"]);
    return entry?.type === "remote" && entry?.url === mcpUrl;
  },
  mcpEntry: { format: "json", keys: ["mcp", "metarelay"] },
  globalInstructions: {
    path: (homeDir) => path.join(xdgConfigDir("opencode", homeDir), "AGENTS.md"),
    // OpenCode reads ~/.claude/CLAUDE.md only while its own global file is missing.
    mayCreate: (homeDir) => !fs.existsSync(path.join(homeDir, ".claude", "CLAUDE.md")),
    missingNote: "Not created: it would stop OpenCode from reading ~/.claude/CLAUDE.md, which already carries the snippet.",
  },
  syncConfig: (configPath, mcpUrl) =>
    syncJsonConfig({
      id: "opencode",
      name: "OpenCode",
      configPath,
      // Same rule as detectConfig: the harness folder counts even before its config file exists.
      detectDir: path.dirname(configPath),
      apply: (obj) => {
        const mcp = ensureNestedRecord(obj, ["mcp"]);
        const prev = getNestedRecord(mcp, ["metarelay"]);
        const next = { type: "remote", url: mcpUrl, enabled: true };
        if (prev?.type === next.type && prev?.url === next.url && prev?.enabled === next.enabled) {
          return false;
        }
        mcp.metarelay = next;
        return true;
      },
    }),
  compaction: {
    compactionId: "opencode",
    probeAuth: async (ctx): Promise<HarnessHealthReport> => {
      const checkedAt = new Date(ctx.now()).toISOString();
      const res = await ctx.runner("opencode", ["--version"], DEFAULT_PROBE_TIMEOUT_MS);
      if (res.errorCode === "ENOENT") {
        return {
          id: "opencode",
          label: "OpenCode",
          provider: "OpenCode",
          status: "not_installed",
          models: [],
          reason: "opencode binary not found on PATH",
          fixHint: "Install OpenCode CLI",
          checkedAt,
        };
      }
      if (res.exitCode === 0) {
        const ver = res.stdout.trim().split(/\r?\n/)[0]?.trim();
        return {
          id: "opencode",
          label: "OpenCode",
          provider: "OpenCode",
          status: "ready",
          models: [],
          reason: ver ? `Installed (${ver})` : "Available",
          checkedAt,
        };
      }
      return {
        id: "opencode",
        label: "OpenCode",
        provider: "OpenCode",
        status: "error",
        models: [],
        reason: res.stderr.trim() || res.stdout.trim() || "OpenCode CLI check failed",
        checkedAt,
      };
    },
    buildInvocation: ({ model, prompt }): CompactionInvocation => {
      const args = ["run"];
      if (model) args.push("--model", model);
      return { harness: "opencode", command: "opencode", args, stdin: prompt };
    },
  },
  sessions: opencodeSessionAdapter,
};

const hermesAdapter: HarnessAdapter = {
  id: "hermes",
  aliases: ["hermes-agent"],
  name: "Hermes",
  label: "Hermes Agent",
  provider: "Nous Research",
  defaultConfigPath: (homeDir) => path.join(homeDir, ".hermes", "config.yaml"),
  defaultSessionRoot: (homeDir) => path.join(homeDir, ".hermes"),
  detectConfig: (configPath) =>
    fs.existsSync(configPath) || fs.existsSync(path.dirname(configPath)),
  checkSynced: (configPath, mcpUrl) =>
    checkYamlMcpSynced(configPath, "mcp_servers", { url: mcpUrl }),
  mcpEntry: { format: "yaml", keys: ["mcp_servers", "metarelay"] },
  // SOUL.md is the only file Hermes loads from its home on every session (HERMES.md / AGENTS.md are
  // found from the working directory up to the git root). Hermes seeds it on first run; creating it
  // ourselves would make the snippet Hermes's whole identity, so setup only appends to it.
  globalInstructions: {
    path: (homeDir) => path.join(homeDir, ".hermes", "SOUL.md"),
    mayCreate: () => false,
    missingNote: "Run Hermes once so it creates its default SOUL.md, then run setup again.",
  },
  syncConfig: (configPath, mcpUrl) =>
    syncYamlMcpConfig({
      id: "hermes",
      name: "Hermes",
      configPath,
      containerKey: "mcp_servers",
      entry: { url: mcpUrl },
    }),
  probeCli: async (ctx) => {
    const checkedAt = new Date(ctx.now()).toISOString();
    const res = await ctx.runner("hermes", ["--version"], DEFAULT_PROBE_TIMEOUT_MS);
    if (res.errorCode === "ENOENT") {
      return {
        status: "not_installed",
        reason: "hermes binary not found on PATH",
        fixHint: "Install Hermes Agent CLI",
        checkedAt,
      };
    }
    if (res.exitCode === 0) {
      const ver = res.stdout.trim().split(/\r?\n/)[0]?.trim();
      return {
        status: "ready",
        reason: ver ? `Installed (${ver})` : "Installed and available",
        checkedAt,
      };
    }
    return {
      status: "error",
      reason: res.stderr.trim() || res.stdout.trim() || "Hermes CLI check failed",
      checkedAt,
    };
  },
  sessions: hermesSessionAdapter,
};

const vscodeAdapter: HarnessAdapter = {
  id: "vscode",
  aliases: ["copilot", "code"],
  name: "VS Code",
  label: "VS Code",
  provider: "Microsoft / GitHub",
  defaultConfigPath: (homeDir) => path.join(vscodeLikeUserDir("Code", homeDir), "mcp.json"),
  defaultSessionRoot: (homeDir) =>
    path.join(vscodeLikeUserDir("Code", homeDir), "workspaceStorage"),
  detectConfig: (configPath) =>
    fs.existsSync(configPath) || fs.existsSync(path.dirname(configPath)),
  checkSynced: async (configPath, mcpUrl) => {
    if (!fs.existsSync(configPath)) return false;
    const obj = await readJsonObject(configPath);
    const entry = getNestedRecord(obj, ["servers", "metarelay"]);
    return entry?.type === "http" && entry?.url === mcpUrl;
  },
  mcpEntry: { format: "json", keys: ["servers", "metarelay"] },
  globalInstructionsUnsupported: "VS Code keeps user instructions in its profile storage; add them from the Agent Customizations editor.",
  syncConfig: (configPath, mcpUrl) =>
    syncJsonConfig({
      id: "vscode",
      name: "VS Code",
      configPath,
      // Same rule as detectConfig: the harness folder counts even before its config file exists.
      detectDir: path.dirname(configPath),
      apply: (obj) => {
        const servers = ensureNestedRecord(obj, ["servers"]);
        const prev = getNestedRecord(servers, ["metarelay"]);
        const next = { type: "http", url: mcpUrl };
        if (prev?.type === next.type && prev?.url === next.url) return false;
        servers.metarelay = next;
        return true;
      },
    }),
  sessions: vscodeSessionAdapter,
};

export const BUILT_IN_HARNESS_ADAPTERS: readonly HarnessAdapter[] = [
  codexAdapter,
  claudeAdapter,
  openclawAdapter,
  antigravityAdapter,
  cursorAdapter,
  opencodeAdapter,
  hermesAdapter,
  vscodeAdapter,
];

const registeredAdapters: HarnessAdapter[] = [...BUILT_IN_HARNESS_ADAPTERS];

export function listHarnessAdapters(): readonly HarnessAdapter[] {
  return registeredAdapters;
}

export function listCompactionAdapters(): Array<
  HarnessAdapter & { compaction: HarnessCompactionAdapter }
> {
  return registeredAdapters.filter(
    (a): a is HarnessAdapter & { compaction: HarnessCompactionAdapter } => Boolean(a.compaction),
  );
}

export function listSessionAdapters(): Array<
  HarnessAdapter & { sessions: HarnessSessionAdapter }
> {
  return registeredAdapters.filter(
    (a): a is HarnessAdapter & { sessions: HarnessSessionAdapter } => Boolean(a.sessions),
  );
}

export function getHarnessAdapter(idOrAlias: string): HarnessAdapter | undefined {
  const norm = idOrAlias.trim().toLowerCase();
  if (!norm) return undefined;
  return registeredAdapters.find(
    (a) =>
      a.id.toLowerCase() === norm ||
      (a.aliases?.some((alias) => alias.toLowerCase() === norm) ?? false),
  );
}

export function getCompactionAdapter(
  idOrAlias: string,
): (HarnessAdapter & { compaction: HarnessCompactionAdapter }) | undefined {
  const norm = idOrAlias.trim().toLowerCase();
  if (!norm) return undefined;
  return listCompactionAdapters().find(
    (a) =>
      a.compaction.compactionId.toLowerCase() === norm ||
      a.id.toLowerCase() === norm ||
      (a.aliases?.some((alias) => alias.toLowerCase() === norm) ?? false),
  );
}

/**
 * Registers a harness adapter at runtime (or replaces one with the same id).
 * Returns an unregister function that restores previous state.
 */
export function registerHarnessAdapter(adapter: HarnessAdapter): () => void {
  const idx = registeredAdapters.findIndex((a) => a.id === adapter.id);
  const previous = idx >= 0 ? registeredAdapters[idx] : undefined;
  if (idx >= 0) {
    registeredAdapters[idx] = adapter;
  } else {
    registeredAdapters.push(adapter);
  }
  return () => {
    const curIdx = registeredAdapters.indexOf(adapter);
    if (curIdx === -1) return;
    if (previous) {
      registeredAdapters[curIdx] = previous;
    } else {
      registeredAdapters.splice(curIdx, 1);
    }
  };
}

export function normalizeHarnessId(input: string): string {
  const adapter = getHarnessAdapter(input);
  if (adapter) return adapter.id;
  const supported = registeredAdapters
    .map((a) => (a.aliases?.length ? `${a.id} (or ${a.aliases.join(", ")})` : a.id))
    .join(", ");
  throw new Error(`Unknown harness "${input}". Expected one of: ${supported}.`);
}

export async function scanAllRegisteredHarnesses(
  mcpUrl: string,
  options?: {
    homeDir?: string;
    configPaths?: Partial<Record<string, string>>;
    onlyIds?: readonly string[];
  },
): Promise<DetectedHarness[]> {
  const homeDir = options?.homeDir ?? os.homedir();
  const targets = options?.onlyIds
    ? registeredAdapters.filter((a) => options.onlyIds!.includes(a.id))
    : registeredAdapters;
  return Promise.all(
    targets.map(async (adapter): Promise<DetectedHarness> => {
      const configPath = options?.configPaths?.[adapter.id] ?? adapter.defaultConfigPath(homeDir);
      const detected = adapter.detectConfig(configPath);
      const synced = detected ? await adapter.checkSynced(configPath, mcpUrl) : false;
      return {
        id: adapter.id as HarnessId,
        name: adapter.name,
        configPath,
        detected,
        synced,
      };
    }),
  );
}

export async function syncAllRegisteredHarnesses(
  mcpUrl: string,
  options?: {
    homeDir?: string;
    configPaths?: Partial<Record<string, string>>;
    onlyIds?: readonly string[];
    /**
     * Only refresh harnesses that already have a MetaRelay entry (the daemon's start-up sync).
     * Adding entries is left to `metarelay setup` and the explicit sync action, so a harness the
     * user removed MetaRelay from stays removed.
     */
    existingOnly?: boolean;
  },
): Promise<HarnessSyncResult[]> {
  const homeDir = options?.homeDir ?? os.homedir();
  const targets = options?.onlyIds
    ? registeredAdapters.filter((a) => options.onlyIds!.includes(a.id))
    : registeredAdapters;
  return Promise.all(
    targets.map(async (adapter) => {
      const configPath = options?.configPaths?.[adapter.id] ?? adapter.defaultConfigPath(homeDir);
      if (options?.existingOnly && !(await hasMcpEntry(adapter.mcpEntry, configPath))) {
        return {
          id: adapter.id,
          name: adapter.name,
          configPath,
          detected: adapter.detectConfig(configPath),
          synced: false,
          changed: false,
        };
      }
      return adapter.syncConfig(configPath, mcpUrl);
    }),
  );
}

/**
 * Probes every registered harness in parallel, combining filesystem/MCP-sync state
 * with live CLI / authentication readiness and model discovery.
 */
export async function probeAllHarnesses(options: {
  mcpUrl: string;
  homeDir?: string;
  runner?: ProbeRunner;
  now?: () => number;
  configPaths?: Partial<Record<string, string>>;
}): Promise<UnifiedHarnessStatus[]> {
  const homeDir = options.homeDir ?? os.homedir();
  const ctx: HarnessProbeContext = {
    homeDir,
    runner: options.runner ?? defaultProbeRunner,
    now: options.now ?? (() => Date.now()),
  };
  const nowIso = new Date(ctx.now()).toISOString();

  return Promise.all(
    registeredAdapters.map(async (adapter): Promise<UnifiedHarnessStatus> => {
      let configPath = "";
      let detected = false;
      try {
        configPath = options.configPaths?.[adapter.id] ?? adapter.defaultConfigPath(homeDir);
        detected = adapter.detectConfig(configPath);
        const synced = detected ? await adapter.checkSynced(configPath, options.mcpUrl) : false;

        if (adapter.compaction) {
          const report = await probeCompactionHarness(adapter as HarnessAdapter & { compaction: HarnessCompactionAdapter }, ctx);
          const cliPresent = report.status !== "not_installed";
          return {
            id: adapter.id as HarnessId,
            name: adapter.name,
            configPath,
            detected,
            synced,
            installed: detected || cliPresent,
            label: report.label || adapter.label,
            provider: report.provider || adapter.provider,
            supportsCompaction: true,
            compactionId: adapter.compaction.compactionId,
            status: report.status,
            ready: report.status === "ready",
            models: report.models,
            modelOptions: report.modelOptions,
            reason: report.reason,
            fixHint: report.fixHint,
            checkedAt: report.checkedAt,
          };
        }

        if (adapter.probeCli) {
          const cli = await adapter.probeCli(ctx);
          const cliPresent = cli.status !== "not_installed";
          return {
            id: adapter.id as HarnessId,
            name: adapter.name,
            configPath,
            detected,
            synced,
            installed: detected || cliPresent,
            label: adapter.label,
            provider: adapter.provider,
            supportsCompaction: false,
            status: cli.status,
            ready: cli.status === "ready",
            models: [],
            reason: cli.reason,
            fixHint: cli.fixHint,
            checkedAt: cli.checkedAt,
          };
        }

        const fallbackStatus: HarnessHealthStatus = detected ? "ready" : "not_installed";
        return {
          id: adapter.id as HarnessId,
          name: adapter.name,
          configPath,
          detected,
          synced,
          installed: detected,
          label: adapter.label,
          provider: adapter.provider,
          supportsCompaction: false,
          status: fallbackStatus,
          ready: fallbackStatus === "ready",
          models: [],
          checkedAt: nowIso,
        };
      } catch (error) {
        return {
          id: adapter.id,
          name: adapter.name,
          configPath,
          detected,
          synced: false,
          installed: detected,
          label: adapter.label,
          provider: adapter.provider,
          supportsCompaction: Boolean(adapter.compaction),
          compactionId: adapter.compaction?.compactionId,
          status: "error",
          ready: false,
          models: [],
          reason: harnessErrorMessage(error),
          checkedAt: nowIso,
        };
      }
    }),
  );
}

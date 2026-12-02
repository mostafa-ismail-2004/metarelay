import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { z } from "zod";

export const RELAY_MODES = ["raw", "compact"] as const;
export type RelayMode = (typeof RELAY_MODES)[number];

export const RELAY_COMPACTION_HARNESSES = [
  "auto",
  "codex",
  "claude",
  "openclaw",
  "agy",
] as const;
export type RelayCompactionHarness = (typeof RELAY_COMPACTION_HARNESSES)[number];

export interface RelayConfig {
  mode: RelayMode;
  compactionHarness: RelayCompactionHarness;
  compactionModel: string;
  keepRecentTurns: number;
  maxRawChars: number;
}

const configFileSchema = z.object({
  server: z
    .object({
      host: z.string().min(1).optional(),
      port: z.number().int().min(0).max(65535).optional(),
    })
    .optional(),
  console: z
    .object({
      host: z.string().min(1).optional(),
      port: z.number().int().min(1).max(65535).optional(),
    })
    .optional(),
  storage: z
    .object({
      home: z.string().min(1).optional(),
    })
    .optional(),
  harnesses: z
    .object({
      autoSyncOnStart: z.boolean().optional(),
    })
    .optional(),
  workflows: z
    .object({
      defaultHarness: z.enum(["codex", "claude", "openclaw"]).optional(),
    })
    .optional(),
  relay: z
    .object({
      mode: z.enum(RELAY_MODES).optional(),
      compactionHarness: z.enum(RELAY_COMPACTION_HARNESSES).optional(),
      compactionModel: z.string().max(120).optional(),
      keepRecentTurns: z.number().int().min(0).max(20).optional(),
      maxRawChars: z.number().int().min(2000).max(500_000).optional(),
    })
    .optional(),
});

type PartialConfigFile = z.infer<typeof configFileSchema>;

export interface MetaRelayConfig {
  repoConfigFile: string;
  userConfigFile: string;
  homeDir: string;
  mcpDir: string;
  memoryDir: string;
  skillsDir: string;
  workflowsDir: string;
  serversFile: string;
  stateDir: string;
  secretsFile: string;
  oauthDir: string;
  workflowRunsDir: string;
  relayCacheDir: string;
  runtimeFile: string;
  host: string;
  port: number;
  baseUrl: string;
  consoleHost: string;
  consolePort: number;
  consoleUrl: string;
  autoSyncHarnesses: boolean;
  defaultWorkflowHarness: "codex" | "claude" | "openclaw";
  relay: RelayConfig;
}

export function expandHome(inputPath: string): string {
  if (inputPath === "~") return os.homedir();
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

function readYamlConfig(filePath: string): PartialConfigFile {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = YAML.parse(raw) ?? {};
  return configFileSchema.parse(parsed);
}

function resolveRepoConfigPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, "..", "config.yml"),
    path.resolve(currentDir, "..", "..", "config.yml"),
    path.resolve(process.cwd(), "config.yml"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

export function resolveConfig(overrides?: {
  configFile?: string;
  homeDir?: string;
  host?: string;
  port?: number;
  consoleHost?: string;
  consolePort?: number;
  consoleUrl?: string;
  autoSyncHarnesses?: boolean;
}): MetaRelayConfig {
  const repoConfigFile = path.resolve(overrides?.configFile ?? resolveRepoConfigPath());
  const baseYaml = readYamlConfig(repoConfigFile);

  const initialHome = path.resolve(
    expandHome(
      overrides?.homeDir ??
        process.env.METARELAY_HOME ??
        baseYaml.storage?.home ??
        path.join(os.homedir(), "metarelay"),
    ),
  );

  const userConfigFile = path.join(initialHome, "config.yml");
  const userYaml = readYamlConfig(userConfigFile);

  const host =
    overrides?.host ??
    process.env.METARELAY_HOST ??
    userYaml.server?.host ??
    baseYaml.server?.host ??
    "127.0.0.1";

  const envPort =
    process.env.METARELAY_PORT !== undefined ? Number(process.env.METARELAY_PORT) : undefined;
  const rawPort =
    overrides?.port ??
    (envPort !== undefined && Number.isFinite(envPort) ? envPort : undefined) ??
    userYaml.server?.port ??
    baseYaml.server?.port ??
    3847;
  const port = Number.isFinite(rawPort) && rawPort >= 0 ? rawPort : 3847;

  const consoleHost =
    overrides?.consoleHost ??
    process.env.METARELAY_CONSOLE_HOST ??
    userYaml.console?.host ??
    baseYaml.console?.host ??
    "127.0.0.1";

  const envConsolePort =
    process.env.METARELAY_CONSOLE_PORT !== undefined
      ? Number(process.env.METARELAY_CONSOLE_PORT)
      : undefined;
  const consolePort =
    overrides?.consolePort ??
    (envConsolePort !== undefined && Number.isFinite(envConsolePort)
      ? envConsolePort
      : undefined) ??
    userYaml.console?.port ??
    baseYaml.console?.port ??
    5173;

  const baseUrl = `http://${host}:${port}`;
  const consoleUrl =
    overrides?.consoleUrl ??
    process.env.METARELAY_CONSOLE_URL ??
    `http://${consoleHost}:${consolePort}`;

  const envAutoSync = process.env.METARELAY_AUTO_SYNC_HARNESSES;
  const autoSyncHarnesses =
    overrides?.autoSyncHarnesses ??
    (envAutoSync !== undefined ? envAutoSync !== "false" && envAutoSync !== "0" : undefined) ??
    userYaml.harnesses?.autoSyncOnStart ??
    baseYaml.harnesses?.autoSyncOnStart ??
    true;

  const defaultWorkflowHarness =
    (process.env.METARELAY_DEFAULT_WORKFLOW_HARNESS as
      | "codex"
      | "claude"
      | "openclaw"
      | undefined) ??
    userYaml.workflows?.defaultHarness ??
    baseYaml.workflows?.defaultHarness ??
    "codex";

  const mcpDir = path.join(initialHome, "mcp");
  const memoryDir = path.join(initialHome, "memory");
  const skillsDir = path.join(initialHome, "skills");
  const workflowsDir = path.join(initialHome, "workflows");
  const stateDir = path.join(initialHome, ".state");

  const envRelayMode = process.env.METARELAY_RELAY_MODE;
  const envRelayHarness = process.env.METARELAY_RELAY_HARNESS;
  const envRelayModel = process.env.METARELAY_RELAY_MODEL;

  const relayMode: RelayMode =
    envRelayMode === "raw" || envRelayMode === "compact"
      ? envRelayMode
      : (userYaml.relay?.mode ?? baseYaml.relay?.mode ?? "raw");

  const relayHarness: RelayCompactionHarness =
    envRelayHarness &&
    (RELAY_COMPACTION_HARNESSES as readonly string[]).includes(envRelayHarness)
      ? (envRelayHarness as RelayCompactionHarness)
      : (userYaml.relay?.compactionHarness ?? baseYaml.relay?.compactionHarness ?? "auto");

  const relay: RelayConfig = {
    mode: relayMode,
    compactionHarness: relayHarness,
    compactionModel:
      envRelayModel ??
      userYaml.relay?.compactionModel ??
      baseYaml.relay?.compactionModel ??
      "",
    keepRecentTurns:
      userYaml.relay?.keepRecentTurns ?? baseYaml.relay?.keepRecentTurns ?? 4,
    maxRawChars: userYaml.relay?.maxRawChars ?? baseYaml.relay?.maxRawChars ?? 48_000,
  };

  return {
    repoConfigFile,
    userConfigFile,
    homeDir: initialHome,
    mcpDir,
    memoryDir,
    skillsDir,
    workflowsDir,
    serversFile: path.join(mcpDir, "servers.yaml"),
    stateDir,
    secretsFile: path.join(stateDir, "secrets.json"),
    oauthDir: path.join(stateDir, "oauth"),
    workflowRunsDir: path.join(stateDir, "workflow-runs"),
    relayCacheDir: path.join(stateDir, "relay-cache"),
    runtimeFile: path.join(stateDir, "runtime.json"),
    host,
    port,
    baseUrl,
    consoleHost,
    consolePort,
    consoleUrl,
    autoSyncHarnesses,
    defaultWorkflowHarness,
    relay,
  };
}

/**
 * Persists user relay preferences in ~/metarelay/config.yml without clobbering
 * other sections (`server`, `console`, `storage`, `harnesses`, `workflows`).
 */
export async function updateUserRelayConfig(
  userConfigFile: string,
  patch: Partial<RelayConfig>,
  currentDefaults?: RelayConfig,
): Promise<RelayConfig> {
  const existing = readYamlConfig(userConfigFile);
  const nextRelayRaw = {
    ...(existing.relay ?? {}),
    ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
    ...(patch.compactionHarness !== undefined
      ? { compactionHarness: patch.compactionHarness }
      : {}),
    ...(patch.compactionModel !== undefined
      ? { compactionModel: patch.compactionModel }
      : {}),
    ...(patch.keepRecentTurns !== undefined
      ? { keepRecentTurns: patch.keepRecentTurns }
      : {}),
    ...(patch.maxRawChars !== undefined ? { maxRawChars: patch.maxRawChars } : {}),
  };

  const nextDoc = configFileSchema.parse({
    ...existing,
    relay: nextRelayRaw,
  });

  await fsp.mkdir(path.dirname(userConfigFile), { recursive: true });
  const tmp = `${userConfigFile}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, YAML.stringify(nextDoc), "utf8");
  await fsp.rename(tmp, userConfigFile);

  const fallback = currentDefaults ?? {
    mode: "raw",
    compactionHarness: "auto",
    compactionModel: "",
    keepRecentTurns: 4,
    maxRawChars: 48_000,
  };
  return {
    mode: nextDoc.relay?.mode ?? fallback.mode,
    compactionHarness: nextDoc.relay?.compactionHarness ?? fallback.compactionHarness,
    compactionModel: nextDoc.relay?.compactionModel ?? fallback.compactionModel,
    keepRecentTurns: nextDoc.relay?.keepRecentTurns ?? fallback.keepRecentTurns,
    maxRawChars: nextDoc.relay?.maxRawChars ?? fallback.maxRawChars,
  };
}

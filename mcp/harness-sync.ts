import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  scanAllRegisteredHarnesses,
  syncAllRegisteredHarnesses,
  upsertCodexToml,
} from "../harnesses/registry.js";
import type {
  DetectedHarness,
  HarnessId,
  HarnessSyncResult,
} from "../harnesses/types.js";

export { upsertCodexToml };
export type { DetectedHarness, HarnessId, HarnessSyncResult };

export interface HarnessPaths {
  codexConfig: string;
  claudeConfig: string;
  openclawConfig: string;
  antigravityConfig: string;
}

export function defaultHarnessPaths(homeDir: string = os.homedir()): HarnessPaths {
  return {
    codexConfig: path.join(homeDir, ".codex", "config.toml"),
    claudeConfig: path.join(homeDir, ".claude.json"),
    openclawConfig: path.join(homeDir, ".openclaw", "openclaw.json"),
    antigravityConfig: path.join(homeDir, ".gemini", "config", "mcp_config.json"),
  };
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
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

function toConfigOverrides(paths: HarnessPaths): Partial<Record<string, string>> {
  return {
    codex: paths.codexConfig,
    claude: paths.claudeConfig,
    openclaw: paths.openclawConfig,
    antigravity: paths.antigravityConfig,
  };
}

const LEGACY_FOUR_IDS = ["codex", "claude", "openclaw", "antigravity"] as const;

export async function syncAllHarnesses(
  mcpUrl: string,
  paths?: HarnessPaths,
  options?: { existingOnly?: boolean },
): Promise<HarnessSyncResult[]> {
  if (paths) {
    return syncAllRegisteredHarnesses(mcpUrl, {
      configPaths: toConfigOverrides(paths),
      onlyIds: LEGACY_FOUR_IDS,
      existingOnly: options?.existingOnly,
    });
  }
  return syncAllRegisteredHarnesses(mcpUrl, { existingOnly: options?.existingOnly });
}

/**
 * Performs a live, read-only scan of registered AI harnesses on the host machine
 * and checks whether each harness's MCP configuration points to `mcpUrl`.
 */
export async function scanInstalledHarnesses(
  mcpUrl: string,
  paths?: HarnessPaths,
): Promise<DetectedHarness[]> {
  if (paths) {
    return scanAllRegisteredHarnesses(mcpUrl, {
      configPaths: toConfigOverrides(paths),
      onlyIds: LEGACY_FOUR_IDS,
    });
  }
  return scanAllRegisteredHarnesses(mcpUrl);
}

export interface RuntimeState {
  instanceId: string;
  pid: number;
  host: string;
  port: number;
  mcpEndpoint: string;
  harnesses: HarnessSyncResult[];
  updatedAt: number;
}

export async function writeRuntimeState(
  runtimeFile: string,
  state: Omit<RuntimeState, "updatedAt">,
): Promise<void> {
  await atomicWriteFile(
    runtimeFile,
    JSON.stringify({ ...state, updatedAt: Date.now() }, null, 2) + "\n",
  );
}

export async function readRuntimeState(runtimeFile: string): Promise<RuntimeState | null> {
  try {
    const raw = await fsp.readFile(runtimeFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<RuntimeState>;
    if (
      typeof parsed.instanceId === "string" &&
      typeof parsed.pid === "number" &&
      typeof parsed.host === "string" &&
      typeof parsed.port === "number"
    ) {
      return parsed as RuntimeState;
    }
    return null;
  } catch {
    return null;
  }
}

export async function removeRuntimeState(runtimeFile: string): Promise<void> {
  try {
    await fsp.unlink(runtimeFile);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
}

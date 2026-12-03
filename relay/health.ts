import os from "node:os";
import path from "node:path";
import {
  defaultProbeRunner,
  probeCompactionHarness,
  listCompactionAdapters,
  parseAgyModelOptions,
  readClaudeCachedModelOptions,
  readCodexCachedModelOptions,
} from "../harnesses/registry.js";
import {
  DEFAULT_THINKING_EFFORT,
  NATIVE_COMPACTION_HARNESSES,
  THINKING_EFFORT_ORDER,
  type HarnessHealthReport,
  type HarnessHealthStatus,
  type HarnessModelOption,
  type HarnessProbeContext,
  type NativeCompactionHarnessId,
  type ProbeCommandResult,
  type ProbeRunner,
  type ThinkingEffort,
} from "../harnesses/types.js";

export {
  DEFAULT_THINKING_EFFORT,
  NATIVE_COMPACTION_HARNESSES,
  THINKING_EFFORT_ORDER,
  defaultProbeRunner,
  parseAgyModelOptions,
  readClaudeCachedModelOptions,
  readCodexCachedModelOptions,
};

export type {
  HarnessHealthReport,
  HarnessHealthStatus,
  HarnessModelOption,
  NativeCompactionHarnessId,
  ProbeCommandResult,
  ProbeRunner,
  ThinkingEffort,
};

export async function readCodexCachedModels(homeDir = os.homedir()): Promise<string[]> {
  const opts = await readCodexCachedModelOptions(homeDir);
  return opts.map((o) => o.id);
}

export async function readClaudeCachedModels(homeDir = os.homedir()): Promise<string[]> {
  const opts = await readClaudeCachedModelOptions(homeDir);
  return opts.map((o) => o.id);
}

export class HarnessHealthTracker {
  readonly stateFile: string;
  private readonly homeDir: string;
  private readonly runner: ProbeRunner;
  private readonly now: () => number;

  constructor(options: {
    stateFile: string;
    homeDir?: string;
    runner?: ProbeRunner;
    now?: () => number;
  }) {
    this.stateFile = path.resolve(options.stateFile);
    this.homeDir = options.homeDir ?? os.homedir();
    this.runner = options.runner ?? defaultProbeRunner;
    this.now = options.now ?? (() => Date.now());
  }

  async probeAll(): Promise<HarnessHealthReport[]> {
    const ctx: HarnessProbeContext = {
      homeDir: this.homeDir,
      runner: this.runner,
      now: this.now,
    };
    return Promise.all(listCompactionAdapters().map((adapter) => probeCompactionHarness(adapter, ctx)));
  }
}

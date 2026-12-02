import { parseArgs } from "node:util";
import {
  RELAY_COMPACTION_HARNESSES,
  RELAY_MODES,
  type MetaRelayConfig,
  type RelayCompactionHarness,
  type RelayMode,
} from "../../mcp/config.js";
import {
  RawContextTooLargeError,
  RelayService,
  THINKING_EFFORT_ORDER,
} from "../../relay/compactor.js";
import { normalizeRelayHarness } from "../../relay/extractors.js";
import type { CliIo } from "../client.js";

export async function runRelayCommand(
  args: string[],
  ctx: { config: MetaRelayConfig; io: CliIo },
): Promise<number> {
  const { config, io } = ctx;
  const service = new RelayService({ config });
  const [sub, ...rest] = args;

  if (!sub || sub === "--help" || sub === "-h") {
    io.stdout("Usage: metarelay relay <list|extract|config|harnesses> [options]\n");
    return 0;
  }

  if (sub === "harnesses") {
    const parsed = parseArgs({
      args: rest,
      options: { json: { type: "boolean", default: false } },
      allowPositionals: false,
    });
    const harnesses = await service.getHarnessHealth();
    if (parsed.values.json) {
      io.stdout(JSON.stringify({ harnesses }, null, 2) + "\n");
      return 0;
    }
    for (const h of harnesses) {
      const detail = h.reason ? ` — ${h.reason}` : "";
      const hint = h.fixHint ? ` (${h.fixHint})` : "";
      io.stdout(`${h.id.padEnd(8)} ${h.status.padEnd(16)} [${h.provider}]${detail}${hint}\n`);
    }
    return 0;
  }

  if (sub === "list") {
    const parsed = parseArgs({
      args: rest,
      options: {
        harness: { type: "string" },
        limit: { type: "string" },
        json: { type: "boolean", default: false },
      },
      allowPositionals: false,
    });
    const rawHarness = parsed.values.harness?.trim().toLowerCase();
    const harness =
      !rawHarness || rawHarness === "all" ? "all" : normalizeRelayHarness(rawHarness);
    const limit = parsed.values.limit ? Number(parsed.values.limit) : 20;
    const sessions = await service.listSessions({ harness, limit });
    if (parsed.values.json) {
      io.stdout(JSON.stringify({ sessions }, null, 2) + "\n");
      return 0;
    }
    if (sessions.length === 0) {
      io.stdout("No native sessions found across detected harnesses.\n");
      return 0;
    }
    for (const s of sessions) {
      io.stdout(
        `${s.harness.padEnd(12)} ${s.sessionId.slice(0, 20).padEnd(22)} ${String(s.turnCount).padStart(3)}t  ${s.title}\n`,
      );
    }
    return 0;
  }

  if (sub === "extract") {
    const parsed = parseArgs({
      args: rest,
      options: {
        raw: { type: "boolean", default: false },
        compact: { type: "boolean", default: false },
        "compaction-harness": { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        "keep-turns": { type: "string" },
        json: { type: "boolean", default: false },
      },
      allowPositionals: true,
    });

    if (parsed.values.raw && parsed.values.compact) {
      io.stderr("Pass only one of --raw or --compact.\n");
      return 1;
    }
    const rawHarness = parsed.positionals[0];
    if (!rawHarness) {
      io.stderr(
        "Usage: metarelay relay extract <codex|claude|openclaw|antigravity> [sessionId] [--raw | --compact] [--json]\n",
      );
      return 1;
    }

    const harness = normalizeRelayHarness(rawHarness);
    const sessionId = parsed.positionals[1];
    const mode: RelayMode | undefined = parsed.values.raw
      ? "raw"
      : parsed.values.compact
        ? "compact"
        : undefined;

    const compactionHarness = parsed.values["compaction-harness"] as
      | RelayCompactionHarness
      | undefined;
    if (
      compactionHarness &&
      !(RELAY_COMPACTION_HARNESSES as readonly string[]).includes(compactionHarness)
    ) {
      io.stderr(
        `Invalid compaction harness "${compactionHarness}". Expected one of: ${RELAY_COMPACTION_HARNESSES.join(", ")}\n`,
      );
      return 1;
    }

    const effortRaw = parsed.values.effort?.trim().toLowerCase();
    if (effortRaw && !(THINKING_EFFORT_ORDER as readonly string[]).includes(effortRaw)) {
      io.stderr(
        `Invalid thinking effort "${parsed.values.effort}". Expected one of: ${THINKING_EFFORT_ORDER.join(", ")}\n`,
      );
      return 1;
    }

    try {
      const result = await service.extract({
        harness,
        sessionId,
        mode,
        compactionHarness,
        compactionModel: parsed.values.model,
        compactionEffort: effortRaw,
        keepRecentTurns: parsed.values["keep-turns"]
          ? Number(parsed.values["keep-turns"])
          : undefined,
      });

      if (parsed.values.json) {
        io.stdout(JSON.stringify(result, null, 2) + "\n");
        return 0;
      }
      io.stdout(result.content + "\n");
      return 0;
    } catch (err) {
      if (err instanceof RawContextTooLargeError) {
        if (parsed.values.json) {
          io.stdout(
            JSON.stringify(
              {
                code: err.code,
                error: err.message,
                charCount: err.charCount,
                tokenCount: err.tokenCount,
                tokenCountExact: err.tokenCountExact,
                maxRawChars: err.maxRawChars,
                readyHarnesses: err.readyHarnesses,
              },
              null,
              2,
            ) + "\n",
          );
          return 1;
        }
        const tokenLabel = `${err.tokenCountExact ? "" : "~"}${err.tokenCount.toLocaleString()} tokens`;
        const readyIds =
          err.readyHarnesses.map((h) => h.id).join(", ") || "none";
        const exampleId = err.readyHarnesses[0]?.id ?? "<codex|claude|agy>";
        io.stderr(
          `Session is ${err.charCount.toLocaleString()} chars (${tokenLabel}), exceeding the ${err.maxRawChars.toLocaleString()}-char raw handoff limit.\n` +
            `Compact it first using an available harness (${readyIds}):\n` +
            `  metarelay relay extract ${harness}${sessionId ? ` ${sessionId}` : ""} --compact --compaction-harness ${exampleId}\n`,
        );
        return 1;
      }
      throw err;
    }
  }

  if (sub === "config") {
    const [action, ...cfgArgs] = rest;
    const isExplicitAction = action === "get" || action === "set";
    const flags = isExplicitAction ? cfgArgs : rest;

    const parsed = parseArgs({
      args: flags,
      options: {
        mode: { type: "string" },
        "keep-turns": { type: "string" },
        json: { type: "boolean", default: false },
      },
      allowPositionals: false,
    });

    const hasPatch =
      parsed.values.mode !== undefined ||
      parsed.values["keep-turns"] !== undefined;

    if (action === "set" || hasPatch) {
      if (
        parsed.values.mode !== undefined &&
        !(RELAY_MODES as readonly string[]).includes(parsed.values.mode)
      ) {
        io.stderr(
          `Invalid --mode "${parsed.values.mode}". Expected raw or compact.\n`,
        );
        return 1;
      }

      const updated = await service.updateConfig({
        ...(parsed.values.mode ? { mode: parsed.values.mode as RelayMode } : {}),
        ...(parsed.values["keep-turns"] !== undefined
          ? { keepRecentTurns: Number(parsed.values["keep-turns"]) }
          : {}),
      });

      if (parsed.values.json) {
        io.stdout(JSON.stringify({ relay: updated }, null, 2) + "\n");
        return 0;
      }
      io.stdout(
        `Saved relay preferences to ${config.userConfigFile}:\n` +
          `  mode=${updated.mode} keepRecentTurns=${updated.keepRecentTurns}\n`,
      );
      return 0;
    }

    const current = service.getConfig();
    if (parsed.values.json) {
      io.stdout(JSON.stringify({ relay: current }, null, 2) + "\n");
      return 0;
    }
    io.stdout(
      `Relay preferences:\n` +
        `  mode:            ${current.mode}\n` +
        `  keepRecentTurns: ${current.keepRecentTurns}\n`,
    );
    return 0;
  }

  io.stderr(`Unknown relay subcommand "${sub}". Run "metarelay relay --help".\n`);
  return 1;
}

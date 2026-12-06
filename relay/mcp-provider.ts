import type { CallToolResult, Tool } from "@modelcontextprotocol/server";
import { RELAY_COMPACTION_HARNESSES, type RelayCompactionHarness } from "../mcp/config.js";
import type { BuiltInToolProvider } from "../mcp/proxy-server.js";
import {
  CompactionHarnessRequiredError,
  THINKING_EFFORT_ORDER,
  type RelayService,
} from "./compactor.js";
import { RELAY_HARNESSES, normalizeRelayHarness } from "./extractors.js";

const RELAY_TOOLS: Tool[] = [
  {
    name: "relay_list_sessions",
    description:
      "List recent native agent sessions stored locally by Codex, Claude Code, OpenClaw, and Antigravity so you can pick up where the user left off.",
    inputSchema: {
      type: "object",
      properties: {
        harness: {
          type: "string",
          enum: ["all", ...RELAY_HARNESSES, "agy"],
          description: "Filter by source harness (defaults to all).",
        },
        limit: {
          type: "number",
          description: "Maximum sessions to return (default 20, max 100).",
        },
      },
    },
  },
  {
    name: "relay_extract",
    description:
      "Extract an AI-compacted handoff from a native Codex, Claude Code, OpenClaw, or Antigravity session: a ready native harness summarizes the older turns and the most recent turns are kept verbatim. Pass `compactionHarness`; if it is omitted, the error lists the ready harnesses to choose from (or ask the user).",
    inputSchema: {
      type: "object",
      properties: {
        harness: {
          type: "string",
          enum: [...RELAY_HARNESSES, "agy"],
          description: "Source harness whose session should be extracted.",
        },
        sessionId: {
          type: "string",
          description: "Optional session ID or substring. Defaults to the most recent active session.",
        },
        compactionHarness: {
          type: "string",
          enum: [...RELAY_COMPACTION_HARNESSES],
          description: "Ready native-provider harness that performs the AI compaction.",
        },
        compactionModel: {
          type: "string",
          description: "Optional model override for the selected compaction harness.",
        },
        compactionEffort: {
          type: "string",
          enum: [...THINKING_EFFORT_ORDER],
          description: "Optional thinking effort level (defaults to 'medium' when omitted).",
        },
      },
      required: ["harness"],
    },
  },
  {
    name: "relay_pull",
    description:
      "Pull a staged MetaRelay session handoff by its handoffId (e.g. hr_a1b2c3d4) so you can continue where another harness left off.",
    inputSchema: {
      type: "object",
      properties: {
        handoffId: {
          type: "string",
          description: "Staged handoff ID (hr_...) provided by the user.",
        },
      },
      required: ["handoffId"],
    },
  },
];

const TOOL_NAMES = new Set(RELAY_TOOLS.map((t) => t.name));

function jsonResult(data: unknown, isError = false): CallToolResult {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

export function createRelayMcpProvider(service: RelayService): BuiltInToolProvider {
  return {
    listTools: () => RELAY_TOOLS,
    canHandle: (toolName) => TOOL_NAMES.has(toolName),
    getInstructions: () => {
      return `Session Relay ready. Use relay_pull(handoffId) to load a staged handoff, or relay_list_sessions + relay_extract(harness, sessionId?, compactionHarness) to pull a compacted handoff directly from Codex, Claude Code, OpenClaw, or Antigravity.`;
    },
    callTool: async (name, rawArgs) => {
      const args = rawArgs ?? {};
      try {
        if (name === "relay_list_sessions") {
          const rawHarness =
            typeof args.harness === "string" ? args.harness.trim().toLowerCase() : "all";
          const harness =
            rawHarness === "all" || !rawHarness ? "all" : normalizeRelayHarness(rawHarness);
          const limit = typeof args.limit === "number" ? args.limit : undefined;
          const sessions = await service.listSessions({ harness, limit });
          return jsonResult({ sessions });
        }

        if (name === "relay_extract") {
          const harness = normalizeRelayHarness(String(args.harness ?? ""));
          const result = await service.extract({
            harness,
            sessionId: typeof args.sessionId === "string" ? args.sessionId : undefined,
            mode: "compact",
            compactionHarness:
              typeof args.compactionHarness === "string"
                ? (args.compactionHarness as RelayCompactionHarness)
                : undefined,
            compactionModel:
              typeof args.compactionModel === "string" ? args.compactionModel : undefined,
            compactionEffort:
              typeof args.compactionEffort === "string" ? args.compactionEffort : undefined,
          });
          return jsonResult(result);
        }

        if (name === "relay_pull") {
          const handoffId = String(args.handoffId ?? "").trim();
          if (!handoffId) {
            return jsonResult({ error: "handoffId is required (e.g. hr_a1b2c3d4)." }, true);
          }
          const handoff = await service.handoffs.get(handoffId);
          if (!handoff) {
            return jsonResult(
              { error: `Handoff "${handoffId}" was not found or has expired.` },
              true,
            );
          }
          return jsonResult(handoff);
        }

        return jsonResult({ error: `Unknown relay tool: ${name}` }, true);
      } catch (err) {
        if (err instanceof CompactionHarnessRequiredError) {
          return jsonResult(
            { code: err.code, error: err.message, readyHarnesses: err.readyHarnesses },
            true,
          );
        }
        return jsonResult(
          { error: err instanceof Error ? err.message : String(err) },
          true,
        );
      }
    },
  };
}

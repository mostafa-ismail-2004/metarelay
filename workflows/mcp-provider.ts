import type { CallToolResult, Tool } from "@modelcontextprotocol/server";
import type { BuiltInToolProvider } from "../mcp/proxy-server.js";
import type { WorkflowHistoryStore } from "./history.js";
import {
  WorkflowConflictError,
  getWorkflowHarnessIds,
  type WorkflowSchedule,
  type WorkflowStore,
} from "./store.js";

const INLINE_CATALOG_LIMIT = 25;

const WORKFLOW_TOOLS: Tool[] = [
  {
    name: "workflow_list",
    description:
      "List named reusable Markdown workflows under ~/.metarelay/workflows/ with title, description, tags, and optional cron schedule.",
    inputSchema: {
      type: "object",
      properties: {
        tag: { type: "string" },
        scheduledOnly: { type: "boolean" },
      },
    },
  },
  {
    name: "workflow_load",
    description:
      "Load a named workflow's full Markdown instructions, schedule config, and revision.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
      },
      required: ["name"],
    },
  },
  {
    name: "workflow_write",
    description:
      "Create or update a named workflow (<name>.md). Pass expectedRevision when updating an existing workflow.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        schedule: {
          type: ["object", "null"],
          properties: {
            cron: { type: "string" },
            enabled: { type: "boolean" },
            harness: { type: "string", enum: getWorkflowHarnessIds() },
            model: { type: "string" },
            timeoutMs: { type: "number" },
          },
        },
        body: { type: "string" },
        expectedRevision: { type: "string" },
      },
      required: ["name", "title", "description", "body"],
    },
  },
  {
    name: "workflow_delete",
    description: "Delete a named workflow.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
      },
      required: ["name"],
    },
  },
  {
    name: "workflow_runs",
    description:
      "List recent execution history records (status, harness, model, duration, summary) for a named workflow.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        limit: { type: "number" },
      },
      required: ["name"],
    },
  },
];

const TOOL_NAMES = new Set(WORKFLOW_TOOLS.map((t) => t.name));

function jsonResult(data: unknown, isError = false): CallToolResult {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

export function createWorkflowsMcpProvider(
  store: WorkflowStore,
  history: WorkflowHistoryStore,
): BuiltInToolProvider {
  return {
    listTools: () => WORKFLOW_TOOLS,
    canHandle: (toolName) => TOOL_NAMES.has(toolName),
    getInstructions: async () => {
      const workflows = await store.list();
      if (workflows.length === 0) {
        return "Shared workflows store is ready (0 workflows). Use workflow_write or `metarelay workflows seed` to add workflows.";
      }
      if (workflows.length <= INLINE_CATALOG_LIMIT) {
        const lines = workflows.map((w) => {
          const sched = w.schedule?.enabled ? ` (scheduled: ${w.schedule.cron})` : "";
          return `- ${w.name}: ${w.description.slice(0, 120)}${sched}`;
        });
        return [
          `Shared workflows (${workflows.length} available — call workflow_load(name) before running a matching procedure):`,
          ...lines,
        ].join("\n");
      }
      return `Shared workflows (${workflows.length} available). Call workflow_list() to find matching workflows, then workflow_load(name) to load instructions.`;
    },
    callTool: async (toolName, rawArgs) => {
      const args = rawArgs ?? {};
      try {
        switch (toolName) {
          case "workflow_list": {
            const workflows = await store.list({
              tag: typeof args.tag === "string" ? args.tag : undefined,
              scheduledOnly: Boolean(args.scheduledOnly),
            });
            return jsonResult({ workflows });
          }

          case "workflow_load": {
            const name = String(args.name ?? "");
            const doc = await store.load(name);
            if (!doc) {
              return jsonResult({ error: `Workflow not found: ${name}` }, true);
            }
            return jsonResult(doc);
          }

          case "workflow_write": {
            const doc = await store.write({
              name: String(args.name ?? ""),
              title: String(args.title ?? ""),
              description: String(args.description ?? ""),
              tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
              schedule:
                args.schedule === null
                  ? null
                  : args.schedule && typeof args.schedule === "object"
                    ? (args.schedule as WorkflowSchedule)
                    : undefined,
              body: String(args.body ?? ""),
              expectedRevision:
                typeof args.expectedRevision === "string" ? args.expectedRevision : undefined,
            });
            return jsonResult(doc);
          }

          case "workflow_delete": {
            const name = String(args.name ?? "");
            const deleted = await store.delete(name);
            return jsonResult({ ok: deleted, name }, !deleted);
          }

          case "workflow_runs": {
            const name = String(args.name ?? "");
            const limit = typeof args.limit === "number" ? args.limit : 20;
            const runs = await history.listRuns(name, limit);
            return jsonResult({ workflow: name, runs });
          }

          default:
            return jsonResult({ error: `Unknown workflow tool "${toolName}"` }, true);
        }
      } catch (err) {
        if (err instanceof WorkflowConflictError) {
          return jsonResult(
            {
              code: err.code,
              error: err.message,
              expectedRevision: err.expectedRevision,
              currentRevision: err.currentRevision,
            },
            true,
          );
        }
        return jsonResult({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  };
}

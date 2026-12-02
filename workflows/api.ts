import type { FastifyInstance } from "fastify";
import { ZodError } from "zod";
import type { WorkflowHistoryStore } from "./history.js";
import type { WorkflowRunner } from "./runner.js";
import { syncOsSchedules } from "./scheduler.js";
import {
  WorkflowConflictError,
  workflowScheduleSchema,
  type WorkflowHarness,
  type WorkflowSchedule,
  type WorkflowStore,
} from "./store.js";

function handleWorkflowError(err: unknown): { status: number; body: Record<string, unknown> } {
  if (err instanceof WorkflowConflictError) {
    return {
      status: 409,
      body: {
        code: err.code,
        error: err.message,
        expectedRevision: err.expectedRevision,
        currentRevision: err.currentRevision,
      },
    };
  }
  if (err instanceof ZodError) {
    return {
      status: 400,
      body: {
        error: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      },
    };
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/not found/i.test(msg)) {
    return { status: 404, body: { error: msg } };
  }
  if (/already running/i.test(msg)) {
    return { status: 409, body: { error: msg } };
  }
  if (/invalid|traversal|required/i.test(msg)) {
    return { status: 400, body: { error: msg } };
  }
  return { status: 500, body: { error: msg } };
}

export function mountWorkflowsApi(
  app: FastifyInstance,
  deps: {
    store: WorkflowStore;
    history: WorkflowHistoryStore;
    runner: WorkflowRunner;
    defaultHarness: Exclude<WorkflowHarness, "auto">;
  },
): void {
  const { store, history, runner, defaultHarness } = deps;

  app.get<{ Querystring: { tag?: string; scheduledOnly?: string } }>(
    "/api/workflows",
    async (req) => {
      const workflows = await store.list({
        tag: req.query.tag,
        scheduledOnly: req.query.scheduledOnly === "true",
      });
      return { workflows };
    },
  );

  app.post("/api/workflows/seed", async () => {
    const result = await store.seedDefaults();
    return { ok: true, ...result };
  });

  app.post("/api/workflows/sync-schedules", async (_req, reply) => {
    try {
      const all = await store.list();
      const result = await syncOsSchedules(all);
      return reply.send({ ok: true, ...result });
    } catch (err) {
      const { status, body } = handleWorkflowError(err);
      return reply.status(status).send(body);
    }
  });

  app.get<{ Params: { name: string } }>("/api/workflows/:name", async (req, reply) => {
    try {
      const doc = await store.load(req.params.name);
      if (!doc) {
        return reply.status(404).send({ error: `Workflow not found: ${req.params.name}` });
      }
      return reply.send({ workflow: doc });
    } catch (err) {
      const { status, body } = handleWorkflowError(err);
      return reply.status(status).send(body);
    }
  });

  app.post("/api/workflows", async (req, reply) => {
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const doc = await store.write({
        name: String(b.name ?? ""),
        title: String(b.title ?? ""),
        description: String(b.description ?? ""),
        tags: Array.isArray(b.tags) ? b.tags.map(String) : undefined,
        schedule:
          b.schedule === null
            ? null
            : b.schedule && typeof b.schedule === "object"
              ? (b.schedule as WorkflowSchedule)
              : undefined,
        body: String(b.body ?? ""),
        expectedRevision:
          typeof b.expectedRevision === "string" ? b.expectedRevision : undefined,
      });
      return reply.send({ workflow: doc });
    } catch (err) {
      const { status, body } = handleWorkflowError(err);
      return reply.status(status).send(body);
    }
  });

  app.delete<{ Params: { name: string } }>("/api/workflows/:name", async (req, reply) => {
    try {
      const deleted = await store.delete(req.params.name);
      if (!deleted) {
        return reply.status(404).send({ error: `Workflow not found: ${req.params.name}` });
      }
      return reply.send({ ok: true, name: req.params.name });
    } catch (err) {
      const { status, body } = handleWorkflowError(err);
      return reply.status(status).send(body);
    }
  });

  app.put<{ Params: { name: string } }>(
    "/api/workflows/:name/schedule",
    async (req, reply) => {
      try {
        const b = (req.body ?? {}) as Record<string, unknown>;
        const syncOs = Boolean(b.syncOs);
        let schedule: WorkflowSchedule | null = null;
        if (b.schedule !== null) {
          schedule = workflowScheduleSchema.parse(b.schedule ?? b);
        }
        const doc = await store.updateSchedule(req.params.name, schedule);
        let syncResult;
        if (syncOs) {
          syncResult = await syncOsSchedules(await store.list());
        }
        return reply.send({ workflow: doc, ...(syncResult ? { sync: syncResult } : {}) });
      } catch (err) {
        const { status, body } = handleWorkflowError(err);
        return reply.status(status).send(body);
      }
    },
  );

  app.post<{ Params: { name: string } }>("/api/workflows/:name/run", async (req, reply) => {
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const record = await runner.run(req.params.name, {
        trigger: "api",
        harnessOverride:
          typeof b.harness === "string" ? (b.harness as WorkflowHarness) : undefined,
        modelOverride: typeof b.model === "string" ? b.model : undefined,
        dryRun: Boolean(b.dryRun),
        defaultHarness,
      });
      return reply.send({ run: record });
    } catch (err) {
      const { status, body } = handleWorkflowError(err);
      return reply.status(status).send(body);
    }
  });

  app.get<{ Params: { name: string }; Querystring: { limit?: string } }>(
    "/api/workflows/:name/runs",
    async (req, reply) => {
      try {
        const limit = req.query.limit ? Number(req.query.limit) : 20;
        const runs = await history.listRuns(req.params.name, limit);
        return reply.send({ workflow: req.params.name, runs });
      } catch (err) {
        const { status, body } = handleWorkflowError(err);
        return reply.status(status).send(body);
      }
    },
  );

  app.get<{ Params: { name: string; runId: string } }>(
    "/api/workflows/:name/runs/:runId",
    async (req, reply) => {
      try {
        const detail = await history.readRunLog(req.params.name, req.params.runId);
        if (!detail) {
          return reply.status(404).send({ error: `Run not found: ${req.params.runId}` });
        }
        return reply.send(detail);
      } catch (err) {
        const { status, body } = handleWorkflowError(err);
        return reply.status(status).send(body);
      }
    },
  );
}

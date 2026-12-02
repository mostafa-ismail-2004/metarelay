import type { FastifyInstance } from "fastify";
import { ZodError } from "zod";
import {
  RELAY_COMPACTION_HARNESSES,
  RELAY_MODES,
  type RelayCompactionHarness,
  type RelayMode,
} from "../mcp/config.js";
import { RawContextTooLargeError, type RelayService } from "./compactor.js";
import { normalizeRelayHarness } from "./extractors.js";
import {
  NATIVE_COMPACTION_HARNESSES,
  THINKING_EFFORT_ORDER,
  type NativeCompactionHarnessId,
} from "./health.js";

function handleRelayError(err: unknown): { status: number; body: Record<string, unknown> } {
  if (err instanceof RawContextTooLargeError) {
    return {
      status: 413,
      body: {
        code: err.code,
        error: err.message,
        charCount: err.charCount,
        tokenCount: err.tokenCount,
        tokenCountExact: err.tokenCountExact,
        maxRawChars: err.maxRawChars,
        readyHarnesses: err.readyHarnesses,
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
  if (/not found|no native sessions/i.test(msg)) {
    return { status: 404, body: { error: msg } };
  }
  if (/unknown harness|expected|invalid|required|requires selecting/i.test(msg)) {
    return { status: 400, body: { error: msg } };
  }
  if (/no ready native compaction harness|auth_required|quota_exhausted|not_installed/i.test(msg)) {
    return { status: 503, body: { error: msg } };
  }
  return { status: 500, body: { error: msg } };
}

export function mountRelayApi(app: FastifyInstance, service: RelayService): void {
  app.get("/api/relay/harnesses", async () => {
    const harnesses = await service.getHarnessHealth();
    return { harnesses };
  });

  app.post<{ Params: { id: string } }>(
    "/api/relay/harnesses/:id/reset",
    async (req, reply) => {
      const id = req.params.id.trim().toLowerCase();
      if (!(NATIVE_COMPACTION_HARNESSES as readonly string[]).includes(id)) {
        return reply.status(400).send({
          error: `Unknown native compaction harness "${req.params.id}". Expected one of: ${NATIVE_COMPACTION_HARNESSES.join(", ")}.`,
        });
      }
      const harnesses = await service.resetHarnessHealth(id as NativeCompactionHarnessId);
      const harness = harnesses.find((h) => h.id === id);
      return reply.send({ ok: true, harness, harnesses });
    },
  );

  app.get("/api/relay/config", async () => ({
    relay: service.getConfig(),
  }));

  app.put("/api/relay/config", async (req, reply) => {
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const patch: Record<string, unknown> = {};
      if (b.mode !== undefined) {
        if (typeof b.mode !== "string" || !(RELAY_MODES as readonly string[]).includes(b.mode)) {
          return reply.status(400).send({ error: `Invalid mode "${String(b.mode)}". Expected raw | compact.` });
        }
        patch.mode = b.mode as RelayMode;
      }
      if (b.keepRecentTurns !== undefined) {
        patch.keepRecentTurns = Number(b.keepRecentTurns);
      }
      const relay = await service.updateConfig(patch);
      return reply.send({ relay });
    } catch (err) {
      const { status, body } = handleRelayError(err);
      return reply.status(status).send(body);
    }
  });

  app.get<{ Querystring: { harness?: string; limit?: string } }>(
    "/api/relay/sessions",
    async (req, reply) => {
      try {
        const rawHarness = req.query.harness?.trim().toLowerCase();
        const harness =
          !rawHarness || rawHarness === "all"
            ? "all"
            : normalizeRelayHarness(rawHarness);
        const limit = req.query.limit ? Number(req.query.limit) : undefined;
        const sessions = await service.listSessions({ harness, limit });
        return reply.send({ sessions });
      } catch (err) {
        const { status, body } = handleRelayError(err);
        return reply.status(status).send(body);
      }
    },
  );

  app.post("/api/relay/extract", async (req, reply) => {
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const harness = normalizeRelayHarness(String(b.harness ?? ""));
      const mode =
        b.mode === undefined
          ? undefined
          : b.mode === "raw" || b.mode === "compact"
            ? (b.mode as RelayMode)
            : (() => {
                throw new Error(`Invalid mode "${String(b.mode)}". Expected raw | compact.`);
              })();

      let compactionHarness: RelayCompactionHarness | undefined;
      if (b.compactionHarness !== undefined && b.compactionHarness !== "") {
        if (
          typeof b.compactionHarness !== "string" ||
          !(RELAY_COMPACTION_HARNESSES as readonly string[]).includes(b.compactionHarness)
        ) {
          throw new Error(
            `Invalid compactionHarness "${String(b.compactionHarness)}". Expected one of: ${RELAY_COMPACTION_HARNESSES.join(", ")}.`,
          );
        }
        compactionHarness = b.compactionHarness as RelayCompactionHarness;
      }

      let compactionEffort: string | undefined;
      if (b.compactionEffort !== undefined && b.compactionEffort !== "") {
        const eff = String(b.compactionEffort).trim().toLowerCase();
        if (!(THINKING_EFFORT_ORDER as readonly string[]).includes(eff)) {
          throw new Error(
            `Invalid compactionEffort "${String(b.compactionEffort)}". Expected one of: ${THINKING_EFFORT_ORDER.join(", ")}.`,
          );
        }
        compactionEffort = eff;
      }

      const result = await service.extract({
        harness,
        sessionId: typeof b.sessionId === "string" && b.sessionId.trim() ? b.sessionId : undefined,
        mode,
        compactionHarness,
        compactionModel:
          typeof b.compactionModel === "string" ? b.compactionModel : undefined,
        compactionEffort,
        keepRecentTurns:
          typeof b.keepRecentTurns === "number" ? b.keepRecentTurns : undefined,
        enforceRawCap: b.allowOversizePreview === true ? false : true,
      });
      return reply.send(result);
    } catch (err) {
      const { status, body } = handleRelayError(err);
      return reply.status(status).send(body);
    }
  });
}

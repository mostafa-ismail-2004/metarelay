import type { FastifyInstance } from "fastify";
import { z, ZodError } from "zod";
import type { UnifiedHarnessStatus } from "../harnesses/types.js";
import type { MetaRelayConfig } from "./config.js";
import type { HarnessSyncResult } from "./harness-sync.js";
import {
  describePresetConnect,
  presetRemoteConfig,
  presetServerInput,
  type PresetConnectInput,
} from "./preset-auth.js";
import { findPresetById, KNOWN_MCP_PRESETS, searchPresets, type McpServerPreset } from "./presets.js";
import {
  upsertServerInputSchema,
  type McpRegistry,
  type ServerConfigView,
} from "./registry.js";
import type { MetaRelayProxyServer } from "./proxy-server.js";
import {
  probeRemoteServer,
  type UpstreamManager,
  type UpstreamSnapshot,
} from "./upstream-manager.js";

export type { UnifiedHarnessStatus };

export interface ServerSummaryResponse {
  config: ServerConfigView;
  runtime: UpstreamSnapshot;
}

/** Thrown when a pasted token fails verification; nothing has been saved. */
class TokenRejectedError extends Error {}

/**
 * For presets whose server checks tokens during the MCP handshake, connect once with the
 * pasted token before it is stored, so a typo never ends up in servers.yaml.
 */
async function verifyPresetToken(preset: McpServerPreset, input: PresetConnectInput): Promise<void> {
  if (preset.auth.kind !== "token" || preset.auth.validatesOn !== "connect" || !input.token?.trim()) {
    return;
  }
  const token = input.token.trim();
  const result = await probeRemoteServer(presetRemoteConfig(preset, { token }), { timeoutMs: 15_000 });
  if (result.ok) return;
  const detail = result.error.split(token).join("***");
  const label = /^[A-Z]{2}/.test(preset.auth.label)
    ? preset.auth.label
    : preset.auth.label.charAt(0).toLowerCase() + preset.auth.label.slice(1);
  throw new TokenRejectedError(
    result.authRejected
      ? `${preset.name} rejected this ${label}. Check it and try again.`
      : `Could not reach ${preset.name} to verify the ${label}: ${detail}`,
  );
}

/** Largest page a paged request (one that sends `limit`) may ask for. */
export const SERVER_PAGE_MAX_LIMIT = 100;

const serverListQuerySchema = z.object({
  q: z.string().max(200).optional(),
  // Paging is opt-in: without `limit` every server is returned (CLI, scripts). The console pages.
  limit: z.coerce.number().int().min(1).max(SERVER_PAGE_MAX_LIMIT).optional(),
  offset: z.coerce.number().int().min(0).default(0),
});

/** Totals over every registered server, independent of the page or search. */
export interface ServerListSummary {
  servers: number;
  connected: number;
  tools: number;
  /** Servers that need sign-in or failed to connect. */
  attention: number;
}

export interface ServerListResponse {
  servers: ServerSummaryResponse[];
  /** Servers matching `q` (all servers when there is no query). */
  total: number;
  /** The page size asked for, or null when the request was not paged. */
  limit: number | null;
  offset: number;
  summary: ServerListSummary;
}

function presetConnectInput(body: Record<string, unknown>): PresetConnectInput {
  return {
    id: typeof body.id === "string" ? body.id : undefined,
    name: typeof body.name === "string" ? body.name : undefined,
    token: typeof body.token === "string" ? body.token : undefined,
  };
}

function formatError(err: unknown): { statusCode: number; error: string } {
  if (err instanceof ZodError) {
    return {
      statusCode: 400,
      error: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
    };
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (err instanceof TokenRejectedError) {
    return { statusCode: 400, error: msg };
  }
  if (/not found|unknown mcp server/i.test(msg)) {
    return { statusCode: 404, error: msg };
  }
  if (/required|invalid/i.test(msg)) {
    return { statusCode: 400, error: msg };
  }
  return { statusCode: 500, error: msg };
}

export function mountManagementApi(
  app: FastifyInstance,
  deps: {
    config: MetaRelayConfig;
    instanceId: string;
    registry: McpRegistry;
    upstreams: UpstreamManager;
    proxy: MetaRelayProxyServer;
    scanHarnesses: () => Promise<UnifiedHarnessStatus[]>;
    syncHarnessesNow: () => Promise<HarnessSyncResult[]>;
    /** Catalog override for tests; defaults to the built-in presets. */
    presets?: readonly McpServerPreset[];
  },
): void {
  const {
    config,
    instanceId,
    registry,
    upstreams,
    proxy,
    scanHarnesses,
    syncHarnessesNow,
    presets = KNOWN_MCP_PRESETS,
  } = deps;

  app.get("/api/health", async () => {
    const snapshots = await upstreams.getAllSnapshots();
    const connectedServers = snapshots.filter((s) => s.status === "connected").length;
    const totalTools = snapshots.reduce((sum, s) => sum + s.toolCount, 0);
    return {
      ok: true,
      service: "metarelay",
      instanceId,
      version: "0.1.0",
      mcpEndpoint: `${config.baseUrl}/mcp`,
      configFile: config.repoConfigFile,
      serversFile: config.serversFile,
      connectedServers,
      totalServers: snapshots.length,
      totalTools,
      activeSessions: proxy.activeSessionCount,
    };
  });

  app.get("/api/harnesses", async () => ({
    mcpEndpoint: `${config.baseUrl}/mcp`,
    harnesses: await scanHarnesses(),
  }));

  app.post("/api/harnesses/sync", async () => {
    const harnesses = await syncHarnessesNow();
    return {
      ok: true,
      mcpEndpoint: `${config.baseUrl}/mcp`,
      harnesses,
    };
  });

  app.get<{ Querystring: { q?: string } }>("/api/mcp/presets", async (req) => {
    const configured = registry.getAll();
    const query = typeof req.query.q === "string" ? req.query.q.slice(0, 200) : "";
    const results = [];
    for (const preset of searchPresets(query, presets)) {
      const { auth: _auth, ...view } = preset;
      const server = configured.get(preset.id);
      // Lets catalog cards show the server's state without loading the (paged) server list.
      const snapshot = server ? await upstreams.getSnapshot(preset.id) : undefined;
      results.push({
        ...view,
        connect: describePresetConnect(preset),
        installed: Boolean(server),
        status: server ? (snapshot?.status ?? (server.enabled ? "connecting" : "disabled")) : undefined,
        statusError: snapshot?.error,
      });
    }
    return { presets: results };
  });

  app.get<{ Querystring: Record<string, string | undefined> }>("/api/mcp/servers", async (req, reply) => {
    const parsed = serverListQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      const { statusCode, error } = formatError(parsed.error);
      return reply.status(statusCode).send({ error });
    }
    const { limit, offset } = parsed.data;
    const query = parsed.data.q?.trim().toLowerCase() ?? "";

    const all = [...registry.getAll().entries()];
    const statusOf = async (id: string, enabled: boolean): Promise<UpstreamSnapshot> =>
      (await upstreams.getSnapshot(id)) ?? {
        id,
        status: enabled ? "connecting" : "disabled",
        toolCount: 0,
        tools: [],
        hasOAuthTokens: false,
      };

    const summary: ServerListSummary = { servers: all.length, connected: 0, tools: 0, attention: 0 };
    for (const [id, cfg] of all) {
      const snapshot = await statusOf(id, cfg.enabled);
      if (snapshot.status === "connected") {
        summary.connected++;
        summary.tools += snapshot.toolCount;
      } else if (snapshot.status === "needs_auth" || snapshot.status === "error") {
        summary.attention++;
      }
    }

    const matching = query
      ? all.filter(([id, cfg]) => `${cfg.name ?? id} ${id} ${cfg.transport}`.toLowerCase().includes(query))
      : all;

    // Full views (secret masking, tool lists) are only built for the servers returned.
    const servers: ServerSummaryResponse[] = [];
    const page = limit === undefined ? matching.slice(offset) : matching.slice(offset, offset + limit);
    for (const [id, cfg] of page) {
      servers.push({ config: await registry.toView(id, cfg), runtime: await statusOf(id, cfg.enabled) });
    }
    const body: ServerListResponse = { servers, total: matching.length, limit: limit ?? null, offset, summary };
    return body;
  });

  app.post("/api/mcp/servers", async (req, reply) => {
    try {
      const body = req.body as Record<string, unknown>;
      // Quick-connect shorthand: { presetId: "linear" } or { presetId: "github", token }
      let payload: Record<string, unknown> = body;
      if (typeof body?.presetId === "string" && !body.transport) {
        const preset = findPresetById(body.presetId, presets);
        if (!preset) {
          return reply.status(404).send({ error: `Unknown preset "${body.presetId}"` });
        }
        const input = presetConnectInput(body);
        payload = presetServerInput(preset, input);
        if (registry.get(String(payload.id))) {
          return reply
            .status(409)
            .send({ error: `Server "${String(payload.id)}" already exists. Use PUT to update.` });
        }
        await verifyPresetToken(preset, input);
      }

      const parsed = upsertServerInputSchema.parse(payload);
      if (registry.get(parsed.id)) {
        return reply
          .status(409)
          .send({ error: `Server "${parsed.id}" already exists. Use PUT to update.` });
      }

      const saved = await registry.upsertFromForm(parsed);
      await upstreams.reconcile(registry.getAll());
      const view = await registry.toView(parsed.id, saved);
      const runtime = await upstreams.getSnapshot(parsed.id);
      return reply.status(201).send({ server: { config: view, runtime } });
    } catch (err) {
      const { statusCode, error } = formatError(err);
      return reply.status(statusCode).send({ error });
    }
  });

  app.put<{ Params: { id: string } }>("/api/mcp/servers/:id", async (req, reply) => {
    try {
      const { id } = req.params;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const parsed = upsertServerInputSchema.parse({ ...body, id });
      const saved = await registry.upsertFromForm(parsed);
      await upstreams.reconcile(registry.getAll());
      const view = await registry.toView(id, saved);
      const runtime = await upstreams.getSnapshot(id);
      return reply.send({ server: { config: view, runtime } });
    } catch (err) {
      const { statusCode, error } = formatError(err);
      return reply.status(statusCode).send({ error });
    }
  });

  /** Replaces the pasted token of a server added from a token preset. */
  app.post<{ Params: { id: string } }>("/api/mcp/servers/:id/token", async (req, reply) => {
    try {
      const { id } = req.params;
      const existing = registry.get(id);
      if (!existing) {
        return reply.status(404).send({ error: `Server "${id}" not found` });
      }
      const preset = existing.presetId ? findPresetById(existing.presetId, presets) : undefined;
      if (!preset || preset.auth.kind !== "token") {
        return reply.status(400).send({ error: `Server "${id}" was not added from a token preset` });
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const input: PresetConnectInput = {
        id,
        name: existing.name,
        token: typeof body.token === "string" ? body.token : undefined,
      };
      const payload = presetServerInput(preset, input);
      await verifyPresetToken(preset, input);
      const saved = await registry.upsertFromForm({ ...payload, enabled: existing.enabled });
      await upstreams.reconcile(registry.getAll());
      const view = await registry.toView(id, saved);
      const runtime = await upstreams.getSnapshot(id);
      return reply.send({ server: { config: view, runtime } });
    } catch (err) {
      const { statusCode, error } = formatError(err);
      return reply.status(statusCode).send({ error });
    }
  });

  app.delete<{ Params: { id: string } }>("/api/mcp/servers/:id", async (req, reply) => {
    const { id } = req.params;
    const existed = await registry.delete(id);
    if (!existed) {
      return reply.status(404).send({ error: `Server "${id}" not found` });
    }
    await upstreams.reconcile(registry.getAll());
    return reply.send({ ok: true, id });
  });

  app.post<{ Params: { id: string } }>(
    "/api/mcp/servers/:id/reconnect",
    async (req, reply) => {
      try {
        const { id } = req.params;
        await upstreams.connectServer(id);
        const runtime = await upstreams.getSnapshot(id);
        return reply.send({ ok: true, runtime });
      } catch (err) {
        const { statusCode, error } = formatError(err);
        return reply.status(statusCode).send({ error });
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/mcp/servers/:id/oauth/start",
    async (req, reply) => {
      try {
        const { id } = req.params;
        const result = await upstreams.startOAuth(id);
        return reply.send(result);
      } catch (err) {
        const { statusCode, error } = formatError(err);
        return reply.status(statusCode).send({ error });
      }
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/mcp/servers/:id/oauth/callback",
    async (req, reply) => {
      const { id } = req.params;
      const url = new URL(req.raw.url ?? "/", config.baseUrl);
      const oauthError = url.searchParams.get("error");
      if (oauthError) {
        const desc = url.searchParams.get("error_description") ?? oauthError;
        return reply
          .status(400)
          .type("text/html")
          .send(
            `<!doctype html><html><body><h2>OAuth Failed</h2><p>${desc}</p><p>You can close this tab and return to MetaRelay.</p></body></html>`,
          );
      }

      try {
        await upstreams.finishOAuth(id, url.searchParams);
        const redirectTarget = `${config.consoleUrl}/?oauth=success&server=${encodeURIComponent(id)}`;
        return reply.redirect(redirectTarget);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return reply
          .status(400)
          .type("text/html")
          .send(
            `<!doctype html><html><body><h2>OAuth Error</h2><p>${msg}</p></body></html>`,
          );
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/mcp/servers/:id/oauth/revoke",
    async (req, reply) => {
      try {
        const { id } = req.params;
        await upstreams.revokeOAuth(id);
        const runtime = await upstreams.getSnapshot(id);
        return reply.send({ ok: true, runtime });
      } catch (err) {
        const { statusCode, error } = formatError(err);
        return reply.status(statusCode).send({ error });
      }
    },
  );
}

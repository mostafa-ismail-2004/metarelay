export interface HealthResponse {
  ok: boolean;
  service: string;
  version: string;
  mcpEndpoint: string;
  serversFile: string;
  connectedServers: number;
  totalServers: number;
  totalTools: number;
  activeSessions: number;
}

export interface HostHarness {
  id: string;
  name: string;
  label: string;
  provider: string;
  configPath: string;
  detected: boolean;
  installed: boolean;
  synced: boolean;
  supportsCompaction: boolean;
  compactionId?: NativeCompactionHarnessId;
  status: HarnessHealthStatus;
  ready: boolean;
  models: string[];
  modelOptions?: HarnessModelOption[];
  reason?: string;
  fixHint?: string;
  checkedAt: string;
}

export interface McpPreset {
  id: string;
  name: string;
  category: string;
  description: string;
  transport: "http" | "sse";
  url: string;
  connect: PresetConnect;
  docsUrl: string;
  icon: string;
  installed: boolean;
  /** Runtime status of the installed server; absent when the preset is not installed. */
  status?: ServerStatus;
  /** Last connection error of the installed server, if any. */
  statusError?: string;
}

/** How a catalog preset connects: one-click OAuth sign-in or a pasted token. */
export type PresetConnect =
  | { kind: "oauth" }
  | {
      kind: "token";
      label: string;
      createUrl: string;
      hint: string;
      optional: boolean;
      validatesOn: "connect" | "use";
    };

export interface KeyValueField {
  key: string;
  value: string;
  isSecret: boolean;
  hasSecret?: boolean;
}

export interface ServerConfigView {
  id: string;
  name: string;
  presetId?: string;
  transport: "stdio" | "http" | "sse";
  enabled: boolean;
  concurrency?: number;
  timeoutMs: number;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: KeyValueField[];
  url?: string;
  auth?: {
    type: "none" | "bearer" | "api_key" | "oauth";
    hasSecret?: boolean;
    in?: "header" | "query" | "path";
    headerName?: string;
    prefix?: string;
    queryParam?: string;
    clientId?: string;
    hasClientSecret?: boolean;
    scopes?: string[];
  };
  headers?: KeyValueField[];
}

export interface ProxiedTool {
  serverId: string;
  originalName: string;
  namespacedName: string;
  tool: {
    name: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
  };
}

export type ServerStatus = "connected" | "connecting" | "needs_auth" | "error" | "disabled";

export interface ServerSummary {
  config: ServerConfigView;
  runtime: {
    id: string;
    status: ServerStatus;
    error?: string;
    toolCount: number;
    tools: ProxiedTool[];
    hasOAuthTokens: boolean;
    lastConnectedAt?: number;
  };
}

/** Totals over every registered server, whatever page or search is shown. */
export interface ServerListSummary {
  servers: number;
  connected: number;
  tools: number;
  attention: number;
}

export interface ServerPage {
  servers: ServerSummary[];
  /** Servers matching the search (all servers when there is none). */
  total: number;
  /** Page size asked for; null when the request was not paged. */
  limit: number | null;
  offset: number;
  summary: ServerListSummary;
}

export interface ServerPageQuery {
  q?: string;
  limit?: number;
  offset?: number;
}

export type LongTermMemoryType =
  | "profile"
  | "decision"
  | "lesson"
  | "project"
  | "review"
  | "note";
export type MemoryType = LongTermMemoryType | "short_term";

export interface MemoryTemplate {
  type: LongTermMemoryType;
  directory: string | null;
  singletonPath?: string;
  description: string;
  sections: string[];
}

export interface MemoryMeta {
  path: string;
  type: MemoryType;
  title: string;
  summary: string;
  tags: string[];
  updatedBy: string;
  updatedAt: string;
  revision: string;
}

export interface MemoryDocument extends MemoryMeta {
  body: string;
  raw: string;
}

export interface MemorySearchMatch {
  path: string;
  type: MemoryType;
  title: string;
  summary: string;
  tags: string[];
  revision: string;
  score: number;
  snippets: Array<{ line: number; text: string }>;
}

export interface MemoryBrief {
  profile: MemoryDocument | null;
  shortTerm: MemoryDocument | null;
  catalog: MemoryMeta[];
}

export interface SkillMeta {
  name: string;
  description: string;
  triggers: string[];
  tags: string[];
  files: string[];
  revision: string;
  updatedAt: string;
}

export interface SkillDocument extends SkillMeta {
  body: string;
  raw: string;
}

export interface SkillSearchMatch extends SkillMeta {
  score: number;
}

export interface SkillFileContent {
  skill: string;
  path: string;
  content: string;
}

export type RelayMode = "raw" | "compact";
export type RelayHarness = string;
export type NativeCompactionHarnessId = string;
export type HarnessHealthStatus =
  | "ready"
  | "not_installed"
  | "auth_required"
  | "error";

export interface HarnessModelOption {
  id: string;
  label?: string;
  effortLevels: string[];
  effortModelIds?: Record<string, string>;
}

export interface HarnessHealthReport {
  id: NativeCompactionHarnessId;
  label: string;
  provider: string;
  status: HarnessHealthStatus;
  models: string[];
  modelOptions?: HarnessModelOption[];
  reason?: string;
  fixHint?: string;
  checkedAt: string;
}

export interface RelayConfig {
  keepRecentTurns: number;
}

export interface RelaySessionSummary {
  harness: RelayHarness;
  sessionId: string;
  title: string;
  cwd?: string;
  filePath: string;
  updatedAt: string;
  mtimeMs: number;
  turnCount: number;
  sizeBytes: number;
}

export interface RelayExtractResult {
  session: RelaySessionSummary;
  mode: RelayMode;
  cached: boolean;
  content: string;
  turnCount: number;
  charCount: number;
  tokenCount: number;
  tokenCountExact: boolean;
  exceedsRawCap: boolean;
  maxRawChars: number;
  compactionHarness?: NativeCompactionHarnessId;
  compactionModel?: string;
  compactionEffort?: string;
}

export interface RelayHandoffSummary {
  id: string;
  sourceHarness: RelayHarness;
  sessionId: string;
  title: string;
  cwd?: string;
  mode: RelayMode;
  charCount: number;
  tokenCount: number;
  tokenCountExact: boolean;
  compactionHarness?: string;
  compactionModel?: string;
  compactionEffort?: string;
  createdAt: string;
  expiresAt: string;
}

export interface RelayHandoffRecord extends RelayHandoffSummary {
  content: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly data?: Record<string, unknown>;

  constructor(message: string, status: number, data?: Record<string, unknown>) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = typeof data?.code === "string" ? data.code : undefined;
    this.data = data;
  }
}

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      // Only label requests that carry a body: Fastify rejects an empty body sent as JSON
      // (FST_ERR_CTP_EMPTY_JSON_BODY), which broke every DELETE.
      ...(init?.body != null ? { "content-type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json()) as T & { error?: string; code?: string };
  if (!res.ok) {
    throw new ApiError(
      data.error ?? `Request failed (${res.status})`,
      res.status,
      data as Record<string, unknown>,
    );
  }
  return data;
}

export const metaRelayApi = {
  getHealth: () => jsonFetch<HealthResponse>("/api/health"),
  getHarnesses: () =>
    jsonFetch<{ mcpEndpoint: string; harnesses: HostHarness[] }>("/api/harnesses"),
  getPresets: (query = "", signal?: AbortSignal) =>
    jsonFetch<{ presets: McpPreset[] }>(
      `/api/mcp/presets${query ? `?q=${encodeURIComponent(query)}` : ""}`,
      { signal },
    ),
  getServers: (query: ServerPageQuery = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (query.q) params.set("q", query.q);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    if (query.offset !== undefined) params.set("offset", String(query.offset));
    const qs = params.toString();
    return jsonFetch<ServerPage>(`/api/mcp/servers${qs ? `?${qs}` : ""}`, { signal });
  },
  quickConnectPreset: (presetId: string, token?: string) =>
    jsonFetch<{ server: ServerSummary }>("/api/mcp/servers", {
      method: "POST",
      body: JSON.stringify(token ? { presetId, token } : { presetId }),
    }),
  updateServerToken: (id: string, token: string) =>
    jsonFetch<{ server: ServerSummary }>(`/api/mcp/servers/${encodeURIComponent(id)}/token`, {
      method: "POST",
      body: JSON.stringify({ token }),
    }),
  createServer: (payload: Record<string, unknown>) =>
    jsonFetch<{ server: ServerSummary }>("/api/mcp/servers", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateServer: (id: string, payload: Record<string, unknown>) =>
    jsonFetch<{ server: ServerSummary }>(`/api/mcp/servers/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  deleteServer: (id: string) =>
    jsonFetch<{ ok: boolean }>(`/api/mcp/servers/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  reconnectServer: (id: string) =>
    jsonFetch<{ ok: boolean }>(`/api/mcp/servers/${encodeURIComponent(id)}/reconnect`, {
      method: "POST",
      body: "{}",
    }),
  startOAuth: (id: string) =>
    jsonFetch<{ authorizeUrl: string }>(
      `/api/mcp/servers/${encodeURIComponent(id)}/oauth/start`,
      { method: "POST", body: "{}" },
    ),
  revokeOAuth: (id: string) =>
    jsonFetch<{ ok: boolean }>(`/api/mcp/servers/${encodeURIComponent(id)}/oauth/revoke`, {
      method: "POST",
      body: "{}",
    }),

  // Memory
  getMemoryTemplates: () =>
    jsonFetch<{ templates: MemoryTemplate[] }>("/api/memory/templates"),
  getMemoryBrief: () => jsonFetch<MemoryBrief>("/api/memory/brief"),
  listMemory: (opts?: { type?: MemoryType; tag?: string; includeShortTerm?: boolean }) => {
    const params = new URLSearchParams();
    if (opts?.type) params.set("type", opts.type);
    if (opts?.tag) params.set("tag", opts.tag);
    if (opts?.includeShortTerm) params.set("includeShortTerm", "true");
    const qs = params.toString();
    return jsonFetch<{ items: MemoryMeta[] }>(`/api/memory/list${qs ? `?${qs}` : ""}`);
  },
  searchMemory: (q: string, opts?: { type?: MemoryType; tag?: string; limit?: number }) => {
    const params = new URLSearchParams({ q });
    if (opts?.type) params.set("type", opts.type);
    if (opts?.tag) params.set("tag", opts.tag);
    if (opts?.limit) params.set("limit", String(opts.limit));
    return jsonFetch<{ matches: MemorySearchMatch[] }>(`/api/memory/search?${params}`);
  },
  readMemory: (relPath: string) =>
    jsonFetch<{ document: MemoryDocument }>(
      `/api/memory/read?path=${encodeURIComponent(relPath)}`,
    ),
  writeMemory: (payload: {
    path?: string;
    type?: LongTermMemoryType;
    slug?: string;
    title: string;
    summary: string;
    tags?: string[];
    body?: string;
    updatedBy?: string;
    expectedRevision?: string;
  }) =>
    jsonFetch<{ document: MemoryDocument }>("/api/memory/write", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  logShortTerm: (payload: { text: string; harness?: string; tags?: string[] }) =>
    jsonFetch<{ document: MemoryDocument }>("/api/memory/log", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  clearShortTerm: (expectedRevision: string, archive = true) =>
    jsonFetch<{ ok: boolean; archivedPath?: string; document: MemoryDocument }>(
      "/api/memory/short-term/clear",
      {
        method: "POST",
        body: JSON.stringify({ expectedRevision, archive }),
      },
    ),
  deleteMemory: (relPath: string, expectedRevision?: string) => {
    const params = new URLSearchParams({ path: relPath });
    if (expectedRevision) params.set("expectedRevision", expectedRevision);
    return jsonFetch<{ ok: boolean; path: string }>(`/api/memory/delete?${params}`, {
      method: "DELETE",
    });
  },

  // Skills
  listSkills: (tag?: string) => {
    const qs = tag ? `?tag=${encodeURIComponent(tag)}` : "";
    return jsonFetch<{ skills: SkillMeta[] }>(`/api/skills${qs}`);
  },
  searchSkills: (q: string, opts?: { tag?: string; limit?: number }) => {
    const params = new URLSearchParams({ q });
    if (opts?.tag) params.set("tag", opts.tag);
    if (opts?.limit) params.set("limit", String(opts.limit));
    return jsonFetch<{ matches: SkillSearchMatch[] }>(`/api/skills/search?${params}`);
  },
  loadSkill: (name: string) =>
    jsonFetch<{ skill: SkillDocument }>(`/api/skills/${encodeURIComponent(name)}`),
  readSkillFile: (name: string, relPath: string) =>
    jsonFetch<SkillFileContent>(
      `/api/skills/${encodeURIComponent(name)}/file?path=${encodeURIComponent(relPath)}`,
    ),
  writeSkill: (payload: {
    name: string;
    description: string;
    triggers?: string[];
    tags?: string[];
    body: string;
    expectedRevision?: string;
  }) =>
    jsonFetch<{ skill: SkillDocument }>("/api/skills", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  deleteSkill: (name: string) =>
    jsonFetch<{ ok: boolean; name: string }>(`/api/skills/${encodeURIComponent(name)}`, {
      method: "DELETE",
    }),

  // Session Relay
  getRelayConfig: () => jsonFetch<{ relay: RelayConfig }>("/api/relay/config"),
  updateRelayConfig: (patch: Partial<RelayConfig>) =>
    jsonFetch<{ relay: RelayConfig }>("/api/relay/config", {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  listRelaySessions: (params?: { harness?: RelayHarness | "all"; limit?: number }) => {
    const query = new URLSearchParams();
    if (params?.harness) query.set("harness", params.harness);
    if (params?.limit !== undefined) query.set("limit", String(params.limit));
    const qs = query.toString();
    return jsonFetch<{ sessions: RelaySessionSummary[] }>(
      `/api/relay/sessions${qs ? `?${qs}` : ""}`,
    );
  },
  extractRelaySession: (payload: {
    harness: RelayHarness;
    sessionId?: string;
    mode?: RelayMode;
    compactionHarness?: NativeCompactionHarnessId;
    compactionModel?: string;
    compactionEffort?: string;
    keepRecentTurns?: number;
    allowOversizePreview?: boolean;
  }) =>
    jsonFetch<RelayExtractResult>("/api/relay/extract", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  listRelayHandoffs: () =>
    jsonFetch<{ handoffs: RelayHandoffSummary[] }>("/api/relay/handoffs"),
  createRelayHandoff: (payload: {
    sourceHarness: RelayHarness;
    sessionId: string;
    title: string;
    cwd?: string;
    mode: RelayMode;
    content: string;
    charCount: number;
    tokenCount: number;
    tokenCountExact: boolean;
    compactionHarness?: string;
    compactionModel?: string;
    compactionEffort?: string;
  }) =>
    jsonFetch<{ handoff: RelayHandoffRecord; prompt: string }>("/api/relay/handoffs", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  getRelayHandoff: (id: string) =>
    jsonFetch<{ handoff: RelayHandoffRecord; prompt: string }>(
      `/api/relay/handoffs/${encodeURIComponent(id)}`,
    ),
  deleteRelayHandoff: (id: string) =>
    jsonFetch<{ ok: boolean; id: string }>(
      `/api/relay/handoffs/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),
};

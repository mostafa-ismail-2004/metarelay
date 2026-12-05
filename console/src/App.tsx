import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "./components/Icons";
import { MemoryView } from "./components/MemoryView";
import { RelayView } from "./components/RelayView";
import { SkillsView } from "./components/SkillsView";
import {
  metaRelayApi,
  type HealthResponse,
  type HostHarness,
  type KeyValueField,
  type McpPreset,
  type ServerListSummary,
  type ServerSummary,
} from "./lib/api";

type PageKey = "relay" | "proxy" | "memory" | "skills";
type ThemePreference = "light" | "dark" | "system";

const THEME_STORAGE_KEY = "metarelay.theme";

/** Rows per page of "Your servers"; the daemon caps a page at 100. */
const SERVER_PAGE_SIZE = 20;
const EMPTY_SERVER_SUMMARY: ServerListSummary = { servers: 0, connected: 0, tools: 0, attention: 0 };

/** "Personal access token" → "personal access token", but "API key" stays "API key". */
function inlineLabel(label: string): string {
  return /^[A-Z]{2}/.test(label) ? label : label.charAt(0).toLowerCase() + label.slice(1);
}

function withArticle(label: string): string {
  return `${/^[aeiou]/i.test(label) ? "an" : "a"} ${inlineLabel(label)}`;
}

function readInitialTheme(): ThemePreference {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark" || saved === "system") {
      return saved;
    }
  } catch {
    // ignore storage errors
  }
  return "system";
}

interface FormDraft {
  id: string;
  name: string;
  transport: "http" | "sse" | "stdio";
  enabled: boolean;
  url: string;
  authType: "oauth" | "bearer" | "api_key" | "none";
  bearerToken: string;
  apiKey: string;
  apiKeyIn: "header" | "query" | "path";
  apiKeyHeaderName: string;
  apiKeyPrefix: string;
  apiKeyQueryParam: string;
  oauthClientId: string;
  oauthClientSecret: string;
  oauthScopes: string;
  headers: KeyValueField[];
  command: string;
  args: string[];
  cwd: string;
  env: KeyValueField[];
  concurrency: string;
  timeoutMs: string;
}

const EMPTY_DRAFT: FormDraft = {
  id: "",
  name: "",
  transport: "http",
  enabled: true,
  url: "",
  authType: "oauth",
  bearerToken: "",
  apiKey: "",
  apiKeyIn: "header",
  apiKeyHeaderName: "X-API-Key",
  apiKeyPrefix: "",
  apiKeyQueryParam: "api_key",
  oauthClientId: "",
  oauthClientSecret: "",
  oauthScopes: "",
  headers: [],
  command: "",
  args: [],
  cwd: "",
  env: [],
  concurrency: "",
  timeoutMs: "60000",
};

const TRANSPORT_LABELS = { http: "HTTP", sse: "SSE", stdio: "Stdio" } as const;
const AUTH_LABELS = { oauth: "OAuth", bearer: "Bearer", api_key: "API Key", none: "None" } as const;
const STATUS_LABELS: Record<ServerSummary["runtime"]["status"], string> = {
  connected: "Connected",
  connecting: "Connecting…",
  needs_auth: "Needs Auth",
  error: "Error",
  disabled: "Disabled",
};

function draftFromServer(summary: ServerSummary): FormDraft {
  const c = summary.config;
  return {
    id: c.id,
    name: c.name,
    transport: c.transport,
    enabled: c.enabled,
    url: c.url ?? "",
    authType: c.auth?.type ?? "none",
    bearerToken: "",
    apiKey: "",
    apiKeyIn: c.auth?.in ?? "header",
    apiKeyHeaderName: c.auth?.headerName ?? "X-API-Key",
    apiKeyPrefix: c.auth?.prefix ?? "",
    apiKeyQueryParam: c.auth?.queryParam ?? "api_key",
    oauthClientId: c.auth?.clientId ?? "",
    oauthClientSecret: "",
    oauthScopes: (c.auth?.scopes ?? []).join(" "),
    headers: (c.headers ?? []).map((h) => ({ ...h })),
    command: c.command ?? "",
    args: [...(c.args ?? [])],
    cwd: c.cwd ?? "",
    env: (c.env ?? []).map((e) => ({ ...e })),
    concurrency: c.concurrency ? String(c.concurrency) : "",
    timeoutMs: String(c.timeoutMs ?? 60000),
  };
}

export function App() {
  const [page, setPage] = useState<PageKey>("relay");
  const [themePref, setThemePref] = useState<ThemePreference>(readInitialTheme);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [hostHarnesses, setHostHarnesses] = useState<HostHarness[]>([]);
  const [harnessesLoading, setHarnessesLoading] = useState(true);
  // One page of "Your servers"; search and paging run on the daemon.
  const [servers, setServers] = useState<ServerSummary[]>([]);
  const [serverTotal, setServerTotal] = useState(0);
  const [serverSummary, setServerSummary] = useState<ServerListSummary>(EMPTY_SERVER_SUMMARY);
  const [serverQuery, setServerQuery] = useState("");
  const [serverOffset, setServerOffset] = useState(0);
  const [serversLoading, setServersLoading] = useState(true);
  const serverListRef = useRef({ q: "", offset: 0 });
  const serverRequest = useRef<AbortController | null>(null);
  // Known-server catalog (searched server-side)
  const [catalogQuery, setCatalogQuery] = useState("");
  const [catalog, setCatalog] = useState<McpPreset[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [presetIcons, setPresetIcons] = useState<Record<string, string>>({});
  const [connectingPresetId, setConnectingPresetId] = useState<string | null>(null);
  // Paste-a-token dialog for token presets ("add" a new server or "update" a saved token)
  const [tokenDialog, setTokenDialog] = useState<{ preset: McpPreset; mode: "add" | "update" } | null>(null);
  const [tokenValue, setTokenValue] = useState("");
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [tokenSaving, setTokenSaving] = useState(false);
  const catalogRequest = useRef<AbortController | null>(null);
  const catalogQueryRef = useRef("");
  const [daemonError, setDaemonError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [toast, setToast] = useState<string | null>(null);

  // Inspector drawer
  const [inspectServerId, setInspectServerId] = useState<string | null>(null);
  // Kept so the drawer stays open if its server moves off the current page.
  const [inspectSnapshot, setInspectSnapshot] = useState<ServerSummary | null>(null);
  const [toolSearch, setToolSearch] = useState("");

  // Add/Edit modal
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<FormDraft>(EMPTY_DRAFT);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Delete confirm modal
  const [deleteTarget, setDeleteTarget] = useState<ServerSummary | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const resolved =
        themePref === "system" ? (media.matches ? "dark" : "light") : themePref;
      document.documentElement.dataset.theme = resolved;
      document.documentElement.style.colorScheme = resolved;
    };
    apply();
    try {
      localStorage.setItem(THEME_STORAGE_KEY, themePref);
    } catch {
      // ignore
    }
    if (themePref !== "system") return;
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [themePref]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3400);
    return () => clearTimeout(t);
  }, [toast]);

  // Daemon health + MCP servers only. Harness detection runs live CLI probes
  // (model discovery can take ~20 s), so it is loaded separately and never
  // blocks the server list or MCP actions.
  const loadServers = useCallback(async () => {
    const { q, offset } = serverListRef.current;
    serverRequest.current?.abort();
    const controller = new AbortController();
    serverRequest.current = controller;
    setServersLoading(true);
    try {
      const res = await metaRelayApi.getServers({ q, limit: SERVER_PAGE_SIZE, offset }, controller.signal);
      if (controller.signal.aborted) return;
      // The page emptied (for example after a delete): step back to the new last page.
      if (res.servers.length === 0 && offset > 0) {
        setServerOffset(Math.max(0, Math.ceil(res.total / SERVER_PAGE_SIZE) - 1) * SERVER_PAGE_SIZE);
        return;
      }
      setServers(res.servers);
      setServerTotal(res.total);
      setServerSummary(res.summary);
    } catch (err) {
      if (controller.signal.aborted) return;
      throw err;
    } finally {
      if (serverRequest.current === controller) setServersLoading(false);
    }
  }, []);

  /** Loads catalog results for a query; `quiet` refreshes without the loading spinner. */
  const loadCatalog = useCallback(async (query: string, quiet = false) => {
    catalogRequest.current?.abort();
    const controller = new AbortController();
    catalogRequest.current = controller;
    if (!quiet) setCatalogLoading(true);
    try {
      const res = await metaRelayApi.getPresets(query, controller.signal);
      setCatalog(res.presets);
      setCatalogError(null);
      if (!query) {
        setPresetIcons(Object.fromEntries(res.presets.map((p) => [p.id, p.icon])));
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setCatalogError(err instanceof Error ? err.message : String(err));
    } finally {
      if (catalogRequest.current === controller) setCatalogLoading(false);
    }
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [h] = await Promise.all([
        metaRelayApi.getHealth(),
        loadServers(),
        loadCatalog(catalogQueryRef.current, true),
      ]);
      setHealth(h);
      setDaemonError(null);
    } catch (err) {
      setDaemonError(err instanceof Error ? err.message : String(err));
    }
  }, [loadServers, loadCatalog]);

  // Send the server search once the user pauses typing (300 ms), from the first page.
  useEffect(() => {
    const query = search.trim();
    const timer = setTimeout(() => {
      setServerQuery(query);
      setServerOffset(0);
    }, query ? 300 : 0);
    return () => clearTimeout(timer);
  }, [search]);

  // Skip the first run: refreshAll already loads the first page on mount.
  const serverListMounted = useRef(false);
  useEffect(() => {
    serverListRef.current = { q: serverQuery, offset: serverOffset };
    if (!serverListMounted.current) {
      serverListMounted.current = true;
      return;
    }
    loadServers().catch((err: unknown) => {
      setDaemonError(err instanceof Error ? err.message : String(err));
    });
  }, [serverQuery, serverOffset, loadServers]);

  useEffect(() => () => serverRequest.current?.abort(), []);

  useEffect(() => {
    let active = true;
    metaRelayApi
      .getHarnesses()
      .then((res) => {
        if (active) setHostHarnesses(res.harnesses);
      })
      .catch(() => {
        // The sidebar simply shows no harnesses; the daemon error banner covers outages.
      })
      .finally(() => {
        if (active) setHarnessesLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    void refreshAll();
    const params = new URLSearchParams(window.location.search);
    if (params.get("oauth") === "success") {
      const srv = params.get("server");
      setPage("proxy");
      showToast(srv ? `${srv} authorized and connected` : "OAuth connection complete");
      window.history.replaceState({}, "", window.location.pathname);
    }
  }, [refreshAll, showToast]);

  const installedHarnesses = useMemo(
    () => hostHarnesses.filter((h) => h.installed),
    [hostHarnesses],
  );

  const connectedCount = serverSummary.connected;
  const totalTools = serverSummary.tools;
  const authIssueCount = serverSummary.attention;

  const inspectedServer = useMemo(
    () =>
      servers.find((s) => s.config.id === inspectServerId) ??
      (inspectSnapshot?.config.id === inspectServerId ? inspectSnapshot : null),
    [servers, inspectServerId, inspectSnapshot],
  );

  // Ask the backend for the closest matches once the user pauses typing (300 ms).
  // A newer search aborts the one still in flight so stale results never win.
  useEffect(() => {
    const query = catalogQuery.trim();
    const timer = setTimeout(() => {
      catalogQueryRef.current = query;
      void loadCatalog(query);
    }, query ? 300 : 0);
    return () => clearTimeout(timer);
  }, [catalogQuery, loadCatalog]);

  useEffect(() => () => catalogRequest.current?.abort(), []);

  const endpointDisplay = health?.mcpEndpoint ?? "http://127.0.0.1:3847/mcp";

  async function copyEndpoint() {
    try {
      await navigator.clipboard.writeText(endpointDisplay);
      showToast("MCP endpoint copied");
    } catch {
      showToast(`Endpoint: ${endpointDisplay}`);
    }
  }

  function openCustomModal() {
    setEditingId(null);
    setDraft(EMPTY_DRAFT);
    setFormError(null);
    setEditorOpen(true);
  }

  function openEditModal(summary: ServerSummary) {
    setEditingId(summary.config.id);
    setDraft(draftFromServer(summary));
    setFormError(null);
    setEditorOpen(true);
  }

  async function handleStartOAuth(serverId: string) {
    try {
      const { authorizeUrl } = await metaRelayApi.startOAuth(serverId);
      window.open(authorizeUrl, "_blank", "noopener,noreferrer");
      showToast(`Opened OAuth sign-in for ${serverId}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }

  function openTokenDialog(preset: McpPreset, mode: "add" | "update") {
    setTokenDialog({ preset, mode });
    setTokenValue("");
    setTokenError(null);
  }

  async function handleSubmitToken(e: React.FormEvent) {
    e.preventDefault();
    if (!tokenDialog) return;
    const { preset, mode } = tokenDialog;
    const token = tokenValue.trim();
    setTokenSaving(true);
    setTokenError(null);
    try {
      if (mode === "update") {
        await metaRelayApi.updateServerToken(preset.id, token);
      } else {
        await metaRelayApi.quickConnectPreset(preset.id, token || undefined);
      }
      setTokenDialog(null);
      setTokenValue("");
      await refreshAll();
      showToast(mode === "update" ? `${preset.name} token updated` : `${preset.name} connected`);
    } catch (err) {
      setTokenError(err instanceof Error ? err.message : String(err));
    } finally {
      setTokenSaving(false);
    }
  }

  async function handleQuickConnect(preset: McpPreset) {
    if (preset.connect.kind === "token" && !preset.installed) {
      openTokenDialog(preset, "add");
      return;
    }
    setConnectingPresetId(preset.id);
    try {
      if (!preset.installed) {
        await metaRelayApi.quickConnectPreset(preset.id);
      }
      await refreshAll();
      if (preset.connect.kind === "oauth") {
        await handleStartOAuth(preset.id);
      } else {
        showToast(`${preset.name} added`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setConnectingPresetId(null);
    }
  }

  function renderPresetAction(preset: McpPreset) {
    const busy = connectingPresetId === preset.id;
    if (busy) {
      return <span className="catalog-state">Connecting…</span>;
    }
    if (!preset.installed) {
      return (
        <button
          type="button"
          className="button catalog-connect"
          aria-label={`Connect ${preset.name}`}
          onClick={() => void handleQuickConnect(preset)}
        >
          <Icon name="plus" />
          Connect
        </button>
      );
    }
    switch (preset.status) {
      case "connected":
        return <span className="catalog-state connected">Connected</span>;
      case "needs_auth":
        return (
          <button
            type="button"
            className="button catalog-connect"
            onClick={() => void handleStartOAuth(preset.id)}
          >
            <Icon name="key" />
            Sign in
          </button>
        );
      case "error":
        if (preset.connect.kind === "token") {
          return (
            <button
              type="button"
              className="button catalog-connect danger"
              title={preset.statusError ?? undefined}
              onClick={() => openTokenDialog(preset, "update")}
            >
              <Icon name="key" />
              Update token
            </button>
          );
        }
        return (
          <button
            type="button"
            className="button catalog-connect danger"
            title={preset.statusError ?? undefined}
            onClick={() => void handleReconnectPreset(preset)}
          >
            <Icon name="reconnect" />
            Retry
          </button>
        );
      case "disabled":
        return <span className="catalog-state">Disabled</span>;
      default:
        return <span className="catalog-state">Connecting…</span>;
    }
  }

  async function handleSaveCustom(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    const id = draft.id.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) {
      setFormError("Server ID must be lowercase alphanumeric, hyphens, or underscores.");
      return;
    }

    const payload: Record<string, unknown> = {
      id,
      name: draft.name.trim() || id,
      transport: draft.transport,
      enabled: draft.enabled,
      concurrency: draft.concurrency.trim() ? Number(draft.concurrency) : null,
      timeoutMs: Number(draft.timeoutMs) || 60000,
    };

    if (draft.transport === "stdio") {
      if (!draft.command.trim()) {
        setFormError("Command is required for Local Stdio transport.");
        return;
      }
      payload.command = draft.command.trim();
      payload.args = draft.args.filter((a) => a.length > 0);
      if (draft.cwd.trim()) payload.cwd = draft.cwd.trim();
      payload.env = draft.env.filter((row) => row.key.trim().length > 0);
    } else {
      if (!draft.url.trim()) {
        setFormError("Endpoint URL is required for HTTP/SSE transport.");
        return;
      }
      payload.url = draft.url.trim();
      payload.headers = draft.headers.filter((row) => row.key.trim().length > 0);
      if (draft.authType === "none") {
        payload.auth = { type: "none" };
      } else if (draft.authType === "bearer") {
        payload.auth = {
          type: "bearer",
          ...(draft.bearerToken ? { token: draft.bearerToken } : {}),
        };
      } else if (draft.authType === "api_key") {
        payload.auth = {
          type: "api_key",
          in: draft.apiKeyIn,
          headerName: draft.apiKeyHeaderName.trim() || "X-API-Key",
          prefix: draft.apiKeyPrefix.trim() || undefined,
          queryParam: draft.apiKeyQueryParam.trim() || "api_key",
          ...(draft.apiKey ? { key: draft.apiKey } : {}),
        };
      } else {
        payload.auth = {
          type: "oauth",
          clientId: draft.oauthClientId.trim() || undefined,
          clientSecret: draft.oauthClientSecret.trim() || undefined,
          scopes: draft.oauthScopes
            .split(/[\s,]+/)
            .map((s) => s.trim())
            .filter(Boolean),
        };
      }
    }

    setSaving(true);
    try {
      if (editingId) {
        await metaRelayApi.updateServer(editingId, payload);
        showToast(`${draft.name || id} updated`);
      } else {
        await metaRelayApi.createServer(payload);
        showToast(`${draft.name || id} added`);
      }
      await refreshAll();
      setEditorOpen(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleToggle(summary: ServerSummary) {
    const c = summary.config;
    try {
      await metaRelayApi.updateServer(c.id, {
        ...c,
        enabled: !c.enabled,
        concurrency: c.concurrency ?? null,
      });
      await refreshAll();
      showToast(`${c.name} ${!c.enabled ? "enabled" : "disabled"}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleReconnectPreset(preset: McpPreset) {
    try {
      await metaRelayApi.reconnectServer(preset.id);
      await refreshAll();
      showToast(`${preset.name} reconnected`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleReconnect(summary: ServerSummary) {
    if (!summary.config.enabled) {
      showToast(`Enable ${summary.config.name} before reconnecting`);
      return;
    }
    if (summary.runtime.status === "needs_auth") {
      await handleStartOAuth(summary.config.id);
      return;
    }
    try {
      await metaRelayApi.reconnectServer(summary.config.id);
      await refreshAll();
      showToast(`${summary.config.name} reconnected`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    try {
      await metaRelayApi.deleteServer(deleteTarget.config.id);
      if (inspectServerId === deleteTarget.config.id) setInspectServerId(null);
      setDeleteTarget(null);
      await refreshAll();
      showToast(`${deleteTarget.config.name} deleted`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }

  const crumbTitle =
    page === "proxy"
      ? "MCP Proxy"
      : page === "memory"
        ? "Memory"
        : page === "skills"
          ? "Skills"
          : "Session Relay";

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brandmark">
            <Icon name="relay" />
          </span>
          <div>
            MetaRelay
            <small>LOCAL WORKSPACE</small>
          </div>
        </div>

        <div className="nav-area">
          <p className="eyebrow">Workspace</p>
          <nav aria-label="Workspace">
            <button
              type="button"
              aria-current={page === "relay" ? "page" : undefined}
              onClick={() => setPage("relay")}
            >
              <Icon name="relay" />
              Session Relay
            </button>
            <button
              type="button"
              aria-current={page === "proxy" ? "page" : undefined}
              onClick={() => setPage("proxy")}
            >
              <Icon name="server" />
              MCP Proxy
            </button>
            <button
              type="button"
              aria-current={page === "memory" ? "page" : undefined}
              onClick={() => setPage("memory")}
            >
              <Icon name="file" />
              Memory
            </button>
            <button
              type="button"
              aria-current={page === "skills" ? "page" : undefined}
              onClick={() => setPage("skills")}
            >
              <Icon name="skills" />
              Skills
            </button>
          </nav>
        </div>

        <div className="sidebar-bottom">
          <div className="harnesses">
            <p className="eyebrow">Detected Harnesses</p>
            <div className="chips">
              {installedHarnesses.length > 0 ? (
                installedHarnesses.map((h) => <span key={h.id}>{h.name}</span>)
              ) : (
                <span>{harnessesLoading ? "Scanning…" : "None detected"}</span>
              )}
            </div>
          </div>

          <div className="daemon">
            <div>
              <span className={`status-dot ${daemonError ? "offline" : ""}`} />
              <strong>Local daemon</strong>
              <span className={`online ${daemonError ? "offline-label" : ""}`}>
                {daemonError ? "Offline" : "Online"}
              </span>
            </div>
            <code>{endpointDisplay.replace(/^https?:\/\//, "")}</code>
            <button type="button" className="button" onClick={() => void copyEndpoint()}>
              <Icon name="copy" />
              Copy Endpoint
            </button>
          </div>
        </div>
      </aside>

      <main>
        <header className="topbar">
          <span>
            Workspace <span className="slash">/</span> <strong>{crumbTitle}</strong>
          </span>
          <div className="topbar-right">
            <div className="theme-switcher" role="group" aria-label="Theme">
              {(
                [
                  ["light", "Light", "sun"],
                  ["dark", "Dark", "moon"],
                  ["system", "System", "monitor"],
                ] as const
              ).map(([mode, label, iconName]) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={themePref === mode}
                  title={`Theme: ${label}`}
                  onClick={() => setThemePref(mode)}
                >
                  <Icon name={iconName} />
                  <span>{label}</span>
                </button>
              ))}
            </div>
            <span className="local">
              <Icon name="shield" /> Local-first
            </span>
          </div>
        </header>

        <div className="content">
          <div className="page-enter" key={page}>
            {page === "relay" ? (
              <RelayView
                onToast={showToast}
                hostHarnesses={hostHarnesses}
                harnessesLoading={harnessesLoading}
                onHarnessesChange={setHostHarnesses}
              />
            ) : page === "memory" ? (
              <MemoryView onToast={showToast} />
            ) : page === "skills" ? (
              <SkillsView onToast={showToast} />
            ) : (
            <section>
              <div className="page-heading">
                <div>
                  <h1>MCP Proxy</h1>
                  <p>Connect an app once and every harness can use its tools.</p>
                </div>
              </div>

              {daemonError && (
                <div className="error-summary" style={{ marginTop: 16 }} role="alert">
                  Cannot reach the MetaRelay daemon ({daemonError}). Make sure MetaRelay is
                  running.
                </div>
              )}

              <section className="catalog" aria-labelledby="catalog-title">
                <h2 id="catalog-title" className="visually-hidden">Known MCP servers</h2>
                <div className="catalog-toolbar">
                  <label className="search catalog-search">
                    <Icon name="search" />
                    <input
                      type="search"
                      aria-label="Search apps"
                      placeholder="Search apps"
                      value={catalogQuery}
                      onChange={(e) => setCatalogQuery(e.target.value)}
                    />
                    {catalogLoading && <span className="catalog-spinner" aria-hidden="true" />}
                  </label>
                </div>

                {catalogError ? (
                  <div className="error-summary" role="alert">
                    Couldn't load known servers ({catalogError}).
                  </div>
                ) : catalog.length === 0 && !catalogLoading ? (
                  <p className="empty">
                    No apps match “{catalogQuery.trim()}”. You can still add it as a custom server below.
                  </p>
                ) : (
                  <div className="catalog-grid" aria-busy={catalogLoading}>
                    {catalog.map((preset, idx) => (
                      <article
                        className="catalog-card"
                        key={preset.id}
                        style={{ animationDelay: `${Math.min(idx, 9) * 25}ms` }}
                      >
                        <span className="catalog-icon">
                          <img src={preset.icon} alt="" width={22} height={22} loading="lazy" />
                        </span>
                        <div className="catalog-card-head">
                          <h3>{preset.name}</h3>
                          {renderPresetAction(preset)}
                        </div>
                        <p>{preset.description}</p>
                      </article>
                    ))}
                  </div>
                )}

                <div className="custom-server-cta">
                  <span>Don't see your server?</span>
                  <button type="button" className="ghost" onClick={openCustomModal}>
                    <Icon name="plus" />
                    Add a custom server
                  </button>
                </div>
              </section>

              <div className="metrics" aria-live="polite">
                <div className="metric">
                  <div className="metric-top">
                    Connected Servers
                    <span className="metric-icon">
                      <Icon name="server" />
                    </span>
                  </div>
                  <strong>{connectedCount}</strong>
                  <small>Enabled and available</small>
                </div>
                <div className="metric">
                  <div className="metric-top">
                    Total Proxied Tools
                    <span className="metric-icon">
                      <Icon name="tools" />
                    </span>
                  </div>
                  <strong>{totalTools}</strong>
                  <small>Across connected servers</small>
                </div>
                <div className="metric">
                  <div className="metric-top">
                    Attention Needed
                    <span className="metric-icon">
                      <Icon name="key" />
                    </span>
                  </div>
                  <strong>{authIssueCount}</strong>
                  <small>
                    {authIssueCount ? "Auth or connection issues" : "All connections healthy"}
                  </small>
                </div>
              </div>

              <section className="registry" aria-labelledby="registry-title">
                <div className="registry-head">
                  <div>
                    <h2 id="registry-title">
                      Your servers <span className="count">{serverSummary.servers}</span>
                    </h2>
                    <p>Connections exposed through your unified local MCP endpoint.</p>
                  </div>
                  <label className="search">
                    <Icon name="search" />
                    <input
                      aria-label="Search servers"
                      placeholder="Search servers"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                  </label>
                </div>

                <div className="table-heading" aria-hidden="true">
                  <span>Server</span>
                  <span>Connection</span>
                  <span>Status</span>
                  <span>Tools</span>
                  <span>Actions</span>
                </div>

                <div aria-busy={serversLoading}>
                  {servers.length === 0 ? (
                    <p className="empty">
                      {search
                        ? "No servers match your search."
                        : "No servers yet. Connect an app above or add a custom server."}
                    </p>
                  ) : (
                    servers.map((s, idx) => {
                      const mark = s.config.name
                        .split(/\s+/)
                        .slice(0, 2)
                        .map((w) => w[0] ?? "")
                        .join("")
                        .toUpperCase();
                      const authBadge =
                        s.config.transport === "stdio"
                          ? s.config.concurrency
                            ? `Concurrency: ${s.config.concurrency}`
                            : "Local"
                          : AUTH_LABELS[s.config.auth?.type ?? "none"];

                      return (
                        <div
                          className="server-row"
                          key={s.config.id}
                          style={{ animationDelay: `${Math.min(idx, 8) * 35}ms` }}
                        >
                          <button
                            type="button"
                            className="identity"
                            onClick={() => {
                              setToolSearch("");
                              setInspectSnapshot(s);
                              setInspectServerId(s.config.id);
                            }}
                          >
                            {s.config.presetId && presetIcons[s.config.presetId] ? (
                              <span className="server-mark catalog-icon">
                                <img src={presetIcons[s.config.presetId]} alt="" width={18} height={18} />
                              </span>
                            ) : (
                              <span className="server-mark">{mark || "MC"}</span>
                            )}
                            <span>
                              <strong>{s.config.name}</strong>
                              <code>{s.config.id}</code>
                            </span>
                          </button>

                          <div className="connection">
                            <span className="badge">{TRANSPORT_LABELS[s.config.transport]}</span>
                            <span className="badge">{authBadge}</span>
                          </div>

                          <div>
                            <span
                              className={`status ${s.runtime.status}`}
                              title={s.runtime.error ?? undefined}
                            >
                              {STATUS_LABELS[s.runtime.status]}
                            </span>
                          </div>

                          <div className="tools-count">
                            {s.runtime.toolCount > 0 ? s.runtime.toolCount : "—"}
                          </div>

                          <div className="actions">
                            {s.runtime.status === "needs_auth" && (
                              <button
                                type="button"
                                className="button primary"
                                onClick={() => void handleStartOAuth(s.config.id)}
                              >
                                Connect with OAuth
                              </button>
                            )}
                            <button
                              type="button"
                              className="button"
                              onClick={() => {
                                setToolSearch("");
                                setInspectSnapshot(s);
                                setInspectServerId(s.config.id);
                              }}
                            >
                              Inspect Tools
                            </button>
                            <button
                              type="button"
                              className="switch"
                              role="switch"
                              aria-label={`Enable ${s.config.name}`}
                              aria-checked={s.config.enabled}
                              onClick={() => void handleToggle(s)}
                            />
                            <button
                              type="button"
                              className="icon-button"
                              title="Reconnect"
                              aria-label={`Reconnect ${s.config.name}`}
                              onClick={() => void handleReconnect(s)}
                            >
                              <Icon name="reconnect" />
                            </button>
                            <button
                              type="button"
                              className="icon-button"
                              title="Edit"
                              aria-label={`Edit ${s.config.name}`}
                              onClick={() => openEditModal(s)}
                            >
                              <Icon name="edit" />
                            </button>
                            <button
                              type="button"
                              className="icon-button danger"
                              title="Delete"
                              aria-label={`Delete ${s.config.name}`}
                              onClick={() => setDeleteTarget(s)}
                            >
                              <Icon name="trash" />
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>

                {serverTotal > SERVER_PAGE_SIZE && (
                  <nav className="pager" aria-label="Server pages">
                    <span className="pager-range">
                      {serverOffset + 1}–{Math.min(serverOffset + servers.length, serverTotal)} of {serverTotal}
                    </span>
                    <div className="pager-buttons">
                      <button
                        type="button"
                        className="button"
                        disabled={serverOffset === 0 || serversLoading}
                        onClick={() => setServerOffset(Math.max(0, serverOffset - SERVER_PAGE_SIZE))}
                      >
                        Previous
                      </button>
                      <button
                        type="button"
                        className="button"
                        disabled={serverOffset + SERVER_PAGE_SIZE >= serverTotal || serversLoading}
                        onClick={() => setServerOffset(serverOffset + SERVER_PAGE_SIZE)}
                      >
                        Next
                      </button>
                    </div>
                  </nav>
                )}
              </section>
            </section>
          )}
          </div>

        </div>
      </main>

      {/* Tool Inspector Slide-over Drawer */}
      {inspectedServer && (
        <div
          className="modal-backdrop drawer-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setInspectServerId(null);
          }}
        >
          <div className="modal-panel drawer" role="dialog" aria-modal="true">
            <header className="panel-head">
              <div>
                <h2>{inspectedServer.config.name} tools</h2>
                <p>
                  {inspectedServer.config.id} · {inspectedServer.runtime.toolCount} tools
                </p>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="Close"
                onClick={() => setInspectServerId(null)}
              >
                <Icon name="close" />
              </button>
            </header>

            <div className="panel-content stack">
              {inspectedServer.runtime.error && (
                <div className="error-summary">{inspectedServer.runtime.error}</div>
              )}

              <label className="search">
                <Icon name="search" />
                <input
                  aria-label="Search tools"
                  placeholder="Filter by tool name or description"
                  value={toolSearch}
                  onChange={(e) => setToolSearch(e.target.value)}
                />
              </label>

              <div className="stack">
                {inspectedServer.runtime.tools
                  .filter((t) =>
                    `${t.namespacedName} ${t.tool.description ?? ""}`
                      .toLowerCase()
                      .includes(toolSearch.trim().toLowerCase()),
                  )
                  .map((t) => {
                    const props = Object.keys(
                      (t.tool.inputSchema?.properties as Record<string, unknown> | undefined) ?? {},
                    );
                    return (
                      <article className="tool" key={t.namespacedName}>
                        <code>{t.namespacedName}</code>
                        <p>{t.tool.description ?? "No description provided."}</p>
                        {props.length > 0 && (
                          <div className="chips">
                            {props.map((p) => (
                              <span key={p}>{p}</span>
                            ))}
                          </div>
                        )}
                      </article>
                    );
                  })}
                {inspectedServer.runtime.tools.length === 0 && (
                  <p className="empty">No tools discovered yet for this connection.</p>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Add / Edit MCP Server Modal */}
      {editorOpen && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setEditorOpen(false);
          }}
        >
          <div className="modal-panel" role="dialog" aria-modal="true">
            <header className="panel-head">
              <div>
                <h2>{editingId ? "Edit MCP Server" : "Add a custom server"}</h2>
                <p>Connect any local (stdio) or remote (HTTP/SSE) MCP server.</p>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="Close"
                onClick={() => setEditorOpen(false)}
              >
                <Icon name="close" />
              </button>
            </header>

            <div className="panel-content stack">
                <form id="custom-mcp-form" className="stack" onSubmit={(e) => void handleSaveCustom(e)}>
                  {formError && (
                    <div className="error-summary" role="alert">
                      {formError}
                    </div>
                  )}

                  <section className="field-block">
                    <h3>Basic information</h3>
                    <div className="field-grid">
                      <label className="field">
                        Server ID *
                        <input
                          required
                          disabled={Boolean(editingId)}
                          placeholder="my-server"
                          value={draft.id}
                          onChange={(e) => setDraft({ ...draft, id: e.target.value })}
                        />
                      </label>
                      <label className="field">
                        Display name *
                        <input
                          required
                          placeholder="My Server"
                          value={draft.name}
                          onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                        />
                      </label>
                    </div>
                    <p className="hint">The server ID prefixes every proxied tool name.</p>
                  </section>

                  <section className="field-block">
                    <h3>Transport</h3>
                    <div className="segment" aria-label="Transport">
                      {(
                        [
                          ["http", "Streamable HTTP"],
                          ["sse", "Legacy SSE"],
                          ["stdio", "Local Stdio"],
                        ] as const
                      ).map(([key, label]) => (
                        <button
                          key={key}
                          type="button"
                          className="ghost"
                          aria-pressed={draft.transport === key}
                          onClick={() => setDraft({ ...draft, transport: key })}
                        >
                          {label}
                        </button>
                      ))}
                    </div>

                    {draft.transport === "stdio" ? (
                      <>
                        <label className="field">
                          Command *
                          <input
                            required
                            placeholder="npx"
                            value={draft.command}
                            onChange={(e) => setDraft({ ...draft, command: e.target.value })}
                          />
                        </label>

                        <div>
                          <div className="repeat-title">
                            <strong>Arguments</strong>
                            <button
                              type="button"
                              className="button"
                              onClick={() => setDraft({ ...draft, args: [...draft.args, ""] })}
                            >
                              <Icon name="plus" /> Add argument
                            </button>
                          </div>
                          {draft.args.map((arg, idx) => (
                            <div className="repeat-row" key={idx}>
                              <input
                                placeholder={`Argument ${idx + 1}`}
                                value={arg}
                                onChange={(e) => {
                                  const next = [...draft.args];
                                  next[idx] = e.target.value;
                                  setDraft({ ...draft, args: next });
                                }}
                              />
                              <button
                                type="button"
                                className="icon-button danger"
                                aria-label="Remove argument"
                                onClick={() =>
                                  setDraft({
                                    ...draft,
                                    args: draft.args.filter((_, i) => i !== idx),
                                  })
                                }
                              >
                                <Icon name="trash" />
                              </button>
                            </div>
                          ))}
                        </div>

                        <label className="field">
                          Working directory (optional)
                          <input
                            placeholder="/path/to/workspace"
                            value={draft.cwd}
                            onChange={(e) => setDraft({ ...draft, cwd: e.target.value })}
                          />
                        </label>

                        <div>
                          <div className="repeat-title">
                            <strong>Environment Variables</strong>
                            <button
                              type="button"
                              className="button"
                              onClick={() =>
                                setDraft({
                                  ...draft,
                                  env: [...draft.env, { key: "", value: "", isSecret: false }],
                                })
                              }
                            >
                              <Icon name="plus" /> Add row
                            </button>
                          </div>
                          {draft.env.map((row, idx) => (
                            <div className="repeat-row" key={idx}>
                              <input
                                placeholder="Variable"
                                value={row.key}
                                onChange={(e) => {
                                  const next = [...draft.env];
                                  next[idx] = { ...row, key: e.target.value };
                                  setDraft({ ...draft, env: next });
                                }}
                              />
                              <input
                                type={row.isSecret ? "password" : "text"}
                                placeholder={row.hasSecret ? "Saved (leave blank to keep)" : "Value"}
                                value={row.value}
                                onChange={(e) => {
                                  const next = [...draft.env];
                                  next[idx] = { ...row, value: e.target.value };
                                  setDraft({ ...draft, env: next });
                                }}
                              />
                              <label className="secret">
                                <input
                                  type="checkbox"
                                  checked={row.isSecret}
                                  onChange={(e) => {
                                    const next = [...draft.env];
                                    next[idx] = { ...row, isSecret: e.target.checked };
                                    setDraft({ ...draft, env: next });
                                  }}
                                />
                                Secret
                              </label>
                              <button
                                type="button"
                                className="icon-button danger"
                                aria-label="Remove variable"
                                onClick={() =>
                                  setDraft({
                                    ...draft,
                                    env: draft.env.filter((_, i) => i !== idx),
                                  })
                                }
                              >
                                <Icon name="trash" />
                              </button>
                            </div>
                          ))}
                        </div>
                      </>
                    ) : (
                      <>
                        <label className="field">
                          Endpoint URL *
                          <input
                            required
                            type="url"
                            placeholder="https://example.com/mcp"
                            value={draft.url}
                            onChange={(e) => setDraft({ ...draft, url: e.target.value })}
                          />
                        </label>

                        <label className="field">
                          Auth mode
                          <select
                            value={draft.authType}
                            onChange={(e) =>
                              setDraft({
                                ...draft,
                                authType: e.target.value as FormDraft["authType"],
                              })
                            }
                          >
                            <option value="oauth">OAuth 2.1</option>
                            <option value="bearer">Bearer Token</option>
                            <option value="api_key">API Key</option>
                            <option value="none">None</option>
                          </select>
                        </label>

                        {draft.authType === "bearer" && (
                          <label className="field">
                            Bearer token
                            <input
                              type="password"
                              autoComplete="off"
                              placeholder={
                                editingId ? "Saved (leave blank to keep)" : "Paste bearer token"
                              }
                              value={draft.bearerToken}
                              onChange={(e) => setDraft({ ...draft, bearerToken: e.target.value })}
                            />
                          </label>
                        )}

                        {draft.authType === "api_key" && (
                          <div className="field-grid">
                            <label className="field">
                              Send API key in
                              <select
                                value={draft.apiKeyIn}
                                onChange={(e) =>
                                  setDraft({
                                    ...draft,
                                    apiKeyIn: e.target.value as FormDraft["apiKeyIn"],
                                  })
                                }
                              >
                                <option value="header">Header</option>
                                <option value="query">Query parameter</option>
                                <option value="path">URL path</option>
                              </select>
                            </label>
                            {draft.apiKeyIn === "path" ? (
                              <p className="hint">
                                Put <code>{"{token}"}</code> in the server URL where the key belongs,
                                e.g. <code>{"https://mcp.example.com/{token}/mcp"}</code>.
                              </p>
                            ) : draft.apiKeyIn === "header" ? (
                              <label className="field">
                                Header name *
                                <input
                                  value={draft.apiKeyHeaderName}
                                  onChange={(e) =>
                                    setDraft({ ...draft, apiKeyHeaderName: e.target.value })
                                  }
                                />
                              </label>
                            ) : (
                              <label className="field">
                                Query parameter *
                                <input
                                  value={draft.apiKeyQueryParam}
                                  onChange={(e) =>
                                    setDraft({ ...draft, apiKeyQueryParam: e.target.value })
                                  }
                                />
                              </label>
                            )}
                            <label className="field">
                              API key
                              <input
                                type="password"
                                autoComplete="off"
                                placeholder={
                                  editingId ? "Saved (leave blank to keep)" : "Paste API key"
                                }
                                value={draft.apiKey}
                                onChange={(e) => setDraft({ ...draft, apiKey: e.target.value })}
                              />
                            </label>
                          </div>
                        )}

                        {draft.authType === "oauth" && (
                          <div className="field-grid">
                            <label className="field">
                              OAuth client ID (optional)
                              <input
                                placeholder="Auto-discovered if left blank"
                                value={draft.oauthClientId}
                                onChange={(e) =>
                                  setDraft({ ...draft, oauthClientId: e.target.value })
                                }
                              />
                            </label>
                            <label className="field">
                              Scopes (optional)
                              <input
                                placeholder="read write"
                                value={draft.oauthScopes}
                                onChange={(e) =>
                                  setDraft({ ...draft, oauthScopes: e.target.value })
                                }
                              />
                            </label>
                          </div>
                        )}

                        <div>
                          <div className="repeat-title">
                            <strong>Custom Headers</strong>
                            <button
                              type="button"
                              className="button"
                              onClick={() =>
                                setDraft({
                                  ...draft,
                                  headers: [
                                    ...draft.headers,
                                    { key: "", value: "", isSecret: false },
                                  ],
                                })
                              }
                            >
                              <Icon name="plus" /> Add row
                            </button>
                          </div>
                          {draft.headers.map((row, idx) => (
                            <div className="repeat-row" key={idx}>
                              <input
                                placeholder="Header"
                                value={row.key}
                                onChange={(e) => {
                                  const next = [...draft.headers];
                                  next[idx] = { ...row, key: e.target.value };
                                  setDraft({ ...draft, headers: next });
                                }}
                              />
                              <input
                                type={row.isSecret ? "password" : "text"}
                                placeholder={row.hasSecret ? "Saved (leave blank to keep)" : "Value"}
                                value={row.value}
                                onChange={(e) => {
                                  const next = [...draft.headers];
                                  next[idx] = { ...row, value: e.target.value };
                                  setDraft({ ...draft, headers: next });
                                }}
                              />
                              <label className="secret">
                                <input
                                  type="checkbox"
                                  checked={row.isSecret}
                                  onChange={(e) => {
                                    const next = [...draft.headers];
                                    next[idx] = { ...row, isSecret: e.target.checked };
                                    setDraft({ ...draft, headers: next });
                                  }}
                                />
                                Secret
                              </label>
                              <button
                                type="button"
                                className="icon-button danger"
                                aria-label="Remove header"
                                onClick={() =>
                                  setDraft({
                                    ...draft,
                                    headers: draft.headers.filter((_, i) => i !== idx),
                                  })
                                }
                              >
                                <Icon name="trash" />
                              </button>
                            </div>
                          ))}
                        </div>
                      </>
                    )}
                  </section>

                  <details className="field-block">
                    <summary>Execution controls</summary>
                    <div className="field-grid">
                      <label className="field">
                        Max concurrency (optional)
                        <input
                          type="number"
                          min={1}
                          max={64}
                          placeholder="Unlimited"
                          value={draft.concurrency}
                          onChange={(e) => setDraft({ ...draft, concurrency: e.target.value })}
                        />
                      </label>
                      <label className="field">
                        Timeout (ms)
                        <input
                          type="number"
                          min={1000}
                          max={600000}
                          value={draft.timeoutMs}
                          onChange={(e) => setDraft({ ...draft, timeoutMs: e.target.value })}
                        />
                      </label>
                    </div>
                  </details>
                </form>
            </div>

            <footer className="panel-footer">
              <button type="button" className="button" onClick={() => setEditorOpen(false)}>
                Cancel
              </button>
              <button
                type="submit"
                form="custom-mcp-form"
                className="button primary"
                disabled={saving}
              >
                {saving ? "Saving…" : editingId ? "Save changes" : "Add server"}
              </button>
            </footer>
          </div>
        </div>
      )}

      {/* Paste-a-token dialog for token presets */}
      {tokenDialog && tokenDialog.preset.connect.kind === "token" && (() => {
        const { preset, mode } = tokenDialog;
        const connect = tokenDialog.preset.connect;
        const canSubmit = !tokenSaving && (connect.optional && mode === "add" ? true : tokenValue.trim().length > 0);
        return (
          <div
            className="modal-backdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget && !tokenSaving) setTokenDialog(null);
            }}
          >
            <div className="modal-panel confirm token-dialog" role="dialog" aria-modal="true" aria-labelledby="token-dialog-title">
              <header className="panel-head">
                <div className="token-dialog-title">
                  <span className="catalog-icon">
                    <img src={preset.icon} alt="" width={22} height={22} />
                  </span>
                  <div>
                    <h2 id="token-dialog-title">
                      {mode === "update" ? `Update ${preset.name} token` : `Connect ${preset.name}`}
                    </h2>
                    <p>{connect.hint}</p>
                  </div>
                </div>
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Close"
                  disabled={tokenSaving}
                  onClick={() => setTokenDialog(null)}
                >
                  <Icon name="close" />
                </button>
              </header>
              <form onSubmit={(e) => void handleSubmitToken(e)}>
                <div className="panel-content stack">
                  {tokenError && (
                    <div className="error-summary" role="alert">
                      {tokenError}
                    </div>
                  )}
                  <label className="field">
                    {connect.label}
                    {connect.optional && mode === "add" ? " (optional)" : ""}
                    <input
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      autoFocus
                      placeholder={`Paste your ${inlineLabel(connect.label)}`}
                      value={tokenValue}
                      onChange={(e) => setTokenValue(e.target.value)}
                    />
                  </label>
                  <a className="token-create-link" href={connect.createUrl} target="_blank" rel="noopener noreferrer">
                    Create {withArticle(connect.label)} on {preset.name} ↗
                  </a>
                  <p className="hint">
                    {connect.validatesOn === "connect"
                      ? `MetaRelay checks it with ${preset.name} before saving.`
                      : `${preset.name} checks it when a tool runs, so a wrong key shows up as tool errors.`}{" "}
                    It's stored in your local secret store, never in servers.yaml.
                    {connect.optional && mode === "add" ? " Leave it blank to connect without one." : ""}
                  </p>
                </div>
                <footer className="panel-footer">
                  <button type="button" className="button" disabled={tokenSaving} onClick={() => setTokenDialog(null)}>
                    Cancel
                  </button>
                  <button type="submit" className="button primary" disabled={!canSubmit}>
                    {tokenSaving ? "Checking…" : mode === "update" ? "Save token" : "Connect"}
                  </button>
                </footer>
              </form>
            </div>
          </div>
        );
      })()}

      {/* Delete Confirmation Modal */}
      {deleteTarget && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setDeleteTarget(null);
          }}
        >
          <div className="modal-panel confirm" role="dialog" aria-modal="true">
            <header className="panel-head">
              <div>
                <h2>Delete {deleteTarget.config.name}?</h2>
                <p>Remove this server from your MCP proxy.</p>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="Close"
                onClick={() => setDeleteTarget(null)}
              >
                <Icon name="close" />
              </button>
            </header>
            <div className="panel-content">
              <p>
                Its tools will be removed from the local proxy and any stored secrets or OAuth
                tokens for <code>{deleteTarget.config.id}</code> will be cleaned up.
              </p>
            </div>
            <footer className="panel-footer">
              <button type="button" className="button" onClick={() => setDeleteTarget(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="button danger"
                onClick={() => void handleConfirmDelete()}
              >
                Delete server
              </button>
            </footer>
          </div>
        </div>
      )}

      {toast && (
        <div id="toast" role="status">
          {toast}
        </div>
      )}
    </div>
  );
}

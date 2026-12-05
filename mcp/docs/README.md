# Shared MCP Proxy (`mcp/`)

The `mcp/` module is MetaRelay's local hub-and-spoke MCP proxy daemon. Register each upstream MCP server once — local `stdio`, remote Streamable `http`, or legacy `sse` — and every connected AI harness discovers and invokes all tools through **one unified MCP endpoint** (`http://127.0.0.1:3847/mcp`).

---

## Architecture

```text
Codex / Claude Code / OpenClaw / Antigravity
                 │  (1 Streamable HTTP MCP connection each)
                 ▼
       ┌─────────────────────────┐
       │   MetaRelay Daemon      │  mcp/server.ts (Fastify)
       │  • /mcp                 │  mcp/proxy-server.ts (per-session Server + Transport)
       │  • /api/*               │  mcp/api.ts (UI-first REST + OAuth callback)
       │  • UpstreamManager      │  mcp/upstream-manager.ts (<server>__<tool> router)
       └────────────┬────────────┘
                    │  @modelcontextprotocol/client
        ┌───────────┼───────────┐
        ▼           ▼           ▼
    [stdio]      [http]       [sse]
  (local cmd)  (OAuth/Key)  (legacy)
```

### Module Map

| File | Responsibility |
| --- | --- |
| `mcp/config.ts` | Layered config loader (`config.yml` → `~/.metarelay/config.yml` → `METARELAY_*` env vars). |
| `mcp/presets.ts` | Built-in catalog of official remote MCP servers as plain data: each preset's `auth` is `{ kind: "oauth" }` (one-click sign-in via DCR) or `{ kind: "token", placement, ... }` (paste a token into a header, query parameter, or the URL's `{token}` path segment). |
| `mcp/preset-auth.ts` | One `PresetAuthStrategy` per auth kind: describes the connect step to the console, turns a preset + user input into a registry entry, and verifies the preset without a human signing in. |
| `mcp/preset-check.ts` | Runs the strategies' checks over the catalog with bounded concurrency and formats the report (`npm run check:presets`). |
| `mcp/secrets.ts` | `0600` file-backed secret store (`~/.metarelay/.state/secrets.json`) and `${secret:*}` / `${ENV_VAR}` resolver. |
| `mcp/registry.ts` | Zod-validated YAML registry (`~/.metarelay/mcp/servers.yaml`), atomic saves, UI secret masking, and debounced `fs.watch` hot-reload. |
| `mcp/oauth.ts` | MCP OAuth 2.1 `OAuthClientProvider` with discovery, Dynamic Client Registration (DCR), PKCE, CSRF state verification, and `0600` token persistence. |
| `mcp/upstream-manager.ts` | Upstream client lifecycle, tool disambiguation (`<serverId>__<toolName>`), single-flight connect locks, per-server concurrency semaphores, and timeouts. |
| `mcp/proxy-server.ts` | Per-session `WebStandardStreamableHTTPServerTransport` + `Server` on `/mcp`, `notifications/tools/list_changed` broadcast, and built-in tool provider hook. |
| `mcp/harness-sync.ts` | Auto-detects Codex, Claude Code, OpenClaw, and Antigravity configs and surgically updates only the `metarelay` MCP URL on boot/port change. |
| `mcp/api.ts` | Structured REST API for the Web Console and OAuth start/callback/revoke flows. |
| `mcp/server.ts` | Fastify daemon entrypoint (DNS rebinding & Origin protection via `@modelcontextprotocol/fastify`). |

---

## Configuration & Data Layout

### Config Precedence (`mcp/config.ts`)
1. Programmatic overrides (used in tests)
2. Environment variables (`METARELAY_HOST`, `METARELAY_PORT`, `METARELAY_CONSOLE_HOST`, `METARELAY_CONSOLE_PORT`, `METARELAY_HOME`, `METARELAY_AUTO_SYNC_HARNESSES`)
3. User override file: `~/.metarelay/config.yml`
4. Shipped defaults: repo root `config.yml`

### User Data (`~/.metarelay/`)
- `~/.metarelay/mcp/servers.yaml` — Canonical upstream registry. Managed via Web Console fillable forms; safe to edit manually in a terminal (hot-reloads automatically).
- `~/.metarelay/.state/secrets.json` — API keys, bearer tokens, secret headers, and secret env vars (`0600` permissions). Referenced in YAML as `${secret:<key>}` and never returned raw over `/api`.
- `~/.metarelay/.state/oauth/<serverId>.json` — Persisted OAuth 2.1 tokens, DCR client metadata, and PKCE verifier (`0600` permissions).
- `~/.metarelay/.state/runtime.json` — Active daemon PID, bound host/port, MCP URL, and harness sync status.

---

## Transports & Authentication

- **`stdio`**: `command`, `args[]`, optional `cwd`, and `env` map (supports `${secret:*}` and `${ENV_VAR}`).
- **`http` (Streamable HTTP)** and **`sse` (legacy SSE)**: `url`, custom `headers` map, and `auth`:
  - `none` — unauthenticated
  - `bearer` — `Authorization: Bearer <token>`
  - `api_key` — custom header (`headerName`, optional `prefix`), query parameter (`queryParam`), or `in: path` (substituted into a `{token}` placeholder in `url`)
  - `oauth` — ChatGPT-style OAuth 2.1 (auto-discovery + DCR + PKCE; optional manual `clientId`, `clientSecret`, `scopes`)

---

## Concurrency & Reliability Safeguards

1. **Per-session downstream transports**: Every harness session gets its own `Server` + `WebStandardStreamableHTTPServerTransport` instance on `/mcp`, preventing cross-talk when multiple agents call tools simultaneously.
2. **Single-flight connection locks**: Concurrent calls during startup or reconnect share a single in-flight connection promise so duplicate child processes are never spawned.
3. **Optional per-server `concurrency` limit**: Stateful local servers (e.g., browser automation MCPs) can set `concurrency: 1` to serialize calls cleanly via an internal semaphore while stateless remote servers run fully parallel.
4. **Per-call timeouts & crash isolation**: Each server enforces `timeoutMs` (default `60000`ms); a crashed or unreachable upstream transitions to `error` without affecting other upstreams or the daemon.

---

## Automatic Harness Sync (`mcp/harness-sync.ts`)

When `harnesses.autoSyncOnStart` is `true`, starting the daemon detects installed harnesses and updates only the `metarelay` entry to the active `http://<host>:<port>/mcp` endpoint:

| Harness | Config File | Managed Entry |
| --- | --- | --- |
| **Codex** | `~/.codex/config.toml` | `[mcp_servers.metarelay]` → `url = "<mcpUrl>"` |
| **Claude Code** | `~/.claude.json` | `mcpServers.metarelay` → `{ type: "http", url }` |
| **OpenClaw** | `~/.openclaw/openclaw.json` | `mcp.servers.metarelay` → `{ transport: "streamable-http", url }` |
| **Antigravity** | `~/.gemini/config/mcp_config.json` | `mcpServers.metarelay` → `{ serverUrl }` |

All writes are atomic (`temp file → rename`) and preserve existing file permissions and all other servers/settings.

---

## REST API Reference (`mcp/api.ts`)

| Method & Path | Purpose |
| --- | --- |
| `GET /api/health` | Daemon status, active MCP endpoint, and tool/server counts. |
| `GET /api/harnesses` | Unified live scan of host harnesses (installation/MCP sync detection, CLI auth availability, and available compaction models). |
| `POST /api/harnesses/sync` | Trigger an immediate harness config sync. |
| `GET /api/mcp/presets?q=` | Catalog search (case-insensitive, ranked); each preset carries `connect` (`oauth`, or `token` with label, create URL, hint, `optional`, `validatesOn`) `installed`, and the installed server's `status` / `statusError`, so catalog cards never need the paged server list. |
| `GET /api/mcp/servers?q=&limit=&offset=` | One page of registered servers (masked config views plus live runtime status/tools), in registry order. Paging is opt-in: without `limit` every server is returned (`limit: null` in the response); with it, `limit` is 1–100 and `offset` ≥ 0, anything else is a 400. `q` filters case-insensitively on name, id, and transport. Returns `{ servers, total, limit, offset, summary }`: `total` counts the matches, `summary` (`servers`, `connected`, `tools`, `attention`) always covers every server. The console pages through it 20 at a time; `metarelay mcp list` sends no `limit` and gets everything in one request. |
| `POST /api/mcp/servers` | Create a server from structured form JSON, or from a preset with `{ presetId, token? }`. Token presets whose server validates at connect are probed first; a rejected token returns 400 and nothing is saved. |
| `POST /api/mcp/servers/:id/token` | Replace the token of a server added from a token preset (verified the same way before saving). |
| `PUT /api/mcp/servers/:id` | Update a server (blank secret fields preserve existing stored secrets). |
| `DELETE /api/mcp/servers/:id` | Disconnect, remove from `servers.yaml`, and delete associated secrets. |
| `POST /api/mcp/servers/:id/reconnect` | Reconnect and refresh discovered tools. |
| `POST /api/mcp/servers/:id/oauth/start` | Start OAuth 2.1 PKCE flow; returns `{ authorizeUrl }`. |
| `GET /api/mcp/servers/:id/oauth/callback` | Exchange authorization code, store tokens (`0600`), connect upstream, and redirect to console. |
| `POST /api/mcp/servers/:id/oauth/revoke` | Clear stored OAuth tokens and disconnect. |

---

## Testing

```bash
npm test
```

Runs `mcp/__tests__/proxy.test.ts` and `mcp/__tests__/presets.test.ts` (catalog integrity and icon safety, token placement mapping, token connect through the API against local mock servers, and the preset checker against mock OAuth servers). Covered in `proxy.test.ts`:
- Tool name disambiguation (`<server>__<tool>`)
- `0600` secret & OAuth token persistence and CSRF state verification
- Registry secret masking & preservation on updates
- `config.yml` default loading and `~/.metarelay/config.yml` overrides
- Automatic harness sync across all 4 native config formats (Codex TOML, Claude/OpenClaw/Antigravity JSON)
- End-to-end multi-client MCP proxy with local `stdio` (`concurrency: 1`) + bearer-authenticated remote HTTP MCP servers

### Checking presets against the real vendors

```bash
npm run check:presets                       # all presets
npm run check:presets -- --only linear,github
npm run check:presets -- --discovery-only   # OAuth metadata only, no client registration
METARELAY_CHECK_TOKEN_GITHUB=github_pat_... npm run check:presets -- --only github
```

No one signs in. OAuth presets go through discovery, dynamic client registration with the daemon's real redirect URL (registrations are cached in `~/.metarelay/.state/preset-checks/`), and a fetch of the sign-in page to confirm the vendor accepted the client. Token presets connect with an invalid token and confirm the server behaves as the preset's `validatesOn` says, or connect with a real token from `METARELAY_CHECK_TOKEN_<ID>`. The command exits non-zero when any preset fails.

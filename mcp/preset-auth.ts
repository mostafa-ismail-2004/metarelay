import {
  Client,
  discoverOAuthServerInfo,
  SSEClientTransport,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { MetaRelayOAuthProvider, oauthRedirectUrl } from "./oauth.js";
import type {
  McpServerPreset,
  OAuthPresetAuth,
  PresetAuth,
  TokenPresetAuth,
} from "./presets.js";
import type { AuthConfig, RemoteServerConfig, UpsertServerInput } from "./registry.js";
import { isAuthError, probeRemoteServer, withTimeout } from "./upstream-manager.js";
import { METARELAY_VERSION } from "./version.js";

/** What the console needs to render a preset's connect action. Never contains secrets. */
export type PresetConnectInfo =
  | { kind: "oauth" }
  | {
      kind: "token";
      label: string;
      createUrl: string;
      hint: string;
      optional: boolean;
      validatesOn: "connect" | "use";
    };

export interface PresetConnectInput {
  id?: string;
  name?: string;
  token?: string;
}

export type CheckStatus = "pass" | "warn" | "fail";

export interface PresetCheckStep {
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface PresetCheckContext {
  /** Base URL the OAuth redirect points at, e.g. the daemon's http://127.0.0.1:3847. */
  redirectBaseUrl: string;
  /** Where the check keeps dynamic client registrations so reruns reuse them. */
  oauthDir: string;
  /** OAuth: stop after metadata discovery (no client registration, no sign-in page fetch). */
  discoveryOnly: boolean;
  /** Token presets: a real token to connect with instead of the invalid probe token. */
  token?: string;
  timeoutMs: number;
  fetch: typeof fetch;
}

/**
 * One auth kind's behaviour for catalog presets: how the console describes the connect
 * step, how a preset plus user input becomes a registry entry, and how to prove the
 * preset still works without a human signing in.
 */
export interface PresetAuthStrategy<A extends PresetAuth> {
  readonly kind: A["kind"];
  describe(preset: McpServerPreset, auth: A): PresetConnectInfo;
  /** Registry auth with plain (unstored) values. Throws when a required token is missing. */
  buildAuth(preset: McpServerPreset, auth: A, input: PresetConnectInput): AuthConfig;
  verify(preset: McpServerPreset, auth: A, ctx: PresetCheckContext): Promise<PresetCheckStep[]>;
}

const DEFAULT_PROBE_TOKEN = "metarelay-preset-check-invalid-token";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function redact(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join("***") : text;
}

// ── OAuth ──────────────────────────────────────────────────────────────────────────────

/** Patterns an authorize endpoint shows when it refuses our client or redirect URI. */
const AUTHORIZE_REJECTION =
  /invalid[_ ]redirect|redirect[_ ]ur[il][^.]{0,40}(mismatch|not (allowed|registered|valid|permitted))|invalid[_ ]client|unauthorized[_ ]client|invalid[_ ]request/i;

function visibleText(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Loads the sign-in page a user would be sent to and decides whether the authorization
 * server accepted our registered client and redirect URI.
 */
export async function checkAuthorizePage(
  authorizeUrl: URL,
  redirectUrl: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<PresetCheckStep> {
  const name = "sign-in page";
  let res: Response;
  try {
    res = await withTimeout(
      fetchImpl(authorizeUrl, {
        redirect: "manual",
        headers: { accept: "text/html", "user-agent": "Mozilla/5.0 (MetaRelay preset check)" },
      }),
      timeoutMs,
      "authorize page",
    );
  } catch (err) {
    return { name, status: "warn", detail: `could not load: ${errorMessage(err)}` };
  }

  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("location") ?? "";
    await res.body?.cancel();
    if (location.startsWith(redirectUrl)) {
      const params = new URL(location).searchParams;
      const error = params.get("error");
      if (error) {
        const description = params.get("error_description");
        return {
          name,
          status: "fail",
          detail: `bounced back with ${error}${description ? `: ${description}` : ""}`,
        };
      }
    }
    let host = location;
    try {
      host = new URL(location, authorizeUrl).host;
    } catch {
      // keep the raw value
    }
    return { name, status: "pass", detail: `redirects to sign-in (${host})` };
  }

  const body = await res.text().catch(() => "");
  const text = visibleText(body).slice(0, 4000);
  if (res.ok) {
    const rejection = text.match(AUTHORIZE_REJECTION);
    if (rejection) {
      return { name, status: "fail", detail: `page reports "${rejection[0]}"` };
    }
    return { name, status: "pass", detail: `loads (HTTP ${res.status})` };
  }
  if (res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500) {
    return {
      name,
      status: "warn",
      detail: `HTTP ${res.status} (bot protection or outage; open it in a browser to confirm)`,
    };
  }
  return { name, status: "fail", detail: `HTTP ${res.status}: ${text.slice(0, 160) || "no body"}` };
}

export const oauthPresetStrategy: PresetAuthStrategy<OAuthPresetAuth> = {
  kind: "oauth",

  describe: () => ({ kind: "oauth" }),

  buildAuth: (_preset, auth) => ({ type: "oauth", scopes: auth.scopes }),

  async verify(preset, auth, ctx) {
    const steps: PresetCheckStep[] = [];

    try {
      const info = await withTimeout(
        discoverOAuthServerInfo(preset.url, { fetchFn: ctx.fetch }),
        ctx.timeoutMs,
        "discovery",
      );
      const meta = info.authorizationServerMetadata;
      if (!meta?.authorization_endpoint) {
        steps.push({
          name: "discovery",
          status: "fail",
          detail: `no OAuth metadata at ${info.authorizationServerUrl}`,
        });
        return steps;
      }
      if (!meta.registration_endpoint) {
        steps.push({
          name: "discovery",
          status: "fail",
          detail: `${info.authorizationServerUrl} has no dynamic client registration; this server needs a token preset instead`,
        });
        return steps;
      }
      steps.push({
        name: "discovery",
        status: "pass",
        detail: `auth server ${new URL(info.authorizationServerUrl).host} supports registration`,
      });
    } catch (err) {
      steps.push({ name: "discovery", status: "fail", detail: errorMessage(err) });
      return steps;
    }

    if (ctx.discoveryOnly) return steps;

    // The real sign-in path: the same provider and transport startOAuth uses. The SDK
    // registers a client (cached in ctx.oauthDir), builds a PKCE authorize URL, and hands
    // it to the provider instead of opening a browser.
    const redirectUrl = oauthRedirectUrl(ctx.redirectBaseUrl, preset.id);
    const provider = new MetaRelayOAuthProvider({
      serverId: preset.id,
      oauthDir: ctx.oauthDir,
      redirectUrl,
      scopes: auth.scopes,
    });
    const url = new URL(preset.url);
    const transport =
      preset.transport === "sse"
        ? new SSEClientTransport(url, { authProvider: provider })
        : new StreamableHTTPClientTransport(url, { authProvider: provider });
    const client = new Client({ name: "metarelay-preset-check", version: METARELAY_VERSION }, { capabilities: {} });
    try {
      await withTimeout(client.connect(transport), ctx.timeoutMs, "connect");
      steps.push({
        name: "registration",
        status: "warn",
        detail: "connected without signing in (cached tokens or no auth required)",
      });
      return steps;
    } catch (err) {
      const authorizeUrl = provider.pendingAuthorizationUrl;
      if (!authorizeUrl) {
        steps.push({
          name: "registration",
          status: "fail",
          detail: isAuthError(err)
            ? `sign-in could not start: ${errorMessage(err)}`
            : errorMessage(err),
        });
        return steps;
      }
      steps.push({
        name: "registration",
        status: "pass",
        detail: `client registered, authorize URL at ${authorizeUrl.host}`,
      });
      steps.push(await checkAuthorizePage(authorizeUrl, redirectUrl, ctx.fetch, ctx.timeoutMs));
      return steps;
    } finally {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
    }
  },
};

// ── Paste a token ─────────────────────────────────────────────────────────────────────

function tokenAuthConfig(auth: TokenPresetAuth, token: string): AuthConfig {
  const placement = auth.placement;
  if (placement.in === "header") {
    if (placement.header.toLowerCase() === "authorization" && placement.prefix === "Bearer") {
      return { type: "bearer", token };
    }
    return {
      type: "api_key",
      key: token,
      in: "header",
      headerName: placement.header,
      prefix: placement.prefix,
      queryParam: "api_key",
    };
  }
  if (placement.in === "query") {
    return {
      type: "api_key",
      key: token,
      in: "query",
      headerName: "X-API-Key",
      queryParam: placement.param,
    };
  }
  return { type: "api_key", key: token, in: "path", headerName: "X-API-Key", queryParam: "api_key" };
}

export const tokenPresetStrategy: PresetAuthStrategy<TokenPresetAuth> = {
  kind: "token",

  describe: (_preset, auth) => ({
    kind: "token",
    label: auth.label,
    createUrl: auth.createUrl,
    hint: auth.hint,
    optional: auth.optional === true,
    validatesOn: auth.validatesOn,
  }),

  buildAuth(preset, auth, input) {
    const token = input.token?.trim();
    if (token) return tokenAuthConfig(auth, token);
    if (auth.optional && auth.placement.in !== "path") return { type: "none" };
    throw new Error(`${auth.label} is required to connect ${preset.name}`);
  },

  async verify(preset, auth, ctx) {
    const realToken = ctx.token?.trim();
    const token = realToken || auth.probeToken || DEFAULT_PROBE_TOKEN;
    const result = await probeRemoteServer(presetRemoteConfig(preset, { token }), {
      timeoutMs: ctx.timeoutMs,
    });
    const error = result.ok ? "" : redact(result.error, token);

    if (realToken) {
      return [
        result.ok
          ? { name: "real token", status: "pass", detail: `connected, ${result.toolCount} tools` }
          : { name: "real token", status: "fail", detail: error },
      ];
    }

    const name = "invalid token";
    if (auth.validatesOn === "connect") {
      if (!result.ok && result.authRejected) {
        return [{ name, status: "pass", detail: "server is up and rejects bad tokens at connect" }];
      }
      if (result.ok) {
        return [
          {
            name,
            status: "fail",
            detail: `accepted an invalid token (${result.toolCount} tools); set validatesOn: "use"`,
          },
        ];
      }
      return [{ name, status: "fail", detail: error }];
    }

    if (result.ok) {
      return [
        {
          name,
          status: "pass",
          detail: `server is up, ${result.toolCount} tools listed (token checked when a tool runs)`,
        },
      ];
    }
    if (result.authRejected) {
      return [
        { name, status: "fail", detail: `rejected the token at connect; set validatesOn: "connect" (${error})` },
      ];
    }
    return [{ name, status: "fail", detail: error }];
  },
};

// ── Lookup and helpers ────────────────────────────────────────────────────────────────

const STRATEGIES = {
  oauth: oauthPresetStrategy,
  token: tokenPresetStrategy,
} satisfies { [K in PresetAuth["kind"]]: PresetAuthStrategy<Extract<PresetAuth, { kind: K }>> };

/** Dispatches a preset to its auth kind's strategy with the matching auth type. */
function withStrategy<T>(
  preset: McpServerPreset,
  run: <A extends PresetAuth>(strategy: PresetAuthStrategy<A>, auth: A) => T,
): T {
  const auth = preset.auth;
  switch (auth.kind) {
    case "oauth":
      return run(STRATEGIES.oauth, auth);
    case "token":
      return run(STRATEGIES.token, auth);
  }
}

export function getPresetAuthStrategy<K extends PresetAuth["kind"]>(kind: K): (typeof STRATEGIES)[K] {
  return STRATEGIES[kind];
}

export function describePresetConnect(preset: McpServerPreset): PresetConnectInfo {
  return withStrategy(preset, (strategy, auth) => strategy.describe(preset, auth));
}

/** Registry form input for a preset; the registry moves any token into the secret store. */
export function presetServerInput(
  preset: McpServerPreset,
  input: PresetConnectInput = {},
): UpsertServerInput {
  const auth = withStrategy(preset, (strategy, a) => strategy.buildAuth(preset, a, input));
  return {
    id: input.id ?? preset.id,
    name: input.name ?? preset.name,
    presetId: preset.id,
    transport: preset.transport,
    url: preset.url,
    auth,
    enabled: true,
    timeoutMs: 60_000,
  };
}

/** A ready-to-connect remote config with plain token values (never persisted). */
export function presetRemoteConfig(
  preset: McpServerPreset,
  input: PresetConnectInput = {},
): RemoteServerConfig {
  return {
    transport: preset.transport,
    name: preset.name,
    presetId: preset.id,
    enabled: true,
    timeoutMs: 20_000,
    url: preset.url,
    auth: withStrategy(preset, (strategy, auth) => strategy.buildAuth(preset, auth, input)),
    headers: {},
  };
}

export function verifyPreset(
  preset: McpServerPreset,
  ctx: PresetCheckContext,
): Promise<PresetCheckStep[]> {
  return withStrategy(preset, (strategy, auth) => strategy.verify(preset, auth, ctx));
}

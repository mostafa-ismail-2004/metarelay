import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  describePresetConnect,
  presetRemoteConfig,
  presetServerInput,
  verifyPreset,
  type PresetCheckContext,
} from "../preset-auth.js";
import { formatPresetCheckTable, runPresetChecks } from "../preset-check.js";
import { KNOWN_MCP_PRESETS, searchPresets, type McpServerPreset, type PresetAuth } from "../presets.js";
import { SERVER_ID_REGEX, TOKEN_PLACEHOLDER } from "../registry.js";
import { createMetaRelayDaemon } from "../server.js";
import { buildRemoteTransport } from "../upstream-manager.js";
import { startMockOAuthMcp, startMockRemoteMcp } from "./mock-servers.js";

const CONSOLE_PUBLIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../console/public");

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function preset(id: string, url: string, auth: PresetAuth): McpServerPreset {
  return {
    id,
    name: `Mock ${id}`,
    category: "Engineering",
    description: `Mock preset ${id}`,
    transport: "http",
    url,
    auth,
    docsUrl: "https://example.com/docs",
    icon: "/mcp-icons/github.svg",
  };
}

const tokenAuth = (
  placement: Extract<PresetAuth, { kind: "token" }>["placement"],
  extra: Partial<Extract<PresetAuth, { kind: "token" }>> = {},
): PresetAuth => ({
  kind: "token",
  placement,
  label: "API key",
  createUrl: "https://example.com/keys",
  hint: "Create a key.",
  validatesOn: "connect",
  ...extra,
});

const BEARER = { in: "header", header: "Authorization", prefix: "Bearer" } as const;

function checkContext(oauthDir: string, extra: Partial<PresetCheckContext> = {}): PresetCheckContext {
  return {
    redirectBaseUrl: "http://127.0.0.1:3847",
    oauthDir,
    discoveryOnly: false,
    timeoutMs: 5_000,
    fetch,
    ...extra,
  };
}

// ── Catalog integrity (offline) ─────────────────────────────────────────────────────

test("every catalog preset is complete, uses https, and ships a safe bundled icon", async () => {
  const ids = new Set<string>();
  for (const p of KNOWN_MCP_PRESETS) {
    assert.ok(!ids.has(p.id), `duplicate preset id ${p.id}`);
    ids.add(p.id);
    assert.match(p.id, SERVER_ID_REGEX, p.id);
    assert.ok(p.name && p.description && p.category, p.id);
    assert.equal(new URL(p.url.replace(TOKEN_PLACEHOLDER, "x")).protocol, "https:", p.id);
    assert.equal(new URL(p.docsUrl).protocol, "https:", p.id);

    if (p.auth.kind === "token") {
      assert.equal(new URL(p.auth.createUrl).protocol, "https:", p.id);
      assert.ok(p.auth.label && p.auth.hint, p.id);
      assert.equal(p.url.includes(TOKEN_PLACEHOLDER), p.auth.placement.in === "path", `${p.id} {token} placeholder`);
      if (p.auth.placement.in === "path") assert.notEqual(p.auth.optional, true, p.id);
    } else {
      assert.ok(!p.url.includes(TOKEN_PLACEHOLDER), p.id);
    }

    assert.match(p.icon, /^\/mcp-icons\/[a-z0-9-]+\.(svg|png|jpg)$/, p.id);
    const bytes = await fs.readFile(path.join(CONSOLE_PUBLIC, p.icon));
    if (p.icon.endsWith(".svg")) {
      const svg = bytes.toString("utf8");
      assert.match(svg.trimStart(), /^<svg\b/, p.id);
      assert.doesNotMatch(svg, /<script|<foreignObject|\son[a-z]+\s*=|javascript:/i, p.id);
      // Only fragment or inline-image references: an icon must never load anything remote.
      for (const [, ref] of svg.matchAll(/(?:xlink:)?href\s*=\s*["']([^"']*)/gi)) {
        assert.ok(ref!.startsWith("#") || ref!.startsWith("data:image/"), `${p.id} references ${ref!.slice(0, 40)}`);
      }
    } else if (p.icon.endsWith(".png")) {
      assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], p.id);
    } else {
      assert.deepEqual([...bytes.subarray(0, 3)], [0xff, 0xd8, 0xff], p.id);
    }
  }

  // Every bundled icon belongs to a preset (no leftovers such as a removed preset's logo).
  const used = new Set(KNOWN_MCP_PRESETS.map((p) => path.basename(p.icon)));
  const files = (await fs.readdir(path.join(CONSOLE_PUBLIC, "mcp-icons"))).filter((f) => f !== "README.md");
  assert.deepEqual(files.filter((f) => !used.has(f)), []);

  // Decisions this catalog encodes: no DCR means a token preset (GitHub) or no preset (Slack).
  assert.equal(KNOWN_MCP_PRESETS.find((p) => p.id === "github")?.auth.kind, "token");
  assert.equal(KNOWN_MCP_PRESETS.find((p) => p.id === "slack"), undefined);
});

test("searchPresets is case-insensitive and ranks names before categories and descriptions", () => {
  assert.equal(searchPresets("").length, KNOWN_MCP_PRESETS.length);
  assert.deepEqual(searchPresets("NOTION").map((p) => p.id), ["notion"]);
  assert.equal(searchPresets("  GiThUb ")[0]?.id, "github");
  assert.deepEqual(
    searchPresets("git").slice(0, 2).map((p) => p.id).sort(),
    ["github", "gitlab"],
  );
  // Word prefix inside a multi-word name ("Atlassian (Jira & Confluence)").
  assert.equal(searchPresets("jira")[0]?.id, "atlassian");
  // New categories are searchable.
  const observability = searchPresets("observability").map((p) => p.id);
  for (const id of ["grafana", "honeycomb", "newrelic", "sentry"]) assert.ok(observability.includes(id), id);
  assert.equal(searchPresets("observability")[0]?.id, "cloudflare-observability");
  assert.ok(searchPresets("ai & search").some((p) => p.id === "exa"));
  assert.ok(searchPresets("hosting").some((p) => p.id === "vercel"));
  assert.ok(searchPresets("pull requests").some((p) => p.id === "github"));
  assert.deepEqual(searchPresets("zzz-no-match"), []);
});

// ── Strategy mapping (offline) ──────────────────────────────────────────────────────

test("token strategy maps each placement to registry auth and enforces required tokens", () => {
  const url = "https://mcp.example.com/mcp";
  assert.deepEqual(presetServerInput(preset("a", url, tokenAuth(BEARER)), { token: " t1 " }).auth, {
    type: "bearer",
    token: "t1",
  });
  assert.deepEqual(
    presetServerInput(preset("b", url, tokenAuth({ in: "header", header: "X-Key", prefix: "Token" })), { token: "t2" }).auth,
    { type: "api_key", key: "t2", in: "header", headerName: "X-Key", prefix: "Token", queryParam: "api_key" },
  );
  assert.deepEqual(
    presetServerInput(preset("c", url, tokenAuth({ in: "query", param: "apiKey" })), { token: "t3" }).auth,
    { type: "api_key", key: "t3", in: "query", headerName: "X-API-Key", queryParam: "apiKey" },
  );
  const pathInput = presetServerInput(
    preset("d", "https://mcp.example.com/{token}/v2/mcp", tokenAuth({ in: "path" })),
    { token: "t4" },
  );
  assert.equal(pathInput.auth?.type, "api_key");
  assert.equal(pathInput.auth?.in, "path");
  assert.equal(pathInput.url, "https://mcp.example.com/{token}/v2/mcp");

  // Required token missing (or blank) is a 400-style "required" error.
  assert.throws(() => presetServerInput(preset("e", url, tokenAuth(BEARER))), /API key is required/);
  assert.throws(() => presetServerInput(preset("e", url, tokenAuth(BEARER)), { token: "  " }), /required/);
  // Optional token missing means an unauthenticated connection.
  assert.deepEqual(presetServerInput(preset("f", url, tokenAuth(BEARER, { optional: true }))).auth, { type: "none" });

  // Input overrides and fixed fields.
  const custom = presetServerInput(preset("g", url, { kind: "oauth", scopes: ["read"] }), { id: "g2", name: "G two" });
  assert.equal(custom.id, "g2");
  assert.equal(custom.name, "G two");
  assert.equal(custom.presetId, "g");
  assert.deepEqual(custom.auth, { type: "oauth", scopes: ["read"] });

  // The console description never carries the probe token.
  const described = describePresetConnect(preset("h", url, tokenAuth(BEARER, { probeToken: "secret-shape" })));
  assert.deepEqual(described, {
    kind: "token",
    label: "API key",
    createUrl: "https://example.com/keys",
    hint: "Create a key.",
    optional: false,
    validatesOn: "connect",
  });
  assert.deepEqual(describePresetConnect(preset("i", url, { kind: "oauth" })), { kind: "oauth" });
});

test("remote transport places tokens in the URL path and query without touching the stored URL", async () => {
  const cfg = presetRemoteConfig(
    preset("p", "https://mcp.example.com/{token}/v2/mcp", tokenAuth({ in: "path" })),
    { token: "fc/with space" },
  );
  const transport = await buildRemoteTransport(cfg);
  // The SDK keeps the endpoint URL private; reach it through the instance for this assertion.
  const endpoint = (transport as unknown as { _url: URL })._url;
  assert.equal(endpoint.toString(), "https://mcp.example.com/fc%2Fwith%20space/v2/mcp");
  assert.equal(cfg.url, "https://mcp.example.com/{token}/v2/mcp");

  await assert.rejects(
    buildRemoteTransport({ ...cfg, url: "https://mcp.example.com/mcp" }),
    /must contain \{token\}/,
  );
});

// ── Token presets through the daemon API (local mocks) ────────────────────────────────

test("token preset connect verifies the token before saving and never stores a rejected one", async () => {
  const home = await makeTempDir("metarelay-presets-");
  const header = await startMockRemoteMcp((req) => req.headers.authorization === "Bearer good-token");
  const query = await startMockRemoteMcp(
    (req) => new URL(req.url, "http://x").searchParams.get("apiKey") === "good-query",
  );
  const pathMock = await startMockRemoteMcp((req) => req.url === "/good-path/v2/mcp");
  const customHeader = await startMockRemoteMcp((req) => req.headers["context7_api_key"] === "good-custom");

  const presets = [
    preset("mock-gh", header.url, tokenAuth(BEARER, { label: "Personal access token" })),
    preset("mock-query", query.url, tokenAuth({ in: "query", param: "apiKey" }, { validatesOn: "use" })),
    preset("mock-path", `${pathMock.origin}/{token}/v2/mcp`, tokenAuth({ in: "path" }, { validatesOn: "use" })),
    preset("mock-custom", customHeader.url, tokenAuth({ in: "header", header: "CONTEXT7_API_KEY" }, { optional: true })),
  ];
  const daemon = await createMetaRelayDaemon({
    homeDir: home,
    port: 0,
    watchRegistry: false,
    serveConsole: false,
    syncHarnesses: false,
    presets,
  });

  const api = async (route: string, body?: unknown) => {
    const res = await fetch(`${daemon.config.baseUrl}${route}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };
  const readStore = async () => {
    const read = (f: string) => fs.readFile(f, "utf8").catch(() => "");
    return (await read(daemon.config.serversFile)) + (await read(daemon.config.secretsFile));
  };

  try {
    await daemon.start();

    // Catalog exposes connect requirements, not the raw auth block.
    const catalog = await api("/api/mcp/presets");
    const gh = catalog.json.presets.find((p: { id: string }) => p.id === "mock-gh");
    assert.equal(gh.auth, undefined);
    assert.deepEqual(gh.connect, {
      kind: "token",
      label: "Personal access token",
      createUrl: "https://example.com/keys",
      hint: "Create a key.",
      optional: false,
      validatesOn: "connect",
    });

    // Missing required token: 400, nothing saved.
    const missing = await api("/api/mcp/servers", { presetId: "mock-gh" });
    assert.equal(missing.status, 400);
    assert.match(missing.json.error, /Personal access token is required/);

    // Wrong token: rejected by the upstream before saving; no trace on disk.
    const wrong = await api("/api/mcp/servers", { presetId: "mock-gh", token: "wrong-token" });
    assert.equal(wrong.status, 400, JSON.stringify(wrong.json));
    assert.match(wrong.json.error, /Mock mock-gh rejected this personal access token/);
    assert.equal(daemon.registry.get("mock-gh"), undefined);
    assert.ok(!(await readStore()).includes("wrong-token"));

    // Right token: saved to the secret store (not servers.yaml) and connected.
    const ok = await api("/api/mcp/servers", { presetId: "mock-gh", token: "good-token" });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    assert.equal(ok.json.server.runtime.status, "connected");
    assert.equal(ok.json.server.runtime.toolCount, 1);
    assert.equal(ok.json.server.config.presetId, "mock-gh");
    assert.ok(!(await fs.readFile(daemon.config.serversFile, "utf8")).includes("good-token"));
    assert.ok((await fs.readFile(daemon.config.secretsFile, "utf8")).includes("good-token"));

    // Adding the same preset twice is a conflict.
    assert.equal((await api("/api/mcp/servers", { presetId: "mock-gh", token: "good-token" })).status, 409);

    // Updating the token: a wrong one is refused and the working one stays.
    const badUpdate = await api("/api/mcp/servers/mock-gh/token", { token: "still-wrong" });
    assert.equal(badUpdate.status, 400);
    assert.ok(!(await readStore()).includes("still-wrong"));
    assert.equal((await daemon.upstreams.getSnapshot("mock-gh"))?.status, "connected");
    const goodUpdate = await api("/api/mcp/servers/mock-gh/token", { token: "good-token" });
    assert.equal(goodUpdate.status, 200, JSON.stringify(goodUpdate.json));
    assert.equal(goodUpdate.json.server.runtime.status, "connected");

    // Query and path placement reach the upstream exactly where the preset says.
    const q = await api("/api/mcp/servers", { presetId: "mock-query", token: "good-query" });
    assert.equal(q.status, 201, JSON.stringify(q.json));
    assert.equal(q.json.server.runtime.status, "connected");
    const p = await api("/api/mcp/servers", { presetId: "mock-path", token: "good-path" });
    assert.equal(p.status, 201, JSON.stringify(p.json));
    assert.equal(p.json.server.runtime.status, "connected");
    assert.ok(pathMock.requests.every((r) => r === "/good-path/v2/mcp"));
    assert.ok((await fs.readFile(daemon.config.serversFile, "utf8")).includes("{token}/v2/mcp"));

    // Validate-on-use presets skip the pre-save check: a wrong key is saved and shows as an error.
    const lazyWrong = await api("/api/mcp/servers", { presetId: "mock-query", id: "mock-query-2", token: "nope" });
    assert.equal(lazyWrong.status, 201);
    assert.equal(lazyWrong.json.server.runtime.status, "error");

    // Custom header placement with an optional token.
    const custom = await api("/api/mcp/servers", { presetId: "mock-custom", token: "good-custom" });
    assert.equal(custom.status, 201, JSON.stringify(custom.json));
    assert.equal(custom.json.server.runtime.status, "connected");

    // The token endpoint only serves token presets.
    assert.equal((await api("/api/mcp/servers/nope/token", { token: "x" })).status, 404);
  } finally {
    await daemon.stop();
    await Promise.all([header.close(), query.close(), pathMock.close(), customHeader.close()]);
    await fs.rm(home, { recursive: true, force: true });
  }
});

// ── Preset checker (local mocks standing in for vendors) ──────────────────────────────

test("OAuth check registers a client with the real redirect URL and confirms the sign-in page", async () => {
  const dir = await makeTempDir("metarelay-check-");
  const mock = await startMockOAuthMcp({ registration: true });
  try {
    const p = preset("mock-oauth", mock.url, { kind: "oauth" });

    const discovery = await verifyPreset(p, checkContext(dir, { discoveryOnly: true }));
    assert.deepEqual(discovery.map((s) => [s.name, s.status]), [["discovery", "pass"]]);
    assert.equal(mock.registrations.length, 0, "discovery-only never registers a client");

    const steps = await verifyPreset(p, checkContext(dir));
    assert.deepEqual(
      steps.map((s) => [s.name, s.status]),
      [["discovery", "pass"], ["registration", "pass"], ["sign-in page", "pass"]],
      JSON.stringify(steps),
    );
    assert.equal(mock.registrations.length, 1);
    assert.deepEqual(mock.registrations[0]!.redirect_uris, [
      "http://127.0.0.1:3847/api/mcp/servers/mock-oauth/oauth/callback",
    ]);
    const authorize = mock.authorizeRequests.at(-1)!;
    assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");

    // Reruns reuse the cached registration instead of creating a new client each time.
    const again = await verifyPreset(p, checkContext(dir));
    assert.ok(again.every((s) => s.status === "pass"), JSON.stringify(again));
    assert.equal(mock.registrations.length, 1);
  } finally {
    await mock.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("OAuth check fails servers without registration and sign-in pages that reject the client", async () => {
  const dir = await makeTempDir("metarelay-check-");
  const noDcr = await startMockOAuthMcp({ registration: false });
  const bounce = await startMockOAuthMcp({ registration: true, authorize: "bounce-error" });
  const errorPage = await startMockOAuthMcp({ registration: true, authorize: "error-page" });
  try {
    const github = await verifyPreset(preset("like-github", noDcr.url, { kind: "oauth" }), checkContext(dir));
    assert.deepEqual(github.map((s) => [s.name, s.status]), [["discovery", "fail"]]);
    assert.match(github[0]!.detail, /no dynamic client registration/);

    const bounced = await verifyPreset(preset("bounce", bounce.url, { kind: "oauth" }), checkContext(dir));
    assert.equal(bounced.at(-1)!.name, "sign-in page");
    assert.equal(bounced.at(-1)!.status, "fail");
    assert.match(bounced.at(-1)!.detail, /invalid_request: redirect_uri is not allowed/);

    const page = await verifyPreset(preset("error-page", errorPage.url, { kind: "oauth" }), checkContext(dir));
    assert.equal(page.at(-1)!.status, "fail");
    assert.match(page.at(-1)!.detail, /invalid redirect/i);
  } finally {
    await Promise.all([noDcr.close(), bounce.close(), errorPage.close()]);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("token check confirms when the server validates and catches wrong validatesOn metadata", async () => {
  const dir = await makeTempDir("metarelay-check-");
  const strict = await startMockRemoteMcp((req) => req.headers.authorization === "Bearer real-token");
  const lazy = await startMockRemoteMcp(() => true);
  const ctx = checkContext(dir);
  try {
    const statusOf = async (p: McpServerPreset, extra: Partial<PresetCheckContext> = {}) => {
      const steps = await verifyPreset(p, { ...ctx, ...extra });
      assert.equal(steps.length, 1);
      return steps[0]!;
    };

    // Strict server + validatesOn "connect": an invalid token is rejected, as declared.
    assert.equal((await statusOf(preset("s1", strict.url, tokenAuth(BEARER)))).status, "pass");
    // With a real token it connects and lists tools.
    const real = await statusOf(preset("s1", strict.url, tokenAuth(BEARER)), { token: "real-token" });
    assert.equal(real.status, "pass");
    assert.match(real.detail, /1 tools/);
    const badReal = await statusOf(preset("s1", strict.url, tokenAuth(BEARER)), { token: "typo" });
    assert.equal(badReal.status, "fail");
    assert.ok(!badReal.detail.includes("typo"), "tokens are redacted from details");
    // Strict server wrongly declared as validate-on-use.
    const wrongMeta = await statusOf(preset("s2", strict.url, tokenAuth(BEARER, { validatesOn: "use" })));
    assert.equal(wrongMeta.status, "fail");
    assert.match(wrongMeta.detail, /set validatesOn: "connect"/);

    // Lazy server + validatesOn "use": tools list with an invalid token, as declared.
    assert.equal((await statusOf(preset("l1", lazy.url, tokenAuth(BEARER, { validatesOn: "use" })))).status, "pass");
    // Lazy server wrongly declared as validate-at-connect.
    const lazyWrong = await statusOf(preset("l2", lazy.url, tokenAuth(BEARER)));
    assert.equal(lazyWrong.status, "fail");
    assert.match(lazyWrong.detail, /accepted an invalid token/);

    // A dead endpoint fails instead of passing as "rejected".
    const deadUrl = strict.url;
    await strict.close();
    assert.equal((await statusOf(preset("dead", deadUrl, tokenAuth(BEARER)))).status, "fail");
  } finally {
    await lazy.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("runPresetChecks keeps catalog order, reports progress, and summarises a table", async () => {
  const dir = await makeTempDir("metarelay-check-");
  const lazy = await startMockRemoteMcp(() => true);
  const noDcr = await startMockOAuthMcp({ registration: false });
  try {
    const seen: string[] = [];
    const results = await runPresetChecks(
      [
        preset("first-ok", lazy.url, tokenAuth(BEARER, { validatesOn: "use" })),
        preset("second-fail", noDcr.url, { kind: "oauth" }),
      ],
      { ...checkContext(dir), concurrency: 2, onResult: (r) => seen.push(r.id) },
    );
    assert.deepEqual(results.map((r) => [r.id, r.kind, r.status]), [
      ["first-ok", "token", "pass"],
      ["second-fail", "oauth", "fail"],
    ]);
    assert.deepEqual(seen.sort(), ["first-ok", "second-fail"]);
    const table = formatPresetCheckTable(results);
    assert.match(table, /^PASS\s+first-ok\s+token/m);
    assert.match(table, /^FAIL\s+second-fail\s+oauth\s+discovery:/m);
    assert.match(table, /1 passed, 0 warnings, 1 failed \(2 presets\)/);
  } finally {
    await Promise.all([lazy.close(), noDcr.close()]);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { McpServerPreset } from "../presets.js";
import { createMetaRelayDaemon } from "../server.js";
import { startMockRemoteMcp } from "./mock-servers.js";

/** servers.yaml with `count` disabled remote servers named srv-01, srv-02, … (nothing connects). */
function disabledServersYaml(count: number): string {
  const lines = ["servers:"];
  for (let i = 1; i <= count; i++) {
    const id = `srv-${String(i).padStart(2, "0")}`;
    lines.push(
      `  ${id}:`,
      `    name: Server ${i}`,
      "    transport: http",
      `    url: https://${id}.example.invalid/mcp`,
      "    enabled: false",
    );
  }
  return lines.join("\n") + "\n";
}

test("GET /api/mcp/servers pages, searches, and summarizes every server", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "metarelay-servers-api-"));
  const live = await startMockRemoteMcp(() => true);
  const rejecting = await startMockRemoteMcp(() => false);
  const presets: McpServerPreset[] = [
    {
      id: "live",
      name: "Live",
      category: "Engineering",
      description: "Mock live preset",
      transport: "http",
      url: live.url,
      auth: { kind: "oauth" },
      docsUrl: "https://example.com/docs",
      icon: "/mcp-icons/github.svg",
    },
    {
      id: "absent",
      name: "Absent",
      category: "Engineering",
      description: "Mock preset nobody installed",
      transport: "http",
      url: "https://absent.example.invalid/mcp",
      auth: { kind: "oauth" },
      docsUrl: "https://example.com/docs",
      icon: "/mcp-icons/github.svg",
    },
  ];

  await fs.mkdir(path.join(home, "mcp"), { recursive: true });
  await fs.writeFile(path.join(home, "mcp", "servers.yaml"), disabledServersYaml(25), "utf8");
  const daemon = await createMetaRelayDaemon({
    homeDir: home,
    port: 0,
    watchRegistry: false,
    serveConsole: false,
    syncHarnesses: false,
    presets,
  });

  const get = async (route: string) => {
    const res = await fetch(`${daemon.config.baseUrl}${route}`);
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };
  const post = async (route: string, body: unknown) => {
    const res = await fetch(`${daemon.config.baseUrl}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };
  const ids = (json: Record<string, any>) => (json.servers as Array<{ config: { id: string } }>).map((s) => s.config.id);

  try {
    await daemon.start();
    // One healthy server (1 tool) and one whose upstream rejects us, on top of 25 disabled ones.
    const added = await post("/api/mcp/servers", { id: "live", transport: "http", url: live.url });
    assert.equal(added.status, 201, JSON.stringify(added.json));
    assert.equal(added.json.server.runtime.status, "connected");
    const broken = await post("/api/mcp/servers", {
      id: "broken",
      transport: "http",
      url: rejecting.url,
      auth: { type: "bearer", token: "nope" },
    });
    assert.equal(broken.status, 201, JSON.stringify(broken.json));

    // Without `limit` the list is not paged: every server, in registry order.
    const everything = await get("/api/mcp/servers");
    assert.equal(everything.status, 200);
    assert.equal(everything.json.limit, null);
    assert.equal(everything.json.total, 27);
    assert.equal(everything.json.servers.length, 27);
    assert.deepEqual(ids(everything.json).slice(-2), ["live", "broken"]);

    // First page as the console asks for it, with totals over everything.
    const first = await get("/api/mcp/servers?limit=20");
    assert.equal(first.status, 200);
    assert.equal(first.json.limit, 20);
    assert.equal(first.json.offset, 0);
    assert.equal(first.json.total, 27);
    assert.deepEqual(
      ids(first.json),
      Array.from({ length: 20 }, (_, i) => `srv-${String(i + 1).padStart(2, "0")}`),
    );
    assert.deepEqual(first.json.summary, { servers: 27, connected: 1, tools: 1, attention: 1 });

    // Next page picks up exactly where the first stopped; together they cover every server once.
    const second = await get("/api/mcp/servers?limit=20&offset=20");
    assert.deepEqual(ids(second.json), ["srv-21", "srv-22", "srv-23", "srv-24", "srv-25", "live", "broken"]);
    assert.deepEqual(second.json.summary, first.json.summary);

    const small = await get("/api/mcp/servers?limit=5&offset=5");
    assert.deepEqual(ids(small.json), ["srv-06", "srv-07", "srv-08", "srv-09", "srv-10"]);

    // Past the end: empty page, but the total still tells the client where the end is.
    const beyond = await get("/api/mcp/servers?limit=20&offset=100");
    assert.deepEqual(ids(beyond.json), []);
    assert.equal(beyond.json.total, 27);

    // Search is case-insensitive over name, id, and transport, and pages within the matches.
    const search = await get("/api/mcp/servers?q=SERVER%202&limit=20");
    assert.deepEqual(ids(search.json), ["srv-02", "srv-20", "srv-21", "srv-22", "srv-23", "srv-24", "srv-25"]);
    assert.equal(search.json.total, 7);
    assert.equal(search.json.summary.servers, 27, "summary ignores the search");
    const searchPage = await get("/api/mcp/servers?q=server%202&limit=3&offset=3");
    assert.deepEqual(ids(searchPage.json), ["srv-22", "srv-23", "srv-24"]);
    assert.equal(searchPage.json.total, 7);
    assert.deepEqual(ids((await get("/api/mcp/servers?q=LiVe")).json), ["live"]);
    assert.equal((await get("/api/mcp/servers?q=no-such-server")).json.total, 0);

    // Bad paging parameters are rejected instead of guessed.
    for (const bad of ["limit=0", "limit=101", "limit=abc", "offset=-1", "offset=1.5"]) {
      const res = await get(`/api/mcp/servers?${bad}`);
      assert.equal(res.status, 400, `${bad} should be rejected`);
      assert.match(String(res.json.error), /limit|offset/);
    }
    assert.equal((await get("/api/mcp/servers?limit=100")).json.servers.length, 27);
    // The cap only bounds paged requests; an unpaged search still returns every match.
    assert.equal((await get("/api/mcp/servers?q=server")).json.servers.length, 25);

    // Catalog cards get each installed server's status without loading the server list.
    const catalog = await get("/api/mcp/presets");
    const byId = new Map((catalog.json.presets as Array<Record<string, any>>).map((p) => [p.id, p]));
    assert.equal(byId.get("live")?.installed, true);
    assert.equal(byId.get("live")?.status, "connected");
    assert.equal(byId.get("absent")?.installed, false);
    assert.equal(byId.get("absent")?.status, undefined);
  } finally {
    await daemon.stop();
    await live.close();
    await rejecting.close();
    await fs.rm(home, { recursive: true, force: true });
  }
});

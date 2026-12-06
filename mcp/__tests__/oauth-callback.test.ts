import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createMetaRelayDaemon } from "../server.js";
import { startMockOAuthMcp } from "./mock-servers.js";

test("OAuth sign-in finishes on the daemon's own console, not the Vite dev server", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "metarelay-oauth-callback-"));
  // A config.yml that still names a dev-server console port must not affect the redirect.
  await fs.writeFile(path.join(home, "config.yml"), "console:\n  port: 5173\n", "utf8");
  const vendor = await startMockOAuthMcp({ registration: true, authorize: "approve" });
  const daemon = await createMetaRelayDaemon({
    homeDir: home,
    port: 0,
    watchRegistry: false,
    serveConsole: false,
    syncHarnesses: false,
  });

  try {
    await daemon.start();
    const base = daemon.config.baseUrl;
    const added = await fetch(`${base}/api/mcp/servers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "vendor", transport: "http", url: vendor.url, auth: { type: "oauth" } }),
    });
    assert.equal(added.status, 201, await added.clone().text());

    const started = await fetch(`${base}/api/mcp/servers/vendor/oauth/start`, { method: "POST" });
    assert.equal(started.status, 200, await started.clone().text());
    const { authorizeUrl } = (await started.json()) as { authorizeUrl: string };

    // The "browser": the vendor approves and sends us to the daemon's callback.
    const approved = await fetch(authorizeUrl, { redirect: "manual" });
    assert.equal(approved.status, 302);
    const callback = new URL(approved.headers.get("location") ?? "");
    assert.equal(callback.origin, base);
    assert.equal(callback.pathname, "/api/mcp/servers/vendor/oauth/callback");

    const finished = await fetch(callback, { redirect: "manual" });
    assert.equal(finished.status, 302, await finished.clone().text());
    assert.equal(finished.headers.get("location"), `${base}/?oauth=success&server=vendor`);
    // One code exchange. (The mock MCP endpoint rejects every token, so the SDK also tries refreshes.)
    const codeExchanges = vendor.tokenRequests.filter((f) => f.get("grant_type") === "authorization_code");
    assert.equal(codeExchanges.length, 1, "the code was exchanged for tokens");
  } finally {
    await daemon.stop();
    await vendor.close();
    await fs.rm(home, { recursive: true, force: true });
  }
});

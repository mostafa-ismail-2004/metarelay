import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  getCompactionAdapter,
  getHarnessAdapter,
  listCompactionAdapters,
  listHarnessAdapters,
  listWorkflowAdapters,
  normalizeHarnessId,
  probeAllHarnesses,
  registerHarnessAdapter,
} from "../registry.js";

test("Harness registry lists built-in adapters, resolves aliases, and probes dynamically", async () => {
  const adapters = listHarnessAdapters();
  assert.deepEqual(
    adapters.map((a) => a.id),
    ["codex", "claude", "openclaw", "antigravity"],
  );

  const compaction = listCompactionAdapters();
  assert.deepEqual(
    compaction.map((a) => a.compaction.compactionId),
    ["codex", "claude", "agy"],
  );

  const workflowAdapters = listWorkflowAdapters();
  assert.deepEqual(
    workflowAdapters.map((a) => a.id),
    ["codex", "claude", "openclaw", "antigravity"],
  );

  assert.equal(normalizeHarnessId("AGY"), "antigravity");
  assert.equal(normalizeHarnessId("claude"), "claude");
  assert.equal(getHarnessAdapter("agy")?.id, "antigravity");
  assert.equal(getCompactionAdapter("antigravity")?.compaction.compactionId, "agy");
  assert.throws(() => normalizeHarnessId("unknown-tool"), /Unknown harness/);

  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "metarelay-registry-test-"));
  try {
    const probed = await probeAllHarnesses({
      mcpUrl: "http://127.0.0.1:3847/mcp",
      homeDir: tmpHome,
      runner: async (cmd) => {
        if (cmd === "codex") {
          return { exitCode: 0, stdout: "Logged in using ChatGPT", stderr: "" };
        }
        if (cmd === "claude") {
          return { exitCode: 1, stdout: JSON.stringify({ loggedIn: false }), stderr: "not logged in" };
        }
        return { exitCode: 1, stdout: "", stderr: "not found", errorCode: "ENOENT" };
      },
    });
    assert.equal(probed.find((h) => h.id === "codex")?.ready, true);
    assert.equal(probed.find((h) => h.id === "codex")?.supportsWorkflow, true);
    assert.equal(probed.find((h) => h.id === "claude")?.status, "auth_required");
    assert.equal(probed.find((h) => h.id === "openclaw")?.installed, false);
  } finally {
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("registerHarnessAdapter extends scan, compaction, and normalization horizontally", async () => {
  const customConfig = path.join(os.tmpdir(), `metarelay-custom-${Date.now()}.json`);
  await fs.writeFile(customConfig, "{}", "utf8");

  const unregister = registerHarnessAdapter({
    id: "custom-cli",
    aliases: ["custom"],
    name: "Custom CLI",
    label: "Custom CLI",
    provider: "Custom Vendor",
    defaultConfigPath: () => customConfig,
    detectConfig: (p) => Boolean(p),
    checkSynced: async () => true,
    syncConfig: async (configPath) => ({
      id: "custom-cli",
      name: "Custom CLI",
      configPath,
      detected: true,
      synced: true,
      changed: false,
    }),
    probeCli: async () => ({
      status: "ready",
      reason: "Custom binary available",
      checkedAt: new Date(1_700_000_000_000).toISOString(),
    }),
  });

  try {
    assert.equal(normalizeHarnessId("custom"), "custom-cli");
    assert.ok(listHarnessAdapters().some((a) => a.id === "custom-cli"));

    const probed = await probeAllHarnesses({
      mcpUrl: "http://127.0.0.1:3847/mcp",
      runner: async () => ({ exitCode: 1, stdout: "", stderr: "not found", errorCode: "ENOENT" }),
    });
    const custom = probed.find((h) => h.id === "custom-cli");
    assert.ok(custom);
    assert.equal(custom.name, "Custom CLI");
    assert.equal(custom.installed, true);
    assert.equal(custom.ready, true);
    assert.equal(custom.supportsCompaction, false);
    assert.equal(custom.supportsWorkflow, false);
    assert.equal(listWorkflowAdapters().some((a) => a.id === "custom-cli"), false);
  } finally {
    unregister();
    await fs.rm(customConfig, { force: true });
  }

  assert.equal(getHarnessAdapter("custom-cli"), undefined);
});

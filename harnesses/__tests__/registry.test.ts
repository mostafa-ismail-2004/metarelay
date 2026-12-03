import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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
import {
  cursorSessionAdapter,
  hermesSessionAdapter,
  opencodeSessionAdapter,
  vscodeSessionAdapter,
} from "../sessions.js";

test("Harness registry lists built-in adapters, resolves aliases, and probes dynamically", async () => {
  const adapters = listHarnessAdapters();
  assert.deepEqual(
    adapters.map((a) => a.id),
    [
      "codex",
      "claude",
      "openclaw",
      "antigravity",
      "cursor",
      "opencode",
      "hermes",
      "vscode",
    ],
  );

  const compaction = listCompactionAdapters();
  assert.deepEqual(
    compaction.map((a) => a.compaction.compactionId),
    ["codex", "claude", "agy", "cursor", "opencode"],
  );

  const workflowAdapters = listWorkflowAdapters();
  assert.deepEqual(
    workflowAdapters.map((a) => a.id),
    ["codex", "claude", "openclaw", "antigravity", "cursor", "opencode", "hermes"],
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
      configPaths: {
        // Seed antigravity config dir without `agy` binary to test CLI-presence gate
        antigravity: path.join(tmpHome, ".gemini", "config", "mcp_config.json"),
      },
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
    assert.equal(probed.find((h) => h.id === "claude")?.supportsWorkflow, true);
    assert.equal(probed.find((h) => h.id === "openclaw")?.installed, false);
    assert.equal(probed.find((h) => h.id === "openclaw")?.supportsWorkflow, false);

    // Simulate Antigravity IDE config present on disk while `agy` CLI is ENOENT -> workflow must be gated off
    await fs.mkdir(path.join(tmpHome, ".gemini", "config"), { recursive: true });
    await fs.writeFile(path.join(tmpHome, ".gemini", "config", "mcp_config.json"), "{}", "utf8");
    const probedIdeOnly = await probeAllHarnesses({
      mcpUrl: "http://127.0.0.1:3847/mcp",
      homeDir: tmpHome,
      runner: async () => ({ exitCode: 1, stdout: "", stderr: "not found", errorCode: "ENOENT" }),
    });
    const agyIde = probedIdeOnly.find((h) => h.id === "antigravity");
    assert.equal(agyIde?.installed, true);
    assert.equal(agyIde?.status, "not_installed");
    assert.equal(agyIde?.supportsWorkflow, false);
  } finally {
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("Cursor model discovery allows network latency and reports discovery failures without losing auth readiness", async () => {
  const adapter = getCompactionAdapter("cursor")!;
  const base = { homeDir: os.tmpdir(), now: () => 1_700_000_000_000 };
  for (const timedOut of [false, true]) {
    const report = await adapter.compaction.probeAuth({
      ...base,
      runner: async (_command, args, timeoutMs) => {
        if (args[0] === "status") {
          return { exitCode: 0, stdout: "Logged in", stderr: "" };
        }
        assert.deepEqual(args, ["--list-models"]);
        assert.equal(timeoutMs, 20_000);
        return timedOut
          ? { exitCode: 124, stdout: "", stderr: "Probe timed out", errorCode: "ETIMEDOUT" }
          : { exitCode: 1, stdout: "", stderr: "unknown option --list-models" };
      },
    });
    assert.equal(report.status, "ready");
    assert.deepEqual(report.models, []);
    assert.match(report.reason!, timedOut ? /timed out after 20 seconds/ : /unknown option --list-models/);
    assert.match(report.fixHint!, /--list-models/);
  }

  const report = await adapter.compaction.probeAuth({
    ...base,
    runner: async (_command, args) => ({
      exitCode: 0,
      stdout: args[0] === "status" ? "Logged in" : "Available models\n\u001b[32msonnet-test\u001b[0m - Test Sonnet\n",
      stderr: "",
    }),
  });
  assert.deepEqual(report.models, ["sonnet-test"]);
});

test("Cursor rejects stale login status when model discovery requires authentication", async () => {
  const adapter = getCompactionAdapter("cursor")!;
  const report = await adapter.compaction.probeAuth({
    homeDir: os.tmpdir(),
    now: () => 1_700_000_000_000,
    runner: async (_command, args) => args[0] === "status"
      ? { exitCode: 0, stdout: "Login successful!\nLogged in (unable to fetch user details)", stderr: "" }
      : { exitCode: 1, stdout: "", stderr: "Error: Authentication required. Run 'agent login'" },
  });
  assert.equal(report.status, "auth_required");
  assert.deepEqual(report.models, []);
  assert.match(report.reason!, /Authentication required/);
  assert.match(report.fixHint!, /cursor-agent login/);
});

test("Discovery isolates config and CLI probe exceptions to the affected adapter", async () => {
  for (const source of ["config", "cli"]) {
    const unregister = registerHarnessAdapter({
      ...getHarnessAdapter("vscode")!,
      id: "broken-discovery",
      defaultConfigPath: () => {
        if (source === "config") throw new Error("Config lookup failed");
        return "/missing/config";
      },
      detectConfig: () => false,
      probeCli: async () => { throw new Error("CLI probe failed"); },
    });
    try {
      const reports = await probeAllHarnesses({
        mcpUrl: "http://127.0.0.1:3847/mcp",
        runner: async () => ({ exitCode: 1, stdout: "", stderr: "not installed", errorCode: "ENOENT" }),
      });
      const failure = reports.find((h) => h.id === "broken-discovery")!;
      assert.equal(failure.status, "error");
      assert.equal(failure.ready, false);
      assert.match(failure.reason!, source === "config" ? /Config lookup failed/ : /CLI probe failed/);
      assert.ok(reports.some((h) => h.id === "codex"));
    } finally {
      unregister();
    }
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

test("Session adapters extract Cursor, VS Code, OpenCode, and Hermes formats", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "metarelay-sessions-test-"));
  try {
    // 1. Cursor SQLite state.vscdb
    const cursorRoot = path.join(tmp, "cursor-global");
    await fs.mkdir(cursorRoot, { recursive: true });
    const cursorDb = new DatabaseSync(path.join(cursorRoot, "state.vscdb"));
    cursorDb.exec("CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)");
    cursorDb
      .prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)")
      .run(
        "composerData:comp-1",
        JSON.stringify({
          composerId: "comp-1",
          name: "Cursor Feature Thread",
          lastUpdatedAt: 1796000000000,
          fullConversationHeadersOnly: [{ bubbleId: "b1" }, { bubbleId: "b2" }],
        }),
      );
    cursorDb
      .prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)")
      .run("bubbleId:comp-1:b1", JSON.stringify({ type: 1, text: "Hello Cursor" }));
    cursorDb
      .prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)")
      .run("bubbleId:comp-1:b2", JSON.stringify({ type: 2, text: "Hi from Cursor!" }));
    cursorDb.close();

    const cursorList = await cursorSessionAdapter.listSessions(cursorRoot, 10);
    assert.equal(cursorList.length, 1);
    assert.equal(cursorList[0]?.title, "Cursor Feature Thread");
    const cursorExt = await cursorSessionAdapter.extractSession(cursorRoot, "comp-1");
    assert.equal(cursorExt?.turns.length, 2);
    assert.equal(cursorExt?.turns[1]?.text, "Hi from Cursor!");

    // 2. VS Code chatSessions mutation log + workspace.json
    const wsRoot = path.join(tmp, "vscode-ws");
    const chatDir = path.join(wsRoot, "abc123", "chatSessions");
    await fs.mkdir(chatDir, { recursive: true });
    await fs.writeFile(
      path.join(wsRoot, "abc123", "workspace.json"),
      JSON.stringify({ folder: "file:///home/user/repo" }),
      "utf8",
    );
    await fs.writeFile(
      path.join(chatDir, "vsc-1.jsonl"),
      [
        JSON.stringify({ kind: 0, v: { sessionId: "vsc-1", requests: [] } }),
        JSON.stringify({ kind: 1, k: ["customTitle"], v: "Copilot Debug" }),
        JSON.stringify({
          kind: 2,
          k: ["requests"],
          v: [
            {
              timestamp: 1796000000000,
              message: { text: "Why does ts fail?" },
              response: [{ kind: "thinking", value: "skip" }, { value: "Check tsconfig." }],
            },
          ],
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const vscList = await vscodeSessionAdapter.listSessions(wsRoot, 10);
    assert.equal(vscList.length, 1);
    assert.equal(vscList[0]?.cwd, "/home/user/repo");
    const vscExt = await vscodeSessionAdapter.extractSession(wsRoot, "vsc-1");
    assert.equal(vscExt?.session.title, "Copilot Debug");
    assert.deepEqual(
      vscExt?.turns.map((t) => t.text),
      ["Why does ts fail?", "Check tsconfig."],
    );

    // 3. OpenCode SQLite
    const ocRoot = path.join(tmp, "opencode");
    await fs.mkdir(ocRoot, { recursive: true });
    const ocDb = new DatabaseSync(path.join(ocRoot, "opencode.db"));
    ocDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    ocDb.prepare("INSERT INTO session VALUES (?, ?, ?, ?)").run("oc-1", "OpenCode Run", "/work", 1796000001000);
    ocDb.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("m1", "oc-1", 100, JSON.stringify({ role: "user" }));
    ocDb.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?)").run("p1", "m1", "oc-1", 100, JSON.stringify({ type: "text", text: "Fix tests" }));
    ocDb.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("m2", "oc-1", 101, JSON.stringify({ role: "assistant" }));
    ocDb.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?)").run("p2", "m2", "oc-1", 101, JSON.stringify({ type: "text", text: "All fixed." }));
    ocDb.close();

    const ocExt = await opencodeSessionAdapter.extractSession(ocRoot, "oc-1");
    assert.equal(ocExt?.session.cwd, "/work");
    assert.equal(ocExt?.turns.length, 2);

    // 4. Hermes SQLite
    const hermesRoot = path.join(tmp, "hermes");
    await fs.mkdir(hermesRoot, { recursive: true });
    const hDb = new DatabaseSync(path.join(hermesRoot, "state.db"));
    hDb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, updated_at INTEGER);
      CREATE TABLE messages (session_id TEXT, role TEXT, content TEXT, created_at INTEGER);
    `);
    hDb.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run("h-1", "Hermes Research", 1796000002000);
    hDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?)").run("h-1", "user", "Summarize papers", 100);
    hDb.prepare("INSERT INTO messages VALUES (?, ?, ?, ?)").run("h-1", "assistant", "Done.", 101);
    hDb.close();
    const hExt = await hermesSessionAdapter.extractSession(hermesRoot, "h-1");
    assert.equal(hExt?.session.title, "Hermes Research");
    assert.equal(hExt?.turns.length, 2);

  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

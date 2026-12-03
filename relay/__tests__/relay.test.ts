import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import zlib from "node:zlib";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { runCli } from "../../cli/commands/index.js";
import { resolveConfig, updateUserRelayConfig } from "../../mcp/config.js";
import { createMetaRelayDaemon } from "../../mcp/server.js";
import { getHarnessAdapter, registerHarnessAdapter } from "../../harnesses/registry.js";
import {
  MAX_RAW_RELAY_CHARS,
  RawContextTooLargeError,
  RelayService,
  buildCompactionInvocation,
  defaultRelayExecutor,
  renderRawRelay,
} from "../compactor.js";
import { RelayHandoffStore, formatHandoffPrompt } from "../handoffs.js";
import {
  extractSessionTurns,
  listNativeSessions,
  normalizeRelayHarness,
  type RelaySessionRoots,
} from "../extractors.js";
import {
  HarnessHealthTracker,
  parseAgyModelOptions,
  type ProbeRunner,
} from "../health.js";

const mockAllReadyProbe: ProbeRunner = async (command) => {
  if (command === "codex") {
    return { exitCode: 0, stdout: "Logged in using ChatGPT", stderr: "" };
  }
  if (command === "claude") {
    return {
      exitCode: 0,
      stdout: JSON.stringify({ loggedIn: true, subscriptionType: "pro" }),
      stderr: "",
    };
  }
  if (command === "cursor-agent") {
    return { exitCode: 0, stdout: "Login successful", stderr: "" };
  }
  return {
    exitCode: 0,
    stdout: "gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-carbon-medium\tGemini 4 Carbon\n",
    stderr: "",
  };
};

async function makeTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "metarelay-relay-test-"));
}

test("Harness failures reach REST and workflow history while the daemon stays healthy and accepts retries", async () => {
  const tmp = await makeTempDir();
  const roots = await seedMockHarnessSessions(tmp);
  const fixture = path.join(tmp, "failing-harness.cjs");
  await fs.writeFile(fixture, `
const fs = require("node:fs");
const mode = process.argv[2];
if (mode === "pipe") {
  fs.closeSync(0);
  process.stderr.write("Harness closed stdin early");
  setTimeout(() => process.exit(2), 50);
} else {
  fs.readFileSync(0, "utf8");
  if (mode === "success") process.stdout.write("## Goal\\nOperation recovered");
  else {
    process.stderr.write(mode === "auth" ? "Authentication required" : "429 quota exceeded");
    process.exitCode = 2;
  }
}
`);
  let mode = "auth";
  const invocation = () => ({
    command: mode === "missing" ? path.join(tmp, "missing-harness") : process.execPath,
    args: [fixture, mode],
    stdin: mode === "pipe" ? "x".repeat(8 * 1024 * 1024) : "Prompt",
  });
  const codex = getHarnessAdapter("codex")!;
  const unregister = registerHarnessAdapter({
    ...codex,
    execution: undefined,
    detectConfig: () => false,
    compaction: {
      compactionId: "codex",
      probeAuth: async () => {
        if (mode === "probe") throw new Error("Discovery probe failed");
        return { id: "codex", label: "Test harness", provider: "Test", status: "ready", models: [], checkedAt: new Date().toISOString() };
      },
      buildInvocation: () => ({ harness: "codex", ...invocation() }),
    },
    workflow: { buildInvocation: () => ({ harness: "codex", ...invocation() }) },
  });
  const daemon = await createMetaRelayDaemon({
    homeDir: path.join(tmp, "home"), port: 0, watchRegistry: false,
    serveConsole: false, syncHarnesses: false, relayRoots: roots,
    relayProbeRunner: async () => ({ exitCode: 1, stdout: "", stderr: "not installed", errorCode: "ENOENT" }),
  });
  try {
    const baseUrl = await daemon.start();
    await daemon.workflows.seedDefaults();
    const post = (url: string, body: object) => fetch(`${baseUrl}${url}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const extract = () => post("/api/relay/extract", {
      harness: "codex", mode: "compact", compactionHarness: "codex", keepRecentTurns: 1,
    });
    for (const failure of ["auth", "quota", "pipe", "missing"]) {
      mode = failure;
      const expected = failure === "auth" ? /Authentication required/
        : failure === "quota" ? /quota exceeded/
        : failure === "pipe" ? /closed stdin early/ : /executable not found/;
      const extraction = await extract();
      assert.notEqual(extraction.status, 200);
      assert.match((await extraction.json() as { error: string }).error, expected);
      const response = await post("/api/workflows/secretary/run", { harness: "codex" });
      assert.equal(response.status, 200);
      const { run } = await response.json() as { run: { status: string; error: string; runId: string } };
      assert.equal(run.status, "failed");
      assert.match(run.error, expected);
      const saved = await daemon.workflowHistory.readRunLog("secretary", run.runId);
      assert.match(saved!.log, expected);
      assert.equal((await fetch(`${baseUrl}/api/health`)).status, 200);
    }
    mode = "auth";
    const failedSchedule = await daemon.workflowRunner.run("secretary", { trigger: "schedule", harnessOverride: "codex" });
    assert.equal(failedSchedule.status, "failed");
    assert.match(failedSchedule.error!, /Authentication required/);
    assert.equal((await daemon.workflowHistory.readRunLog("secretary", failedSchedule.runId))?.record.trigger, "schedule");
    mode = "probe";
    const discovery = await fetch(`${baseUrl}/api/harnesses`);
    assert.equal(discovery.status, 200);
    const { harnesses } = await discovery.json() as { harnesses: Array<{ id: string; status: string; reason?: string }> };
    assert.equal(harnesses.find((h) => h.id === "codex")?.status, "error");
    assert.match(harnesses.find((h) => h.id === "codex")!.reason!, /Discovery probe failed/);
    assert.ok(harnesses.some((h) => h.id === "claude"));
    const reports = await daemon.relay.health.probeAll();
    assert.equal(reports.find((h) => h.id === "codex")?.status, "error");
    mode = "success";
    assert.equal((await extract()).status, 200);
    const recovered = await post("/api/workflows/secretary/run", { harness: "codex" });
    assert.equal((await recovered.json() as { run: { status: string } }).run.status, "succeeded");
    const scheduled = await daemon.workflowRunner.run("secretary", { trigger: "schedule", harnessOverride: "codex" });
    assert.equal(scheduled.status, "succeeded");
    assert.equal((await fetch(`${baseUrl}/api/health`)).status, 200);
  } finally {
    unregister();
    await daemon.stop();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("Compaction survives a CLI closing stdin early and preserves both diagnostic streams", async () => {
  const tmp = await makeTempDir();
  try {
    const script = path.join(tmp, "reject-prompt.cjs");
    await fs.writeFile(script, [
      'require("node:fs").closeSync(0);',
      'process.stdout.write("Cursor startup\\n");',
      'process.stderr.write("Unsupported CLI option\\n");',
      'setTimeout(() => process.exit(2), 30);',
    ].join("\n"));
    const result = await defaultRelayExecutor({
      harness: "cursor",
      command: process.execPath,
      args: [script],
      stdin: "x".repeat(8 * 1024 * 1024),
    }, 5_000);
    assert.equal(result.exitCode, 2);
    assert.match(result.output, /Cursor startup/);
    assert.match(result.output, /Unsupported CLI option/);
    assert.match(result.output, /Could not send harness prompt/);

    await fs.writeFile(script, [
      'const input = require("node:fs").readFileSync(0, "utf8");',
      'process.stderr.write("startup warning\\n");',
      'process.stdout.write(input);',
    ].join("\n"));
    const success = await defaultRelayExecutor({
      harness: "cursor", command: process.execPath, args: [script], stdin: "Summary",
    }, 5_000);
    assert.deepEqual(success, { exitCode: 0, output: "Summary" });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

async function seedMockHarnessSessions(rootDir: string): Promise<RelaySessionRoots> {
  const roots = {
    codex: path.join(rootDir, "codex-sessions"),
    claude: path.join(rootDir, "claude-projects"),
    openclaw: path.join(rootDir, "openclaw-agents"),
    antigravity: path.join(rootDir, "antigravity-brain"),
  };

  // 1. Codex session
  const codexFile = path.join(roots.codex, "2026", "12", "02", "rollout-2026-12-02-codex-1.jsonl");
  await fs.mkdir(path.dirname(codexFile), { recursive: true });
  await fs.writeFile(
    codexFile,
    [
      JSON.stringify({
        type: "session_meta",
        payload: { id: "codex-sess-001", cwd: "/repo/app" },
      }),
      JSON.stringify({
        type: "turn_context",
        payload: { cwd: "/repo/app" },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "System instructions omitted" }],
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Fix OAuth callback race in mcp/oauth.ts" }],
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Inspected mcp/oauth.ts and added state map cleanup." }],
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Also check port change invalidation." }],
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Still pending: check redirectUri host/port mismatch." }],
        },
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  // 2. Claude Code session
  const claudeFile = path.join(roots.claude, "-repo-app", "claude-sess-002.jsonl");
  await fs.mkdir(path.dirname(claudeFile), { recursive: true });
  await fs.writeFile(
    claudeFile,
    [
      JSON.stringify({
        type: "ai-title",
        aiTitle: "Refactor memory locks",
        sessionId: "claude-sess-002",
      }),
      JSON.stringify({
        type: "user",
        sessionId: "claude-sess-002",
        cwd: "/repo/app",
        message: { role: "user", content: "Check MemoryStore revision conflicts." },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "claude-sess-002",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Verified SHA-256 expectedRevision matching." }],
        },
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  // 3. OpenClaw session
  const openclawFile = path.join(roots.openclaw, "main", "sessions", "oc-sess-003.jsonl");
  await fs.mkdir(path.dirname(openclawFile), { recursive: true });
  await fs.writeFile(
    openclawFile,
    [
      JSON.stringify({ sessionId: "oc-sess-003", role: "user", content: "Review console CSS tokens." }),
      JSON.stringify({ sessionId: "oc-sess-003", role: "assistant", content: "Confirmed cobalt blue palette." }),
    ].join("\n") + "\n",
    "utf8",
  );

  // 4. Antigravity session
  const agyFile = path.join(roots.antigravity, "agy-conv-004", ".system_generated", "logs", "transcript.jsonl");
  await fs.mkdir(path.dirname(agyFile), { recursive: true });
  await fs.writeFile(
    agyFile,
    [
      JSON.stringify({
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nBuild workflow cron runner\n</USER_REQUEST>",
        created_at: "2026-12-02T10:00:00Z",
      }),
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        content: "Hidden internal notification",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        content: "Implemented workflows/runner.ts and scheduler.ts.",
        created_at: "2026-12-02T10:01:00Z",
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  return roots;
}

test("normalizeRelayHarness resolves agy alias and rejects unknown harnesses", () => {
  assert.equal(normalizeRelayHarness("agy"), "antigravity");
  assert.equal(normalizeRelayHarness("Antigravity"), "antigravity");
  assert.equal(normalizeRelayHarness("CODEX"), "codex");
  assert.throws(() => normalizeRelayHarness("unknown"), /Unknown harness/);
});

test("REST compaction accepts Cursor slider levels and invokes the selected native effort variant", async () => {
  const tmp = await makeTempDir();
  const invocations: string[][] = [];
  const models = [
    "gpt-demo-fast - GPT Demo Fast",
    "gpt-demo-none-fast - GPT Demo None Fast",
    "gpt-demo-minimal-fast - GPT Demo Minimal Fast",
    "gpt-demo-high-fast - GPT Demo High Fast",
    "gpt-demo-extra-high-fast - GPT Demo Extra High Fast",
  ].join("\n");
  const daemon = await createMetaRelayDaemon({
    homeDir: path.join(tmp, "home"), port: 0, watchRegistry: false, serveConsole: false, syncHarnesses: false,
    relayRoots: await seedMockHarnessSessions(tmp),
    relayProbeRunner: async (command, args) => command === "cursor-agent"
      ? { exitCode: 0, stdout: args[0] === "status" ? "Logged in" : models, stderr: "" }
      : { exitCode: 1, stdout: "", stderr: "not installed", errorCode: "ENOENT" },
    relayExecutor: async (invocation) => {
      invocations.push(invocation.args);
      return { exitCode: 0, output: "Compacted summary" };
    },
  });
  try {
    const baseUrl = await daemon.start();
    for (const [level, nativeId] of [
      ["none", "gpt-demo-none-fast"], ["minimal", "gpt-demo-minimal-fast"],
      ["default", "gpt-demo-fast"], ["xhigh", "gpt-demo-extra-high-fast"],
    ]) {
      const response = await fetch(`${baseUrl}/api/relay/extract`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ harness: "codex", mode: "compact", compactionHarness: "cursor", compactionModel: "gpt-demo-fast", compactionEffort: level, keepRecentTurns: 1 }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      const body = await response.json() as { compactionEffort: string; compactionModel: string };
      assert.equal(body.compactionEffort, level);
      assert.equal(body.compactionModel, "gpt-demo-fast");
      const invocation = invocations.at(-1)!;
      assert.equal(invocation[invocation.indexOf("--model") + 1], nativeId);
    }
    assert.equal(invocations.length, 4);
  } finally {
    await daemon.stop();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("Native extractors read Codex, Claude, OpenClaw, and Antigravity sessions accurately", async () => {
  const tmp = await makeTempDir();
  const roots = await seedMockHarnessSessions(tmp);

  const all = await listNativeSessions({ roots, limit: 10 });
  assert.equal(all.length, 4);

  const codex = await extractSessionTurns("codex", undefined, roots);
  assert.equal(codex.session.sessionId, "codex-sess-001");
  assert.equal(codex.session.cwd, "/repo/app");
  assert.equal(codex.turns.length, 4);
  assert.equal(codex.turns[0]?.text, "Fix OAuth callback race in mcp/oauth.ts");

  const claude = await extractSessionTurns("claude", "claude-sess-002", roots);
  assert.equal(claude.session.title, "Refactor memory locks");
  assert.equal(claude.turns.length, 2);

  const openclaw = await extractSessionTurns("openclaw", undefined, roots);
  assert.equal(openclaw.session.sessionId, "oc-sess-003");
  assert.equal(openclaw.turns.length, 2);

  const agy = await extractSessionTurns("antigravity", undefined, roots);
  assert.equal(agy.session.sessionId, "agy-conv-004");
  assert.equal(agy.turns.length, 2);
  assert.equal(agy.turns[0]?.text, "Build workflow cron runner");
  assert.equal(agy.turns[1]?.text, "Implemented workflows/runner.ts and scheduler.ts.");
});

test("OpenClaw SQLite extractor reads plain and zstd-compressed events read-only", async () => {
  const tmp = await makeTempDir();
  const openclawRoot = path.join(tmp, "openclaw");
  const dbPath = path.join(openclawRoot, "main", "agent", "openclaw-agent.sqlite");
  await fs.mkdir(path.dirname(dbPath), { recursive: true });

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session_nodes (
        session_key TEXT NOT NULL PRIMARY KEY,
        current_session_id TEXT NOT NULL,
        label TEXT,
        display_name TEXT,
        updated_at INTEGER NOT NULL,
        archived_at INTEGER
      );
      CREATE TABLE transcript_events (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        event_json TEXT,
        created_at INTEGER NOT NULL,
        event_zstd BLOB,
        event_utf8_bytes INTEGER,
        PRIMARY KEY (session_id, seq)
      );
      CREATE TABLE session_transcript_active_events (
        session_id TEXT NOT NULL,
        active_position INTEGER NOT NULL,
        event_seq INTEGER NOT NULL,
        message_position INTEGER,
        PRIMARY KEY (session_id, active_position)
      );
    `);

    const nowMs = Date.now();
    db.prepare(
      `INSERT INTO session_nodes (session_key, current_session_id, label, display_name, updated_at, archived_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    ).run("agent:main:whatsapp:direct:+201000", "oc-sqlite-1", "WhatsApp Assistant Thread", null, nowMs);

    const zstdPayload = Buffer.from(
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-03T12:00:00Z",
        message: { role: "user", content: [{ type: "text", text: "Sync my TickTick tasks" }] },
      }),
      "utf8",
    );
    const compressed = zlib.zstdCompressSync(zstdPayload);
    db.prepare(
      `INSERT INTO transcript_events (session_id, seq, event_json, created_at, event_zstd, event_utf8_bytes)
       VALUES (?, ?, NULL, ?, ?, ?)`,
    ).run("oc-sqlite-1", 1, nowMs - 1000, compressed, zstdPayload.byteLength);

    const plainPayload = JSON.stringify({
      type: "message",
      timestamp: "2026-12-03T12:00:05Z",
      message: { role: "assistant", content: [{ type: "text", text: "Here are your 3 tasks." }] },
    });
    db.prepare(
      `INSERT INTO transcript_events (session_id, seq, event_json, created_at, event_zstd, event_utf8_bytes)
       VALUES (?, ?, ?, ?, NULL, ?)`,
    ).run("oc-sqlite-1", 2, plainPayload, nowMs, Buffer.byteLength(plainPayload, "utf8"));

    db.prepare(
      `INSERT INTO session_transcript_active_events (session_id, active_position, event_seq, message_position)
       VALUES (?, ?, ?, ?)`,
    ).run("oc-sqlite-1", 0, 1, 0);
    db.prepare(
      `INSERT INTO session_transcript_active_events (session_id, active_position, event_seq, message_position)
       VALUES (?, ?, ?, ?)`,
    ).run("oc-sqlite-1", 1, 2, 1);
  } finally {
    db.close();
  }

  const roots = { openclaw: openclawRoot };
  const listed = await listNativeSessions({ harness: "openclaw", roots, limit: 10 });
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.sessionId, "oc-sqlite-1");
  assert.equal(listed[0]?.title, "WhatsApp Assistant Thread");
  assert.equal(listed[0]?.turnCount, 2);

  const extracted = await extractSessionTurns("openclaw", "oc-sqlite-1", roots);
  assert.equal(extracted.turns.length, 2);
  assert.equal(extracted.turns[0]?.role, "user");
  assert.equal(extracted.turns[0]?.text, "Sync my TickTick tasks");
  assert.equal(extracted.turns[1]?.role, "assistant");
  assert.equal(extracted.turns[1]?.text, "Here are your 3 tasks.");
});

test("Raw rendering respects safety cap & AI compaction caches output and keeps tail verbatim", async () => {
  const tmp = await makeTempDir();
  const roots = await seedMockHarnessSessions(tmp);
  const config = resolveConfig({ homeDir: path.join(tmp, "home") });

  let execCalls = 0;
  const service = new RelayService({
    config,
    roots,
    probeRunner: mockAllReadyProbe,
    executor: async (inv) => {
      execCalls++;
      assert.equal(inv.harness, "claude");
      assert.deepEqual(inv.args, ["-p", "--model", "sonnet", "--effort", "medium"]);
      return {
        exitCode: 0,
        output: "## Goal\nFix OAuth callback & port invalidation.",
      };
    },
  });

  // Raw mode verbatim
  const rawRes = await service.extract({ harness: "codex", mode: "raw" });
  assert.equal(rawRes.mode, "raw");
  assert.equal(rawRes.cached, false);
  assert.ok(rawRes.tokenCount > 0);
  assert.equal(rawRes.tokenCountExact, true);
  assert.match(rawRes.content, /Fix OAuth callback race in mcp\/oauth\.ts/);
  assert.match(rawRes.content, /check redirectUri host\/port mismatch/);

  // Non-Codex / non-GPT source marks token count as estimate
  const claudeRaw = await service.extract({ harness: "claude", mode: "raw" });
  assert.ok(claudeRaw.tokenCount > 0);
  assert.equal(claudeRaw.tokenCountExact, false);

  // Compact mode with mock AI executor + kept recent turns
  const compact1 = await service.extract({
    harness: "codex",
    mode: "compact",
    compactionHarness: "claude",
    compactionModel: "sonnet",
    keepRecentTurns: 2,
  });
  assert.equal(compact1.mode, "compact");
  assert.equal(compact1.cached, false);
  assert.equal(execCalls, 1);
  assert.match(compact1.content, /## Goal/);
  assert.match(compact1.content, /Recent Turns Verbatim \(last 2\)/);
  assert.match(compact1.content, /Also check port change invalidation/);

  // Second call hits cache
  const compact2 = await service.extract({
    harness: "codex",
    mode: "compact",
    compactionHarness: "claude",
    compactionModel: "sonnet",
    keepRecentTurns: 2,
  });
  assert.equal(compact2.cached, true);
  assert.equal(execCalls, 1);
  assert.equal(compact2.content, compact1.content);

  // Lossless raw helper keeps all turns intact without omission
  const { session, turns } = await extractSessionTurns("codex", undefined, roots);
  const fullRaw = renderRawRelay(session, turns);
  assert.doesNotMatch(fullRaw, /intermediate turn\(s\) omitted/i);
  for (const t of turns) {
    assert.ok(fullRaw.includes(t.text));
  }

  // Verify invocation builders for all compaction harnesses (including default "medium" effort)
  assert.deepEqual(
    buildCompactionInvocation({ harness: "codex", model: "gpt-6.2-sol", prompt: "hi" }),
    {
      harness: "codex",
      command: "codex",
      args: ["exec", "-c", 'model="gpt-6.2-sol"', '-c', 'model_reasoning_effort="medium"', "-"],
      stdin: "hi",
    },
  );
  assert.deepEqual(
    buildCompactionInvocation({ harness: "claude", model: "claude-opus-5-5", effort: "high", prompt: "hi" }),
    {
      harness: "claude",
      command: "claude",
      args: ["-p", "--model", "claude-opus-5-5", "--effort", "high"],
      stdin: "hi",
    },
  );
  assert.deepEqual(
    buildCompactionInvocation({
      harness: "agy",
      model: "gemini-4-neon",
      effort: "medium",
      effortModelIds: { low: "gemini-4-neon-low", medium: "gemini-4-neon-medium", high: "gemini-4-neon-high" },
      prompt: "hi",
    }),
    { harness: "agy", command: "agy", args: ["-p", "--model", "gemini-4-neon-medium"], stdin: "hi" },
  );
});

test("Relay config persists in ~/.metarelay/config.yml without clobbering existing keys", async () => {
  const tmp = await makeTempDir();
  const homeDir = path.join(tmp, "home");
  await fs.mkdir(homeDir, { recursive: true });
  const userConfigFile = path.join(homeDir, "config.yml");
  // Older user files may still carry the retired `mode` / `maxRawChars` keys.
  await fs.writeFile(
    userConfigFile,
    "server:\n  port: 4999\nrelay:\n  mode: compact\n  maxRawChars: 48000\n",
    "utf8",
  );

  await updateUserRelayConfig(userConfigFile, { keepRecentTurns: 6 });

  const reloaded = resolveConfig({ homeDir });
  assert.equal(reloaded.port, 4999);
  assert.deepEqual(reloaded.relay, { keepRecentTurns: 6 });
  const savedYaml = await fs.readFile(userConfigFile, "utf8");
  assert.doesNotMatch(savedYaml, /mode|maxRawChars/);

  // CLI relay config set/get round-trip
  let out = "";
  let err = "";
  const code = await runCli(
    ["relay", "config", "set", "--keep-turns", "3", "--json"],
    {
      stdout: (s) => {
        out += s;
      },
      stderr: (s) => {
        err += s;
      },
      configOverrides: { homeDir },
    },
  );
  assert.equal(code, 0, err);
  const parsed = JSON.parse(out) as { relay: Record<string, unknown> };
  assert.deepEqual(parsed.relay, { keepRecentTurns: 3 });
  assert.equal(resolveConfig({ homeDir }).relay.keepRecentTurns, 3);
});

test("End-to-end /mcp & REST relay lifecycle: list sessions, persist kept turns, and extract", async () => {
  const tmp = await makeTempDir();
  const homeDir = path.join(tmp, "home");
  const roots = await seedMockHarnessSessions(tmp);

  const daemon = await createMetaRelayDaemon({
    homeDir,
    port: 0,
    watchRegistry: false,
    serveConsole: false,
    syncHarnesses: false,
    relayRoots: roots,
    relayProbeRunner: mockAllReadyProbe,
    relayExecutor: async () => ({
      exitCode: 0,
      output: "## Goal\nContinue OAuth fix.\n## Next Steps\nValidate port check.",
    }),
  });

  const baseUrl = await daemon.start();
  const client = new Client({ name: "relay-test-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));

  try {
    await client.connect(transport);
    const listRes = await client.listTools();
    assert.ok(listRes.tools.some((t) => t.name === "relay_extract"));
    assert.ok(listRes.tools.some((t) => t.name === "relay_list_sessions"));
    assert.ok(!listRes.tools.some((t) => t.name === "relay_config"));

    // Persist the kept-turns setting via REST API
    const putCfg = await fetch(`${baseUrl}/api/relay/config`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ keepRecentTurns: 2 }),
    });
    assert.equal(putCfg.status, 200);

    // With no mode given, extraction defaults to raw
    const rawDefault = await client.callTool({
      name: "relay_extract",
      arguments: { harness: "codex" },
    });
    const rawPayload = JSON.parse((rawDefault.content[0] as { text: string }).text) as { mode: string };
    assert.equal(rawPayload.mode, "raw");

    // An explicit compactionHarness without a mode implies compact
    const extractRes = await client.callTool({
      name: "relay_extract",
      arguments: { harness: "codex", compactionHarness: "claude" },
    });
    const text = (extractRes.content[0] as { text: string }).text;
    const payload = JSON.parse(text) as { mode: string; compactionHarness: string; content: string };
    assert.equal(payload.mode, "compact");
    assert.equal(payload.compactionHarness, "claude");
    assert.match(payload.content, /Continue OAuth fix/);

    // Verify REST API reflects persisted config
    const restCfg = await fetch(`${baseUrl}/api/relay/config`);
    assert.equal(restCfg.status, 200);
    const restJson = (await restCfg.json()) as { relay: Record<string, unknown> };
    assert.deepEqual(restJson.relay, { keepRecentTurns: 2 });

    // Verify GET /api/harnesses
    const harnessesRes = await fetch(`${baseUrl}/api/harnesses`);
    assert.equal(harnessesRes.status, 200);
    const harnessesJson = (await harnessesRes.json()) as {
      harnesses: Array<{
        id: string;
        installed: boolean;
        status: string;
        ready: boolean;
        supportsCompaction: boolean;
      }>;
    };
    const ids = harnessesJson.harnesses.map((h) => h.id);
    assert.ok(ids.includes("codex"));
    assert.ok(ids.includes("cursor"));
    assert.ok(ids.includes("vscode"));
    const compactionHarnesses = harnessesJson.harnesses.filter((h) => h.supportsCompaction);
    assert.equal(compactionHarnesses.length, 5);
    assert.ok(compactionHarnesses.every((h) => h.status === "ready" && h.ready === true));
  } finally {
    await transport.close();
    await daemon.stop();
  }
});

test("HarnessHealthTracker checks auth availability, rejects unauthenticated harnesses, and surfaces runtime errors as-is", async () => {
  const tmp = await makeTempDir();
  const roots = await seedMockHarnessSessions(tmp);
  const config = resolveConfig({ homeDir: path.join(tmp, "home") });

  const probeRunner: ProbeRunner = async (command) => {
    if (command === "codex") {
      return { exitCode: 0, stdout: "Logged in using ChatGPT", stderr: "" };
    }
    if (command === "claude") {
      return { exitCode: 1, stdout: JSON.stringify({ loggedIn: false }), stderr: "not logged in" };
    }
    return {
      exitCode: 0,
      stdout: "gemini-4-neon-high\tGemini 4 Neon\n",
      stderr: "",
    };
  };

  const health = new HarnessHealthTracker({
    stateFile: config.harnessHealthFile,
    runner: probeRunner,
  });

  const initial = await health.probeAll();
  assert.equal(initial.find((h) => h.id === "codex")?.status, "ready");
  assert.equal(initial.find((h) => h.id === "claude")?.status, "auth_required");
  assert.equal(initial.find((h) => h.id === "agy")?.status, "ready");
  assert.deepEqual(initial.find((h) => h.id === "agy")?.models, ["gemini-4-neon"]);

  const service = new RelayService({
    config,
    roots,
    health,
    executor: async (inv) => {
      if (inv.harness === "agy") {
        return { exitCode: 1, output: "Error 429: quota_exceeded for gemini" };
      }
      return { exitCode: 0, output: "## Goal\nCompacted via Codex." };
    },
  });

  // Omitting compactionHarness in compact mode rejects cleanly (no silent auto default)
  await assert.rejects(
    () =>
      service.extract({
        harness: "codex",
        mode: "compact",
        keepRecentTurns: 2,
      }),
    /requires selecting an explicit ready native harness/i,
  );

  // Selecting an unauthenticated harness fails immediately with status + fix hint
  await assert.rejects(
    () =>
      service.extract({
        harness: "codex",
        mode: "compact",
        compactionHarness: "claude",
        keepRecentTurns: 2,
      }),
    /auth_required/,
  );

  // Mid-flight error on selected `agy` surfaces as-is without putting `agy` in a cooldown
  await assert.rejects(
    () =>
      service.extract({
        harness: "codex",
        mode: "compact",
        compactionHarness: "agy",
        keepRecentTurns: 2,
      }),
    /Error 429: quota_exceeded for gemini/,
  );

  // Subsequent probeAll still sees `agy` as authenticated/ready
  const afterError = await health.probeAll();
  assert.equal(afterError.find((h) => h.id === "agy")?.status, "ready");

  // User picks healthy `codex` explicitly
  const okRes = await service.extract({
    harness: "codex",
    mode: "compact",
    compactionHarness: "codex",
    keepRecentTurns: 2,
  });
  assert.equal(okRes.compactionHarness, "codex");
  assert.match(okRes.content, /Compacted via Codex/);
});

test("Oversize raw session (>200k chars) blocks handoff with ready harnesses, allows preview, and compacts cleanly", async () => {
  const tmp = await makeTempDir();
  const homeDir = path.join(tmp, "home");
  const roots = await seedMockHarnessSessions(tmp);

  const bigClaudeFile = path.join(
    roots.claude!,
    "-repo-big",
    "claude-big-001.jsonl",
  );
  await fs.mkdir(path.dirname(bigClaudeFile), { recursive: true });
  const bigChunk = "Implement relay session compaction and verify token count behavior across harnesses. ".repeat(150);
  const lines = [
    JSON.stringify({
      type: "ai-title",
      aiTitle: "Large Claude Session",
      sessionId: "claude-big-001",
    }),
  ];
  for (let i = 0; i < 22; i++) {
    lines.push(
      JSON.stringify({
        type: i % 2 === 0 ? "user" : "assistant",
        sessionId: "claude-big-001",
        cwd: "/repo/big",
        message: {
          role: i % 2 === 0 ? "user" : "assistant",
          content: `Turn ${i}: ${bigChunk}`,
        },
      }),
    );
  }
  await fs.writeFile(bigClaudeFile, lines.join("\n") + "\n", "utf8");

  const daemon = await createMetaRelayDaemon({
    homeDir,
    port: 0,
    watchRegistry: false,
    serveConsole: false,
    syncHarnesses: false,
    relayRoots: roots,
    relayProbeRunner: mockAllReadyProbe,
    relayExecutor: async () => ({
      exitCode: 0,
      output: "## Goal\nCompacted large session cleanly.",
    }),
  });

  const baseUrl = await daemon.start();
  const client = new Client({ name: "relay-big-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));

  try {
    // 1. Default raw extraction throws RawContextTooLargeError with ready harnesses
    const config = resolveConfig({ homeDir });
    const service = new RelayService({
      config,
      roots,
      probeRunner: mockAllReadyProbe,
      executor: async () => ({
        exitCode: 0,
        output: "## Goal\nCompacted large session cleanly.",
      }),
    });

    await assert.rejects(
      () =>
        service.extract({
          harness: "claude",
          sessionId: "claude-big-001",
          mode: "raw",
        }),
      (err: unknown) => {
        assert.ok(err instanceof RawContextTooLargeError);
        assert.equal(err.code, "RAW_CONTEXT_TOO_LARGE");
        assert.ok(err.charCount > MAX_RAW_RELAY_CHARS);
        assert.ok(err.tokenCount > 0);
        assert.equal(err.tokenCountExact, false);
        assert.equal(err.readyHarnesses.length, 5);
        return true;
      },
    );

    // 2. Preview extraction (`enforceRawCap: false`) returns full lossless text + exceedsRawCap: true
    const preview = await service.extract({
      harness: "claude",
      sessionId: "claude-big-001",
      mode: "raw",
      enforceRawCap: false,
    });
    assert.equal(preview.exceedsRawCap, true);
    assert.ok(preview.charCount > MAX_RAW_RELAY_CHARS);
    assert.match(preview.content, /Turn 0:/);
    assert.match(preview.content, /Turn 21:/);

    // 3. MCP call returns structured RAW_CONTEXT_TOO_LARGE + readyHarnesses, then compacting succeeds
    await client.connect(transport);
    const mcpErrRes = await client.callTool({
      name: "relay_extract",
      arguments: {
        harness: "claude",
        sessionId: "claude-big-001",
        mode: "raw",
      },
    });
    assert.equal(mcpErrRes.isError, true);
    const errPayload = JSON.parse(
      (mcpErrRes.content[0] as { text: string }).text,
    ) as {
      code: string;
      charCount: number;
      maxRawChars: number;
      readyHarnesses: Array<{ id: string }>;
    };
    assert.equal(errPayload.code, "RAW_CONTEXT_TOO_LARGE");
    assert.equal(errPayload.maxRawChars, MAX_RAW_RELAY_CHARS);
    assert.ok(errPayload.charCount > MAX_RAW_RELAY_CHARS);
    assert.ok(errPayload.readyHarnesses.some((h) => h.id === "codex"));

    const compacted = await client.callTool({
      name: "relay_extract",
      arguments: {
        harness: "claude",
        sessionId: "claude-big-001",
        mode: "compact",
        compactionHarness: "codex",
      },
    });
    assert.notEqual(compacted.isError, true);
    const compactPayload = JSON.parse(
      (compacted.content[0] as { text: string }).text,
    ) as {
      mode: string;
      exceedsRawCap: boolean;
      charCount: number;
      tokenCount: number;
    };
    assert.equal(compactPayload.mode, "compact");
    assert.equal(compactPayload.exceedsRawCap, false);
    assert.ok(compactPayload.charCount < MAX_RAW_RELAY_CHARS);
    assert.ok(compactPayload.tokenCount > 0);
  } finally {
    await transport.close();
    await daemon.stop();
  }
});

test("HarnessHealthTracker discovers Codex and Claude models from local caches without duplicate default", async () => {
  const tmp = await makeTempDir();
  const homeDir = path.join(tmp, "home");
  await fs.mkdir(path.join(homeDir, ".codex"), { recursive: true });
  await fs.mkdir(path.join(homeDir, ".claude", "cache", "model-catalog"), { recursive: true });

  await fs.writeFile(
    path.join(homeDir, ".codex", "models_cache.json"),
    JSON.stringify({
      models: [
        {
          slug: "gpt-6.2-sol",
          visibility: "list",
          supported_reasoning_levels: [{ effort: "high" }, { effort: "low" }, { effort: "medium" }],
        },
        { slug: "gpt-reserve", visibility: "hide" },
        { slug: "default", visibility: "list" },
        { slug: "gpt-6.1-terra", visibility: "list" },
      ],
    }),
    "utf8",
  );

  await fs.writeFile(
    path.join(homeDir, ".claude", "cache", "model-catalog", "test-cc.json"),
    JSON.stringify({
      catalog: {
        config: {
          models: [
            {
              id: "claude-opus-5-5",
              section: "main",
              runtime: { effort_levels: ["max", "medium", "low", "high", "xhigh"] },
            },
            { id: "claude-sonnet-5-5", section: "main" },
            { id: "claude-opus-4-8", section: "overflow" },
            { id: "default", section: "overflow" },
          ],
        },
      },
    }),
    "utf8",
  );

  const health = new HarnessHealthTracker({
    stateFile: path.join(tmp, "health.json"),
    homeDir,
    runner: mockAllReadyProbe,
  });

  const reports = await health.probeAll();
  const codex = reports.find((r) => r.id === "codex");
  const claude = reports.find((r) => r.id === "claude");

  assert.deepEqual(codex?.models, ["gpt-6.2-sol", "gpt-6.1-terra"]);
  assert.deepEqual(codex?.modelOptions?.[0]?.effortLevels, ["low", "medium", "high"]);
  assert.ok(!codex?.models.includes("default"));
  assert.ok(!codex?.models.includes("gpt-reserve"));

  assert.deepEqual(claude?.models, [
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-opus-4-8",
  ]);
  assert.deepEqual(claude?.modelOptions?.[0]?.effortLevels, [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  assert.ok(!claude?.models.includes("default"));

  const agyOpts = parseAgyModelOptions(
    [
      "gemini-4-neon-high Gemini 4 Neon (High)",
      "gemini-4-neon-low Gemini 4 Neon (Low)",
      "gemini-4-neon-medium Gemini 4 Neon (Medium)",
      "gemini-pro-orchestrator Orchestrator (Carbon)",
    ].join("\n"),
  );
  assert.equal(agyOpts.length, 2);
  assert.equal(agyOpts[0]?.id, "gemini-4-neon");
  assert.deepEqual(agyOpts[0]?.effortLevels, ["low", "medium", "high"]);
  assert.deepEqual(agyOpts[0]?.effortModelIds, {
    high: "gemini-4-neon-high",
    low: "gemini-4-neon-low",
    medium: "gemini-4-neon-medium",
  });
  assert.equal(agyOpts[1]?.id, "gemini-pro-orchestrator");
  assert.deepEqual(agyOpts[1]?.effortLevels, []);
});

test("RelayHandoffStore stages, pulls via MCP relay_pull, enforces raw cap & expiry, and deletes", async () => {
  const tmp = await makeTempDir();
  const homeDir = path.join(tmp, "home");
  const roots = await seedMockHarnessSessions(tmp);

  let nowMs = 1_700_000_000_000;
  const expiredStore = new RelayHandoffStore({
    dir: path.join(tmp, "handoffs"),
    ttlMs: 1_000,
    now: () => nowMs,
  });

  // Oversize raw content cannot be staged
  await assert.rejects(
    () =>
      expiredStore.create({
        sourceHarness: "claude",
        sessionId: "s-over",
        title: "Too Big",
        mode: "raw",
        content: "x".repeat(MAX_RAW_RELAY_CHARS + 1),
        charCount: MAX_RAW_RELAY_CHARS + 1,
        tokenCount: 60000,
        tokenCountExact: false,
      }),
    /exceeds the .* limit/i,
  );

  // Valid compact handoff expires after TTL
  const stagedExp = await expiredStore.create({
    sourceHarness: "codex",
    sessionId: "s-1",
    title: "Temp Handoff",
    mode: "compact",
    content: "## Goal\nResume work",
    charCount: 20,
    tokenCount: 5,
    tokenCountExact: true,
    compactionHarness: "claude",
    compactionEffort: "medium",
  });
  assert.match(stagedExp.id, /^hr_[a-f0-9]{8}$/);
  assert.equal((await expiredStore.list()).length, 1);

  nowMs += 2_000;
  assert.equal(await expiredStore.get(stagedExp.id), null);
  assert.equal((await expiredStore.list()).length, 0);

  // Live REST + MCP relay_pull lifecycle
  const daemon = await createMetaRelayDaemon({
    homeDir,
    port: 0,
    watchRegistry: false,
    serveConsole: false,
    syncHarnesses: false,
    relayRoots: roots,
    relayProbeRunner: mockAllReadyProbe,
  });
  const baseUrl = await daemon.start();
  const client = new Client({ name: "relay-pull-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));

  try {
    const postRes = await fetch(`${baseUrl}/api/relay/handoffs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sourceHarness: "codex",
        sessionId: "codex-sess-001",
        title: "OAuth Callback Fix",
        cwd: "/repo/app",
        mode: "compact",
        content: "## Goal\nFinish OAuth callback check.",
        charCount: 37,
        tokenCount: 9,
        tokenCountExact: true,
        compactionHarness: "claude",
        compactionModel: "claude-opus-5-5",
        compactionEffort: "medium",
      }),
    });
    assert.equal(postRes.status, 201);
    const created = (await postRes.json()) as {
      handoff: { id: string; title: string };
      prompt: string;
    };
    assert.match(created.handoff.id, /^hr_[a-f0-9]{8}$/);
    assert.equal(created.prompt, formatHandoffPrompt(created.handoff.id));

    await client.connect(transport);
    const toolsRes = await client.listTools();
    assert.ok(toolsRes.tools.some((t) => t.name === "relay_pull"));

    const pullRes = await client.callTool({
      name: "relay_pull",
      arguments: { handoffId: created.handoff.id },
    });
    assert.notEqual(pullRes.isError, true);
    const pulled = JSON.parse(
      (pullRes.content[0] as { text: string }).text,
    ) as { id: string; content: string; title: string };
    assert.equal(pulled.id, created.handoff.id);
    assert.equal(pulled.title, "OAuth Callback Fix");
    assert.match(pulled.content, /Finish OAuth callback check/);

    // Delete removes it and subsequent relay_pull returns isError: true
    const delRes = await fetch(`${baseUrl}/api/relay/handoffs/${created.handoff.id}`, {
      method: "DELETE",
    });
    assert.equal(delRes.status, 200);

    const missingRes = await client.callTool({
      name: "relay_pull",
      arguments: { handoffId: created.handoff.id },
    });
    assert.equal(missingRes.isError, true);
  } finally {
    await transport.close();
    await daemon.stop();
  }
});

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { runCli } from "../../cli/commands/index.js";
import { resolveConfig, updateUserRelayConfig } from "../../mcp/config.js";
import { createMetaRelayDaemon } from "../../mcp/server.js";
import {
  RelayService,
  buildCompactionInvocation,
  renderRawRelay,
} from "../compactor.js";
import {
  extractSessionTurns,
  listNativeSessions,
  normalizeRelayHarness,
  type RelaySessionRoots,
} from "../extractors.js";

async function makeTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "metarelay-relay-test-"));
}

async function seedMockHarnessSessions(rootDir: string): Promise<RelaySessionRoots> {
  const roots: Required<RelaySessionRoots> = {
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

test("Raw rendering respects safety cap & AI compaction caches output and keeps tail verbatim", async () => {
  const tmp = await makeTempDir();
  const roots = await seedMockHarnessSessions(tmp);
  const config = resolveConfig({ homeDir: path.join(tmp, "home") });

  let execCalls = 0;
  const service = new RelayService({
    config,
    roots,
    executor: async (inv) => {
      execCalls++;
      assert.equal(inv.harness, "claude");
      assert.deepEqual(inv.args, ["-p", "--model", "sonnet"]);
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
  assert.match(rawRes.content, /Fix OAuth callback race in mcp\/oauth\.ts/);
  assert.match(rawRes.content, /check redirectUri host\/port mismatch/);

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

  // Verify raw cap helper trims middle cleanly
  const { session, turns } = await extractSessionTurns("codex", undefined, roots);
  const capped = renderRawRelay(session, turns, 360);
  assert.ok(capped.length <= 360);

  // Verify invocation builders for all compaction harnesses
  assert.deepEqual(
    buildCompactionInvocation({ harness: "agy", model: "gemini", prompt: "hi" }),
    { harness: "agy", command: "agy", args: ["-p", "--model", "gemini"], stdin: "hi" },
  );
});

test("Relay config persists in ~/metarelay/config.yml without clobbering existing keys", async () => {
  const tmp = await makeTempDir();
  const homeDir = path.join(tmp, "home");
  await fs.mkdir(homeDir, { recursive: true });
  const userConfigFile = path.join(homeDir, "config.yml");
  await fs.writeFile(userConfigFile, "server:\n  port: 4999\n", "utf8");

  await updateUserRelayConfig(userConfigFile, {
    mode: "compact",
    compactionHarness: "claude",
    compactionModel: "sonnet",
  });

  const reloaded = resolveConfig({ homeDir });
  assert.equal(reloaded.port, 4999);
  assert.equal(reloaded.relay.mode, "compact");
  assert.equal(reloaded.relay.compactionHarness, "claude");
  assert.equal(reloaded.relay.compactionModel, "sonnet");

  // CLI relay config set/get round-trip
  let out = "";
  let err = "";
  const code = await runCli(
    ["relay", "config", "set", "--mode", "raw", "--harness", "agy", "--json"],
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
  const parsed = JSON.parse(out) as { relay: { mode: string; compactionHarness: string } };
  assert.equal(parsed.relay.mode, "raw");
  assert.equal(parsed.relay.compactionHarness, "agy");
  assert.equal(resolveConfig({ homeDir }).relay.mode, "raw");
});

test("End-to-end /mcp & REST relay lifecycle: list sessions, persist mode, and extract", async () => {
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

    // Update persisted default preference via REST API
    const putCfg = await fetch(`${baseUrl}/api/relay/config`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        mode: "compact",
        compactionHarness: "codex",
        keepRecentTurns: 2,
      }),
    });
    assert.equal(putCfg.status, 200);

    // Subsequent relay_extract uses saved "compact" default automatically
    const extractRes = await client.callTool({
      name: "relay_extract",
      arguments: { harness: "codex" },
    });
    const text = (extractRes.content[0] as { text: string }).text;
    const payload = JSON.parse(text) as { mode: string; content: string };
    assert.equal(payload.mode, "compact");
    assert.match(payload.content, /Continue OAuth fix/);

    // Verify REST API reflects persisted config
    const restCfg = await fetch(`${baseUrl}/api/relay/config`);
    assert.equal(restCfg.status, 200);
    const restJson = (await restCfg.json()) as { relay: { mode: string } };
    assert.equal(restJson.relay.mode, "compact");
  } finally {
    await transport.close();
    await daemon.stop();
  }
});

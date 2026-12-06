import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { antigravityExecution, claudeExecution, codexExecution, cursorExecution, executeHarness, opencodeExecution } from "../execution.js";
import { getHarnessAdapter, listCompactionAdapters } from "../registry.js";
import type { HarnessProcessResult } from "../process.js";

const result = (body: object, stderr = ""): HarnessProcessResult => ({
  exitCode: 0, stdout: JSON.stringify(body), stderr, output: JSON.stringify(body),
});

test("Every compaction adapter owns a read-only execution policy", () => {
  for (const adapter of listCompactionAdapters()) assert.ok(adapter.execution, adapter.id);
  for (const id of ["openclaw", "hermes", "vscode"]) assert.equal(getHarnessAdapter(id)?.execution, undefined, id);
  const cwd = path.resolve(os.tmpdir(), 'a folder.with "quotes"');
  const base = { command: "codex", args: ["exec", "-"], stdin: "Transcript", cwd };
  const compact = codexExecution.prepare(base);
  assert.equal(compact.cwd, cwd);
  assert.ok(compact.args.includes("--skip-git-repo-check"));
  assert.equal(compact.args[compact.args.indexOf("--sandbox") + 1], "read-only");
  assert.ok(compact.args.includes("--ignore-user-config"));
  assert.equal(compact.args.at(-1), "-");
  assert.ok(!compact.args.includes("--dangerously-bypass-approvals-and-sandbox"));

  const cursor = cursorExecution.prepare({ ...base, args: ["-p", "--mode", "ask"] });
  assert.ok(cursor.args.includes("--trust"));
  assert.equal(cursor.args[cursor.args.indexOf("--workspace") + 1], cwd);
  assert.ok(!cursor.args.includes("--force"));

  const claude = claudeExecution.prepare({ ...base, args: ["-p"] });
  assert.equal(claude.args[claude.args.indexOf("--tools") + 1], "");
  assert.ok(claude.args.includes("--strict-mcp-config"));
  const agy = antigravityExecution.prepare({ ...base, args: ["-p"] });
  const settings = JSON.parse(agy.args[agy.args.indexOf("--settings") + 1]);
  assert.deepEqual(settings.trustedWorkspaces, [cwd]);
  assert.equal(settings.agentMode, "plan");
  assert.ok(!agy.args.includes("-p"));
  assert.equal(JSON.parse(agy.stdin!).message.content, "Transcript");
  assert.equal(agy.args[agy.args.indexOf("--input-format") + 1], "stream-json");
  assert.ok(settings.permissions.deny.includes("mcp(*/*)"));
  assert.ok(opencodeExecution.prepare({ ...base, args: ["run"] }).args.includes("plan"));
});

test("Execution policies refuse to run without a workspace instead of trusting the daemon's cwd", async () => {
  const noCwd = { command: "codex", args: ["exec", "-"], stdin: "Transcript" };
  for (const policy of [codexExecution, cursorExecution, claudeExecution, antigravityExecution, opencodeExecution]) {
    assert.throws(() => policy.prepare(noCwd), /compaction workspace/);
  }
  const refused = await executeHarness({ command: process.execPath, args: ["-e", ""] }, 1_000, cursorExecution);
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.errorCode, "EXECUTION_POLICY");
});

test("Structured results expose permission denials and nonterminal outcomes despite exit code zero", () => {
  const denied = claudeExecution.interpret(result({ result: "Partial work", permission_denials: [{ tool_name: "Bash" }] }));
  assert.equal(denied.exitCode, 1);
  assert.match(denied.error!, /permission denied/);
  for (const status of ["ERROR", "WAITING", "CANCELED", "INTERRUPTED", "RUNNING"]) {
    assert.equal(antigravityExecution.interpret(result({ status, error: "Needs attention" })).exitCode, 1);
  }
  const softDenial = antigravityExecution.interpret(result({ status: "SUCCESS", response: "Partial work" }, "Tool command(git) denied: requires approval"));
  assert.equal(softDenial.exitCode, 1);
  assert.match(softDenial.error!, /requires approval/);
  assert.equal(antigravityExecution.interpret(result({ status: "SUCCESS", response: "Summary" })).output, "Summary");
  const streamed = [JSON.stringify({ event: "init", init: {} }), JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Streamed summary" } })].join("\n");
  assert.equal(antigravityExecution.interpret({ exitCode: 0, stdout: streamed, stderr: "", output: streamed }).output, "Streamed summary");
  assert.equal(claudeExecution.interpret(result({ result: "Summary", is_error: false })).output, "Summary");
  assert.equal(claudeExecution.interpret({ exitCode: 0, stdout: "invalid", stderr: "", output: "invalid" }).exitCode, 1);
});

test("Policy execution applies cwd and child-only environment and catches policy failures", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "metarelay-execution-"));
  try {
    const file = path.join(dir, "harness.cjs");
    await fs.writeFile(file, 'process.stdout.write(JSON.stringify({cwd:process.cwd(),flag:process.env.METARELAY_TEST_POLICY}));');
    const output = await executeHarness({ command: process.execPath, args: [file] }, 3_000, {
      prepare: (invocation) => ({ ...invocation, cwd: dir, env: { METARELAY_TEST_POLICY: "scoped" } }),
      interpret: (res) => res,
    });
    assert.equal(output.exitCode, 0);
    assert.deepEqual(JSON.parse(output.output), { cwd: dir, flag: "scoped" });
    assert.equal(process.env.METARELAY_TEST_POLICY, undefined);
    const failed = await executeHarness({ command: "unused", args: [] }, 500, {
      prepare: () => { throw new Error("Policy preparation failed"); }, interpret: (res) => res,
    });
    assert.equal(failed.errorCode, "EXECUTION_POLICY");
    assert.match(failed.error!, /Policy preparation failed/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

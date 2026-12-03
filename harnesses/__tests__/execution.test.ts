import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { antigravityExecution, claudeExecution, codexExecution, cursorExecution, executeHarness, opencodeExecution } from "../execution.js";
import { getHarnessAdapter, listCompactionAdapters, listWorkflowAdapters } from "../registry.js";
import type { HarnessProcessResult } from "../process.js";

const result = (body: object, stderr = ""): HarnessProcessResult => ({
  exitCode: 0, stdout: JSON.stringify(body), stderr, output: JSON.stringify(body),
});

test("Every execution adapter owns a policy and compaction does not inherit workflow permissions", () => {
  for (const adapter of [...listCompactionAdapters(), ...listWorkflowAdapters()]) assert.ok(adapter.execution, adapter.id);
  assert.equal(getHarnessAdapter("vscode")?.execution, undefined);
  const cwd = path.resolve(os.tmpdir(), 'a folder.with "quotes"');
  const base = { command: "codex", args: ["exec", "-"], stdin: "Transcript", cwd };
  const compact = codexExecution.prepare(base, "compaction");
  const workflow = codexExecution.prepare(base, "workflow");
  assert.equal(compact.cwd, cwd);
  assert.ok(compact.args.includes("--skip-git-repo-check"));
  assert.equal(compact.args[compact.args.indexOf("--sandbox") + 1], "read-only");
  assert.ok(compact.args.includes("--ignore-user-config"));
  assert.ok(workflow.args.includes(`projects.${JSON.stringify(cwd)}.trust_level="trusted"`));
  assert.equal(workflow.args[workflow.args.indexOf("--sandbox") + 1], "workspace-write");
  assert.equal(workflow.args.at(-1), "-");
  assert.ok(!workflow.args.includes("--dangerously-bypass-approvals-and-sandbox"));

  const cursor = cursorExecution.prepare({ ...base, args: ["-p", "--mode", "ask"] }, "compaction");
  assert.ok(cursor.args.includes("--trust"));
  assert.equal(cursor.args[cursor.args.indexOf("--workspace") + 1], cwd);
  assert.ok(!cursor.args.includes("--force"));

  const claude = claudeExecution.prepare({ ...base, args: ["-p"] }, "compaction");
  assert.equal(claude.args[claude.args.indexOf("--tools") + 1], "");
  assert.ok(claude.args.includes("--strict-mcp-config"));
  const agy = antigravityExecution.prepare({ ...base, args: ["-p"] }, "compaction");
  const settings = JSON.parse(agy.args[agy.args.indexOf("--settings") + 1]);
  assert.deepEqual(settings.trustedWorkspaces, [cwd]);
  assert.equal(settings.agentMode, "plan");
  assert.ok(!agy.args.includes("-p"));
  assert.equal(JSON.parse(agy.stdin!).message.content, "Transcript");
  assert.equal(agy.args[agy.args.indexOf("--input-format") + 1], "stream-json");
  assert.ok(settings.permissions.deny.includes("mcp(*/*)"));
  assert.ok(opencodeExecution.prepare({ ...base, args: ["run"] }, "compaction").args.includes("plan"));
});

test("Structured results expose permission denials and nonterminal outcomes despite exit code zero", () => {
  const denied = claudeExecution.interpret(result({ result: "Partial work", permission_denials: [{ tool_name: "Bash" }] }), "workflow");
  assert.equal(denied.exitCode, 1);
  assert.match(denied.error!, /permission denied/);
  for (const status of ["ERROR", "WAITING", "CANCELED", "INTERRUPTED", "RUNNING"]) {
    assert.equal(antigravityExecution.interpret(result({ status, error: "Needs attention" }), "workflow").exitCode, 1);
  }
  const softDenial = antigravityExecution.interpret(result({ status: "SUCCESS", response: "Partial work" }, "Tool command(git) denied: requires approval"), "workflow");
  assert.equal(softDenial.exitCode, 1);
  assert.match(softDenial.error!, /requires approval/);
  assert.equal(antigravityExecution.interpret(result({ status: "SUCCESS", response: "Summary" }), "compaction").output, "Summary");
  const streamed = [JSON.stringify({ event: "init", init: {} }), JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Streamed summary" } })].join("\n");
  assert.equal(antigravityExecution.interpret({ exitCode: 0, stdout: streamed, stderr: "", output: streamed }, "compaction").output, "Streamed summary");
  assert.equal(claudeExecution.interpret(result({ result: "Summary", is_error: false }), "compaction").output, "Summary");
  assert.equal(claudeExecution.interpret({ exitCode: 0, stdout: "invalid", stderr: "", output: "invalid" }, "workflow").exitCode, 1);
});

test("Policy execution applies cwd and child-only environment and catches policy failures", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "metarelay-execution-"));
  try {
    const file = path.join(dir, "harness.cjs");
    await fs.writeFile(file, 'process.stdout.write(JSON.stringify({cwd:process.cwd(),flag:process.env.METARELAY_TEST_POLICY}));');
    const output = await executeHarness({ command: process.execPath, args: [file] }, "compaction", 3_000, {
      prepare: (invocation) => ({ ...invocation, cwd: dir, env: { METARELAY_TEST_POLICY: "scoped" } }),
      interpret: (res) => res,
    });
    assert.equal(output.exitCode, 0);
    assert.deepEqual(JSON.parse(output.output), { cwd: dir, flag: "scoped" });
    assert.equal(process.env.METARELAY_TEST_POLICY, undefined);
    const failed = await executeHarness({ command: "unused", args: [] }, "workflow", 500, {
      prepare: () => { throw new Error("Policy preparation failed"); }, interpret: (res) => res,
    });
    assert.equal(failed.errorCode, "EXECUTION_POLICY");
    assert.match(failed.error!, /Policy preparation failed/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

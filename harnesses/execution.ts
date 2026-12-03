import path from "node:path";
import { harnessErrorMessage, runHarnessProcess, type HarnessProcessInvocation, type HarnessProcessResult } from "./process.js";
import type { HarnessExecutionPolicy, HarnessExecutionPurpose } from "./types.js";

export const HARNESS_EXECUTION_POLICY_VERSION = 1;

export async function executeHarness(
  invocation: HarnessProcessInvocation,
  purpose: HarnessExecutionPurpose,
  timeoutMs: number,
  policy?: HarnessExecutionPolicy,
): Promise<HarnessProcessResult> {
  try {
    const prepared = policy?.prepare(invocation, purpose) ?? invocation;
    const result = await runHarnessProcess(prepared, timeoutMs);
    return policy?.interpret(result, purpose) ?? result;
  } catch (error) {
    const message = harnessErrorMessage(error);
    return { exitCode: 1, stdout: "", stderr: message, output: message, error: message, errorCode: "EXECUTION_POLICY" };
  }
}

function fail(result: HarnessProcessResult, message: string): HarnessProcessResult {
  const error = harnessErrorMessage(message);
  return { ...result, exitCode: result.exitCode === 0 ? 1 : result.exitCode, errorCode: result.errorCode ?? "HARNESS_RESULT", error, output: error };
}

function withArgs(invocation: HarnessProcessInvocation, flags: string[]): HarnessProcessInvocation {
  return { ...invocation, cwd: path.resolve(invocation.cwd ?? process.cwd()), args: [...invocation.args, ...flags] };
}

function jsonResult(result: HarnessProcessResult, purpose: HarnessExecutionPurpose): HarnessProcessResult {
  if (result.error) return result;
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(result.stdout) as Record<string, unknown>;
  } catch {
    return fail(result, "Harness returned an invalid JSON result");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail(result, "Harness returned an invalid result");
  const denials = body.permission_denials;
  if (Array.isArray(denials) && denials.length > 0) {
    return fail(result, `Harness could not complete the ${purpose}: tool permission denied. ${JSON.stringify(denials)}`);
  }
  if (body.is_error === true || (typeof body.status === "string" && body.status !== "SUCCESS")) {
    return fail(result, String(body.error || body.result || `Harness ended with status ${String(body.status ?? "error")}`));
  }
  const output = body.result ?? body.response;
  if (typeof output !== "string" || !output.trim()) return fail(result, "Harness returned no final response");
  return { ...result, output: output.trim() };
}

const passThrough = (result: HarnessProcessResult) => result;

export const codexExecution: HarnessExecutionPolicy = {
  prepare(invocation, purpose) {
    const cwd = path.resolve(invocation.cwd ?? process.cwd());
    const flags = ["--skip-git-repo-check", "--sandbox", purpose === "compaction" ? "read-only" : "workspace-write", "-c", 'approval_policy="never"'];
    if (purpose === "compaction") {
      flags.push("--ignore-user-config", "--ignore-rules", "-c", "project_doc_max_bytes=0");
    } else {
      // Scope the decision to this invocation; do not persist project trust.
      flags.push("-c", `projects.${JSON.stringify(cwd)}.trust_level="trusted"`);
    }
    // Codex's trailing '-' is the prompt, so options precede it.
    return { ...invocation, cwd, args: [...invocation.args.slice(0, -1), ...flags, invocation.args.at(-1)!] };
  },
  interpret: passThrough,
};

export const claudeExecution: HarnessExecutionPolicy = {
  prepare(invocation, purpose) {
    const flags = ["--output-format", "json"];
    if (purpose === "compaction") {
      flags.push("--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--disable-slash-commands", "--permission-mode", "dontAsk");
    } else {
      flags.push("--permission-mode", "dontAsk", "--allowedTools", "Read,Glob,Grep,Edit,Write,Bash,mcp__metarelay__*");
    }
    // Print mode already skips the workspace-trust dialog.
    return withArgs(invocation, flags);
  },
  interpret: jsonResult,
};

export const antigravityExecution: HarnessExecutionPolicy = {
  prepare(invocation, purpose) {
    const cwd = path.resolve(invocation.cwd ?? process.cwd());
    const settings = {
      trustedWorkspaces: [cwd],
      ...(purpose === "compaction"
        ? { agentMode: "plan", permissions: { deny: ["command(*)", "write_file(*)", "mcp(*/*)"] } }
        : { permissions: { allow: ["mcp(metarelay/*)"] } }),
    };
    const prepared = withArgs(invocation, ["--input-format", "stream-json", "--output-format", "stream-json", "--settings", JSON.stringify(settings), ...(purpose === "compaction" ? ["--disable-slash-commands"] : [])]);
    // Stream input avoids agy's required -p argument and OS argv size limits.
    return {
      ...prepared,
      args: prepared.args.filter((arg) => arg !== "-p"),
      stdin: JSON.stringify({ event: "user", message: { content: invocation.stdin ?? "" } }) + "\n",
    };
  },
  interpret(result, purpose) {
    if (!result.error && /(?:tool|permission)[^\n]*(?:soft.denied|denied|requires?[^\n]*approval)/i.test(result.stderr)) {
      return fail(result, `Antigravity could not complete the ${purpose}: ${result.stderr}`);
    }
    if (result.error) return result;
    try {
      const frames = result.stdout.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line) as Record<string, unknown>);
      const terminal = frames.filter((frame) => frame.event === "result");
      if (terminal.length === 1) {
        const decoded = jsonResult({ ...result, stdout: JSON.stringify(terminal[0].result) }, purpose);
        return { ...decoded, stdout: result.stdout };
      }
      if (terminal.length > 1) return fail(result, "Antigravity returned multiple results for a single request");
    } catch {
      // A single JSON envelope is also accepted for compatibility.
    }
    return jsonResult(result, purpose);
  },
};

export const cursorExecution: HarnessExecutionPolicy = {
  prepare(invocation) {
    const cwd = path.resolve(invocation.cwd ?? process.cwd());
    return withArgs(invocation, ["--trust", "--workspace", cwd]);
  },
  interpret: passThrough,
};

export const opencodeExecution: HarnessExecutionPolicy = {
  prepare(invocation, purpose) {
    return withArgs(invocation, purpose === "compaction" ? ["--agent", "plan"] : []);
  },
  interpret: passThrough,
};

// These harnesses own their configured agent workspace and unattended policy.
// Keep those policies intact rather than silently enabling a global YOLO mode.
export const nativeExecution: HarnessExecutionPolicy = {
  prepare: (invocation) => withArgs(invocation, []),
  interpret: passThrough,
};

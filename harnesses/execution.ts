import path from "node:path";
import { harnessErrorMessage, runHarnessProcess, type HarnessProcessInvocation, type HarnessProcessResult } from "./process.js";
import type { HarnessExecutionPolicy } from "./types.js";

export const HARNESS_EXECUTION_POLICY_VERSION = 1;

export async function executeHarness(
  invocation: HarnessProcessInvocation,
  timeoutMs: number,
  policy?: HarnessExecutionPolicy,
): Promise<HarnessProcessResult> {
  try {
    const prepared = policy?.prepare(invocation) ?? invocation;
    const result = await runHarnessProcess(prepared, timeoutMs);
    return policy?.interpret(result) ?? result;
  } catch (error) {
    const message = harnessErrorMessage(error);
    return { exitCode: 1, stdout: "", stderr: message, output: message, error: message, errorCode: "EXECUTION_POLICY" };
  }
}

function fail(result: HarnessProcessResult, message: string): HarnessProcessResult {
  const error = harnessErrorMessage(message);
  return { ...result, exitCode: result.exitCode === 0 ? 1 : result.exitCode, errorCode: result.errorCode ?? "HARNESS_RESULT", error, output: error };
}

/**
 * Harness runs must name their working directory (the MetaRelay compaction workspace): trust
 * flags are granted to it, so falling back to the daemon's own cwd would trust whatever folder
 * the daemon happened to start in.
 */
function workspaceOf(invocation: HarnessProcessInvocation): string {
  if (!invocation.cwd) {
    throw new Error("Harness invocation has no working directory; it must run in the MetaRelay compaction workspace.");
  }
  return path.resolve(invocation.cwd);
}

function withArgs(invocation: HarnessProcessInvocation, flags: string[]): HarnessProcessInvocation {
  return { ...invocation, cwd: workspaceOf(invocation), args: [...invocation.args, ...flags] };
}

function jsonResult(result: HarnessProcessResult): HarnessProcessResult {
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
    return fail(result, `Harness could not complete the compaction: tool permission denied. ${JSON.stringify(denials)}`);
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
  prepare(invocation) {
    const cwd = workspaceOf(invocation);
    const flags = [
      "--skip-git-repo-check", "--sandbox", "read-only", "-c", 'approval_policy="never"',
      "--ignore-user-config", "--ignore-rules", "-c", "project_doc_max_bytes=0",
    ];
    // Codex's trailing '-' is the prompt, so options precede it.
    return { ...invocation, cwd, args: [...invocation.args.slice(0, -1), ...flags, invocation.args.at(-1)!] };
  },
  interpret: passThrough,
};

export const claudeExecution: HarnessExecutionPolicy = {
  prepare(invocation) {
    const flags = [
      "--output-format", "json", "--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
      "--disable-slash-commands", "--permission-mode", "dontAsk",
    ];
    // Print mode already skips the workspace-trust dialog.
    return withArgs(invocation, flags);
  },
  interpret: jsonResult,
};

export const antigravityExecution: HarnessExecutionPolicy = {
  prepare(invocation) {
    const cwd = workspaceOf(invocation);
    const settings = {
      trustedWorkspaces: [cwd],
      agentMode: "plan",
      permissions: { deny: ["command(*)", "write_file(*)", "mcp(*/*)"] },
    };
    const prepared = withArgs(invocation, ["--input-format", "stream-json", "--output-format", "stream-json", "--settings", JSON.stringify(settings), "--disable-slash-commands"]);
    // Stream input avoids agy's required -p argument and OS argv size limits.
    return {
      ...prepared,
      args: prepared.args.filter((arg) => arg !== "-p"),
      stdin: JSON.stringify({ event: "user", message: { content: invocation.stdin ?? "" } }) + "\n",
    };
  },
  interpret(result) {
    if (!result.error && /(?:tool|permission)[^\n]*(?:soft.denied|denied|requires?[^\n]*approval)/i.test(result.stderr)) {
      return fail(result, `Antigravity could not complete the compaction: ${result.stderr}`);
    }
    if (result.error) return result;
    try {
      const frames = result.stdout.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line) as Record<string, unknown>);
      const terminal = frames.filter((frame) => frame.event === "result");
      if (terminal.length === 1) {
        const decoded = jsonResult({ ...result, stdout: JSON.stringify(terminal[0].result) });
        return { ...decoded, stdout: result.stdout };
      }
      if (terminal.length > 1) return fail(result, "Antigravity returned multiple results for a single request");
    } catch {
      // A single JSON envelope is also accepted for compatibility.
    }
    return jsonResult(result);
  },
};

export const cursorExecution: HarnessExecutionPolicy = {
  prepare(invocation) {
    const cwd = workspaceOf(invocation);
    return withArgs(invocation, ["--trust", "--workspace", cwd]);
  },
  interpret: passThrough,
};

export const opencodeExecution: HarnessExecutionPolicy = {
  prepare(invocation) {
    return withArgs(invocation, ["--agent", "plan"]);
  },
  interpret: passThrough,
};

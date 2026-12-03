import { spawn } from "node:child_process";

export interface HarnessProcessInvocation {
  command: string;
  args: string[];
  stdin?: string;
  cwd?: string;
  env?: Record<string, string>;
}

export interface HarnessProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  output: string;
  errorCode?: string;
  error?: string;
}

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const KILL_GRACE_MS = 250;

/** Keep diagnostics useful without returning common credentials to the UI/logs. */
export function harnessErrorMessage(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const [key, value] of Object.entries(process.env)) {
    if (/token|password|secret|api_?key/i.test(key) && value && value.length >= 8) {
      message = message.split(value).join("[REDACTED]");
    }
  }
  return message
    .replace(/(Bearer\s+)[\w.~+/=-]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, "$1[REDACTED]");
}

/** Own every child/stream event here; expected process failures always resolve. */
export async function runHarnessProcess(
  invocation: HarnessProcessInvocation,
  timeoutMs: number,
): Promise<HarnessProcessResult> {
  return new Promise((resolve) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;
    let failure: { code: string; message: string } | undefined;
    let stdinError: Error | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let forceKill: ReturnType<typeof setTimeout> | undefined;
    let closeDeadline: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof spawn> | undefined;

    const finish = (exitCode: number | null, signal?: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(forceKill);
      clearTimeout(closeDeadline);
      if (forceKill) kill("SIGKILL");
      if (!failure && signal) failure = { code: "SIGNAL", message: `Harness terminated by ${signal}` };
      if (!failure && stdinError) failure = { code: "EPIPE", message: `Could not send harness prompt: ${stdinError.message}` };
      if (!failure && exitCode !== 0) failure = { code: "EXIT", message: `Harness exited with code ${String(exitCode)}` };
      const out = Buffer.concat(stdout).toString("utf8").trim();
      const err = Buffer.concat(stderr).toString("utf8").trim();
      if (!failure) {
        resolve({ exitCode: 0, stdout: out, stderr: err, output: out });
        return;
      }
      const diagnostic = harnessErrorMessage([out, err, failure.message].filter(Boolean).join("\n"));
      resolve({
        exitCode: failure.code === "ETIMEDOUT" ? 124 : exitCode === 0 ? 1 : exitCode,
        stdout: harnessErrorMessage(out),
        stderr: harnessErrorMessage(err || failure.message),
        output: diagnostic,
        errorCode: failure.code,
        error: diagnostic,
      });
    };

    const kill = (signal: NodeJS.Signals) => {
      if (!child) return;
      try {
        // POSIX process groups also clean up children that inherited our pipes.
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        try { child.kill(signal); } catch { /* Already exited. */ }
      }
    };
    const terminate = () => {
      if (forceKill || settled) return;
      kill("SIGTERM");
      forceKill = setTimeout(() => kill("SIGKILL"), KILL_GRACE_MS);
      // Even a descendant retaining a pipe must not leave a request hanging.
      closeDeadline = setTimeout(() => {
        child?.stdin?.destroy();
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        finish(null);
      }, KILL_GRACE_MS * 2);
    };

    try {
      child = spawn(invocation.command, invocation.args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ...invocation.env },
        cwd: invocation.cwd,
        detached: process.platform !== "win32",
      });
      const capture = (target: Buffer[], chunk: Buffer) => {
        if (settled || failure?.code === "OUTPUT_LIMIT") return;
        outputBytes += chunk.length;
        if (outputBytes > MAX_OUTPUT_BYTES) {
          failure = { code: "OUTPUT_LIMIT", message: "Harness output exceeded the 4 MiB limit" };
          terminate();
          return;
        }
        target.push(chunk);
      };
      child.stdout!.on("data", (chunk: Buffer) => capture(stdout, chunk));
      child.stderr!.on("data", (chunk: Buffer) => capture(stderr, chunk));
      child.stdin!.on("error", (error: Error) => { stdinError = error; });
      for (const stream of [child.stdout!, child.stderr!]) {
        stream.on("error", (error: Error) => {
          failure ??= { code: "STREAM", message: error.message };
          terminate();
        });
      }
      child.once("error", (error: NodeJS.ErrnoException) => {
        failure ??= {
          code: error.code ?? "SPAWN",
          message: error.code === "ENOENT" ? `Harness executable not found: ${invocation.command}` : error.message,
        };
        finish(null);
      });
      child.once("close", finish);
      deadline = setTimeout(() => {
        failure = { code: "ETIMEDOUT", message: `Harness timed out after ${timeoutMs}ms` };
        terminate();
      }, timeoutMs);
      child.stdin!.end(invocation.stdin);
    } catch (error) {
      failure = { code: "SPAWN", message: harnessErrorMessage(error) };
      if (child) terminate();
      else finish(null);
    }
  });
}

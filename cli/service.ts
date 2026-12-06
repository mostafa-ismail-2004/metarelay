import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { MetaRelayConfig } from "../mcp/config.js";
import { METARELAY_VERSION } from "../mcp/version.js";
import { atomicWriteFile } from "../harnesses/registry.js";
import type { SetupItem } from "../harnesses/setup.js";
import type { SupportedPlatform } from "./platform.js";

/**
 * The background service `metarelay setup` registers so the daemon starts at login and is
 * restarted if it crashes: a systemd user unit on Linux, a LaunchAgent on macOS. Both are
 * per-user, so no root is needed. Windows is not supported yet.
 */

export const SYSTEMD_UNIT = "metarelay.service";
export const LAUNCHD_LABEL = "com.metarelay.daemon";
/** Environment the daemon reads at start, copied into the service when set during setup. */
const PASSED_ENV = ["METARELAY_HOME", "METARELAY_HOST", "METARELAY_PORT"] as const;

export interface ServiceSpec {
  /** Absolute path of the Node binary that runs the daemon. */
  nodePath: string;
  /** Absolute path of the MetaRelay CLI entry (dist/cli/index.js). */
  cliPath: string;
  workingDir: string;
  logFile: string;
  /**
   * Services start without the user's shell profile, so PATH is captured at setup time; the
   * daemon needs it to find harness CLIs (codex, claude, cursor-agent, ...) for compaction.
   */
  env: Record<string, string>;
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ServiceDeps {
  platform: SupportedPlatform;
  homeDir: string;
  run: (command: string, args: string[]) => Promise<CommandResult>;
  /** Resolves true once a MetaRelay daemon answers at baseUrl. */
  waitForDaemon: (baseUrl: string, timeoutMs: number) => Promise<boolean>;
  /** The version the daemon at baseUrl reports, or null when none answers. */
  daemonVersion: (baseUrl: string) => Promise<string | null>;
  /** The version just installed; defaults to this package's. */
  installedVersion?: string;
  /** Defaults to the current Node binary, this CLI and process.env. */
  spec?: ServiceSpec;
  uid?: number;
}

// ---------- rendering ----------

/** systemd expands `%` specifiers everywhere; `$` too on ExecStart lines. */
function systemdEscape(value: string, dollar: boolean): string {
  let v = value.replace(/%/g, "%%");
  if (dollar) v = v.replace(/\$/g, "$$$$");
  return v;
}

function systemdQuote(value: string, dollar: boolean): string {
  return `"${systemdEscape(value, dollar).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function renderSystemdUnit(spec: ServiceSpec): string {
  const lines = [
    "# Written by `metarelay setup`; `metarelay setup --remove` deletes it.",
    "[Unit]",
    "Description=MetaRelay daemon (MCP proxy, session relay, console)",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${[spec.nodePath, spec.cliPath, "start"].map((a) => systemdQuote(a, true)).join(" ")}`,
    `WorkingDirectory=${systemdEscape(spec.workingDir, false)}`,
    ...Object.entries(spec.env).map(([k, v]) => `Environment=${systemdQuote(`${k}=${v}`, false)}`),
    "Restart=on-failure",
    "RestartSec=5",
    `StandardOutput=append:${systemdEscape(spec.logFile, false)}`,
    `StandardError=append:${systemdEscape(spec.logFile, false)}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ];
  return lines.join("\n");
}

function xml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function renderLaunchAgent(spec: ServiceSpec): string {
  const str = (v: string) => `<string>${xml(v)}</string>`;
  const env = Object.entries(spec.env)
    .map(([k, v]) => `      <key>${xml(k)}</key>\n      ${str(v)}`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by \`metarelay setup\`; \`metarelay setup --remove\` deletes it. -->
<plist version="1.0">
  <dict>
    <key>Label</key>
    ${str(LAUNCHD_LABEL)}
    <key>ProgramArguments</key>
    <array>
      ${str(spec.nodePath)}
      ${str(spec.cliPath)}
      ${str("start")}
    </array>
    <key>WorkingDirectory</key>
    ${str(spec.workingDir)}
    <key>EnvironmentVariables</key>
    <dict>
${env}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
      <key>SuccessfulExit</key>
      <false/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>StandardOutPath</key>
    ${str(spec.logFile)}
    <key>StandardErrorPath</key>
    ${str(spec.logFile)}
  </dict>
</plist>
`;
}

// ---------- defaults ----------

/**
 * Prefers a `node` on PATH that resolves to the running binary (e.g. /usr/bin/node or a
 * Homebrew bin link) over the versioned real path, so an upgrade in place keeps working.
 */
function stableNodePath(env: NodeJS.ProcessEnv): string {
  const current = safeRealpath(process.execPath);
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "node");
    if (fs.existsSync(candidate) && safeRealpath(candidate) === current) return candidate;
  }
  return process.execPath;
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

export function daemonLogFile(config: MetaRelayConfig): string {
  return path.join(config.homeDir, "logs", "daemon.log");
}

export function defaultServiceSpec(config: MetaRelayConfig, env: NodeJS.ProcessEnv = process.env): ServiceSpec {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const serviceEnv: Record<string, string> = { PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin" };
  for (const key of PASSED_ENV) {
    if (env[key]) serviceEnv[key] = env[key]!;
  }
  return {
    nodePath: stableNodePath(env),
    cliPath: path.join(here, "index.js"),
    workingDir: config.homeDir,
    logFile: daemonLogFile(config),
    env: serviceEnv,
  };
}

export function runCommand(command: string, args: string[]): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 30_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && !stderr ? err.message : "")) });
    });
  });
}

export async function waitForDaemon(baseUrl: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  // Always asks at least once, so a timeout of 0 means "is one running right now?".
  for (;;) {
    try {
      const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok && ((await res.json()) as { service?: string }).service === "metarelay") return true;
    } catch {
      // not up yet
    }
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 500));
  }
}

export async function daemonVersion(baseUrl: string): Promise<string | null> {
  try {
    const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    const body = (await res.json()) as { service?: string; version?: string };
    return body.service === "metarelay" ? (body.version ?? null) : null;
  } catch {
    return null;
  }
}

// ---------- backends ----------

interface Backend {
  file: string;
  render: (spec: ServiceSpec) => string;
  /** null when the service manager can be used, else why not. */
  unavailable: () => Promise<string | null>;
  isRunning: () => Promise<boolean>;
  /** Registers the service for login and (re)starts it now. */
  activate: () => Promise<void>;
  /** Stops it and unregisters it; tolerates it not being loaded. */
  deactivate: () => Promise<void>;
  /** Run after the file is deleted. */
  afterRemove: () => Promise<void>;
}

async function must(deps: ServiceDeps, command: string, args: string[]): Promise<CommandResult> {
  const result = await deps.run(command, args);
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new Error(`\`${command} ${args.join(" ")}\` failed${detail ? `: ${detail}` : ""}`);
  }
  return result;
}

function systemdBackend(deps: ServiceDeps): Backend {
  const ctl = (...args: string[]) => ["--user", ...args];
  return {
    file: path.join(deps.homeDir, ".config", "systemd", "user", SYSTEMD_UNIT),
    render: renderSystemdUnit,
    unavailable: async () => {
      const result = await deps.run("systemctl", ctl("show-environment"));
      return result.code === 0
        ? null
        : "systemd user services are not available here; run `metarelay start` yourself.";
    },
    isRunning: async () => (await deps.run("systemctl", ctl("is-active", SYSTEMD_UNIT))).code === 0,
    activate: async () => {
      await must(deps, "systemctl", ctl("daemon-reload"));
      await must(deps, "systemctl", ctl("enable", SYSTEMD_UNIT));
      await must(deps, "systemctl", ctl("restart", SYSTEMD_UNIT));
    },
    deactivate: async () => {
      await deps.run("systemctl", ctl("disable", "--now", SYSTEMD_UNIT));
    },
    afterRemove: async () => {
      await deps.run("systemctl", ctl("daemon-reload"));
    },
  };
}

function launchdBackend(deps: ServiceDeps): Backend {
  const domain = `gui/${deps.uid ?? process.getuid?.() ?? 501}`;
  const target = `${domain}/${LAUNCHD_LABEL}`;
  const file = path.join(deps.homeDir, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
  return {
    file,
    render: renderLaunchAgent,
    unavailable: async () => null,
    isRunning: async () => {
      const result = await deps.run("launchctl", ["print", target]);
      return result.code === 0 && /state = running/.test(result.stdout);
    },
    activate: async () => {
      // bootout fails when it is not loaded yet; that is fine.
      await deps.run("launchctl", ["bootout", target]);
      await must(deps, "launchctl", ["bootstrap", domain, file]);
    },
    deactivate: async () => {
      await deps.run("launchctl", ["bootout", target]);
    },
    afterRemove: async () => {},
  };
}

function backendFor(deps: ServiceDeps): Backend | null {
  if (deps.platform === "linux") return systemdBackend(deps);
  if (deps.platform === "darwin") return launchdBackend(deps);
  return null;
}

// ---------- install / remove ----------

const START_TIMEOUT_MS = 15_000;

export async function installService(
  config: MetaRelayConfig,
  deps: ServiceDeps,
  options: { dryRun?: boolean } = {},
): Promise<SetupItem> {
  const backend = backendFor(deps);
  if (!backend) {
    return { action: "skipped", note: "Not supported on Windows yet; run `metarelay start` yourself." };
  }
  const file = backend.file;
  try {
    const reason = await backend.unavailable();
    if (reason) return { path: file, action: "skipped", note: reason };

    const desired = backend.render(deps.spec ?? defaultServiceSpec(config));
    const current = fs.existsSync(file) ? await fsp.readFile(file, "utf8") : null;
    const running = current !== null && (await backend.isRunning());
    // After `npm update` the service file is the same, but the running daemon is the old code.
    const installed = deps.installedVersion ?? METARELAY_VERSION;
    const runningVersion = current === desired && running ? await deps.daemonVersion(config.baseUrl) : null;
    if (current === desired && running && (runningVersion === null || runningVersion === installed)) {
      return { path: file, action: "unchanged" };
    }

    const action = current === null ? "added" : "updated";
    const dry = Boolean(options.dryRun);
    let note: string | undefined;
    if (current === desired && running) {
      note = `${dry ? "Would restart" : "Restarted"} it to load version ${installed} (it is running ${runningVersion}).`;
    } else if (current === desired) {
      note = dry ? "It is not running; would start it." : "It was not running; started it.";
    }
    if (dry) return { path: file, action, ...(note ? { note } : {}) };

    // A daemon started by hand already holds the port: the service keeps retrying and takes
    // over once that one stops.
    const manualDaemon = !running && (await deps.waitForDaemon(config.baseUrl, 0));

    await fsp.mkdir(path.dirname(daemonLogFile(config)), { recursive: true });
    await atomicWriteFile(file, desired);
    await backend.activate();

    if (manualDaemon) {
      return {
        path: file,
        action,
        note: `A MetaRelay daemon started by hand is already running on ${config.baseUrl}; the service takes over once you stop it.`,
      };
    }
    if (!(await deps.waitForDaemon(config.baseUrl, START_TIMEOUT_MS))) {
      return {
        path: file,
        action: "error",
        note: `Registered, but the daemon did not answer on ${config.baseUrl}. See ${daemonLogFile(config)}.`,
      };
    }
    return { path: file, action, ...(note ? { note } : {}) };
  } catch (err) {
    return { path: file, action: "error", note: err instanceof Error ? err.message : String(err) };
  }
}

export async function removeService(
  deps: ServiceDeps,
  options: { dryRun?: boolean } = {},
): Promise<SetupItem> {
  const backend = backendFor(deps);
  if (!backend) return { action: "absent" };
  const file = backend.file;
  try {
    if (!fs.existsSync(file)) return { path: file, action: "absent" };
    if (options.dryRun) return { path: file, action: "removed" };
    await backend.deactivate();
    await fsp.rm(file, { force: true });
    await backend.afterRemove();
    return { path: file, action: "removed" };
  } catch (err) {
    return { path: file, action: "error", note: err instanceof Error ? err.message : String(err) };
  }
}

import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { normalizePlatform, type SupportedPlatform } from "../cli/platform.js";
import type { WorkflowMeta } from "./store.js";

const execFileAsync = promisify(execFile);

export const CRON_BLOCK_BEGIN = "# BEGIN METARELAY WORKFLOWS";
export const CRON_BLOCK_END = "# END METARELAY WORKFLOWS";

export interface SchedulerEnv {
  platform: SupportedPlatform;
  homeDir: string;
  nodePath: string;
  cliEntryPath: string;
  pathEnv: string;
}

export interface ScheduledWorkflowEntry {
  name: string;
  cron: string;
}

export interface SyncSchedulesResult {
  platform: SupportedPlatform;
  backend: "crontab" | "launchd" | "schtasks";
  scheduled: string[];
  removed: string[];
}

export function defaultCliEntryPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, "..", "cli", "index.js");
}

export function currentSchedulerEnv(): SchedulerEnv {
  return {
    platform: normalizePlatform(process.platform),
    homeDir: os.homedir(),
    nodePath: process.execPath,
    cliEntryPath: defaultCliEntryPath(),
    pathEnv: process.env.PATH ?? "",
  };
}

function shellQuotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Linux: renders the marker-fenced MetaRelay crontab block while preserving all user cron lines.
 */
export function renderLinuxCrontab(
  existingCrontab: string,
  entries: ScheduledWorkflowEntry[],
  env: Pick<SchedulerEnv, "nodePath" | "cliEntryPath" | "pathEnv">,
): string {
  const lines = existingCrontab.split(/\r?\n/);
  const kept: string[] = [];
  let inside = false;

  for (const line of lines) {
    if (line.trim() === CRON_BLOCK_BEGIN) {
      inside = true;
      continue;
    }
    if (line.trim() === CRON_BLOCK_END) {
      inside = false;
      continue;
    }
    if (!inside) {
      kept.push(line);
    }
  }

  while (kept.length > 0 && kept[kept.length - 1].trim() === "") {
    kept.pop();
  }

  if (entries.length === 0) {
    return kept.length > 0 ? kept.join("\n") + "\n" : "";
  }

  const block: string[] = [CRON_BLOCK_BEGIN];
  if (env.pathEnv) {
    block.push(`PATH=${env.pathEnv}`);
  }
  for (const entry of entries) {
    const cmd = `${shellQuotePosix(env.nodePath)} ${shellQuotePosix(env.cliEntryPath)} workflows run ${shellQuotePosix(entry.name)} --trigger schedule`;
    block.push(`${entry.cron} ${cmd} # metarelay:workflow:${entry.name}`);
  }
  block.push(CRON_BLOCK_END);

  if (kept.length > 0) {
    return `${kept.join("\n")}\n\n${block.join("\n")}\n`;
  }
  return `${block.join("\n")}\n`;
}

/**
 * Translates a 5-field cron expression into launchd StartCalendarInterval key-value entries.
 */
export function cronToLaunchdCalendarDict(cron: string): Record<string, number> {
  const [min, hour, dom, month, dow] = cron.trim().split(/\s+/);
  const dict: Record<string, number> = {};
  if (/^\d+$/.test(min)) dict.Minute = Number(min);
  if (/^\d+$/.test(hour)) dict.Hour = Number(hour);
  if (/^\d+$/.test(dom)) dict.Day = Number(dom);
  if (/^\d+$/.test(month)) dict.Month = Number(month);
  if (/^\d+$/.test(dow)) dict.Weekday = Number(dow) % 7;
  return dict;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * macOS: generates a ~/Library/LaunchAgents/com.metarelay.workflow.<name>.plist file.
 */
export function renderMacLaunchdPlist(
  entry: ScheduledWorkflowEntry,
  env: Pick<SchedulerEnv, "nodePath" | "cliEntryPath" | "pathEnv">,
): { label: string; plist: string } {
  const label = `com.metarelay.workflow.${entry.name}`;
  const cal = cronToLaunchdCalendarDict(entry.cron);
  const calXml = Object.entries(cal)
    .map(([k, v]) => `    <key>${k}</key>\n    <integer>${v}</integer>`)
    .join("\n");

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(env.nodePath)}</string>
    <string>${escapeXml(env.cliEntryPath)}</string>
    <string>workflows</string>
    <string>run</string>
    <string>${escapeXml(entry.name)}</string>
    <string>--trigger</string>
    <string>schedule</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(env.pathEnv || "/usr/local/bin:/usr/bin:/bin")}</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
${calXml}
  </dict>
</dict>
</plist>
`;
  return { label, plist };
}

/**
 * Windows: builds the `schtasks /Create` arguments for a scheduled workflow task.
 */
export function buildWindowsSchtasksArgs(
  entry: ScheduledWorkflowEntry,
  env: Pick<SchedulerEnv, "nodePath" | "cliEntryPath">,
): { taskName: string; args: string[] } {
  const taskName = `MetaRelay\\workflow-${entry.name}`;
  const [min, hour, dom, _month, dow] = entry.cron.trim().split(/\s+/);
  const hh = /^\d+$/.test(hour) ? hour.padStart(2, "0") : "09";
  const mm = /^\d+$/.test(min) ? min.padStart(2, "0") : "00";
  const startTime = `${hh}:${mm}`;

  const tr = `"${env.nodePath}" "${env.cliEntryPath}" workflows run ${entry.name} --trigger schedule`;
  const args = ["/Create", "/F", "/TN", taskName, "/TR", tr, "/ST", startTime];

  const dowMap: Record<string, string> = {
    "0": "SUN",
    "1": "MON",
    "2": "TUE",
    "3": "WED",
    "4": "THU",
    "5": "FRI",
    "6": "SAT",
    "7": "SUN",
  };

  if (/^\d+$/.test(dow) && dowMap[dow]) {
    args.push("/SC", "WEEKLY", "/D", dowMap[dow]);
  } else if (/^\d+$/.test(dom)) {
    args.push("/SC", "MONTHLY", "/D", dom);
  } else {
    args.push("/SC", "DAILY");
  }

  return { taskName, args };
}

/**
 * Syncs all enabled scheduled workflows to the host OS scheduler.
 */
export async function syncOsSchedules(
  workflows: WorkflowMeta[],
  env: SchedulerEnv = currentSchedulerEnv(),
): Promise<SyncSchedulesResult> {
  const enabled: ScheduledWorkflowEntry[] = workflows
    .filter((w) => w.schedule?.enabled && w.schedule.cron)
    .map((w) => ({ name: w.name, cron: w.schedule!.cron }));

  if (env.platform === "linux") {
    let existing = "";
    try {
      const res = await execFileAsync("crontab", ["-l"]);
      existing = res.stdout;
    } catch {
      existing = "";
    }
    const nextCrontab = renderLinuxCrontab(existing, enabled, env);
    await new Promise<void>((resolve, reject) => {
      const child = execFile("crontab", ["-"], (err) => {
        if (err) reject(err);
        else resolve();
      });
      child.stdin?.end(nextCrontab);
    });
    return {
      platform: "linux",
      backend: "crontab",
      scheduled: enabled.map((e) => e.name),
      removed: [],
    };
  }

  if (env.platform === "darwin") {
    const agentsDir = path.join(env.homeDir, "Library", "LaunchAgents");
    await fsp.mkdir(agentsDir, { recursive: true });

    const desiredLabels = new Set(enabled.map((e) => `com.metarelay.workflow.${e.name}`));
    const removed: string[] = [];

    const existingFiles = await fsp.readdir(agentsDir).catch(() => [] as string[]);
    for (const file of existingFiles) {
      if (!file.startsWith("com.metarelay.workflow.") || !file.endsWith(".plist")) continue;
      const label = file.slice(0, -6);
      if (!desiredLabels.has(label)) {
        const full = path.join(agentsDir, file);
        await execFileAsync("launchctl", ["unload", full]).catch(() => {});
        await fsp.unlink(full).catch(() => {});
        removed.push(label.replace("com.metarelay.workflow.", ""));
      }
    }

    for (const entry of enabled) {
      const { label, plist } = renderMacLaunchdPlist(entry, env);
      const full = path.join(agentsDir, `${label}.plist`);
      await fsp.writeFile(full, plist, "utf8");
      await execFileAsync("launchctl", ["unload", full]).catch(() => {});
      await execFileAsync("launchctl", ["load", full]).catch(() => {});
    }

    return {
      platform: "darwin",
      backend: "launchd",
      scheduled: enabled.map((e) => e.name),
      removed,
    };
  }

  // Windows Task Scheduler
  for (const entry of enabled) {
    const { args } = buildWindowsSchtasksArgs(entry, env);
    await execFileAsync("schtasks", args);
  }
  return {
    platform: "win32",
    backend: "schtasks",
    scheduled: enabled.map((e) => e.name),
    removed: [],
  };
}

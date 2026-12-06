import { parseArgs } from "node:util";
import type { MetaRelayConfig } from "../../mcp/config.js";
import { runSetup, setupHasErrors, type SetupItem, type SetupReport } from "../../harnesses/setup.js";
import type { CliIo } from "../client.js";
import type { SupportedPlatform } from "../platform.js";
import { daemonVersion, installService, removeService, runCommand, waitForDaemon, type ServiceDeps } from "../service.js";

const VERBS: Record<SetupItem["action"], { now: string; dry: string }> = {
  added: { now: "added", dry: "would add" },
  updated: { now: "updated", dry: "would update" },
  unchanged: { now: "already set", dry: "already set" },
  removed: { now: "removed", dry: "would remove" },
  absent: { now: "nothing to remove", dry: "nothing to remove" },
  skipped: { now: "skipped", dry: "skipped" },
  error: { now: "error", dry: "error" },
};

function describe(item: SetupItem, dryRun: boolean): string {
  const verb = dryRun ? VERBS[item.action].dry : VERBS[item.action].now;
  const where = item.path && item.action !== "skipped" ? ` ${item.path}` : "";
  const note = item.note ? ` (${item.note})` : "";
  return `${verb}${where}${note}`;
}

export function formatSetupReport(report: SetupReport): string {
  const lines: string[] = [];
  const title = report.mode === "remove" ? "Removing MetaRelay from your harnesses" : `Connecting your harnesses to ${report.mcpUrl}`;
  lines.push(report.dryRun ? `${title} (dry run, nothing written):` : `${title}:`, "");
  for (const h of report.harnesses) {
    if (!h.detected) {
      lines.push(`  ${h.name}: not installed, skipped`);
      continue;
    }
    lines.push(`  ${h.name}`);
    lines.push(`    MCP entry      ${describe(h.mcp, report.dryRun)}`);
    lines.push(`    Instructions   ${describe(h.instructions, report.dryRun)}`);
  }
  lines.push("", `  Skill "metarelay"   ${describe(report.skill, report.dryRun)}`);
  if (report.service) {
    lines.push(`  Background service ${describe(report.service, report.dryRun)}`);
  }
  if (!report.dryRun && report.mode === "install") {
    if (report.service?.action === "added" || report.service?.action === "updated" || report.service?.action === "unchanged") {
      lines.push("", `MetaRelay now runs in the background and starts when you log in (${report.mcpUrl}).`);
    } else if (!report.service) {
      lines.push("", "No background service: run `metarelay start` to use MetaRelay.");
    }
    lines.push("", "Restart open harness sessions so they load the MetaRelay tools and instructions.");
  }
  return lines.join("\n") + "\n";
}

export async function runSetupCommand(
  args: string[],
  ctx: {
    config: MetaRelayConfig;
    homeDir: string;
    platform: SupportedPlatform;
    io: CliIo;
    /** Overrides the system commands and health check behind the background service (tests). */
    service?: Partial<ServiceDeps>;
  },
): Promise<number> {
  const parsed = parseArgs({
    args,
    options: {
      only: { type: "string", multiple: true },
      remove: { type: "boolean", default: false },
      "no-service": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });

  const only = (parsed.values.only ?? []).flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
  const report = await runSetup({
    homeDir: ctx.homeDir,
    mcpUrl: `${ctx.config.baseUrl}/mcp`,
    skillsDir: ctx.config.skillsDir,
    only,
    remove: parsed.values.remove,
    dryRun: parsed.values["dry-run"],
  });

  if (!parsed.values["no-service"]) {
    const deps: ServiceDeps = {
      platform: ctx.platform,
      homeDir: ctx.homeDir,
      run: runCommand,
      waitForDaemon,
      daemonVersion,
      ...ctx.service,
    };
    const dryRun = parsed.values["dry-run"];
    report.service = parsed.values.remove
      ? await removeService(deps, { dryRun })
      : await installService(ctx.config, deps, { dryRun });
  }

  ctx.io.stdout(parsed.values.json ? JSON.stringify(report, null, 2) + "\n" : formatSetupReport(report));
  return setupHasErrors(report) ? 1 : 0;
}

import { parseArgs } from "node:util";
import type { MetaRelayConfig } from "../../mcp/config.js";
import { runSetup, setupHasErrors, type SetupItem, type SetupReport } from "../../harnesses/setup.js";
import type { CliIo } from "../client.js";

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
  lines.push("", `  Skill "metarelay"  ${describe(report.skill, report.dryRun)}`);
  if (!report.dryRun && report.mode === "install") {
    lines.push("", "Restart open harness sessions so they load the MetaRelay tools and instructions.");
  }
  return lines.join("\n") + "\n";
}

export async function runSetupCommand(
  args: string[],
  ctx: { config: MetaRelayConfig; homeDir: string; io: CliIo },
): Promise<number> {
  const parsed = parseArgs({
    args,
    options: {
      only: { type: "string", multiple: true },
      remove: { type: "boolean", default: false },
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

  ctx.io.stdout(parsed.values.json ? JSON.stringify(report, null, 2) + "\n" : formatSetupReport(report));
  return setupHasErrors(report) ? 1 : 0;
}

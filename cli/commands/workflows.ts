import fsp from "node:fs/promises";
import { parseArgs } from "node:util";
import type { MetaRelayConfig } from "../../mcp/config.js";
import { WorkflowHistoryStore } from "../../workflows/history.js";
import { WorkflowRunner } from "../../workflows/runner.js";
import { syncOsSchedules } from "../../workflows/scheduler.js";
import {
  WorkflowConflictError,
  WorkflowStore,
  getWorkflowHarnessIds,
  workflowScheduleSchema,
  type WorkflowHarness,
} from "../../workflows/store.js";
import type { CliIo } from "../client.js";
import { formatCliError } from "../errors.js";

export async function runWorkflowsCommand(
  args: string[],
  ctx: { config: MetaRelayConfig; io: CliIo },
): Promise<number> {
  const { config, io } = ctx;
  const store = new WorkflowStore(config.workflowsDir);
  const history = new WorkflowHistoryStore(config.workflowRunsDir);
  const runner = new WorkflowRunner(store, history);
  const [sub, ...rest] = args;

  if (!sub || sub === "--help" || sub === "-h") {
    io.stdout(
      "Usage: metarelay workflows <list|load|write|delete|seed|schedule|unschedule|sync-schedules|run|logs> [options]\n",
    );
    return 0;
  }

  if (sub === "list") {
    const parsed = parseArgs({
      args: rest,
      options: {
        tag: { type: "string" },
        scheduled: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
      allowPositionals: false,
    });
    const workflows = await store.list({
      tag: parsed.values.tag,
      scheduledOnly: parsed.values.scheduled,
    });
    if (parsed.values.json) {
      io.stdout(JSON.stringify({ workflows }, null, 2) + "\n");
      return 0;
    }
    if (workflows.length === 0) {
      io.stdout("No workflows found in ~/.metarelay/workflows (run `metarelay workflows seed`).\n");
      return 0;
    }
    for (const w of workflows) {
      const sched = w.schedule?.enabled
        ? `[cron: ${w.schedule.cron} -> ${w.schedule.harness}${w.schedule.model ? `/${w.schedule.model}` : ""}]`
        : "[on-demand]";
      io.stdout(`${w.name.padEnd(22)} ${sched.padEnd(32)} ${w.description}\n`);
    }
    return 0;
  }

  if (sub === "load") {
    const parsed = parseArgs({
      args: rest,
      options: { json: { type: "boolean", default: false } },
      allowPositionals: true,
    });
    const name = parsed.positionals[0];
    if (!name) {
      io.stderr("Usage: metarelay workflows load <name> [--json]\n");
      return 1;
    }
    const doc = await store.load(name);
    if (!doc) {
      io.stderr(`Workflow not found: ${name}\n`);
      return 1;
    }
    if (parsed.values.json) {
      io.stdout(JSON.stringify(doc, null, 2) + "\n");
      return 0;
    }
    io.stdout(doc.raw);
    return 0;
  }

  if (sub === "write") {
    const parsed = parseArgs({
      args: rest,
      options: {
        name: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
        tag: { type: "string", multiple: true },
        body: { type: "string" },
        "body-file": { type: "string" },
        "expected-revision": { type: "string" },
        json: { type: "boolean", default: false },
      },
      allowPositionals: false,
    });
    let body = parsed.values.body;
    if (parsed.values["body-file"]) {
      body = await fsp.readFile(parsed.values["body-file"], "utf8");
    }
    if (!parsed.values.name || !parsed.values.title || !parsed.values.description || body === undefined) {
      io.stderr(
        "Missing required --name, --title, --description, and --body (or --body-file).\n",
      );
      return 1;
    }
    try {
      const doc = await store.write({
        name: parsed.values.name,
        title: parsed.values.title,
        description: parsed.values.description,
        tags: parsed.values.tag,
        body,
        expectedRevision: parsed.values["expected-revision"],
      });
      if (parsed.values.json) {
        io.stdout(JSON.stringify(doc, null, 2) + "\n");
        return 0;
      }
      io.stdout(`Saved workflow "${doc.name}" (rev ${doc.revision}).\n`);
      return 0;
    } catch (err) {
      if (err instanceof WorkflowConflictError) {
        io.stderr(`${err.message}\n`);
        return 1;
      }
      io.stderr(`Failed to write workflow: ${formatCliError(err)}\n`);
      return 1;
    }
  }

  if (sub === "delete") {
    const name = rest[0];
    if (!name) {
      io.stderr("Usage: metarelay workflows delete <name>\n");
      return 1;
    }
    const deleted = await store.delete(name);
    if (!deleted) {
      io.stderr(`Workflow not found: ${name}\n`);
      return 1;
    }
    io.stdout(`Deleted workflow "${name}".\n`);
    return 0;
  }

  if (sub === "seed") {
    const parsed = parseArgs({
      args: rest,
      options: { json: { type: "boolean", default: false } },
      allowPositionals: false,
    });
    const res = await store.seedDefaults();
    if (parsed.values.json) {
      io.stdout(JSON.stringify(res, null, 2) + "\n");
      return 0;
    }
    io.stdout(`Seeded ${res.created.length} workflow(s): ${res.created.join(", ") || "none"}\n`);
    if (res.skipped.length > 0) {
      io.stdout(`Skipped existing: ${res.skipped.join(", ")}\n`);
    }
    return 0;
  }

  if (sub === "schedule") {
    const parsed = parseArgs({
      args: rest,
      options: {
        cron: { type: "string" },
        harness: { type: "string" },
        model: { type: "string" },
        disable: { type: "boolean", default: false },
        "no-sync": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
      allowPositionals: true,
    });
    const name = parsed.positionals[0];
    const validHarnesses = getWorkflowHarnessIds();
    if (!name || !parsed.values.cron) {
      io.stderr(
        `Usage: metarelay workflows schedule <name> --cron "<expr>" [--harness <${validHarnesses.join("|")}>] [--model <id>] [--disable] [--no-sync]\n`,
      );
      return 1;
    }
    if (parsed.values.harness && !validHarnesses.includes(parsed.values.harness)) {
      io.stderr(
        `Invalid harness "${parsed.values.harness}". Expected: ${validHarnesses.join(", ")}\n`,
      );
      return 1;
    }
    const existing = await store.load(name);
    if (!existing) {
      io.stderr(`Workflow not found: ${name}\n`);
      return 1;
    }

    const schedule = workflowScheduleSchema.parse({
      cron: parsed.values.cron,
      enabled: !parsed.values.disable,
      harness: (parsed.values.harness as WorkflowHarness | undefined) ?? existing.schedule?.harness ?? "auto",
      ...(parsed.values.model ? { model: parsed.values.model } : existing.schedule?.model ? { model: existing.schedule.model } : {}),
    });

    const updated = await store.updateSchedule(name, schedule);
    let syncRes;
    if (!parsed.values["no-sync"]) {
      syncRes = await syncOsSchedules(await store.list());
    }
    if (parsed.values.json) {
      io.stdout(JSON.stringify({ workflow: updated, sync: syncRes }, null, 2) + "\n");
      return 0;
    }
    io.stdout(
      `Scheduled "${updated.name}": ${schedule.cron} (enabled=${schedule.enabled}, harness=${schedule.harness}${schedule.model ? `, model=${schedule.model}` : ""}).\n`,
    );
    if (syncRes) {
      io.stdout(`Synced to OS scheduler (${syncRes.backend}).\n`);
    }
    return 0;
  }

  if (sub === "unschedule") {
    const parsed = parseArgs({
      args: rest,
      options: { "no-sync": { type: "boolean", default: false } },
      allowPositionals: true,
    });
    const name = parsed.positionals[0];
    if (!name) {
      io.stderr("Usage: metarelay workflows unschedule <name> [--no-sync]\n");
      return 1;
    }
    const existing = await store.load(name);
    if (!existing) {
      io.stderr(`Workflow not found: ${name}\n`);
      return 1;
    }
    await store.updateSchedule(name, null);
    if (!parsed.values["no-sync"]) {
      await syncOsSchedules(await store.list());
    }
    io.stdout(`Unscheduled "${name}".\n`);
    return 0;
  }

  if (sub === "sync-schedules") {
    const parsed = parseArgs({
      args: rest,
      options: { json: { type: "boolean", default: false } },
      allowPositionals: false,
    });
    const result = await syncOsSchedules(await store.list());
    if (parsed.values.json) {
      io.stdout(JSON.stringify(result, null, 2) + "\n");
      return 0;
    }
    io.stdout(
      `Synced ${result.scheduled.length} scheduled workflow(s) to ${result.backend} (${result.platform}).\n`,
    );
    return 0;
  }

  if (sub === "run") {
    const parsed = parseArgs({
      args: rest,
      options: {
        harness: { type: "string" },
        model: { type: "string" },
        trigger: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
      allowPositionals: true,
    });
    const name = parsed.positionals[0];
    if (!name) {
      io.stderr(
        "Usage: metarelay workflows run <name> [--harness <h>] [--model <m>] [--trigger <manual|schedule>] [--dry-run] [--json]\n",
      );
      return 1;
    }
    const validHarnesses = getWorkflowHarnessIds();
    if (parsed.values.harness && !validHarnesses.includes(parsed.values.harness)) {
      io.stderr(
        `Invalid harness "${parsed.values.harness}". Expected: ${validHarnesses.join(", ")}\n`,
      );
      return 1;
    }
    const trigger =
      parsed.values.trigger === "schedule" ? "schedule" : "manual";

    const record = await runner.run(name, {
      trigger,
      harnessOverride: parsed.values.harness as WorkflowHarness | undefined,
      modelOverride: parsed.values.model,
      dryRun: parsed.values["dry-run"],
      defaultHarness: config.defaultWorkflowHarness,
    });

    if (parsed.values.json) {
      io.stdout(JSON.stringify({ run: record }, null, 2) + "\n");
    } else {
      io.stdout(
        `Workflow "${record.workflow}" run ${record.runId}: ${record.status} (${record.harness}${record.model ? `/${record.model}` : ""}, ${record.durationMs ?? 0}ms)\n`,
      );
      if (record.summary) {
        io.stdout(`  ${record.summary}\n`);
      }
      if (record.error) {
        io.stderr(`  Error: ${record.error}\n`);
      }
    }
    return record.status === "failed" ? 1 : 0;
  }

  if (sub === "logs") {
    const parsed = parseArgs({
      args: rest,
      options: {
        run: { type: "string" },
        limit: { type: "string" },
        json: { type: "boolean", default: false },
      },
      allowPositionals: true,
    });
    const name = parsed.positionals[0];
    if (!name) {
      io.stderr("Usage: metarelay workflows logs <name> [--run <runId>] [--limit <n>] [--json]\n");
      return 1;
    }
    if (parsed.values.run) {
      const detail = await history.readRunLog(name, parsed.values.run);
      if (!detail) {
        io.stderr(`Run not found: ${parsed.values.run}\n`);
        return 1;
      }
      if (parsed.values.json) {
        io.stdout(JSON.stringify(detail, null, 2) + "\n");
        return 0;
      }
      io.stdout(
        `Run ${detail.record.runId} [${detail.record.status}] (${detail.record.harness}${detail.record.model ? `/${detail.record.model}` : ""})\n`,
      );
      io.stdout(detail.log);
      return 0;
    }

    const limit = parsed.values.limit ? Number(parsed.values.limit) : 20;
    const runs = await history.listRuns(name, limit);
    if (parsed.values.json) {
      io.stdout(JSON.stringify({ workflow: name, runs }, null, 2) + "\n");
      return 0;
    }
    if (runs.length === 0) {
      io.stdout(`No runs recorded yet for "${name}".\n`);
      return 0;
    }
    for (const r of runs) {
      io.stdout(
        `${r.runId}  ${r.status.padEnd(10)} ${r.trigger.padEnd(9)} ${r.harness.padEnd(9)} ${String(r.durationMs ?? 0).padStart(6)}ms\n`,
      );
    }
    return 0;
  }

  io.stderr(`Unknown workflows subcommand "${sub}".\n`);
  return 1;
}

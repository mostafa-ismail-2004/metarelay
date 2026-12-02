import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { runCli } from "../../cli/commands/index.js";
import { createMetaRelayDaemon } from "../../mcp/server.js";
import { WorkflowHistoryStore } from "../history.js";
import { WorkflowRunner, buildHarnessInvocation } from "../runner.js";
import {
  CRON_BLOCK_BEGIN,
  CRON_BLOCK_END,
  buildWindowsSchtasksArgs,
  cronToLaunchdCalendarDict,
  renderLinuxCrontab,
  renderMacLaunchdPlist,
} from "../scheduler.js";
import {
  WORKFLOW_ID_REGEX,
  WorkflowConflictError,
  WorkflowStore,
  isValidCronExpression,
  resolveSafeWorkflowPath,
} from "../store.js";

async function makeTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "metarelay-workflows-test-"));
}

test("Workflow path validation & cron validation reject invalid inputs", () => {
  assert.throws(() => resolveSafeWorkflowPath("/tmp/wf", "../escape"), /Invalid workflow name/);
  assert.throws(() => resolveSafeWorkflowPath("/tmp/wf", "Bad Name!"), /Invalid workflow name/);
  const ok = resolveSafeWorkflowPath("/tmp/wf", "secretary.md");
  assert.equal(ok.name, "secretary");
  assert.equal(ok.relativePath, "secretary.md");

  assert.equal(isValidCronExpression("0 17 * * 5"), true);
  assert.equal(isValidCronExpression("*/15 * * * 1-5"), true);
  assert.equal(isValidCronExpression("invalid cron"), false);
  assert.equal(isValidCronExpression("0 17 * *"), false);
});

test("WorkflowStore seeds defaults, enforces conflict detection, and updates schedules", async () => {
  const dir = await makeTempDir();
  try {
    const store = new WorkflowStore(dir);
    const seed1 = await store.seedDefaults();
    assert.deepEqual(seed1.created, ["secretary", "consolidate-memory"]);

    const seed2 = await store.seedDefaults();
    assert.deepEqual(seed2.created, []);
    assert.deepEqual(seed2.skipped, ["secretary", "consolidate-memory"]);

    const sec = await store.load("secretary");
    assert(sec);
    assert.match(sec.id, WORKFLOW_ID_REGEX);
    assert.equal(sec.schedule?.cron, "0 17 * * 5");
    assert.equal(sec.schedule?.enabled, false);

    // Revision conflict on overwrite without expectedRevision
    await assert.rejects(
      () =>
        store.write({
          name: "secretary",
          title: "Overwrite",
          description: "Should fail",
          body: "nope",
        }),
      WorkflowConflictError,
    );

    // Update schedule cleanly and preserve immutable workflow id
    const updated = await store.updateSchedule("secretary", {
      cron: "30 16 * * 5",
      enabled: true,
      harness: "claude",
      model: "sonnet",
      timeoutMs: 120_000,
    });
    assert.equal(updated.id, sec.id);
    assert.equal(updated.schedule?.enabled, true);
    assert.equal(updated.schedule?.harness, "claude");
    assert.equal(updated.schedule?.model, "sonnet");

    const scheduledOnly = await store.list({ scheduledOnly: true });
    assert.deepEqual(
      scheduledOnly.map((w) => w.name),
      ["secretary"],
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("OS schedulers generate valid Linux crontab, macOS launchd plist, and Windows schtasks args", () => {
  const env = {
    nodePath: "/usr/local/bin/node",
    cliEntryPath: "/opt/metarelay/dist/cli/index.js",
    pathEnv: "/usr/local/bin:/usr/bin:/bin",
  };
  const entry = { name: "secretary", cron: "0 17 * * 5" };

  // Linux crontab preserves user jobs and replaces only fenced MetaRelay block
  const existing = `0 3 * * * /usr/local/bin/backup.sh\n\n${CRON_BLOCK_BEGIN}\n0 9 * * 1 old-cmd\n${CRON_BLOCK_END}\n`;
  const nextCrontab = renderLinuxCrontab(existing, [entry], env);
  assert.match(nextCrontab, /^0 3 \* \* \* \/usr\/local\/bin\/backup\.sh/m);
  assert.equal(nextCrontab.includes("old-cmd"), false);
  assert.match(
    nextCrontab,
    /0 17 \* \* 5 '\/usr\/local\/bin\/node' '\/opt\/metarelay\/dist\/cli\/index\.js' workflows run 'secretary' --trigger schedule # metarelay:workflow:secretary/,
  );

  // Removing all entries clears MetaRelay block but keeps user jobs
  const cleared = renderLinuxCrontab(nextCrontab, [], env);
  assert.equal(cleared, "0 3 * * * /usr/local/bin/backup.sh\n");

  // macOS launchd plist
  assert.deepEqual(cronToLaunchdCalendarDict("0 17 * * 5"), {
    Minute: 0,
    Hour: 17,
    Weekday: 5,
  });
  const mac = renderMacLaunchdPlist(entry, env);
  assert.equal(mac.label, "com.metarelay.workflow.secretary");
  assert.match(mac.plist, /<string>com\.metarelay\.workflow\.secretary<\/string>/);
  assert.match(mac.plist, /<key>Hour<\/key>\s*<integer>17<\/integer>/);
  assert.match(mac.plist, /<string>workflows<\/string>/);

  // Windows schtasks
  const win = buildWindowsSchtasksArgs(entry, env);
  assert.equal(win.taskName, "MetaRelay\\workflow-secretary");
  assert.ok(win.args.includes("/SC"));
  assert.ok(win.args.includes("WEEKLY"));
  assert.ok(win.args.includes("FRI"));
  assert.ok(win.args.includes("17:00"));
});

test("buildHarnessInvocation formats native CLI flags and WorkflowRunner records history & prevents overlap", async () => {
  const dir = await makeTempDir();
  try {
    const store = new WorkflowStore(path.join(dir, "workflows"));
    const history = new WorkflowHistoryStore(path.join(dir, "runs"));
    const runner = new WorkflowRunner(store, history);

    const doc = await store.write({
      name: "weekly-sync",
      title: "Weekly Sync",
      description: "Summarize weekly notes.",
      schedule: {
        cron: "0 17 * * 5",
        enabled: true,
        harness: "claude",
        model: "opus",
        timeoutMs: 60_000,
      },
      body: "Read short-term.md and summarize.",
    });

    const codexInv = buildHarnessInvocation({ harness: "codex", model: "gpt-6.2-sol", workflow: doc });
    assert.equal(codexInv.command, "codex");
    assert.deepEqual(codexInv.args, ["exec", "-c", 'model="gpt-6.2-sol"', "-"]);

    const claudeInv = buildHarnessInvocation({ harness: "claude", model: "sonnet", workflow: doc });
    assert.equal(claudeInv.command, "claude");
    assert.deepEqual(claudeInv.args, ["-p", "--model", "sonnet"]);

    const clawInv = buildHarnessInvocation({ harness: "openclaw", workflow: doc });
    assert.equal(clawInv.command, "openclaw");
    assert.equal(clawInv.args[0], "agent");
    assert.equal(clawInv.args[1], "--local");

    // Dry run records history without spawning
    const dry = await runner.run("weekly-sync", { dryRun: true });
    assert.equal(dry.status, "dry_run");
    assert.equal(dry.workflowId, doc.id);
    assert.equal(dry.harness, "claude");
    assert.equal(dry.model, "opus");

    // Mocked execution records output and blocks overlapping runs
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slowRun = runner.run("weekly-sync", {
      trigger: "schedule",
      executor: async () => {
        await gate;
        return { exitCode: 0, output: "All done\nSummary line" };
      },
    });

    await new Promise((r) => setTimeout(r, 20));
    await assert.rejects(() => runner.run("weekly-sync"), /already running/);
    release();

    const completed = await slowRun;
    assert.equal(completed.status, "succeeded");
    assert.equal(completed.trigger, "schedule");
    assert.match(completed.summary ?? "", /Summary line/);

    const runs = await history.listRuns("weekly-sync");
    assert.equal(runs.length, 2);
    const logDetail = await history.readRunLog("weekly-sync", completed.runId);
    assert.match(logDetail?.log ?? "", /All done/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("End-to-end /mcp + CLI workflow lifecycle: seed secretary, discover via instructions, schedule & dry-run", async () => {
  const home = await makeTempDir();
  const daemon = await createMetaRelayDaemon({
    homeDir: home,
    port: 0,
    watchRegistry: false,
    serveConsole: false,
    syncHarnesses: false,
  });

  try {
    await daemon.workflows.seedDefaults();
    await daemon.start();

    const client = new Client({ name: "codex-sim", version: "1.0.0" }, { capabilities: {} });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.config.baseUrl}/mcp`)),
    );

    const instructions = client.getInstructions() ?? "";
    assert.match(instructions, /secretary: Review weekly highlights/);

    const listRes = await client.callTool({ name: "workflow_list", arguments: {} });
    const listData = JSON.parse((listRes.content as Array<{ text: string }>)[0].text) as {
      workflows: Array<{ name: string }>;
    };
    assert.deepEqual(
      listData.workflows.map((w) => w.name),
      ["consolidate-memory", "secretary"],
    );

    const loadRes = await client.callTool({
      name: "workflow_load",
      arguments: { name: "secretary" },
    });
    const loaded = JSON.parse((loadRes.content as Array<{ text: string }>)[0].text) as {
      body: string;
    };
    assert.match(loaded.body, /Friday Secretary Review/);

    await client.close();

    // CLI schedule (--no-sync so host crontab is never touched) + dry-run + logs
    let out = "";
    let err = "";
    const io = {
      stdout: (t: string) => {
        out += t;
      },
      stderr: (t: string) => {
        err += t;
      },
      configOverrides: { homeDir: home },
    };

    assert.equal(
      await runCli(
        [
          "workflows",
          "schedule",
          "secretary",
          "--cron",
          "0 17 * * 5",
          "--harness",
          "codex",
          "--model",
          "gpt-6.2-sol",
          "--no-sync",
        ],
        io,
      ),
      0,
      err,
    );
    assert.match(out, /Scheduled "secretary": 0 17 \* \* 5/);

    out = "";
    assert.equal(await runCli(["workflows", "run", "secretary", "--dry-run"], io), 0, err);
    assert.match(out, /dry_run \(codex\/gpt-6\.2-sol/);

    out = "";
    assert.equal(await runCli(["workflows", "logs", "secretary"], io), 0, err);
    assert.match(out, /dry_run/);
  } finally {
    await daemon.stop();
    await fs.rm(home, { recursive: true, force: true });
  }
});

import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { WORKFLOW_NAME_REGEX } from "./store.js";

export type WorkflowRunStatus = "running" | "succeeded" | "failed" | "dry_run";

export interface WorkflowRunRecord {
  runId: string;
  workflowId?: string;
  workflow: string;
  trigger: "manual" | "schedule" | "api";
  status: WorkflowRunStatus;
  harness: string;
  model?: string;
  command?: string;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  exitCode?: number | null;
  summary?: string;
  error?: string;
  logFile: string;
}

function safeWorkflowDir(runsRoot: string, workflowName: string): string {
  const cleaned = workflowName.trim();
  if (!WORKFLOW_NAME_REGEX.test(cleaned)) {
    throw new Error(`Invalid workflow name "${workflowName}"`);
  }
  const root = path.resolve(runsRoot);
  const dir = path.resolve(root, cleaned);
  if (!dir.startsWith(root + path.sep)) {
    throw new Error(`Path traversal rejected for workflow "${workflowName}"`);
  }
  return dir;
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  await fsp.writeFile(tmp, content, "utf8");
  await fsp.rename(tmp, filePath);
}

export class WorkflowHistoryStore {
  readonly runsRoot: string;

  constructor(runsRoot: string) {
    this.runsRoot = path.resolve(runsRoot);
  }

  async createRun(params: {
    workflowId?: string;
    workflow: string;
    trigger: "manual" | "schedule" | "api";
    harness: string;
    model?: string;
    command?: string;
  }): Promise<WorkflowRunRecord> {
    const dir = safeWorkflowDir(this.runsRoot, params.workflow);
    await fsp.mkdir(dir, { recursive: true });
    const now = new Date();
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    const runId = `${stamp}-${crypto.randomBytes(3).toString("hex")}`;
    const logFile = path.join(dir, `${runId}.log`);
    const record: WorkflowRunRecord = {
      runId,
      ...(params.workflowId ? { workflowId: params.workflowId } : {}),
      workflow: params.workflow,
      trigger: params.trigger,
      status: "running",
      harness: params.harness,
      model: params.model,
      command: params.command,
      startedAt: now.toISOString(),
      logFile,
    };
    await fsp.writeFile(logFile, "", "utf8");
    await atomicWrite(path.join(dir, `${runId}.json`), JSON.stringify(record, null, 2) + "\n");
    return record;
  }

  async completeRun(
    record: WorkflowRunRecord,
    update: {
      status: Exclude<WorkflowRunStatus, "running">;
      exitCode?: number | null;
      output?: string;
      error?: string;
    },
  ): Promise<WorkflowRunRecord> {
    const dir = safeWorkflowDir(this.runsRoot, record.workflow);
    const finished = new Date();
    const durationMs = Math.max(0, finished.getTime() - new Date(record.startedAt).getTime());
    const outputText = update.output ?? "";
    const trimmedSummary = outputText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-3)
      .join(" ")
      .slice(0, 280);

    const next: WorkflowRunRecord = {
      ...record,
      status: update.status,
      finishedAt: finished.toISOString(),
      durationMs,
      exitCode: update.exitCode ?? null,
      summary: trimmedSummary || undefined,
      error: update.error,
    };

    if (outputText) {
      await fsp.writeFile(record.logFile, outputText, "utf8");
    }
    await atomicWrite(path.join(dir, `${record.runId}.json`), JSON.stringify(next, null, 2) + "\n");
    return next;
  }

  async listRuns(workflowName: string, limit = 20): Promise<WorkflowRunRecord[]> {
    const dir = safeWorkflowDir(this.runsRoot, workflowName);
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }

    const jsonFiles = entries
      .filter((e) => e.isFile() && e.name.endsWith(".json"))
      .map((e) => e.name)
      .sort()
      .reverse()
      .slice(0, Math.max(1, Math.min(limit, 100)));

    const runs: WorkflowRunRecord[] = [];
    for (const file of jsonFiles) {
      try {
        const raw = await fsp.readFile(path.join(dir, file), "utf8");
        runs.push(JSON.parse(raw) as WorkflowRunRecord);
      } catch {
        // skip corrupted run file
      }
    }
    return runs;
  }

  async readRunLog(workflowName: string, runId: string): Promise<{
    record: WorkflowRunRecord;
    log: string;
  } | null> {
    const dir = safeWorkflowDir(this.runsRoot, workflowName);
    const safeId = path.basename(runId);
    const jsonPath = path.join(dir, `${safeId}.json`);
    try {
      const record = JSON.parse(await fsp.readFile(jsonPath, "utf8")) as WorkflowRunRecord;
      const log = await fsp.readFile(record.logFile, "utf8").catch(() => "");
      return { record, log };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }
}

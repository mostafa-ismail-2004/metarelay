import { harnessErrorMessage } from "../harnesses/process.js";
import { executeHarness } from "../harnesses/execution.js";
import { getWorkflowAdapter } from "../harnesses/registry.js";
import type { WorkflowInvocation } from "../harnesses/types.js";
import type { WorkflowHistoryStore, WorkflowRunRecord } from "./history.js";
import type { WorkflowDocument, WorkflowHarness, WorkflowStore } from "./store.js";

export type HarnessInvocation = WorkflowInvocation;

export interface RunWorkflowOptions {
  trigger?: "manual" | "schedule" | "api";
  harnessOverride?: WorkflowHarness;
  modelOverride?: string;
  dryRun?: boolean;
  defaultHarness?: Exclude<WorkflowHarness, "auto">;
  executor?: (
    invocation: HarnessInvocation,
    timeoutMs: number,
  ) => Promise<{ exitCode: number | null; output: string; error?: string }>;
}

/**
 * Builds the non-interactive CLI invocation for the selected harness and optional model.
 * Uses each harness's native CLI login and default model when `model` is omitted.
 */
export function buildHarnessInvocation(params: {
  harness: Exclude<WorkflowHarness, "auto">;
  model?: string;
  workflow: WorkflowDocument;
}): HarnessInvocation {
  const prompt = [
    `Execute MetaRelay workflow "${params.workflow.name}" (${params.workflow.title}).`,
    `Use MetaRelay's MCP tools (memory_*, skill_*, workflow_*) as instructed below.`,
    "",
    params.workflow.body.trim(),
  ].join("\n");

  const adapter = getWorkflowAdapter(params.harness);
  if (!adapter) {
    throw new Error(`Harness "${params.harness}" does not support CLI workflow execution.`);
  }
  return adapter.workflow.buildInvocation({ prompt, model: params.model });
}

async function defaultSpawnExecutor(
  invocation: HarnessInvocation,
  timeoutMs: number,
): Promise<{ exitCode: number | null; output: string; error?: string }> {
  const result = await executeHarness(invocation, "workflow", timeoutMs, getWorkflowAdapter(invocation.harness)?.execution);
  return {
    exitCode: result.exitCode,
    output: result.error ? result.output : [result.output, result.stderr].filter(Boolean).join("\n"),
    error: result.error,
  };
}

export class WorkflowRunner {
  private readonly store: WorkflowStore;
  private readonly history: WorkflowHistoryStore;
  private readonly activeLocks = new Set<string>();

  constructor(store: WorkflowStore, history: WorkflowHistoryStore) {
    this.store = store;
    this.history = history;
  }

  async run(
    workflowName: string,
    options?: RunWorkflowOptions,
  ): Promise<WorkflowRunRecord> {
    const workflow = await this.store.load(workflowName);
    if (!workflow) {
      throw new Error(`Workflow not found: ${workflowName}`);
    }

    if (this.activeLocks.has(workflow.name)) {
      throw new Error(`Workflow "${workflow.name}" is already running (overlapping run prevented)`);
    }

    const requestedHarness =
      options?.harnessOverride ?? workflow.schedule?.harness ?? "auto";
    const resolvedHarness: Exclude<WorkflowHarness, "auto"> =
      requestedHarness === "auto" ? (options?.defaultHarness ?? "codex") : requestedHarness;
    const model = options?.modelOverride ?? workflow.schedule?.model;
    const timeoutMs = workflow.schedule?.timeoutMs ?? 300_000;

    const invocation = buildHarnessInvocation({
      harness: resolvedHarness,
      model,
      workflow,
    });
    const commandPreview = `${invocation.command} ${invocation.args.join(" ")}`.slice(0, 240);

    const record = await this.history.createRun({
      workflowId: workflow.id,
      workflow: workflow.name,
      trigger: options?.trigger ?? "manual",
      harness: resolvedHarness,
      model,
      command: commandPreview,
    });

    if (options?.dryRun) {
      return this.history.completeRun(record, {
        status: "dry_run",
        exitCode: 0,
        output: `[dry-run] Would execute:\n  ${commandPreview}\n\nPrompt:\n${invocation.stdin ?? "(passed via -m)"}\n`,
      });
    }

    this.activeLocks.add(workflow.name);
    const execute = options?.executor ?? defaultSpawnExecutor;
    try {
      const result = await execute(invocation, timeoutMs);
      const succeeded = result.exitCode === 0;
      return await this.history.completeRun(record, {
        status: succeeded ? "succeeded" : "failed",
        exitCode: result.exitCode,
        output: succeeded ? result.output : harnessErrorMessage(result.output),
        error: succeeded ? undefined : harnessErrorMessage(result.error || result.output.trim() || `Harness exited with code ${String(result.exitCode)}`),
      });
    } catch (err) {
      const message = harnessErrorMessage(err);
      return await this.history.completeRun(record, {
        status: "failed",
        exitCode: 1,
        output: `Error: ${message}\n`,
        error: message,
      });
    } finally {
      this.activeLocks.delete(workflow.name);
    }
  }
}

import { withTimeout } from "./upstream-manager.js";
import {
  verifyPreset,
  type CheckStatus,
  type PresetCheckContext,
  type PresetCheckStep,
} from "./preset-auth.js";
import type { McpServerPreset } from "./presets.js";

export interface PresetCheckResult {
  id: string;
  name: string;
  kind: McpServerPreset["auth"]["kind"];
  status: CheckStatus;
  steps: PresetCheckStep[];
  durationMs: number;
}

export interface PresetCheckOptions extends Omit<PresetCheckContext, "token"> {
  /** Real tokens by preset id (token presets only). */
  tokens?: Record<string, string>;
  concurrency?: number;
  checkDocs?: boolean;
  onResult?: (result: PresetCheckResult) => void;
}

const SEVERITY: Record<CheckStatus, number> = { pass: 0, warn: 1, fail: 2 };

export function worstStatus(steps: readonly PresetCheckStep[]): CheckStatus {
  return steps.reduce<CheckStatus>(
    (worst, step) => (SEVERITY[step.status] > SEVERITY[worst] ? step.status : worst),
    "pass",
  );
}

async function checkDocsUrl(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<PresetCheckStep> {
  try {
    const res = await withTimeout(
      fetchImpl(url, { redirect: "follow", headers: { "user-agent": "Mozilla/5.0 (MetaRelay preset check)" } }),
      timeoutMs,
      "docs",
    );
    await res.body?.cancel();
    if (res.ok) return { name: "docs link", status: "pass", detail: `HTTP ${res.status}` };
    return { name: "docs link", status: "warn", detail: `HTTP ${res.status} for ${url}` };
  } catch (err) {
    return {
      name: "docs link",
      status: "warn",
      detail: `${err instanceof Error ? err.message : String(err)} (${url})`,
    };
  }
}

/**
 * Proves each preset works end to end up to the point a human would have to sign in or
 * paste a real token. Results arrive in completion order through onResult and are
 * returned in catalog order.
 */
export async function runPresetChecks(
  presets: readonly McpServerPreset[],
  options: PresetCheckOptions,
): Promise<PresetCheckResult[]> {
  const results: PresetCheckResult[] = new Array(presets.length);
  let next = 0;

  const worker = async () => {
    while (next < presets.length) {
      const index = next++;
      const preset = presets[index]!;
      const started = Date.now();
      let steps: PresetCheckStep[];
      try {
        steps = await verifyPreset(preset, { ...options, token: options.tokens?.[preset.id] });
      } catch (err) {
        steps = [{ name: "check", status: "fail", detail: err instanceof Error ? err.message : String(err) }];
      }
      if (options.checkDocs) {
        steps.push(await checkDocsUrl(preset.docsUrl, options.fetch, options.timeoutMs));
      }
      const result: PresetCheckResult = {
        id: preset.id,
        name: preset.name,
        kind: preset.auth.kind,
        status: worstStatus(steps),
        steps,
        durationMs: Date.now() - started,
      };
      results[index] = result;
      options.onResult?.(result);
    }
  };

  const concurrency = Math.max(1, Math.min(options.concurrency ?? 6, presets.length));
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results;
}

export function formatPresetCheckTable(results: readonly PresetCheckResult[]): string {
  const label: Record<CheckStatus, string> = { pass: "PASS", warn: "WARN", fail: "FAIL" };
  const idWidth = Math.max(6, ...results.map((r) => r.id.length));
  const lines = [`${"STATUS".padEnd(6)}  ${"PRESET".padEnd(idWidth)}  ${"AUTH".padEnd(5)}  DETAILS`];
  for (const r of results) {
    const shown = r.status === "pass" ? r.steps.filter((s) => s.name !== "docs link") : r.steps.filter((s) => s.status !== "pass");
    const details = shown.map((s) => `${s.name}: ${s.detail}`).join(" | ");
    lines.push(`${label[r.status].padEnd(6)}  ${r.id.padEnd(idWidth)}  ${r.kind.padEnd(5)}  ${details}`);
  }
  const count = (s: CheckStatus) => results.filter((r) => r.status === s).length;
  lines.push("", `${count("pass")} passed, ${count("warn")} warnings, ${count("fail")} failed (${results.length} presets)`);
  return lines.join("\n");
}

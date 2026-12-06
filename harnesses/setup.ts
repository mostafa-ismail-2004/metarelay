import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hasMcpEntry, withoutMcpEntry } from "./mcp-entry.js";
import { atomicWriteFile, listHarnessAdapters } from "./registry.js";
import type { HarnessAdapter } from "./types.js";

/**
 * `metarelay setup`: points every detected harness at the MetaRelay MCP endpoint, writes the
 * always-on MetaRelay snippet into each harness's global instruction file, and installs the
 * `metarelay` skill into the shared skill store. Idempotent; `remove` undoes all three.
 */

export const SNIPPET_START = "<!-- metarelay -->";
export const SNIPPET_END = "<!-- /metarelay -->";
export const METARELAY_SKILL_NAME = "metarelay";

/** Bundled `skills/metarelay/` (SKILL.md + GLOBAL_SNIPPET.md), next to dist/ in the package. */
export function defaultSetupSourceDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..", "skills", METARELAY_SKILL_NAME);
}

export type SetupAction =
  | "added"
  | "updated"
  | "unchanged"
  | "removed"
  | "absent"
  | "skipped"
  | "error";

export interface SetupItem {
  path?: string;
  action: SetupAction;
  /** Why something was skipped, or the error text. */
  note?: string;
}

export interface HarnessSetupReport {
  id: string;
  name: string;
  detected: boolean;
  mcp: SetupItem;
  instructions: SetupItem;
}

export interface SetupReport {
  mode: "install" | "remove";
  dryRun: boolean;
  mcpUrl: string;
  skill: SetupItem;
  harnesses: HarnessSetupReport[];
  /** The background service that keeps the daemon running; absent with --no-service. */
  service?: SetupItem;
}

export interface SetupOptions {
  homeDir: string;
  mcpUrl: string;
  /** The shared skill store (`~/.metarelay/skills`). */
  skillsDir: string;
  /** Folder holding SKILL.md and GLOBAL_SNIPPET.md; defaults to the bundled one. */
  sourceDir?: string;
  /** Harness ids or aliases to limit setup to (all detected harnesses when omitted). */
  only?: readonly string[];
  remove?: boolean;
  dryRun?: boolean;
  adapters?: readonly HarnessAdapter[];
}

/** Inserts or replaces the marked MetaRelay block, leaving the rest of the file as it was. */
export function upsertSnippet(content: string, snippet: string): { next: string; changed: boolean } {
  const block = snippet.trim();
  const range = findSnippet(content);
  let next: string;
  if (range) {
    next = content.slice(0, range.start) + block + content.slice(range.end);
  } else {
    const body = content.replace(/\s*$/, "");
    next = body ? `${body}\n\n${block}\n` : `${block}\n`;
  }
  return { next, changed: next !== content };
}

/** Removes the marked MetaRelay block and the blank line that separated it. */
export function removeSnippet(content: string): { next: string; changed: boolean } {
  const range = findSnippet(content);
  if (!range) return { next: content, changed: false };
  const before = content.slice(0, range.start).replace(/\n*$/, "");
  const after = content.slice(range.end).replace(/^\n*/, "");
  const next = before && after ? `${before}\n\n${after}` : before ? `${before}\n` : after;
  return { next, changed: true };
}

function findSnippet(content: string): { start: number; end: number } | null {
  const start = content.indexOf(SNIPPET_START);
  if (start === -1) return null;
  const endMarker = content.indexOf(SNIPPET_END, start + SNIPPET_START.length);
  if (endMarker === -1) {
    throw new Error(`Found "${SNIPPET_START}" without "${SNIPPET_END}"; fix the file by hand before running setup.`);
  }
  return { start, end: endMarker + SNIPPET_END.length };
}

async function readIfExists(file: string): Promise<string | null> {
  try {
    return await fsp.readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function errorItem(err: unknown, file?: string): SetupItem {
  return { ...(file ? { path: file } : {}), action: "error", note: err instanceof Error ? err.message : String(err) };
}

async function setupMcp(adapter: HarnessAdapter, configPath: string, options: SetupOptions): Promise<SetupItem> {
  try {
    if (options.remove) {
      const raw = await readIfExists(configPath);
      const next = raw === null ? null : withoutMcpEntry(adapter.mcpEntry, raw);
      if (next === null) return { path: configPath, action: "absent" };
      if (!options.dryRun) await atomicWriteFile(configPath, next);
      return { path: configPath, action: "removed" };
    }
    if (await adapter.checkSynced(configPath, options.mcpUrl)) return { path: configPath, action: "unchanged" };
    const action: SetupAction = (await hasMcpEntry(adapter.mcpEntry, configPath)) ? "updated" : "added";
    if (!options.dryRun) {
      const result = await adapter.syncConfig(configPath, options.mcpUrl);
      if (result.error) return { path: configPath, action: "error", note: result.error };
      if (!result.synced) return { path: configPath, action: "error", note: "The harness config was not written." };
    }
    return { path: configPath, action };
  } catch (err) {
    return errorItem(err, configPath);
  }
}

async function setupInstructions(adapter: HarnessAdapter, snippet: string, options: SetupOptions): Promise<SetupItem> {
  const target = adapter.globalInstructions;
  if (!target) {
    return { action: "skipped", note: adapter.globalInstructionsUnsupported ?? "No global instruction file." };
  }
  const file = target.path(options.homeDir);
  try {
    const current = await readIfExists(file);
    return target.ownedFile
      ? await setupOwnedFile(file, current, target.ownedFile.render(snippet), options)
      : await setupBlock(file, current, snippet, target, options);
  } catch (err) {
    return errorItem(err, file);
  }
}

/** A file MetaRelay owns outright (e.g. ~/.cursor/rules/metarelay.mdc). */
async function setupOwnedFile(file: string, current: string | null, desired: string, options: SetupOptions): Promise<SetupItem> {
  if (options.remove) {
    if (current === null) return { path: file, action: "absent" };
    // Only delete what we wrote: a same-named file without our markers belongs to someone else.
    if (!current.includes(SNIPPET_START)) {
      return { path: file, action: "skipped", note: "Left in place: it does not contain the MetaRelay snippet." };
    }
    if (!options.dryRun) await fsp.rm(file);
    return { path: file, action: "removed" };
  }
  if (current === desired) return { path: file, action: "unchanged" };
  if (current !== null && !current.includes(SNIPPET_START)) {
    return { path: file, action: "error", note: "A file with this name already exists and was not written by MetaRelay." };
  }
  if (!options.dryRun) await atomicWriteFile(file, desired);
  return { path: file, action: current === null ? "added" : "updated" };
}

/** The marked snippet block inside an instruction file shared with the user and other tools. */
async function setupBlock(
  file: string,
  current: string | null,
  snippet: string,
  target: NonNullable<HarnessAdapter["globalInstructions"]>,
  options: SetupOptions,
): Promise<SetupItem> {
  if (options.remove) {
    if (current === null) return { path: file, action: "absent" };
    const { next, changed } = removeSnippet(current);
    if (!changed) return { path: file, action: "absent" };
    if (!options.dryRun) {
      // A file that only ever held our block goes away with it.
      if (next.trim()) await atomicWriteFile(file, next);
      else await fsp.rm(file);
    }
    return { path: file, action: "removed" };
  }
  if (current === null && target.mayCreate?.(options.homeDir) === false) {
    return { path: file, action: "skipped", note: target.missingNote ?? "The file does not exist yet." };
  }
  const { next, changed } = upsertSnippet(current ?? "", snippet);
  if (!changed) return { path: file, action: "unchanged" };
  if (!options.dryRun) await atomicWriteFile(file, next);
  return { path: file, action: current?.includes(SNIPPET_START) ? "updated" : "added" };
}

async function setupSkill(sourceDir: string, options: SetupOptions): Promise<SetupItem> {
  const target = path.join(options.skillsDir, METARELAY_SKILL_NAME, "SKILL.md");
  try {
    if (options.remove) {
      if (!fs.existsSync(path.dirname(target))) return { path: target, action: "absent" };
      if (!options.dryRun) await fsp.rm(path.dirname(target), { recursive: true, force: true });
      return { path: target, action: "removed" };
    }
    const source = await fsp.readFile(path.join(sourceDir, "SKILL.md"), "utf8");
    const current = await readIfExists(target);
    if (current === source) return { path: target, action: "unchanged" };
    if (!options.dryRun) await atomicWriteFile(target, source);
    return { path: target, action: current === null ? "added" : "updated" };
  } catch (err) {
    return errorItem(err, target);
  }
}

function selectAdapters(options: SetupOptions): readonly HarnessAdapter[] {
  const adapters = options.adapters ?? listHarnessAdapters();
  if (!options.only || options.only.length === 0) return adapters;
  const wanted = options.only.map((id) => id.trim().toLowerCase());
  const known = (a: HarnessAdapter) => [a.id, ...(a.aliases ?? [])];
  const unknown = wanted.filter((id) => !adapters.some((a) => known(a).includes(id)));
  if (unknown.length > 0) {
    throw new Error(`Unknown harness: ${unknown.join(", ")}. Expected one of: ${adapters.map((a) => a.id).join(", ")}`);
  }
  return adapters.filter((a) => known(a).some((id) => wanted.includes(id)));
}

export async function runSetup(options: SetupOptions): Promise<SetupReport> {
  const sourceDir = options.sourceDir ?? defaultSetupSourceDir();
  const snippet = (await fsp.readFile(path.join(sourceDir, "GLOBAL_SNIPPET.md"), "utf8")).trim();
  if (!snippet.startsWith(SNIPPET_START) || !snippet.endsWith(SNIPPET_END)) {
    throw new Error(`GLOBAL_SNIPPET.md must start with ${SNIPPET_START} and end with ${SNIPPET_END}.`);
  }

  const harnesses: HarnessSetupReport[] = [];
  for (const adapter of selectAdapters(options)) {
    const configPath = adapter.defaultConfigPath(options.homeDir);
    const detected = adapter.detectConfig(configPath);
    if (!detected) {
      const skipped: SetupItem = { action: "skipped", note: "Not installed." };
      harnesses.push({ id: adapter.id, name: adapter.name, detected, mcp: skipped, instructions: skipped });
      continue;
    }
    harnesses.push({
      id: adapter.id,
      name: adapter.name,
      detected,
      mcp: await setupMcp(adapter, configPath, options),
      instructions: await setupInstructions(adapter, snippet, options),
    });
  }

  return {
    mode: options.remove ? "remove" : "install",
    dryRun: Boolean(options.dryRun),
    mcpUrl: options.mcpUrl,
    skill: await setupSkill(sourceDir, options),
    harnesses,
  };
}

export function setupHasErrors(report: SetupReport): boolean {
  return (
    report.skill.action === "error" ||
    report.service?.action === "error" ||
    report.harnesses.some((h) => h.mcp.action === "error" || h.instructions.action === "error")
  );
}

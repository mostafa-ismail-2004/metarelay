import fs from "node:fs";
import fsp from "node:fs/promises";
import YAML from "yaml";
import type { HarnessMcpEntryLocation } from "./types.js";

/**
 * Reading and removing MetaRelay's MCP entry in a harness config, driven by each adapter's
 * declared `mcpEntry` location. Adding and updating stay in each adapter's `syncConfig`, which
 * knows the harness-specific entry shape.
 */

function walk(root: unknown, keys: readonly string[]): Record<string, unknown> | null {
  let cur = root;
  for (const key of keys) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return null;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur && typeof cur === "object" && !Array.isArray(cur) ? (cur as Record<string, unknown>) : null;
}

function parse(format: "json" | "yaml", raw: string): unknown {
  if (!raw.trim()) return {};
  return format === "json" ? JSON.parse(raw) : YAML.parse(raw);
}

function tomlTableName(keys: readonly string[]): string {
  return keys.join(".");
}

/** Line ranges of `[table]` and its sub-tables (`[table.x]`) in a TOML document. */
function tomlTableRanges(lines: string[], table: string): Array<[number, number]> {
  const header = /^\s*\[\s*([^\]]+?)\s*\]\s*(?:#.*)?$/;
  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < lines.length; i++) {
    const match = header.exec(lines[i]!);
    if (!match || (match[1] !== table && !match[1]!.startsWith(`${table}.`))) continue;
    let end = i + 1;
    while (end < lines.length && !/^\s*\[/.test(lines[end]!)) end++;
    ranges.push([i, end]);
    i = end - 1;
  }
  return ranges;
}

/** Removes `[table]` and its sub-tables from TOML text, leaving everything else untouched. */
export function removeTomlTable(content: string, keys: readonly string[]): { next: string; changed: boolean } {
  const lines = content.split(/\r?\n/);
  const ranges = tomlTableRanges(lines, tomlTableName(keys));
  if (ranges.length === 0) return { next: content, changed: false };
  for (const [start, end] of ranges.reverse()) lines.splice(start, end - start);
  const next = lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "").replace(/\n*$/, "\n");
  return { next: next.trim() ? next : "", changed: true };
}

export async function hasMcpEntry(location: HarnessMcpEntryLocation, configPath: string): Promise<boolean> {
  if (!fs.existsSync(configPath)) return false;
  try {
    const raw = await fsp.readFile(configPath, "utf8");
    if (location.format === "toml") {
      return tomlTableRanges(raw.split(/\r?\n/), tomlTableName(location.keys)).length > 0;
    }
    return walk(parse(location.format, raw), location.keys) !== null;
  } catch {
    return false;
  }
}

/**
 * Returns the config text with MetaRelay's entry removed, or null when there is no entry.
 * Empty parent objects are kept: they may be the user's own structure.
 */
export function withoutMcpEntry(location: HarnessMcpEntryLocation, raw: string): string | null {
  if (location.format === "toml") {
    const { next, changed } = removeTomlTable(raw, location.keys);
    return changed ? next : null;
  }
  const root = parse(location.format, raw);
  const parent = walk(root, location.keys.slice(0, -1));
  const last = location.keys.at(-1)!;
  if (!parent || !(last in parent)) return null;
  delete parent[last];
  return location.format === "json" ? JSON.stringify(root, null, 2) + "\n" : YAML.stringify(root);
}

import { THINKING_EFFORT_ORDER, type HarnessModelOption } from "./types.js";

/** Cursor encodes effort in model IDs; retain every advertised ID for invocation. */
export function parseCursorModelOptions(output: string): HarnessModelOption[] {
  const rows: Array<{ id: string; label: string }> = [];
  const seen = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const clean = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\u200b-\u200d\ufeff]/g, "").trim();
    const match = clean.match(/^([a-z0-9][a-z0-9._:/-]*)\s+-\s+(.+)$/i);
    if (!match || match[1] === "default" || seen.has(match[1])) continue;
    seen.add(match[1]);
    rows.push({ id: match[1], label: match[2].replace(/\s*\((?:current|default)\)\s*$/i, "").trim() });
  }

  const groups = new Map<string, { label: string; ids: Record<string, string>; bare?: string }>();
  for (const row of rows) {
    const match = row.id.match(/^(.*?)-(extra-high|none|minimal|low|medium|high|xhigh|max)((?:-(?:fast|thinking))*)$/i);
    const id = match ? `${match[1]}${match[3]}` : row.id;
    const effort = match ? match[2].toLowerCase().replace("extra-high", "xhigh") : undefined;
    let group = groups.get(id);
    if (!group) {
      const label = effort
        ? row.label.replace(/\b(?:Extra High|XHigh|None|Minimal|Low|Medium|High|Max)\b/gi, "").replace(/\s+/g, " ").trim()
        : row.label;
      group = { label, ids: {} };
      groups.set(id, group);
    }
    if (effort) group.ids[effort] ??= row.id;
    else {
      // A bare alias's effort isn't specified by the catalog. Keep it as
      // Default rather than mislabeling it Medium or inventing a native ID.
      group.bare = row.id;
      group.label = row.label;
    }
  }

  return [...groups].map(([id, group]) => {
    if (group.bare && Object.keys(group.ids).length > 0) group.ids.default = group.bare;
    const effortLevels = THINKING_EFFORT_ORDER.filter((level) => group.ids[level] !== undefined);
    return {
      id,
      label: group.label,
      effortLevels,
      ...(effortLevels.length > 0 ? { effortModelIds: group.ids } : {}),
    };
  });
}

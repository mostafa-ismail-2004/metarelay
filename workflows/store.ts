import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { getWorkflowAdapter, listWorkflowAdapters } from "../harnesses/registry.js";

export const WORKFLOW_NAME_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const WORKFLOW_ID_REGEX = /^wf_[a-f0-9]{8,}$/;
export const WORKFLOW_HARNESSES = [
  "auto",
  "codex",
  "claude",
  "openclaw",
  "antigravity",
] as const;
export type WorkflowHarness = string;

export function getWorkflowHarnessIds(): string[] {
  return ["auto", ...listWorkflowAdapters().map((a) => a.id)];
}

export function generateWorkflowId(): string {
  return `wf_${crypto.randomBytes(4).toString("hex")}`;
}

function deterministicFallbackId(name: string): string {
  return `wf_${crypto.createHash("sha256").update(name, "utf8").digest("hex").slice(0, 8)}`;
}

/**
 * Validates standard 5-field cron expressions: "min hour dom month dow".
 */
export function isValidCronExpression(expr: string): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const fieldRegex = /^(\*|(\*\/\d+)|(\d+(-\d+)?(\/\d+)?)(,\d+(-\d+)?(\/\d+)?)*)$/;
  return parts.every((p) => fieldRegex.test(p));
}

export const workflowScheduleSchema = z.object({
  cron: z
    .string()
    .refine(
      isValidCronExpression,
      "Must be a valid 5-field cron expression (e.g. '0 17 * * 5')",
    ),
  enabled: z.boolean().default(false),
  harness: z
    .string()
    .trim()
    .min(1)
    .default("auto")
    .refine(
      (val) => val === "auto" || Boolean(getWorkflowAdapter(val)),
      "Unsupported workflow harness",
    ),
  model: z.string().min(1).max(120).optional(),
  timeoutMs: z.number().int().min(5_000).max(3_600_000).default(300_000),
});

export const workflowFrontmatterSchema = z.object({
  id: z.string().regex(WORKFLOW_ID_REGEX, "Workflow ID must match wf_<hex>"),
  name: z
    .string()
    .regex(
      WORKFLOW_NAME_REGEX,
      "Workflow name must be lowercase alphanumeric, hyphens, or underscores",
    ),
  title: z.string().min(1).max(160),
  description: z.string().min(1).max(500),
  tags: z.array(z.string().min(1).max(40)).default([]),
  schedule: workflowScheduleSchema.optional(),
});

export type WorkflowSchedule = z.infer<typeof workflowScheduleSchema>;
export type WorkflowFrontmatter = z.infer<typeof workflowFrontmatterSchema>;

export interface WorkflowMeta extends WorkflowFrontmatter {
  path: string;
  revision: string;
  updatedAt: string;
}

export interface WorkflowDocument extends WorkflowMeta {
  body: string;
  raw: string;
}

export interface WriteWorkflowInput {
  id?: string;
  name: string;
  title: string;
  description: string;
  tags?: string[];
  schedule?: WorkflowSchedule | null;
  body: string;
  expectedRevision?: string;
}

export class WorkflowConflictError extends Error {
  readonly code = "WORKFLOW_CONFLICT";
  readonly workflowName: string;
  readonly expectedRevision: string | undefined;
  readonly currentRevision: string;

  constructor(params: {
    workflowName: string;
    expectedRevision: string | undefined;
    currentRevision: string;
  }) {
    super(
      `Revision conflict on workflow "${params.workflowName}": expected ${params.expectedRevision ?? "new workflow"}, found ${params.currentRevision}.`,
    );
    this.name = "WorkflowConflictError";
    this.workflowName = params.workflowName;
    this.expectedRevision = params.expectedRevision;
    this.currentRevision = params.currentRevision;
  }
}

export const BUILTIN_WORKFLOW_SEEDS: readonly WriteWorkflowInput[] = [
  {
    name: "secretary",
    title: "Friday Secretary Review",
    description:
      "Review weekly highlights, extract open follow-ups, and record a structured Friday review in shared memory.",
    tags: ["review", "weekly", "secretary"],
    schedule: {
      cron: "0 17 * * 5",
      enabled: false,
      harness: "auto",
      timeoutMs: 300_000,
    },
    body: [
      "# Friday Secretary Review",
      "",
      "1. Call `memory_brief()` to inspect `USER.md`, `short-term.md`, and recent long-term memories.",
      "2. Summarize key accomplishments, open blockers, and decisions made this week.",
      "3. Write or update today's review via `memory_write` with `type: \"review\"` and `slug: \"friday-review\"`.",
      "4. Output a concise executive summary of highlights and next-week follow-ups.",
    ].join("\n"),
  },
  {
    name: "consolidate-memory",
    title: "Weekly Memory Consolidation",
    description:
      "Triage short-term.md highlights into long-term memory templates, then safely archive and clear short-term.md.",
    tags: ["memory", "maintenance", "weekly"],
    schedule: {
      cron: "0 9 * * 0",
      enabled: false,
      harness: "auto",
      timeoutMs: 300_000,
    },
    body: [
      "# Weekly Memory Consolidation",
      "",
      "1. Call `memory_read(\"short-term.md\")` and record its exact `revision`.",
      "2. Call `memory_list()` to see existing long-term memories so you merge rather than duplicate.",
      "3. Promote durable highlights into `USER.md`, `decisions/`, `lessons/`, `projects/`, `reviews/`, or `notes/` using `memory_write`.",
      "4. Call `memory_clear_short_term(expectedRevision)` to archive a snapshot and reset `short-term.md`.",
    ].join("\n"),
  },
];

function computeRevision(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  await fsp.writeFile(tmp, content, "utf8");
  await fsp.rename(tmp, filePath);
}

export function resolveSafeWorkflowPath(
  workflowsDir: string,
  workflowName: string,
): { name: string; relativePath: string; absolutePath: string } {
  const cleaned = workflowName.trim().replace(/\.md$/i, "");
  if (!WORKFLOW_NAME_REGEX.test(cleaned)) {
    throw new Error(
      `Invalid workflow name "${workflowName}": must be lowercase alphanumeric, hyphens, or underscores`,
    );
  }
  const root = path.resolve(workflowsDir);
  const abs = path.resolve(root, `${cleaned}.md`);
  if (!abs.startsWith(root + path.sep)) {
    throw new Error(`Path traversal rejected for workflow "${workflowName}"`);
  }
  return { name: cleaned, relativePath: `${cleaned}.md`, absolutePath: abs };
}

export function serializeWorkflowMarkdown(
  frontmatter: WorkflowFrontmatter,
  body: string,
): string {
  const validated = workflowFrontmatterSchema.parse(frontmatter);
  const yamlObj: Record<string, unknown> = {
    id: validated.id,
    name: validated.name,
    title: validated.title,
    description: validated.description,
  };
  if (validated.tags.length > 0) yamlObj.tags = validated.tags;
  if (validated.schedule) yamlObj.schedule = validated.schedule;

  const yamlBlock = YAML.stringify(yamlObj, { lineWidth: 100 }).trimEnd();
  const normalizedBody = body.replace(/^\r?\n+/, "").trimEnd();
  return `---\n${yamlBlock}\n---\n\n${normalizedBody}\n`;
}

export function parseWorkflowMarkdown(
  raw: string,
  fallbackName: string,
): { frontmatter: WorkflowFrontmatter; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (match) {
    const parsed = YAML.parse(match[1]) as Record<string, unknown> | null;
    const body = (match[2] ?? "").replace(/^\r?\n+/, "");
    const resolvedName =
      typeof parsed?.name === "string" && WORKFLOW_NAME_REGEX.test(parsed.name.trim())
        ? parsed.name.trim()
        : fallbackName;
    const resolvedId =
      typeof parsed?.id === "string" && WORKFLOW_ID_REGEX.test(parsed.id.trim())
        ? parsed.id.trim()
        : deterministicFallbackId(resolvedName);
    const candidate = {
      id: resolvedId,
      name: resolvedName,
      title:
        typeof parsed?.title === "string" && parsed.title.trim()
          ? parsed.title.trim()
          : fallbackName,
      description:
        typeof parsed?.description === "string" && parsed.description.trim()
          ? parsed.description.trim()
          : firstLine(body) || `Workflow ${fallbackName}`,
      tags: Array.isArray(parsed?.tags)
        ? parsed.tags.map((t) => String(t).trim()).filter(Boolean)
        : [],
      ...(parsed?.schedule ? { schedule: parsed.schedule } : {}),
    };
    return {
      frontmatter: workflowFrontmatterSchema.parse(candidate),
      body,
    };
  }

  return {
    frontmatter: workflowFrontmatterSchema.parse({
      id: deterministicFallbackId(fallbackName),
      name: fallbackName,
      title: fallbackName,
      description: firstLine(raw) || `Workflow ${fallbackName}`,
      tags: [],
    }),
    body: raw,
  };
}

function firstLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const cleaned = line.replace(/^#+\s*/, "").trim();
    if (cleaned) return cleaned.slice(0, 240);
  }
  return "";
}

export class WorkflowStore {
  readonly workflowsDir: string;

  constructor(workflowsDir: string) {
    this.workflowsDir = path.resolve(workflowsDir);
  }

  async list(filter?: { tag?: string; scheduledOnly?: boolean }): Promise<WorkflowMeta[]> {
    let entries;
    try {
      entries = await fsp.readdir(this.workflowsDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }

    const items: WorkflowMeta[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name.startsWith(".")) continue;
      const name = entry.name.slice(0, -3);
      if (!WORKFLOW_NAME_REGEX.test(name)) continue;
      const doc = await this.load(name);
      if (!doc) continue;
      if (filter?.scheduledOnly && !doc.schedule?.enabled) continue;
      if (
        filter?.tag &&
        !doc.tags.some((t) => t.toLowerCase() === filter.tag!.toLowerCase())
      ) {
        continue;
      }
      items.push({
        id: doc.id,
        name: doc.name,
        title: doc.title,
        description: doc.description,
        tags: doc.tags,
        schedule: doc.schedule,
        path: doc.path,
        revision: doc.revision,
        updatedAt: doc.updatedAt,
      });
    }

    return items.sort((a, b) => a.name.localeCompare(b.name));
  }

  async load(workflowName: string): Promise<WorkflowDocument | null> {
    const { name, relativePath, absolutePath } = resolveSafeWorkflowPath(
      this.workflowsDir,
      workflowName,
    );
    try {
      const [raw, stat] = await Promise.all([
        fsp.readFile(absolutePath, "utf8"),
        fsp.stat(absolutePath),
      ]);
      const { frontmatter, body } = parseWorkflowMarkdown(raw, name);
      return {
        ...frontmatter,
        path: relativePath,
        revision: computeRevision(raw),
        updatedAt: stat.mtime.toISOString(),
        body,
        raw,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async write(input: WriteWorkflowInput): Promise<WorkflowDocument> {
    const { name, absolutePath } = resolveSafeWorkflowPath(this.workflowsDir, input.name);
    const existing = await this.load(name);

    if (existing) {
      if (!input.expectedRevision || input.expectedRevision !== existing.revision) {
        throw new WorkflowConflictError({
          workflowName: name,
          expectedRevision: input.expectedRevision,
          currentRevision: existing.revision,
        });
      }
    } else if (input.expectedRevision && input.expectedRevision !== "new") {
      throw new WorkflowConflictError({
        workflowName: name,
        expectedRevision: input.expectedRevision,
        currentRevision: "missing",
      });
    }

    const schedule =
      input.schedule === null
        ? undefined
        : input.schedule !== undefined
          ? workflowScheduleSchema.parse(input.schedule)
          : existing?.schedule;

    const id = existing ? existing.id : (input.id ?? generateWorkflowId());

    const raw = serializeWorkflowMarkdown(
      {
        id,
        name,
        title: input.title.trim(),
        description: input.description.trim(),
        tags: (input.tags ?? existing?.tags ?? []).map((t) => t.trim()).filter(Boolean),
        ...(schedule ? { schedule } : {}),
      },
      input.body,
    );

    await atomicWrite(absolutePath, raw);
    return (await this.load(name))!;
  }

  async updateSchedule(
    workflowName: string,
    schedule: WorkflowSchedule | null,
  ): Promise<WorkflowDocument> {
    const existing = await this.load(workflowName);
    if (!existing) {
      throw new Error(`Workflow not found: ${workflowName}`);
    }
    return this.write({
      name: existing.name,
      title: existing.title,
      description: existing.description,
      tags: existing.tags,
      schedule,
      body: existing.body,
      expectedRevision: existing.revision,
    });
  }

  async delete(workflowName: string): Promise<boolean> {
    const { absolutePath } = resolveSafeWorkflowPath(this.workflowsDir, workflowName);
    try {
      await fsp.unlink(absolutePath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
  }

  /**
   * Seeds built-in starter workflows (secretary, consolidate-memory) without overwriting existing ones.
   */
  async seedDefaults(): Promise<{ created: string[]; skipped: string[] }> {
    const created: string[] = [];
    const skipped: string[] = [];
    for (const seed of BUILTIN_WORKFLOW_SEEDS) {
      const existing = await this.load(seed.name);
      if (existing) {
        skipped.push(seed.name);
        continue;
      }
      await this.write(seed);
      created.push(seed.name);
    }
    return { created, skipped };
  }
}

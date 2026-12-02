import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { MAX_RAW_RELAY_CHARS, type RelayMode } from "../mcp/config.js";
import type { RelayHarness } from "./extractors.js";

export const HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;
const HANDOFF_ID_RE = /^hr_[a-f0-9]{8}$/;

export interface RelayHandoffSummary {
  id: string;
  sourceHarness: RelayHarness;
  sessionId: string;
  title: string;
  cwd?: string;
  mode: RelayMode;
  charCount: number;
  tokenCount: number;
  tokenCountExact: boolean;
  compactionHarness?: string;
  compactionModel?: string;
  compactionEffort?: string;
  createdAt: string;
  expiresAt: string;
}

export interface RelayHandoffRecord extends RelayHandoffSummary {
  content: string;
}

export type CreateRelayHandoffInput = Omit<
  RelayHandoffRecord,
  "id" | "createdAt" | "expiresAt"
>;

export function formatHandoffPrompt(id: string): string {
  return `Continue from MetaRelay handoff ${id} using the relay_pull MCP tool.`;
}

function isValidHandoffId(id: string): boolean {
  return HANDOFF_ID_RE.test(id);
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
  await fsp.rename(tmp, filePath);
}

/**
 * Manages temporary staged context files (`hr_<8-hex>.json`) shared via `relay_pull`.
 */
export class RelayHandoffStore {
  readonly dir: string;
  readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: {
    dir: string;
    ttlMs?: number;
    now?: () => number;
  }) {
    this.dir = path.resolve(options.dir);
    this.ttlMs = options.ttlMs ?? HANDOFF_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private filePathFor(id: string): string | null {
    if (!isValidHandoffId(id)) return null;
    const resolved = path.resolve(this.dir, `${id}.json`);
    if (path.dirname(resolved) !== this.dir) return null;
    return resolved;
  }

  private isExpired(expiresAt: string | undefined, nowMs: number): boolean {
    if (!expiresAt) return true;
    const expMs = Date.parse(expiresAt);
    return !Number.isFinite(expMs) || expMs <= nowMs;
  }

  async pruneExpired(): Promise<number> {
    let entries;
    try {
      entries = await fsp.readdir(this.dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw err;
    }

    const nowMs = this.now();
    let pruned = 0;
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
      const fullPath = path.join(this.dir, ent.name);
      try {
        const raw = await fsp.readFile(fullPath, "utf8");
        const parsed = JSON.parse(raw) as Partial<RelayHandoffRecord>;
        if (!parsed.id || !isValidHandoffId(parsed.id) || this.isExpired(parsed.expiresAt, nowMs)) {
          await fsp.unlink(fullPath).catch(() => null);
          pruned++;
        }
      } catch {
        await fsp.unlink(fullPath).catch(() => null);
        pruned++;
      }
    }
    return pruned;
  }

  async create(input: CreateRelayHandoffInput): Promise<RelayHandoffRecord> {
    if (input.mode === "raw" && input.content.length > MAX_RAW_RELAY_CHARS) {
      throw new Error(
        `Raw handoff exceeds the ${MAX_RAW_RELAY_CHARS.toLocaleString()}-character limit (${input.content.length.toLocaleString()} chars). Compact it first.`,
      );
    }

    await this.pruneExpired();

    const id = `hr_${crypto.randomBytes(4).toString("hex")}`;
    const createdMs = this.now();
    const charCount = input.charCount > 0 ? input.charCount : input.content.length;
    const tokenCount = input.tokenCount > 0 ? input.tokenCount : countTokens(input.content);

    const record: RelayHandoffRecord = {
      id,
      sourceHarness: input.sourceHarness,
      sessionId: input.sessionId,
      title: input.title,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      mode: input.mode,
      charCount,
      tokenCount,
      tokenCountExact: input.tokenCountExact,
      ...(input.compactionHarness ? { compactionHarness: input.compactionHarness } : {}),
      ...(input.compactionModel ? { compactionModel: input.compactionModel } : {}),
      ...(input.compactionEffort ? { compactionEffort: input.compactionEffort } : {}),
      createdAt: new Date(createdMs).toISOString(),
      expiresAt: new Date(createdMs + this.ttlMs).toISOString(),
      content: input.content,
    };

    const filePath = this.filePathFor(id);
    if (!filePath) throw new Error("Failed to generate valid handoff ID.");
    await atomicWriteJson(filePath, record);
    return record;
  }

  async list(): Promise<RelayHandoffSummary[]> {
    await this.pruneExpired();
    let entries;
    try {
      entries = await fsp.readdir(this.dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }

    const out: RelayHandoffSummary[] = [];
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
      const fullPath = path.join(this.dir, ent.name);
      try {
        const raw = await fsp.readFile(fullPath, "utf8");
        const parsed = JSON.parse(raw) as RelayHandoffRecord;
        const { content: _content, ...summary } = parsed;
        out.push(summary);
      } catch {
        // ignore unreadable entries
      }
    }

    out.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return out;
  }

  async get(id: string): Promise<RelayHandoffRecord | null> {
    const cleaned = id.trim().toLowerCase();
    const filePath = this.filePathFor(cleaned);
    if (!filePath) return null;

    try {
      const raw = await fsp.readFile(filePath, "utf8");
      const parsed = JSON.parse(raw) as RelayHandoffRecord;
      if (this.isExpired(parsed.expiresAt, this.now())) {
        await fsp.unlink(filePath).catch(() => null);
        return null;
      }
      return parsed;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async delete(id: string): Promise<boolean> {
    const cleaned = id.trim().toLowerCase();
    const filePath = this.filePathFor(cleaned);
    if (!filePath) return false;
    try {
      await fsp.unlink(filePath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
  }
}

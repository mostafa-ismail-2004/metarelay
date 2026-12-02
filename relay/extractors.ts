import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const RELAY_HARNESSES = [
  "codex",
  "claude",
  "openclaw",
  "antigravity",
] as const;
export type RelayHarness = (typeof RELAY_HARNESSES)[number];

export interface RelaySessionRoots {
  codex?: string;
  claude?: string;
  openclaw?: string;
  antigravity?: string;
}

export interface RelayTurn {
  role: "user" | "assistant";
  text: string;
  timestamp?: string;
}

export interface RelaySessionSummary {
  harness: RelayHarness;
  sessionId: string;
  title: string;
  cwd?: string;
  filePath: string;
  updatedAt: string;
  mtimeMs: number;
  turnCount: number;
  sizeBytes: number;
}

export interface ExtractedRelaySession {
  session: RelaySessionSummary;
  turns: RelayTurn[];
}

export function normalizeRelayHarness(input: string): RelayHarness {
  const cleaned = input.trim().toLowerCase();
  if (cleaned === "agy" || cleaned === "antigravity") return "antigravity";
  if (cleaned === "codex" || cleaned === "claude" || cleaned === "openclaw") {
    return cleaned;
  }
  throw new Error(
    `Unknown harness "${input}". Expected one of: codex, claude, openclaw, antigravity (or agy).`,
  );
}

export function defaultRelaySessionRoots(
  overrides?: RelaySessionRoots,
): Required<RelaySessionRoots> {
  const home = os.homedir();
  return {
    codex: overrides?.codex ?? path.join(home, ".codex", "sessions"),
    claude: overrides?.claude ?? path.join(home, ".claude", "projects"),
    openclaw: overrides?.openclaw ?? path.join(home, ".openclaw", "agents"),
    antigravity: overrides?.antigravity ?? path.join(home, ".gemini", "antigravity", "brain"),
  };
}

function sanitizeText(raw: string): string {
  return raw
    .replace(/data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[a-zA-Z0-9+/=]{120,}/gi, "[embedded media omitted]")
    .trim();
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return sanitizeText(content);
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        const cleaned = sanitizeText(item);
        if (cleaned) parts.push(cleaned);
      } else if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        if (
          typeof obj.text === "string" &&
          (obj.type === undefined ||
            obj.type === "text" ||
            obj.type === "input_text" ||
            obj.type === "output_text")
        ) {
          const cleaned = sanitizeText(obj.text);
          if (cleaned) parts.push(cleaned);
        }
      }
    }
    return parts.join("\n").trim();
  }
  if (content && typeof content === "object") {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === "string") return sanitizeText(obj.text);
  }
  return "";
}

function unwrapAntigravityUserInput(raw: string): string {
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const inner = match ? match[1] : raw;
  return sanitizeText(inner);
}

function deriveTitle(turns: RelayTurn[], fallback: string): string {
  const firstUser = turns.find((t) => t.role === "user" && t.text.trim());
  if (!firstUser) return fallback;
  const line = firstUser.text.split(/\r?\n/).find((l) => l.trim()) ?? fallback;
  const compact = line.replace(/\s+/g, " ").trim();
  return compact.length > 90 ? `${compact.slice(0, 87)}...` : compact;
}

async function parseJsonlLines(filePath: string): Promise<Array<Record<string, unknown>>> {
  const raw = await fsp.readFile(filePath, "utf8");
  const rows: Array<Record<string, unknown>> = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        rows.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Tolerantly skip partially written or malformed lines
    }
  }
  return rows;
}

interface CandidateFile {
  harness: RelayHarness;
  filePath: string;
  sessionHint: string;
  mtimeMs: number;
  sizeBytes: number;
}

async function walkJsonlFiles(dir: string, maxDepth: number): Promise<string[]> {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];

  async function walk(current: string, depth: number): Promise<void> {
    let entries;
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) {
          await walk(fullPath, depth + 1);
        }
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        results.push(fullPath);
      }
    }
  }

  await walk(dir, 0);
  return results;
}

async function discoverCandidateFiles(
  harness: RelayHarness,
  roots: Required<RelaySessionRoots>,
): Promise<CandidateFile[]> {
  const root = roots[harness];
  if (!root || !fs.existsSync(root)) return [];

  let files: string[] = [];
  if (harness === "codex") {
    files = await walkJsonlFiles(root, 4);
  } else if (harness === "claude") {
    files = await walkJsonlFiles(root, 2);
  } else if (harness === "openclaw") {
    files = await walkJsonlFiles(root, 3);
  } else if (harness === "antigravity") {
    let entries;
    try {
      entries = await fsp.readdir(root, { withFileTypes: true });
    } catch {
      return [];
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const primary = path.join(root, entry.name, ".system_generated", "logs", "transcript.jsonl");
      const fallback = path.join(root, entry.name, "transcript.jsonl");
      if (fs.existsSync(primary)) {
        files.push(primary);
      } else if (fs.existsSync(fallback)) {
        files.push(fallback);
      }
    }
  }

  const candidates: CandidateFile[] = [];
  for (const filePath of files) {
    try {
      const stat = await fsp.stat(filePath);
      if (!stat.isFile() || stat.size === 0) continue;
      let sessionHint = path.basename(filePath, ".jsonl");
      if (harness === "antigravity") {
        const normalized = path.resolve(filePath);
        const parts = normalized.split(path.sep);
        const brainIdx = parts.lastIndexOf(path.basename(root));
        if (brainIdx >= 0 && parts[brainIdx + 1]) {
          sessionHint = parts[brainIdx + 1];
        } else {
          sessionHint = path.basename(path.dirname(filePath));
        }
      }
      candidates.push({
        harness,
        filePath,
        sessionHint,
        mtimeMs: stat.mtimeMs,
        sizeBytes: stat.size,
      });
    } catch {
      // Ignore vanished files
    }
  }

  return candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

async function parseCandidateSession(candidate: CandidateFile): Promise<ExtractedRelaySession> {
  const rows = await parseJsonlLines(candidate.filePath);
  const turns: RelayTurn[] = [];
  let sessionId = candidate.sessionHint;
  let title = "";
  let cwd: string | undefined;

  if (candidate.harness === "codex") {
    for (const row of rows) {
      const payload =
        row.payload && typeof row.payload === "object"
          ? (row.payload as Record<string, unknown>)
          : undefined;
      if (row.type === "session_meta" && payload) {
        if (typeof payload.id === "string" && payload.id) {
          sessionId = payload.id;
        }
        if (!cwd && typeof payload.cwd === "string" && payload.cwd) {
          cwd = payload.cwd;
        }
      } else if (row.type === "turn_context" && payload) {
        if (typeof payload.cwd === "string" && payload.cwd) {
          cwd = payload.cwd;
        }
      } else if (row.type === "response_item" && payload && payload.type === "message") {
        const role = payload.role;
        if (role === "user" || role === "assistant") {
          const text = extractContentText(payload.content);
          if (text) {
            turns.push({
              role,
              text,
              timestamp: typeof row.timestamp === "string" ? row.timestamp : undefined,
            });
          }
        }
      }
    }
  } else if (candidate.harness === "claude") {
    for (const row of rows) {
      if (typeof row.sessionId === "string" && row.sessionId) {
        sessionId = row.sessionId;
      }
      if (!cwd && typeof row.cwd === "string" && row.cwd) {
        cwd = row.cwd;
      }
      if (row.type === "ai-title" && typeof row.aiTitle === "string" && row.aiTitle) {
        title = row.aiTitle.trim();
      }
      if ((row.type === "user" || row.type === "assistant") && row.isSidechain !== true) {
        const msgObj =
          row.message && typeof row.message === "object"
            ? (row.message as Record<string, unknown>)
            : undefined;
        const text = extractContentText(msgObj?.content ?? row.content);
        if (text) {
          turns.push({
            role: row.type,
            text,
            timestamp: typeof row.timestamp === "string" ? row.timestamp : undefined,
          });
        }
      }
    }
  } else if (candidate.harness === "openclaw") {
    for (const row of rows) {
      if (typeof row.sessionId === "string" && row.sessionId) {
        sessionId = row.sessionId;
      } else if (typeof row.session_id === "string" && row.session_id) {
        sessionId = row.session_id;
      }
      if (!cwd && typeof row.cwd === "string" && row.cwd) {
        cwd = row.cwd;
      }
      const msgObj =
        row.message && typeof row.message === "object"
          ? (row.message as Record<string, unknown>)
          : undefined;
      const role = (msgObj?.role ?? row.role ?? row.type) as string | undefined;
      if (role === "user" || role === "assistant") {
        const text = extractContentText(msgObj?.content ?? row.content ?? row.text);
        if (text) {
          turns.push({
            role,
            text,
            timestamp:
              typeof row.timestamp === "string"
                ? row.timestamp
                : typeof row.created_at === "string"
                  ? row.created_at
                  : undefined,
          });
        }
      }
    }
  } else if (candidate.harness === "antigravity") {
    for (const row of rows) {
      if (row.type === "USER_INPUT" && typeof row.content === "string") {
        const text = unwrapAntigravityUserInput(row.content);
        if (text) {
          turns.push({
            role: "user",
            text,
            timestamp: typeof row.created_at === "string" ? row.created_at : undefined,
          });
        }
      } else if (row.type === "PLANNER_RESPONSE" && typeof row.content === "string") {
        const text = sanitizeText(row.content);
        if (text) {
          turns.push({
            role: "assistant",
            text,
            timestamp: typeof row.created_at === "string" ? row.created_at : undefined,
          });
        }
      }
    }
  }

  return {
    session: {
      harness: candidate.harness,
      sessionId,
      title: title || deriveTitle(turns, sessionId),
      ...(cwd ? { cwd } : {}),
      filePath: candidate.filePath,
      updatedAt: new Date(candidate.mtimeMs).toISOString(),
      mtimeMs: candidate.mtimeMs,
      turnCount: turns.length,
      sizeBytes: candidate.sizeBytes,
    },
    turns,
  };
}

export async function listNativeSessions(options?: {
  harness?: RelayHarness | "all";
  limit?: number;
  roots?: RelaySessionRoots;
}): Promise<RelaySessionSummary[]> {
  const roots = defaultRelaySessionRoots(options?.roots);
  const limit = Math.max(1, Math.min(options?.limit ?? 20, 100));
  const harnesses: readonly RelayHarness[] =
    options?.harness && options.harness !== "all" ? [options.harness] : RELAY_HARNESSES;

  const allCandidates = (
    await Promise.all(harnesses.map((h) => discoverCandidateFiles(h, roots)))
  )
    .flat()
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  const sessions: RelaySessionSummary[] = [];
  for (const candidate of allCandidates) {
    if (sessions.length >= limit) break;
    const parsed = await parseCandidateSession(candidate);
    sessions.push(parsed.session);
  }
  return sessions;
}

export async function extractSessionTurns(
  harness: RelayHarness,
  sessionId?: string,
  rootsOverride?: RelaySessionRoots,
): Promise<ExtractedRelaySession> {
  const roots = defaultRelaySessionRoots(rootsOverride);
  const candidates = await discoverCandidateFiles(harness, roots);
  if (candidates.length === 0) {
    throw new Error(`No native sessions found for harness "${harness}".`);
  }

  if (!sessionId) {
    for (const candidate of candidates) {
      const parsed = await parseCandidateSession(candidate);
      if (parsed.turns.length > 0) return parsed;
    }
    return parseCandidateSession(candidates[0]);
  }

  const wanted = sessionId.trim();
  const quickMatch = candidates.find(
    (c) => c.sessionHint === wanted || c.sessionHint.includes(wanted),
  );
  if (quickMatch) {
    const parsed = await parseCandidateSession(quickMatch);
    if (
      parsed.session.sessionId === wanted ||
      parsed.session.sessionId.includes(wanted) ||
      quickMatch.sessionHint.includes(wanted)
    ) {
      return parsed;
    }
  }

  for (const candidate of candidates) {
    const parsed = await parseCandidateSession(candidate);
    if (parsed.session.sessionId === wanted || parsed.session.sessionId.includes(wanted)) {
      return parsed;
    }
  }

  throw new Error(`Session "${sessionId}" not found for harness "${harness}".`);
}

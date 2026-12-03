import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";
import type {
  ExtractedRelaySession,
  HarnessSessionAdapter,
  RelayHarness,
  RelaySessionSummary,
  RelayTurn,
} from "./types.js";

export function sanitizeText(raw: string): string {
  return raw
    .replace(
      /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[a-zA-Z0-9+/=]{120,}/gi,
      "[embedded media omitted]",
    )
    .trim();
}

export function extractContentText(content: unknown): string {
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

export function deriveTitle(turns: RelayTurn[], fallback: string): string {
  const firstUser = turns.find((t) => t.role === "user" && t.text.trim());
  if (!firstUser) return fallback;
  const line = firstUser.text.split(/\r?\n/).find((l) => l.trim()) ?? fallback;
  const compact = line.replace(/\s+/g, " ").trim();
  return compact.length > 90 ? `${compact.slice(0, 87)}...` : compact;
}

export async function parseJsonlLines(
  filePath: string,
): Promise<Array<Record<string, unknown>>> {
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

export async function walkJsonlFiles(dir: string, maxDepth: number): Promise<string[]> {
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

interface CandidateFile {
  harness: RelayHarness;
  filePath: string;
  sessionHint: string;
  mtimeMs: number;
  sizeBytes: number;
}

async function statCandidateFiles(
  harness: RelayHarness,
  files: string[],
  computeHint: (filePath: string) => string = (fp) => path.basename(fp, ".jsonl"),
): Promise<CandidateFile[]> {
  const candidates: CandidateFile[] = [];
  for (const filePath of files) {
    try {
      const stat = await fsp.stat(filePath);
      if (!stat.isFile() || stat.size === 0) continue;
      candidates.push({
        harness,
        filePath,
        sessionHint: computeHint(filePath),
        mtimeMs: stat.mtimeMs,
        sizeBytes: stat.size,
      });
    } catch {
      // Ignore vanished files
    }
  }
  return candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function createJsonlSessionAdapter(options: {
  harness: RelayHarness;
  discoverFiles: (root: string) => Promise<CandidateFile[]>;
  parseRows: (
    candidate: CandidateFile,
    rows: Array<Record<string, unknown>>,
  ) => {
    sessionId: string;
    title: string;
    cwd?: string;
    turns: RelayTurn[];
  };
}): HarnessSessionAdapter {
  const parseFile = async (candidate: CandidateFile): Promise<ExtractedRelaySession> => {
    const rows = await parseJsonlLines(candidate.filePath);
    const parsed = options.parseRows(candidate, rows);
    return {
      session: {
        harness: options.harness,
        sessionId: parsed.sessionId,
        title: parsed.title || deriveTitle(parsed.turns, parsed.sessionId),
        ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
        filePath: candidate.filePath,
        updatedAt: new Date(candidate.mtimeMs).toISOString(),
        mtimeMs: candidate.mtimeMs,
        turnCount: parsed.turns.length,
        sizeBytes: candidate.sizeBytes,
      },
      turns: parsed.turns,
    };
  };

  return {
    format: "jsonl",
    async listSessions(root, limit) {
      if (!root || !fs.existsSync(root)) return [];
      const candidates = await options.discoverFiles(root);
      const sliced = candidates.slice(0, limit);
      return Promise.all(sliced.map(async (c) => (await parseFile(c)).session));
    },
    async extractSession(root, sessionId) {
      if (!root || !fs.existsSync(root)) return null;
      const candidates = await options.discoverFiles(root);
      if (candidates.length === 0) return null;

      if (!sessionId) {
        for (const candidate of candidates) {
          const parsed = await parseFile(candidate);
          if (parsed.turns.length > 0) return parsed;
        }
        return parseFile(candidates[0]);
      }

      const wanted = sessionId.trim();
      const quickMatch = candidates.find(
        (c) => c.sessionHint === wanted || c.sessionHint.includes(wanted),
      );
      if (quickMatch) {
        const parsed = await parseFile(quickMatch);
        if (
          parsed.session.sessionId === wanted ||
          parsed.session.sessionId.includes(wanted) ||
          quickMatch.sessionHint.includes(wanted)
        ) {
          return parsed;
        }
      }

      for (const candidate of candidates) {
        const parsed = await parseFile(candidate);
        if (
          parsed.session.sessionId === wanted ||
          parsed.session.sessionId.includes(wanted)
        ) {
          return parsed;
        }
      }
      return null;
    },
  };
}

export const codexSessionAdapter: HarnessSessionAdapter = createJsonlSessionAdapter({
  harness: "codex",
  discoverFiles: async (root) => statCandidateFiles("codex", await walkJsonlFiles(root, 4)),
  parseRows: (candidate, rows) => {
    let sessionId = candidate.sessionHint;
    let cwd: string | undefined;
    const turns: RelayTurn[] = [];
    for (const row of rows) {
      const payload =
        row.payload && typeof row.payload === "object"
          ? (row.payload as Record<string, unknown>)
          : undefined;
      if (row.type === "session_meta" && payload) {
        if (typeof payload.id === "string" && payload.id) sessionId = payload.id;
        if (!cwd && typeof payload.cwd === "string" && payload.cwd) cwd = payload.cwd;
      } else if (row.type === "turn_context" && payload) {
        if (typeof payload.cwd === "string" && payload.cwd) cwd = payload.cwd;
      } else if (row.type === "response_item" && payload?.type === "message") {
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
    return { sessionId, title: "", cwd, turns };
  },
});

export const claudeSessionAdapter: HarnessSessionAdapter = createJsonlSessionAdapter({
  harness: "claude",
  discoverFiles: async (root) => statCandidateFiles("claude", await walkJsonlFiles(root, 2)),
  parseRows: (candidate, rows) => {
    let sessionId = candidate.sessionHint;
    let title = "";
    let cwd: string | undefined;
    const turns: RelayTurn[] = [];
    for (const row of rows) {
      if (typeof row.sessionId === "string" && row.sessionId) sessionId = row.sessionId;
      if (!cwd && typeof row.cwd === "string" && row.cwd) cwd = row.cwd;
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
    return { sessionId, title, cwd, turns };
  },
});

export const antigravitySessionAdapter: HarnessSessionAdapter = createJsonlSessionAdapter({
  harness: "antigravity",
  discoverFiles: async (root) => {
    let entries;
    try {
      entries = await fsp.readdir(root, { withFileTypes: true });
    } catch {
      return [];
    }
    const files: string[] = [];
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
    return statCandidateFiles("antigravity", files, (filePath) => {
      const normalized = path.resolve(filePath);
      const parts = normalized.split(path.sep);
      const brainIdx = parts.lastIndexOf(path.basename(root));
      if (brainIdx >= 0 && parts[brainIdx + 1]) {
        return parts[brainIdx + 1];
      }
      return path.basename(path.dirname(filePath));
    });
  },
  parseRows: (candidate, rows) => {
    const turns: RelayTurn[] = [];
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
    return { sessionId: candidate.sessionHint, title: "", turns };
  },
});

function parseOpenClawEventObject(
  row: Record<string, unknown>,
  fallbackTs?: number,
): RelayTurn | null {
  const msgObj =
    row.message && typeof row.message === "object"
      ? (row.message as Record<string, unknown>)
      : undefined;
  const role = (msgObj?.role ?? row.role ?? row.type) as string | undefined;
  if (role !== "user" && role !== "assistant") return null;
  const text = extractContentText(msgObj?.content ?? row.content ?? row.text);
  if (!text) return null;
  const ts =
    typeof row.timestamp === "string"
      ? row.timestamp
      : typeof row.created_at === "string"
        ? row.created_at
        : typeof fallbackTs === "number" && Number.isFinite(fallbackTs)
          ? new Date(fallbackTs).toISOString()
          : undefined;
  return { role, text, timestamp: ts };
}

function decodeOpenClawEventPayload(row: {
  event_json?: unknown;
  event_zstd?: unknown;
  created_at?: unknown;
}): RelayTurn | null {
  let rawJson: string | null = null;
  if (typeof row.event_json === "string" && row.event_json) {
    rawJson = row.event_json;
  } else if (row.event_zstd instanceof Uint8Array && row.event_zstd.byteLength > 0) {
    try {
      rawJson = zlib.zstdDecompressSync(row.event_zstd).toString("utf8");
    } catch {
      return null;
    }
  }
  if (!rawJson) return null;
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parseOpenClawEventObject(
      parsed as Record<string, unknown>,
      typeof row.created_at === "number" ? row.created_at : undefined,
    );
  } catch {
    return null;
  }
}

async function discoverOpenClawSqliteDbs(root: string): Promise<string[]> {
  if (!root || !fs.existsSync(root)) return [];
  const dbs: string[] = [];
  const direct = path.join(root, "openclaw-agent.sqlite");
  if (fs.existsSync(direct)) dbs.push(direct);
  try {
    const entries = await fsp.readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const agentDb = path.join(root, entry.name, "agent", "openclaw-agent.sqlite");
      const shallowDb = path.join(root, entry.name, "openclaw-agent.sqlite");
      if (fs.existsSync(agentDb)) {
        dbs.push(agentDb);
      } else if (fs.existsSync(shallowDb)) {
        dbs.push(shallowDb);
      }
    }
  } catch {
    // ignore
  }
  return dbs;
}

interface OpenClawNodeRow {
  session_id: string;
  session_key: string;
  label: string | null;
  display_name: string | null;
  updated_at: number;
  msg_count: number;
  size_bytes: number;
}

function queryOpenClawDbSessions(dbPath: string, limit: number): RelaySessionSummary[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT
          sn.current_session_id AS session_id,
          sn.session_key,
          sn.label,
          sn.display_name,
          sn.updated_at,
          (
            SELECT CASE
              WHEN COUNT(*) > 0 THEN COUNT(*)
              ELSE (SELECT COUNT(*) FROM transcript_events te WHERE te.session_id = sn.current_session_id)
            END
            FROM session_transcript_active_events ae
            WHERE ae.session_id = sn.current_session_id
              AND ae.message_position IS NOT NULL
          ) AS msg_count,
          COALESCE(
            (SELECT SUM(COALESCE(te.event_utf8_bytes, octet_length(te.event_json), 0))
             FROM transcript_events te
             WHERE te.session_id = sn.current_session_id),
            0
          ) AS size_bytes
        FROM session_nodes sn
        WHERE sn.archived_at IS NULL
        ORDER BY sn.updated_at DESC
        LIMIT ?`,
      )
      .all(limit) as unknown as OpenClawNodeRow[];

    const previewStmt = db.prepare(
      `SELECT te.event_json, te.event_zstd, te.created_at
       FROM session_transcript_active_events ae
       JOIN transcript_events te
         ON te.session_id = ae.session_id AND te.seq = ae.event_seq
       WHERE ae.session_id = ?
         AND ae.message_position IS NOT NULL
       ORDER BY ae.active_position ASC
       LIMIT 12`,
    );

    const out: RelaySessionSummary[] = [];
    for (const r of rows) {
      if (!r.session_id || Number(r.msg_count) <= 0) continue;
      let title = r.label?.trim() || r.display_name?.trim() || "";
      if (!title) {
        const previewRows = previewStmt.all(r.session_id) as Array<{
          event_json?: unknown;
          event_zstd?: unknown;
          created_at?: unknown;
        }>;
        const turns: RelayTurn[] = [];
        for (const pr of previewRows) {
          const turn = decodeOpenClawEventPayload(pr);
          if (turn) {
            turns.push(turn);
            if (turn.role === "user") break;
          }
        }
        title = deriveTitle(turns, r.session_key || r.session_id);
      }
      const mtimeMs = Number(r.updated_at) || 0;
      out.push({
        harness: "openclaw",
        sessionId: r.session_id,
        title,
        filePath: dbPath,
        updatedAt: new Date(mtimeMs).toISOString(),
        mtimeMs,
        turnCount: Number(r.msg_count) || 0,
        sizeBytes: Number(r.size_bytes) || 0,
      });
    }
    return out;
  } finally {
    db.close();
  }
}

function extractOpenClawSessionFromDb(
  dbPath: string,
  sessionId?: string,
): ExtractedRelaySession | null {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    let target: OpenClawNodeRow | undefined;
    if (!sessionId) {
      const candidates = db
        .prepare(
          `SELECT
            sn.current_session_id AS session_id,
            sn.session_key,
            sn.label,
            sn.display_name,
            sn.updated_at,
            (
              SELECT COUNT(*)
              FROM transcript_events te
              WHERE te.session_id = sn.current_session_id
            ) AS msg_count,
            0 AS size_bytes
          FROM session_nodes sn
          WHERE sn.archived_at IS NULL
          ORDER BY sn.updated_at DESC
          LIMIT 25`,
        )
        .all() as unknown as OpenClawNodeRow[];
      target = candidates.find((c) => Number(c.msg_count) > 0) ?? candidates[0];
    } else {
      const wanted = sessionId.trim();
      const allNodes = db
        .prepare(
          `SELECT
            sn.current_session_id AS session_id,
            sn.session_key,
            sn.label,
            sn.display_name,
            sn.updated_at,
            0 AS msg_count,
            0 AS size_bytes
          FROM session_nodes sn
          WHERE sn.current_session_id = ? OR sn.session_key = ?
          ORDER BY sn.updated_at DESC
          LIMIT 1`,
        )
        .all(wanted, wanted) as unknown as OpenClawNodeRow[];
      target = allNodes[0];
      if (!target) {
        const fuzzy = db
          .prepare(
            `SELECT
              sn.current_session_id AS session_id,
              sn.session_key,
              sn.label,
              sn.display_name,
              sn.updated_at,
              0 AS msg_count,
              0 AS size_bytes
            FROM session_nodes sn
            WHERE instr(sn.current_session_id, ?) > 0 OR instr(sn.session_key, ?) > 0
            ORDER BY sn.updated_at DESC
            LIMIT 1`,
          )
          .all(wanted, wanted) as unknown as OpenClawNodeRow[];
        target = fuzzy[0];
      }
    }

    if (!target) return null;

    let eventRows = db
      .prepare(
        `SELECT te.event_json, te.event_zstd, te.created_at,
                COALESCE(te.event_utf8_bytes, octet_length(te.event_json), 0) AS utf8_bytes
         FROM session_transcript_active_events ae
         JOIN transcript_events te
           ON te.session_id = ae.session_id AND te.seq = ae.event_seq
         WHERE ae.session_id = ?
         ORDER BY ae.active_position ASC`,
      )
      .all(target.session_id) as Array<{
      event_json?: unknown;
      event_zstd?: unknown;
      created_at?: unknown;
      utf8_bytes?: unknown;
    }>;

    if (eventRows.length === 0) {
      eventRows = db
        .prepare(
          `SELECT event_json, event_zstd, created_at,
                  COALESCE(event_utf8_bytes, octet_length(event_json), 0) AS utf8_bytes
           FROM transcript_events
           WHERE session_id = ?
           ORDER BY seq ASC`,
        )
        .all(target.session_id) as Array<{
        event_json?: unknown;
        event_zstd?: unknown;
        created_at?: unknown;
        utf8_bytes?: unknown;
      }>;
    }

    const turns: RelayTurn[] = [];
    let sizeBytes = 0;
    for (const er of eventRows) {
      sizeBytes += Number(er.utf8_bytes) || 0;
      const turn = decodeOpenClawEventPayload(er);
      if (turn) turns.push(turn);
    }

    const title =
      target.label?.trim() ||
      target.display_name?.trim() ||
      deriveTitle(turns, target.session_key || target.session_id);
    const mtimeMs = Number(target.updated_at) || 0;

    return {
      session: {
        harness: "openclaw",
        sessionId: target.session_id,
        title,
        filePath: dbPath,
        updatedAt: new Date(mtimeMs).toISOString(),
        mtimeMs,
        turnCount: turns.length,
        sizeBytes,
      },
      turns,
    };
  } finally {
    db.close();
  }
}

const openclawJsonlFallbackAdapter: HarnessSessionAdapter = createJsonlSessionAdapter({
  harness: "openclaw",
  discoverFiles: async (root) => statCandidateFiles("openclaw", await walkJsonlFiles(root, 3)),
  parseRows: (candidate, rows) => {
    let sessionId = candidate.sessionHint;
    let cwd: string | undefined;
    const turns: RelayTurn[] = [];
    for (const row of rows) {
      if (typeof row.sessionId === "string" && row.sessionId) {
        sessionId = row.sessionId;
      } else if (typeof row.session_id === "string" && row.session_id) {
        sessionId = row.session_id;
      }
      if (!cwd && typeof row.cwd === "string" && row.cwd) cwd = row.cwd;
      const turn = parseOpenClawEventObject(row);
      if (turn) turns.push(turn);
    }
    return { sessionId, title: "", cwd, turns };
  },
});

export const openclawSessionAdapter: HarnessSessionAdapter = {
  format: "sqlite",
  async listSessions(root, limit) {
    if (!root || !fs.existsSync(root)) return [];
    const dbPaths = await discoverOpenClawSqliteDbs(root);
    const sqliteSessions: RelaySessionSummary[] = [];
    for (const dbPath of dbPaths) {
      try {
        sqliteSessions.push(...queryOpenClawDbSessions(dbPath, limit));
      } catch {
        // Skip unreadable or non-matching SQLite files
      }
    }

    const legacySessions = await openclawJsonlFallbackAdapter.listSessions(root, limit);
    const byId = new Map<string, RelaySessionSummary>();
    for (const s of legacySessions) byId.set(s.sessionId, s);
    for (const s of sqliteSessions) byId.set(s.sessionId, s);

    return [...byId.values()].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
  },
  async extractSession(root, sessionId) {
    if (!root || !fs.existsSync(root)) return null;
    const dbPaths = await discoverOpenClawSqliteDbs(root);
    let bestUnfiltered: ExtractedRelaySession | null = null;

    for (const dbPath of dbPaths) {
      try {
        const extracted = extractOpenClawSessionFromDb(dbPath, sessionId);
        if (!extracted) continue;
        if (sessionId) return extracted;
        if (
          !bestUnfiltered ||
          extracted.session.mtimeMs > bestUnfiltered.session.mtimeMs
        ) {
          bestUnfiltered = extracted;
        }
      } catch {
        // Degrade gracefully to next DB / JSONL fallback
      }
    }

    if (bestUnfiltered) return bestUnfiltered;
    return openclawJsonlFallbackAdapter.extractSession(root, sessionId);
  },
};

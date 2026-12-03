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
  RelayEvent,
} from "./types.js";

function nativeEvent(data: unknown, turnStart: number, kind?: string): RelayEvent {
  const obj = data && typeof data === "object" ? data as Record<string, unknown> : {};
  return { kind: kind ?? String(obj.type ?? obj.role ?? "record"), data, turnStart };
}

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
  return parseNativeJsonl(await fsp.readFile(filePath, "utf8"));
}

function parseNativeJsonl(raw: string): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        rows.push(parsed as Record<string, unknown>);
      } else {
        rows.push({ type: "native-value", value: parsed });
      }
    } catch {
      // Preserve partial/corrupt records as evidence without treating them as chat.
      rows.push({ type: "unparsed-record", raw: line });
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
      events: (() => {
        let turnStart = 0;
        return rows.map((row) => {
          const count = options.parseRows(candidate, [row]).turns.length;
          const event = nativeEvent(row, count ? turnStart : Math.max(0, turnStart - 1));
          turnStart += count;
          return event;
        });
      })(),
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
}, events?: RelayEvent[], turnStart = 0): RelayTurn | null {
  let rawJson: string | null = null;
  if (typeof row.event_json === "string" && row.event_json) {
    rawJson = row.event_json;
  } else if (row.event_zstd instanceof Uint8Array && row.event_zstd.byteLength > 0) {
    try {
      rawJson = zlib.zstdDecompressSync(row.event_zstd).toString("utf8");
    } catch {
      events?.push(nativeEvent(row, turnStart, "unreadable-record"));
      return null;
    }
  }
  if (!rawJson) {
    events?.push(nativeEvent(row, turnStart, "unreadable-record"));
    return null;
  }
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    const turn = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parseOpenClawEventObject(parsed as Record<string, unknown>, typeof row.created_at === "number" ? row.created_at : undefined)
      : null;
    events?.push(nativeEvent(parsed, turn ? turnStart : Math.max(0, turnStart - 1)));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parseOpenClawEventObject(
      parsed as Record<string, unknown>,
      typeof row.created_at === "number" ? row.created_at : undefined,
    );
  } catch {
    events?.push(nativeEvent(rawJson, turnStart, "unreadable-record"));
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
    const events: RelayEvent[] = [];
    let sizeBytes = 0;
    for (const er of eventRows) {
      sizeBytes += Number(er.utf8_bytes) || 0;
      const turn = decodeOpenClawEventPayload(er, events, turns.length);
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
      events,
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

async function walkMatchingFiles(
  dir: string,
  maxDepth: number,
  matcher: (fullPath: string, name: string) => boolean,
): Promise<string[]> {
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
      } else if (entry.isFile() && matcher(fullPath, entry.name)) {
        results.push(fullPath);
      }
    }
  }

  await walk(dir, 0);
  return results;
}

function sqliteHasTable(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ? LIMIT 1")
    .get(tableName);
  return Boolean(row);
}

function sqliteTableColumns(db: DatabaseSync, tableName: string): Set<string> {
  const cols = new Set<string>();
  const rows = db.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name?: unknown }>;
  for (const r of rows) {
    if (typeof r.name === "string") cols.add(r.name);
  }
  return cols;
}

function toTimestampMs(val: unknown): number {
  if (typeof val === "number" && Number.isFinite(val)) {
    return val > 1e12 ? val : val > 1e9 ? val * 1000 : val;
  }
  if (typeof val === "string" && val.trim()) {
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed)) return parsed;
    const num = Number(val);
    if (Number.isFinite(num)) return toTimestampMs(num);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Cursor (globalStorage/state.vscdb -> cursorDiskKV)
// ---------------------------------------------------------------------------

interface CursorBubbleRow {
  type?: unknown;
  text?: unknown;
  richText?: unknown;
  createdAt?: unknown;
}

interface CursorComposerData {
  composerId?: unknown;
  name?: unknown;
  createdAt?: unknown;
  lastUpdatedAt?: unknown;
  fullConversationHeadersOnly?: Array<{ bubbleId?: unknown }>;
}

function resolveCursorDbPath(root: string): string | null {
  if (!root || !fs.existsSync(root)) return null;
  if (root.endsWith(".vscdb") || root.endsWith(".db")) {
    return fs.existsSync(root) ? root : null;
  }
  const direct = path.join(root, "state.vscdb");
  if (fs.existsSync(direct)) return direct;
  return null;
}

function loadCursorSessionsFromDb(dbPath: string): ExtractedRelaySession[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (!sqliteHasTable(db, "cursorDiskKV")) return [];
    const composerRows = db
      .prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'")
      .all() as Array<{ key?: unknown; value?: unknown }>;
    const bubbleRows = db
      .prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'bubbleId:%'")
      .all() as Array<{ key?: unknown; value?: unknown }>;

    const bubblesByComposer = new Map<string, Map<string, { rawKey: string; obj: CursorBubbleRow }>>();
    for (const row of bubbleRows) {
      if (typeof row.key !== "string" || typeof row.value !== "string") continue;
      const parts = row.key.split(":");
      const composerId = parts[1];
      const bubbleKey = parts.slice(2).join(":");
      if (!composerId || !bubbleKey) continue;
      let parsed: CursorBubbleRow;
      try {
        parsed = JSON.parse(row.value) as CursorBubbleRow;
      } catch {
        parsed = { type: -1, raw: row.value } as CursorBubbleRow;
      }
      let map = bubblesByComposer.get(composerId);
      if (!map) {
        map = new Map();
        bubblesByComposer.set(composerId, map);
      }
      map.set(bubbleKey, { rawKey: row.key, obj: parsed });
    }

    const composerMap = new Map<string, CursorComposerData>();
    for (const row of composerRows) {
      if (typeof row.key !== "string" || typeof row.value !== "string") continue;
      const composerId = row.key.slice("composerData:".length);
      if (!composerId) continue;
      try {
        composerMap.set(composerId, JSON.parse(row.value) as CursorComposerData);
      } catch {
        composerMap.set(composerId, { raw: row.value } as CursorComposerData);
      }
    }

    const allIds = new Set<string>([...composerMap.keys(), ...bubblesByComposer.keys()]);
    const extracted: ExtractedRelaySession[] = [];

    for (const composerId of allIds) {
      const bubbleMap = bubblesByComposer.get(composerId) ?? new Map<string, { rawKey: string; obj: CursorBubbleRow }>();
      const meta = composerMap.get(composerId);
      const orderedEntries: Array<{ rawKey: string; obj: CursorBubbleRow }> = [];
      const seenKeys = new Set<string>();

      if (Array.isArray(meta?.fullConversationHeadersOnly)) {
        for (const h of meta.fullConversationHeadersOnly) {
          const bid = typeof h?.bubbleId === "string" ? h.bubbleId : "";
          if (!bid) continue;
          const exact = bubbleMap.get(bid);
          if (exact) {
            seenKeys.add(exact.rawKey);
            orderedEntries.push(exact);
          }
          for (const entry of bubbleMap.values()) {
            if (!seenKeys.has(entry.rawKey) && entry.rawKey.startsWith(`bubbleId:${composerId}:${bid}/`)) {
              seenKeys.add(entry.rawKey);
              orderedEntries.push(entry);
            }
          }
        }
      }

      const remaining = [...bubbleMap.values()]
        .filter((e) => !seenKeys.has(e.rawKey))
        .sort((a, b) => toTimestampMs(a.obj.createdAt) - toTimestampMs(b.obj.createdAt));
      orderedEntries.push(...remaining);

      const turns: RelayTurn[] = [];
      const events: RelayEvent[] = meta ? [nativeEvent(meta, 0, "composer")] : [];
      let sizeBytes = 0;
      let latestBubbleMs = 0;

      for (const { obj, rawKey } of orderedEntries) {
        events.push(nativeEvent({ key: rawKey, ...obj }, (obj.type === 1 || obj.type === 2) && obj.text ? turns.length : Math.max(0, turns.length - 1), "bubble"));
        const role: "user" | "assistant" | null =
          obj.type === 1 ? "user" : obj.type === 2 ? "assistant" : null;
        if (!role) continue;
        const text =
          typeof obj.text === "string"
            ? sanitizeText(obj.text)
            : extractContentText(obj.text);
        if (!text) continue;
        sizeBytes += Buffer.byteLength(text, "utf8");
        const createdMs = toTimestampMs(obj.createdAt);
        if (createdMs > latestBubbleMs) latestBubbleMs = createdMs;
        turns.push({
          role,
          text,
          ...(typeof obj.createdAt === "string" && obj.createdAt
            ? { timestamp: obj.createdAt }
            : {}),
        });
      }

      if (events.length === 0) continue;

      const mtimeMs = Math.max(
        toTimestampMs(meta?.lastUpdatedAt),
        toTimestampMs(meta?.createdAt),
        latestBubbleMs,
      );
      const explicitTitle =
        typeof meta?.name === "string" && meta.name.trim() ? meta.name.trim() : "";

      extracted.push({
        session: {
          harness: "cursor",
          sessionId: composerId,
          title: explicitTitle || deriveTitle(turns, composerId),
          filePath: dbPath,
          updatedAt: new Date(mtimeMs || Date.now()).toISOString(),
          mtimeMs,
          turnCount: turns.length,
          sizeBytes,
        },
        turns,
        events,
      });
    }

    return extracted.sort((a, b) => b.session.mtimeMs - a.session.mtimeMs);
  } finally {
    db.close();
  }
}

export const cursorSessionAdapter: HarnessSessionAdapter = {
  format: "sqlite",
  async listSessions(root, limit) {
    const dbPath = resolveCursorDbPath(root);
    if (!dbPath) return [];
    try {
      return loadCursorSessionsFromDb(dbPath)
        .slice(0, limit)
        .map((e) => e.session);
    } catch {
      return [];
    }
  },
  async extractSession(root, sessionId) {
    const dbPath = resolveCursorDbPath(root);
    if (!dbPath) return null;
    try {
      const all = loadCursorSessionsFromDb(dbPath);
      if (all.length === 0) return null;
      if (!sessionId) return all[0];
      const wanted = sessionId.trim();
      return (
        all.find((e) => e.session.sessionId === wanted) ??
        all.find((e) => e.session.sessionId.includes(wanted)) ??
        null
      );
    } catch {
      return null;
    }
  },
};

// ---------------------------------------------------------------------------
// VS Code / Copilot (workspaceStorage/*/chatSessions/*.jsonl|*.json)
// ---------------------------------------------------------------------------

function parseVSCodeWorkspaceCwd(sessionFilePath: string): string | undefined {
  const dir = path.dirname(sessionFilePath);
  const wsDir = path.basename(dir) === "chatSessions" ? path.dirname(dir) : dir;
  const wsJson = path.join(wsDir, "workspace.json");
  if (!fs.existsSync(wsJson)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(wsJson, "utf8")) as {
      folder?: unknown;
      workspace?: unknown;
    };
    const uri =
      typeof parsed.folder === "string"
        ? parsed.folder
        : typeof parsed.workspace === "string"
          ? parsed.workspace
          : undefined;
    if (!uri) return undefined;
    if (uri.startsWith("file://")) {
      return decodeURIComponent(uri.slice("file://".length));
    }
    return uri;
  } catch {
    return undefined;
  }
}

function replayVSCodeSessionState(raw: string, isJsonl: boolean): Record<string, unknown> {
  if (!isJsonl) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }

  let state: Record<string, unknown> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let op: { kind?: unknown; k?: unknown; v?: unknown; i?: unknown };
    try {
      op = JSON.parse(trimmed) as { kind?: unknown; k?: unknown; v?: unknown; i?: unknown };
    } catch {
      continue;
    }

    if (op.kind === 0 && op.v && typeof op.v === "object" && !Array.isArray(op.v)) {
      state = op.v as Record<string, unknown>;
      continue;
    }

    if (!Array.isArray(op.k) || op.k.length === 0) continue;
    let cur: Record<string, unknown> = state;
    let validPath = true;
    for (let idx = 0; idx < op.k.length - 1; idx++) {
      const seg = String(op.k[idx]);
      if (seg === "__proto__" || seg === "constructor" || seg === "prototype") {
        validPath = false;
        break;
      }
      const next = cur[seg];
      if (!next || typeof next !== "object") {
        cur[seg] = {};
      }
      cur = cur[seg] as Record<string, unknown>;
    }
    if (!validPath) continue;

    const leaf = String(op.k[op.k.length - 1]);
    if (leaf === "__proto__" || leaf === "constructor" || leaf === "prototype") continue;

    if (op.kind === 1) {
      cur[leaf] = op.v;
    } else if (op.kind === 2) {
      const existing = cur[leaf];
      const items = Array.isArray(op.v) ? op.v : [];
      if (!Array.isArray(existing)) {
        cur[leaf] = [...items];
      } else if (typeof op.i === "number" && Number.isFinite(op.i)) {
        existing.splice(op.i, existing.length - op.i, ...items);
      } else {
        existing.push(...items);
      }
    }
  }
  return state;
}

function extractVSCodeResponseText(response: unknown): string {
  if (typeof response === "string") return sanitizeText(response);
  if (!Array.isArray(response)) return "";
  const chunks: string[] = [];
  for (const part of response) {
    if (typeof part === "string") {
      chunks.push(part);
      continue;
    }
    if (part && typeof part === "object") {
      const p = part as Record<string, unknown>;
      if (
        (p.kind === undefined || p.kind === "markdownContent") &&
        typeof p.value === "string"
      ) {
        chunks.push(p.value);
      } else if (p.kind === "markdownContent" && p.content && typeof p.content === "object") {
        const val = (p.content as Record<string, unknown>).value;
        if (typeof val === "string") chunks.push(val);
      }
    }
  }
  return sanitizeText(chunks.join(""));
}

async function parseVSCodeSessionFile(candidate: CandidateFile): Promise<ExtractedRelaySession> {
  const raw = await fsp.readFile(candidate.filePath, "utf8");
  const isJsonl = candidate.filePath.endsWith(".jsonl");
  const state = replayVSCodeSessionState(raw, isJsonl);
  const sessionId =
    typeof state.sessionId === "string" && state.sessionId.trim()
      ? state.sessionId.trim()
      : candidate.sessionHint;
  const title =
    typeof state.customTitle === "string" && state.customTitle.trim()
      ? state.customTitle.trim()
      : "";
  const cwd = parseVSCodeWorkspaceCwd(candidate.filePath);

  const turns: RelayTurn[] = [];
  const requests = Array.isArray(state.requests) ? state.requests : [];
  for (const req of requests) {
    if (!req || typeof req !== "object") continue;
    const r = req as Record<string, unknown>;
    const ts =
      typeof r.timestamp === "number" && Number.isFinite(r.timestamp)
        ? new Date(r.timestamp).toISOString()
        : undefined;
    const msgObj =
      r.message && typeof r.message === "object"
        ? (r.message as Record<string, unknown>)
        : undefined;
    const userText =
      typeof msgObj?.text === "string"
        ? sanitizeText(msgObj.text)
        : extractContentText(msgObj?.parts ?? r.message);
    if (userText) {
      turns.push({ role: "user", text: userText, ...(ts ? { timestamp: ts } : {}) });
    }

    const assistantText = extractVSCodeResponseText(r.response);
    if (assistantText) {
      turns.push({ role: "assistant", text: assistantText, ...(ts ? { timestamp: ts } : {}) });
    }
  }

  return {
    session: {
      harness: "vscode",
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
    events: isJsonl
      ? parseNativeJsonl(raw).map((row) => nativeEvent(row, 0, "session-journal"))
      : [nativeEvent(state, 0, "session-state")],
  };
}

async function discoverVSCodeSessionFiles(root: string): Promise<CandidateFile[]> {
  const files = await walkMatchingFiles(
    root,
    3,
    (fullPath, name) =>
      (name.endsWith(".jsonl") || name.endsWith(".json")) &&
      fullPath.split(path.sep).includes("chatSessions"),
  );
  return statCandidateFiles("vscode", files, (fp) =>
    path.basename(fp, fp.endsWith(".jsonl") ? ".jsonl" : ".json"),
  );
}

export const vscodeSessionAdapter: HarnessSessionAdapter = {
  format: "jsonl",
  async listSessions(root, limit) {
    if (!root || !fs.existsSync(root)) return [];
    const candidates = await discoverVSCodeSessionFiles(root);
    const sessions: RelaySessionSummary[] = [];
    const scanCap = Math.min(candidates.length, Math.max(limit * 4, 80));
    for (let i = 0; i < scanCap && sessions.length < limit; i++) {
      try {
        const parsed = await parseVSCodeSessionFile(candidates[i]);
        if (parsed.turns.length > 0) {
          sessions.push(parsed.session);
        }
      } catch {
        // skip corrupt session file
      }
    }
    return sessions;
  },
  async extractSession(root, sessionId) {
    if (!root || !fs.existsSync(root)) return null;
    const candidates = await discoverVSCodeSessionFiles(root);
    if (candidates.length === 0) return null;

    if (!sessionId) {
      for (const candidate of candidates) {
        const parsed = await parseVSCodeSessionFile(candidate);
        if (parsed.turns.length > 0) return parsed;
      }
      return parseVSCodeSessionFile(candidates[0]);
    }

    const wanted = sessionId.trim();
    const quick = candidates.find(
      (c) => c.sessionHint === wanted || c.sessionHint.includes(wanted),
    );
    if (quick) {
      const parsed = await parseVSCodeSessionFile(quick);
      if (
        parsed.session.sessionId === wanted ||
        parsed.session.sessionId.includes(wanted) ||
        quick.sessionHint.includes(wanted)
      ) {
        return parsed;
      }
    }

    for (const candidate of candidates) {
      const parsed = await parseVSCodeSessionFile(candidate);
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

// ---------------------------------------------------------------------------
// OpenCode (~/.local/share/opencode/opencode.db)
// ---------------------------------------------------------------------------

function resolveOpenCodeDbPath(root: string): string | null {
  if (!root || !fs.existsSync(root)) return null;
  if (root.endsWith(".db") || root.endsWith(".sqlite")) {
    return fs.existsSync(root) ? root : null;
  }
  const direct = path.join(root, "opencode.db");
  return fs.existsSync(direct) ? direct : null;
}

function queryOpenCodeSessions(dbPath: string, limit: number): RelaySessionSummary[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (!sqliteHasTable(db, "session") || !sqliteHasTable(db, "message")) return [];
    const sessCols = sqliteTableColumns(db, "session");
    const updatedCol = sessCols.has("time_updated")
      ? "time_updated"
      : sessCols.has("updated_at")
        ? "updated_at"
        : sessCols.has("time_created")
          ? "time_created"
          : "rowid";
    const dirCol = sessCols.has("directory") ? "directory" : "NULL";
    const titleCol = sessCols.has("title") ? "title" : "NULL";

    const rows = db
      .prepare(
        `SELECT s.id AS id, ${titleCol} AS title, ${dirCol} AS directory,
                s.${updatedCol} AS updated_val,
                (SELECT COUNT(*) FROM message m WHERE m.session_id = s.id) AS msg_count
         FROM session s
         ORDER BY s.${updatedCol} DESC
         LIMIT ?`,
      )
      .all(limit) as Array<{
      id?: unknown;
      title?: unknown;
      directory?: unknown;
      updated_val?: unknown;
      msg_count?: unknown;
    }>;

    const out: RelaySessionSummary[] = [];
    for (const r of rows) {
      if (typeof r.id !== "string" || !r.id) continue;
      const mtimeMs = toTimestampMs(r.updated_val);
      const title = typeof r.title === "string" && r.title.trim() ? r.title.trim() : r.id;
      out.push({
        harness: "opencode",
        sessionId: r.id,
        title,
        ...(typeof r.directory === "string" && r.directory ? { cwd: r.directory } : {}),
        filePath: dbPath,
        updatedAt: new Date(mtimeMs || Date.now()).toISOString(),
        mtimeMs,
        turnCount: Number(r.msg_count) || 0,
        sizeBytes: 0,
      });
    }
    return out;
  } finally {
    db.close();
  }
}

function extractOpenCodeSession(
  dbPath: string,
  sessionId?: string,
): ExtractedRelaySession | null {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (!sqliteHasTable(db, "session") || !sqliteHasTable(db, "message")) return null;
    const sessCols = sqliteTableColumns(db, "session");
    const msgCols = sqliteTableColumns(db, "message");
    const hasPart = sqliteHasTable(db, "part");
    const updatedCol = sessCols.has("time_updated")
      ? "time_updated"
      : sessCols.has("updated_at")
        ? "updated_at"
        : "rowid";
    const dirCol = sessCols.has("directory") ? "directory" : "NULL";
    const titleCol = sessCols.has("title") ? "title" : "NULL";

    let sessRow:
      | { id: string; title?: unknown; directory?: unknown; updated_val?: unknown }
      | undefined;
    if (!sessionId) {
      sessRow = db
        .prepare(
          `SELECT id, ${titleCol} AS title, ${dirCol} AS directory, ${updatedCol} AS updated_val
           FROM session ORDER BY ${updatedCol} DESC LIMIT 1`,
        )
        .get() as typeof sessRow;
    } else {
      const wanted = sessionId.trim();
      sessRow = db
        .prepare(
          `SELECT id, ${titleCol} AS title, ${dirCol} AS directory, ${updatedCol} AS updated_val
           FROM session WHERE id = ? OR instr(id, ?) > 0 ORDER BY ${updatedCol} DESC LIMIT 1`,
        )
        .get(wanted, wanted) as typeof sessRow;
    }
    if (!sessRow?.id) return null;

    const msgOrderCol = msgCols.has("time_created")
      ? "time_created"
      : msgCols.has("created_at")
        ? "created_at"
        : "rowid";
    const msgTimeSelect = msgCols.has("time_created")
      ? "time_created"
      : msgCols.has("created_at")
        ? "created_at"
        : "NULL";
    const msgRows = db
      .prepare(
        `SELECT *, ${msgTimeSelect} AS ts FROM message WHERE session_id = ? ORDER BY ${msgOrderCol} ASC`,
      )
      .all(sessRow.id) as Array<Record<string, unknown>>;

    const partsByMsg = new Map<string, string[]>();
    const nativeParts = new Map<string, unknown[]>();
    const orphanParts: unknown[] = [];
    const messageIds = new Set(msgRows.map((row) => row.id));
    if (hasPart) {
      const partCols = sqliteTableColumns(db, "part");
      const partOrder = partCols.has("time_created") ? "time_created" : "rowid";
      const partRows = db
        .prepare(`SELECT * FROM part WHERE session_id = ? ORDER BY ${partOrder} ASC`)
        .all(sessRow.id) as Array<{ message_id?: unknown; data?: unknown }>;
      for (const pr of partRows) {
        if (typeof pr.message_id !== "string" || !messageIds.has(pr.message_id)) {
          orphanParts.push(pr);
          continue;
        }
        const records = nativeParts.get(pr.message_id) ?? [];
        records.push(pr);
        nativeParts.set(pr.message_id, records);
        try {
          const parsed = JSON.parse(String(pr.data)) as { type?: unknown; text?: unknown };
          if ((parsed.type === undefined || parsed.type === "text") && typeof parsed.text === "string") {
            const list = partsByMsg.get(pr.message_id) ?? [];
            list.push(parsed.text);
            partsByMsg.set(pr.message_id, list);
          }
        } catch {
          // skip non-json part
        }
      }
    }

    const turns: RelayTurn[] = [];
    const events: RelayEvent[] = [];
    let sizeBytes = 0;
    for (const mr of msgRows) {
      const event = nativeEvent({ ...mr, parts: nativeParts.get(String(mr.id)) ?? [] }, turns.length, "message");
      events.push(event);
      let dataObj: Record<string, unknown> = {};
      if (typeof mr.data === "string") {
        try {
          dataObj = JSON.parse(mr.data) as Record<string, unknown>;
        } catch {
          dataObj = {};
        }
      }
      const roleRaw = (mr.role ?? dataObj.role) as string | undefined;
      if (roleRaw !== "user" && roleRaw !== "assistant") { event.turnStart = Math.max(0, turns.length - 1); continue; }

      const msgId = typeof mr.id === "string" ? mr.id : "";
      const joinedParts = msgId ? (partsByMsg.get(msgId) ?? []).join("\n") : "";
      const text = sanitizeText(
        joinedParts ||
          extractContentText(mr.content ?? dataObj.content ?? dataObj.text ?? ""),
      );
      if (!text) { event.turnStart = Math.max(0, turns.length - 1); continue; }

      sizeBytes += Buffer.byteLength(text, "utf8");
      const tsMs = toTimestampMs(mr.ts);
      turns.push({
        role: roleRaw,
        text,
        ...(tsMs > 0 ? { timestamp: new Date(tsMs).toISOString() } : {}),
      });
    }

    events.push(...orphanParts.map((part) => nativeEvent(part, Math.max(0, turns.length - 1), "orphan-part")));
    const mtimeMs = toTimestampMs(sessRow.updated_val);
    const title =
      typeof sessRow.title === "string" && sessRow.title.trim()
        ? sessRow.title.trim()
        : deriveTitle(turns, sessRow.id);

    return {
      session: {
        harness: "opencode",
        sessionId: sessRow.id,
        title,
        ...(typeof sessRow.directory === "string" && sessRow.directory
          ? { cwd: sessRow.directory }
          : {}),
        filePath: dbPath,
        updatedAt: new Date(mtimeMs || Date.now()).toISOString(),
        mtimeMs,
        turnCount: turns.length,
        sizeBytes,
      },
      turns,
      events,
    };
  } finally {
    db.close();
  }
}

export const opencodeSessionAdapter: HarnessSessionAdapter = {
  format: "sqlite",
  async listSessions(root, limit) {
    const dbPath = resolveOpenCodeDbPath(root);
    if (!dbPath) return [];
    try {
      return queryOpenCodeSessions(dbPath, limit);
    } catch {
      return [];
    }
  },
  async extractSession(root, sessionId) {
    const dbPath = resolveOpenCodeDbPath(root);
    if (!dbPath) return null;
    try {
      return extractOpenCodeSession(dbPath, sessionId);
    } catch {
      return null;
    }
  },
};

// ---------------------------------------------------------------------------

// Hermes Agent (~/.hermes/state.db + ~/.hermes/profiles/*/state.db)
// ---------------------------------------------------------------------------

async function discoverHermesDbs(root: string): Promise<string[]> {
  if (!root || !fs.existsSync(root)) return [];
  const dbs: string[] = [];
  const primary = path.join(root, "state.db");
  if (fs.existsSync(primary)) dbs.push(primary);
  const profilesDir = path.join(root, "profiles");
  if (fs.existsSync(profilesDir)) {
    try {
      const entries = await fsp.readdir(profilesDir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const pDb = path.join(profilesDir, ent.name, "state.db");
        if (fs.existsSync(pDb)) dbs.push(pDb);
      }
    } catch {
      // ignore
    }
  }
  return dbs;
}

function queryHermesSessionsFromDb(dbPath: string, limit: number): RelaySessionSummary[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (!sqliteHasTable(db, "sessions") || !sqliteHasTable(db, "messages")) return [];
    const sessCols = sqliteTableColumns(db, "sessions");
    const orderCol = sessCols.has("updated_at")
      ? "updated_at"
      : sessCols.has("started_at")
        ? "started_at"
        : sessCols.has("created_at")
          ? "created_at"
          : "rowid";
    const titleExpr = sessCols.has("title") ? "title" : "NULL";

    const rows = db
      .prepare(
        `SELECT s.id AS id, ${titleExpr} AS title, s.${orderCol} AS updated_val,
                (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS msg_count
         FROM sessions s
         ORDER BY s.${orderCol} DESC
         LIMIT ?`,
      )
      .all(limit) as Array<{
      id?: unknown;
      title?: unknown;
      updated_val?: unknown;
      msg_count?: unknown;
    }>;

    const out: RelaySessionSummary[] = [];
    for (const r of rows) {
      if (typeof r.id !== "string" || !r.id) continue;
      const mtimeMs = toTimestampMs(r.updated_val);
      out.push({
        harness: "hermes",
        sessionId: r.id,
        title: typeof r.title === "string" && r.title.trim() ? r.title.trim() : r.id,
        filePath: dbPath,
        updatedAt: new Date(mtimeMs || Date.now()).toISOString(),
        mtimeMs,
        turnCount: Number(r.msg_count) || 0,
        sizeBytes: 0,
      });
    }
    return out;
  } finally {
    db.close();
  }
}

function extractHermesSessionFromDb(
  dbPath: string,
  sessionId?: string,
): ExtractedRelaySession | null {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (!sqliteHasTable(db, "sessions") || !sqliteHasTable(db, "messages")) return null;
    const sessCols = sqliteTableColumns(db, "sessions");
    const msgCols = sqliteTableColumns(db, "messages");
    const orderCol = sessCols.has("updated_at")
      ? "updated_at"
      : sessCols.has("started_at")
        ? "started_at"
        : sessCols.has("created_at")
          ? "created_at"
          : "rowid";
    const titleExpr = sessCols.has("title") ? "title" : "NULL";

    let sessRow: { id?: unknown; title?: unknown; updated_val?: unknown } | undefined;
    if (!sessionId) {
      sessRow = db
        .prepare(`SELECT id, ${titleExpr} AS title, ${orderCol} AS updated_val FROM sessions ORDER BY ${orderCol} DESC LIMIT 1`)
        .get() as typeof sessRow;
    } else {
      const wanted = sessionId.trim();
      sessRow = db
        .prepare(`SELECT id, ${titleExpr} AS title, ${orderCol} AS updated_val FROM sessions WHERE id = ? OR instr(id, ?) > 0 ORDER BY ${orderCol} DESC LIMIT 1`)
        .get(wanted, wanted) as typeof sessRow;
    }
    if (typeof sessRow?.id !== "string" || !sessRow.id) return null;

    const tsCol = msgCols.has("timestamp")
      ? "timestamp"
      : msgCols.has("created_at")
        ? "created_at"
        : "NULL";
    const msgRows = db
      .prepare(`SELECT *, ${tsCol} AS ts FROM messages WHERE session_id = ? ORDER BY rowid ASC`)
      .all(sessRow.id) as Array<{ role?: unknown; content?: unknown; ts?: unknown }>;

    const turns: RelayTurn[] = [];
    const events: RelayEvent[] = [];
    let sizeBytes = 0;
    for (const mr of msgRows) {
      const event = nativeEvent(mr, turns.length);
      events.push(event);
      if (mr.role !== "user" && mr.role !== "assistant") { event.turnStart = Math.max(0, turns.length - 1); continue; }
      let parsedContent: unknown = mr.content;
      if (typeof parsedContent === "string" && (parsedContent.startsWith("[") || parsedContent.startsWith("{"))) {
        try {
          parsedContent = JSON.parse(parsedContent);
        } catch {
          // use raw string
        }
      }
      const text = extractContentText(parsedContent);
      if (!text) { event.turnStart = Math.max(0, turns.length - 1); continue; }
      sizeBytes += Buffer.byteLength(text, "utf8");
      const tsMs = toTimestampMs(mr.ts);
      turns.push({
        role: mr.role,
        text,
        ...(tsMs > 0 ? { timestamp: new Date(tsMs).toISOString() } : {}),
      });
    }

    const mtimeMs = toTimestampMs(sessRow.updated_val);
    const explicitTitle = typeof sessRow.title === "string" && sessRow.title.trim() ? sessRow.title.trim() : "";

    return {
      session: {
        harness: "hermes",
        sessionId: sessRow.id,
        title: explicitTitle || deriveTitle(turns, sessRow.id),
        filePath: dbPath,
        updatedAt: new Date(mtimeMs || Date.now()).toISOString(),
        mtimeMs,
        turnCount: turns.length,
        sizeBytes,
      },
      turns,
      events,
    };
  } finally {
    db.close();
  }
}

export const hermesSessionAdapter: HarnessSessionAdapter = {
  format: "sqlite",
  async listSessions(root, limit) {
    const dbPaths = await discoverHermesDbs(root);
    const sessions: RelaySessionSummary[] = [];
    for (const dbPath of dbPaths) {
      try {
        sessions.push(...queryHermesSessionsFromDb(dbPath, limit));
      } catch {
        // skip
      }
    }
    return sessions.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
  },
  async extractSession(root, sessionId) {
    const dbPaths = await discoverHermesDbs(root);
    let best: ExtractedRelaySession | null = null;
    for (const dbPath of dbPaths) {
      try {
        const extracted = extractHermesSessionFromDb(dbPath, sessionId);
        if (!extracted) continue;
        if (sessionId) return extracted;
        if (!best || extracted.session.mtimeMs > best.session.mtimeMs) {
          best = extracted;
        }
      } catch {
        // skip
      }
    }
    return best;
  },
};

// ---------------------------------------------------------------------------

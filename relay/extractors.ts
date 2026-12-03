import os from "node:os";
import {
  getHarnessAdapter,
  listHarnessAdapters,
  listSessionAdapters,
  normalizeHarnessId,
} from "../harnesses/registry.js";
import {
  HARNESS_IDS,
  type ExtractedRelaySession,
  type RelayHarness,
  type RelaySessionRoots,
  type RelaySessionSummary,
  type RelayTurn,
} from "../harnesses/types.js";

export const RELAY_HARNESSES = HARNESS_IDS;
export type {
  ExtractedRelaySession,
  RelayHarness,
  RelaySessionRoots,
  RelaySessionSummary,
  RelayTurn,
};

export function normalizeRelayHarness(input: string): RelayHarness {
  const id = normalizeHarnessId(input);
  const adapter = getHarnessAdapter(id);
  if (adapter?.sessions || (RELAY_HARNESSES as readonly string[]).includes(id)) {
    return id as RelayHarness;
  }
  throw new Error(
    `Unknown harness "${input}". Expected one of: ${RELAY_HARNESSES.join(", ")} (or agy).`,
  );
}

export function defaultRelaySessionRoots(
  overrides?: RelaySessionRoots,
): Record<string, string> {
  if (overrides) {
    const explicit: Record<string, string> = {};
    for (const [key, val] of Object.entries(overrides)) {
      if (typeof val === "string" && val.length > 0) {
        explicit[key] = val;
      }
    }
    return explicit;
  }
  const home = os.homedir();
  const roots: Record<string, string> = {};
  for (const adapter of listHarnessAdapters()) {
    const resolved = adapter.defaultSessionRoot?.(home);
    if (resolved) {
      roots[adapter.id] = resolved;
    }
  }
  return roots;
}

export async function listNativeSessions(options?: {
  harness?: RelayHarness | "all";
  limit?: number;
  roots?: RelaySessionRoots;
}): Promise<RelaySessionSummary[]> {
  const roots = defaultRelaySessionRoots(options?.roots);
  const limit = Math.max(1, Math.min(options?.limit ?? 20, 100));

  const adapters =
    options?.harness && options.harness !== "all"
      ? (() => {
          const adapter = getHarnessAdapter(options.harness);
          return adapter?.sessions ? [adapter as typeof adapter & { sessions: NonNullable<typeof adapter.sessions> }] : [];
        })()
      : listSessionAdapters();

  const perHarness = await Promise.all(
    adapters.map(async (adapter) => {
      const root = roots[adapter.id];
      if (!root) return [];
      return adapter.sessions.listSessions(root, limit);
    }),
  );

  return perHarness
    .flat()
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, limit);
}

export async function extractSessionTurns(
  harness: RelayHarness,
  sessionId?: string,
  rootsOverride?: RelaySessionRoots,
): Promise<ExtractedRelaySession> {
  const roots = defaultRelaySessionRoots(rootsOverride);
  const adapter = getHarnessAdapter(harness);
  const root = roots[harness];
  if (!adapter?.sessions || !root) {
    throw new Error(`No native sessions found for harness "${harness}".`);
  }

  const extracted = await adapter.sessions.extractSession(root, sessionId);
  if (!extracted) {
    throw new Error(
      sessionId
        ? `Session "${sessionId}" not found for harness "${harness}".`
        : `No native sessions found for harness "${harness}".`,
    );
  }
  return extracted;
}

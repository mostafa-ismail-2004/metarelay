import { useCallback, useEffect, useMemo, useState } from "react";
import { Icon } from "./Icons";
import { MarkdownPreview } from "./MarkdownPreview";
import {
  ApiError,
  metaRelayApi,
  type HarnessHealthReport,
  type HarnessHealthStatus,
  type NativeCompactionHarnessId,
  type RelayConfig,
  type RelayExtractResult,
  type RelayHarness,
  type RelayMode,
  type RelaySessionSummary,
} from "../lib/api";

const SOURCE_FILTERS: Array<{ id: RelayHarness | "all"; label: string }> = [
  { id: "all", label: "All" },
  { id: "codex", label: "Codex" },
  { id: "claude", label: "Claude" },
  { id: "openclaw", label: "OpenClaw" },
  { id: "antigravity", label: "Antigravity" },
];

const HARNESS_DISPLAY_NAMES: Record<RelayHarness, string> = {
  codex: "Codex CLI",
  claude: "Claude Code",
  openclaw: "OpenClaw",
  antigravity: "Antigravity",
};

function formatRelativeTime(timestampMsOrIso: number | string): string {
  const ms =
    typeof timestampMsOrIso === "number"
      ? timestampMsOrIso
      : Date.parse(timestampMsOrIso);
  if (!Number.isFinite(ms)) return String(timestampMsOrIso);
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "Just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  return new Date(ms).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
}

function formatClockTime(iso?: string): string {
  if (!iso) return "Not checked yet";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Date(parsed).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatCooldownRemaining(cooldownUntil: string | undefined, nowMs: number): string {
  if (!cooldownUntil) return "";
  const untilMs = Date.parse(cooldownUntil);
  if (!Number.isFinite(untilMs)) return "";
  const remainingSec = Math.max(0, Math.ceil((untilMs - nowMs) / 1000));
  if (remainingSec <= 0) return "Expired";
  const m = Math.floor(remainingSec / 60);
  const s = remainingSec % 60;
  return m > 0 ? `${m}m ${String(s).padStart(2, "0")}s` : `${s}s`;
}

function formatShortId(id: string): string {
  if (id.length <= 16) return id;
  return `${id.slice(0, 8)}…${id.slice(-6)}`;
}

function healthStatusLabel(status: HarnessHealthStatus): string {
  switch (status) {
    case "ready":
      return "Ready";
    case "auth_required":
      return "Auth Required";
    case "quota_exhausted":
      return "Quota Cooldown";
    case "not_installed":
      return "Not Installed";
    case "error":
      return "Error";
  }
}

function healthStatusClass(status: HarnessHealthStatus): string {
  switch (status) {
    case "ready":
      return "relay-status-badge relay-status--ready";
    case "auth_required":
      return "relay-status-badge relay-status--auth";
    case "quota_exhausted":
    case "error":
      return "relay-status-badge relay-status--quota";
    case "not_installed":
      return "relay-status-badge relay-status--missing";
  }
}

function healthRowClass(status: HarnessHealthStatus): string {
  switch (status) {
    case "ready":
      return "relay-readiness-row relay-readiness-row--ready";
    case "auth_required":
      return "relay-readiness-row relay-readiness-row--auth";
    case "quota_exhausted":
    case "error":
      return "relay-readiness-row relay-readiness-row--quota";
    default:
      return "relay-readiness-row";
  }
}

export function RelayView({ onToast }: { onToast: (msg: string) => void }) {
  // Preferences & live harness readiness
  const [savedConfig, setSavedConfig] = useState<RelayConfig>({
    mode: "raw",
    keepRecentTurns: 4,
    maxRawChars: 48000,
  });
  const [keepTurnsInput, setKeepTurnsInput] = useState("4");
  const [maxCharsInput, setMaxCharsInput] = useState("48000");
  const [savingConfig, setSavingConfig] = useState(false);

  const [harnesses, setHarnesses] = useState<HarnessHealthReport[]>([]);
  const [probingHarnesses, setProbingHarnesses] = useState(true);
  const [resettingId, setResettingId] = useState<NativeCompactionHarnessId | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Native sessions catalog
  const [sessions, setSessions] = useState<RelaySessionSummary[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<RelayHarness | "all">("all");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  // Context extraction & output
  const [extractMode, setExtractMode] = useState<RelayMode>("raw");
  const [compactionHarness, setCompactionHarness] = useState<NativeCompactionHarnessId | "">("");
  const [compactionModel, setCompactionModel] = useState("");
  const [extracting, setExtracting] = useState(false);
  const [extractError, setExtractError] = useState<string | null>(null);
  const [extractResult, setExtractResult] = useState<RelayExtractResult | null>(null);
  const [outputTab, setOutputTab] = useState<"preview" | "raw">("preview");

  const sessionKey = (s: RelaySessionSummary) => `${s.harness}:${s.sessionId}`;

  const applyHarnesses = useCallback((reports: HarnessHealthReport[]) => {
    setHarnesses(reports);
    setCompactionHarness((prev) => {
      if (!prev) return "";
      const match = reports.find((h) => h.id === prev);
      if (!match || match.status !== "ready") {
        setCompactionModel("");
        return "";
      }
      return prev;
    });
  }, []);

  const refreshHarnesses = useCallback(
    async (notify = false) => {
      setProbingHarnesses(true);
      try {
        const res = await metaRelayApi.getRelayHarnesses();
        applyHarnesses(res.harnesses);
        if (notify) {
          const readyCount = res.harnesses.filter((h) => h.status === "ready").length;
          onToast(`Probed native harnesses (${readyCount}/${res.harnesses.length} ready)`);
        }
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        setProbingHarnesses(false);
      }
    },
    [applyHarnesses, onToast],
  );

  const refreshSessions = useCallback(
    async (notify = false) => {
      setLoadingSessions(true);
      try {
        const res = await metaRelayApi.listRelaySessions({ harness: "all", limit: 150 });
        setSessions(res.sessions);
        setSelectedKey((prev) => {
          if (prev && res.sessions.some((s) => `${s.harness}:${s.sessionId}` === prev)) {
            return prev;
          }
          return res.sessions[0] ? `${res.sessions[0].harness}:${res.sessions[0].sessionId}` : null;
        });
        setLoadError(null);
        if (notify) {
          onToast(`Loaded ${res.sessions.length} native session${res.sessions.length === 1 ? "" : "s"}`);
        }
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingSessions(false);
      }
    },
    [onToast],
  );

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const [healthRes, cfgRes, sessRes] = await Promise.all([
          metaRelayApi.getRelayHarnesses(),
          metaRelayApi.getRelayConfig(),
          metaRelayApi.listRelaySessions({ harness: "all", limit: 150 }),
        ]);
        if (!active) return;
        applyHarnesses(healthRes.harnesses);
        setSavedConfig(cfgRes.relay);
        setKeepTurnsInput(String(cfgRes.relay.keepRecentTurns));
        setMaxCharsInput(String(cfgRes.relay.maxRawChars));
        setExtractMode(cfgRes.relay.mode);
        setSessions(sessRes.sessions);
        if (sessRes.sessions[0]) {
          setSelectedKey(`${sessRes.sessions[0].harness}:${sessRes.sessions[0].sessionId}`);
        }
        setLoadError(null);
      } catch (err) {
        if (!active) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        if (active) {
          setProbingHarnesses(false);
          setLoadingSessions(false);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [applyHarnesses]);

  const hasActiveCooldown = useMemo(
    () => harnesses.some((h) => h.status === "quota_exhausted" && h.cooldownUntil),
    [harnesses],
  );

  useEffect(() => {
    if (!hasActiveCooldown) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveCooldown]);

  // Validation for numeric preferences (matches mcp/config.ts Zod constraints)
  const parsedKeepTurns = Number(keepTurnsInput.trim());
  const keepTurnsError =
    !Number.isInteger(parsedKeepTurns) || parsedKeepTurns < 0 || parsedKeepTurns > 20
      ? "Enter an integer between 0 and 20"
      : null;

  const parsedMaxChars = Number(maxCharsInput.trim());
  const maxCharsError =
    !Number.isInteger(parsedMaxChars) || parsedMaxChars < 2000 || parsedMaxChars > 500000
      ? "Enter an integer between 2000 and 500000"
      : null;

  const prefsDirty =
    keepTurnsInput.trim() !== String(savedConfig.keepRecentTurns) ||
    maxCharsInput.trim() !== String(savedConfig.maxRawChars);

  async function handleModeToggle(nextMode: RelayMode) {
    setExtractMode(nextMode);
    if (nextMode === savedConfig.mode) return;
    setSavingConfig(true);
    try {
      const res = await metaRelayApi.updateRelayConfig({ mode: nextMode });
      setSavedConfig(res.relay);
      onToast(
        `Saved default relay mode: ${res.relay.mode === "raw" ? "Raw Verbatim" : "AI Compact"}`,
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingConfig(false);
    }
  }

  async function handleSaveNumericPrefs() {
    if (keepTurnsError || maxCharsError || !prefsDirty) return;
    setSavingConfig(true);
    try {
      const res = await metaRelayApi.updateRelayConfig({
        keepRecentTurns: parsedKeepTurns,
        maxRawChars: parsedMaxChars,
      });
      setSavedConfig(res.relay);
      setKeepTurnsInput(String(res.relay.keepRecentTurns));
      setMaxCharsInput(String(res.relay.maxRawChars));
      onToast("Saved relay preferences to ~/metarelay/config.yml");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingConfig(false);
    }
  }

  async function handleResetHarness(id: NativeCompactionHarnessId) {
    setResettingId(id);
    try {
      const res = await metaRelayApi.resetRelayHarness(id);
      applyHarnesses(res.harnesses);
      onToast(`${res.harness?.label ?? id} re-checked`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setResettingId(null);
    }
  }

  const countsBySource = useMemo(() => {
    const counts: Record<RelayHarness | "all", number> = {
      all: sessions.length,
      codex: 0,
      claude: 0,
      openclaw: 0,
      antigravity: 0,
    };
    for (const s of sessions) {
      counts[s.harness] = (counts[s.harness] ?? 0) + 1;
    }
    return counts;
  }, [sessions]);

  const activeSourceCount = useMemo(() => {
    let n = 0;
    if (countsBySource.codex > 0) n++;
    if (countsBySource.claude > 0) n++;
    if (countsBySource.openclaw > 0) n++;
    if (countsBySource.antigravity > 0) n++;
    return n;
  }, [countsBySource]);

  const filteredSessions = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return sessions.filter((s) => {
      if (sourceFilter !== "all" && s.harness !== sourceFilter) return false;
      if (!needle) return true;
      return (
        s.title.toLowerCase().includes(needle) ||
        s.sessionId.toLowerCase().includes(needle) ||
        (s.cwd ?? "").toLowerCase().includes(needle) ||
        s.harness.toLowerCase().includes(needle)
      );
    });
  }, [sessions, sourceFilter, query]);

  const selectedSession = useMemo(
    () => sessions.find((s) => sessionKey(s) === selectedKey) ?? null,
    [sessions, selectedKey],
  );

  const readyHarnesses = useMemo(
    () => harnesses.filter((h) => h.status === "ready"),
    [harnesses],
  );

  const selectedReadyHarness = useMemo(
    () => harnesses.find((h) => h.id === compactionHarness && h.status === "ready") ?? null,
    [harnesses, compactionHarness],
  );

  const checkedAtLabel = harnesses[0]?.checkedAt
    ? formatClockTime(harnesses[0].checkedAt)
    : probingHarnesses
      ? "Probing…"
      : "—";

  function handleSelectSession(session: RelaySessionSummary) {
    const nextKey = sessionKey(session);
    if (nextKey === selectedKey) return;
    setSelectedKey(nextKey);
    setExtractError(null);
    setExtractResult(null);
  }

  function handleSelectCompactionHarness(report: HarnessHealthReport) {
    if (report.status !== "ready") return;
    setCompactionHarness(report.id);
    setCompactionModel("");
    setExtractError(null);
  }

  async function handleExtract() {
    if (!selectedSession) return;
    if (extractMode === "compact" && !selectedReadyHarness) {
      setExtractError("Select a ready native harness before running AI compaction.");
      return;
    }

    setExtracting(true);
    setExtractError(null);
    try {
      const result = await metaRelayApi.extractRelaySession({
        harness: selectedSession.harness,
        sessionId: selectedSession.sessionId,
        mode: extractMode,
        ...(extractMode === "compact" && selectedReadyHarness
          ? {
              compactionHarness: selectedReadyHarness.id,
              ...(compactionModel.trim() ? { compactionModel: compactionModel.trim() } : {}),
            }
          : {}),
      });
      setExtractResult(result);
      onToast(
        result.cached
          ? "Loaded cached compacted context"
          : `Extracted ${result.turnCount} turns (${result.charCount.toLocaleString()} chars)`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setExtractError(msg);
      if (
        (err instanceof ApiError && err.status === 503) ||
        /quota|auth|rate_limit|429|401|cooldown|unavailable/i.test(msg)
      ) {
        void refreshHarnesses(false);
      }
    } finally {
      setExtracting(false);
    }
  }

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      onToast(`${label} copied to clipboard`);
    } catch {
      onToast(`Could not copy ${label.toLowerCase()}`);
    }
  }

  const cliCommand = selectedSession
    ? [
        "metarelay relay extract",
        selectedSession.harness,
        selectedSession.sessionId,
        extractMode === "compact" ? "--mode compact" : "--mode raw",
        extractMode === "compact" && selectedReadyHarness
          ? `--compaction-harness ${selectedReadyHarness.id}`
          : "",
        extractMode === "compact" && selectedReadyHarness && compactionModel.trim()
          ? `--compaction-model ${compactionModel.trim()}`
          : "",
      ]
        .filter(Boolean)
        .join(" ")
    : "metarelay relay list";

  const extractDisabled =
    !selectedSession ||
    extracting ||
    (extractMode === "compact" && !selectedReadyHarness);

  return (
    <section id="relay" className="relay-page">
      {/* Page Heading */}
      <div className="page-heading">
        <div>
          <h1>Session Relay</h1>
          <p>
            Extract raw verbatim or AI-compacted context from native sessions and pick up in any
            harness.
          </p>
        </div>
        <div className="ws-inline">
          <button
            type="button"
            className={`button ${probingHarnesses ? "relay-busy" : ""}`}
            disabled={probingHarnesses}
            onClick={() => void refreshHarnesses(true)}
          >
            <Icon name="reconnect" />
            {probingHarnesses ? "Probing Harnesses…" : "Re-check Harnesses"}
          </button>
          <button
            type="button"
            className={`button ${loadingSessions ? "relay-busy" : ""}`}
            disabled={loadingSessions}
            onClick={() => void refreshSessions(true)}
          >
            <Icon name="reconnect" />
            {loadingSessions ? "Scanning…" : "Refresh Sessions"}
          </button>
        </div>
      </div>

      {loadError && (
        <div className="error-summary" role="alert">
          {loadError}
        </div>
      )}

      {/* Top Metrics Strip */}
      <div className="metrics" aria-live="polite">
        <div className="metric">
          <div className="metric-top">
            Discovered Sessions
            <span className="metric-icon">
              <Icon name="chat" />
            </span>
          </div>
          <strong>{sessions.length}</strong>
          <small>
            Across {activeSourceCount} active harness{activeSourceCount === 1 ? "" : "es"}
          </small>
        </div>

        <div className="metric">
          <div className="metric-top">
            Saved Default Mode
            <span className="metric-icon">
              <Icon name="sliders" />
            </span>
          </div>
          <strong>{savedConfig.mode === "raw" ? "Raw Verbatim" : "AI Compact"}</strong>
          <small>
            Keep {savedConfig.keepRecentTurns} turns ·{" "}
            {Math.round(savedConfig.maxRawChars / 1000)}k max chars
          </small>
        </div>

        <div className="metric">
          <div className="metric-top">
            Ready Compaction Harnesses
            <span className="metric-icon">
              <Icon name="terminal" />
            </span>
          </div>
          <strong>
            {readyHarnesses.length} / {harnesses.length || 3}
          </strong>
          <small>
            {readyHarnesses.length > 0
              ? readyHarnesses.map((h) => h.label).join(", ")
              : "None ready (Raw Verbatim always works)"}
          </small>
        </div>
      </div>

      {/* Saved Preferences & Native Compaction Harnesses Readiness */}
      <div className="relay-setup-grid">
        {/* Saved Relay Preferences */}
        <article className="panel">
          <div className="panel-head">
            <div className="ws-inline">
              <span className="ws-square">
                <Icon name="sliders" />
              </span>
              <h2>Saved Relay Preferences</h2>
            </div>
            <span className="relay-path-pill">~/metarelay/config.yml</span>
          </div>

          <div className="ws-panel-body relay-prefs-body">
            <div>
              <span className="relay-field-label" id="relay-pref-mode-label">
                Default Extraction Mode
              </span>
              <div
                className="relay-segmented relay-segmented--full"
                role="group"
                aria-labelledby="relay-pref-mode-label"
              >
                <button
                  type="button"
                  className={`relay-segmented-btn ${savedConfig.mode === "raw" ? "is-active" : ""}`}
                  aria-pressed={savedConfig.mode === "raw"}
                  disabled={savingConfig}
                  onClick={() => void handleModeToggle("raw")}
                >
                  <Icon name="file" />
                  Raw Verbatim
                </button>
                <button
                  type="button"
                  className={`relay-segmented-btn ${savedConfig.mode === "compact" ? "is-active" : ""}`}
                  aria-pressed={savedConfig.mode === "compact"}
                  disabled={savingConfig}
                  onClick={() => void handleModeToggle("compact")}
                >
                  <Icon name="zap" />
                  AI Compact
                </button>
              </div>
            </div>

            <div className="relay-form-2">
              <label className="field">
                Keep Recent Turns
                <input
                  type="number"
                  min={0}
                  max={20}
                  step={1}
                  value={keepTurnsInput}
                  onChange={(e) => setKeepTurnsInput(e.target.value)}
                />
                {keepTurnsError && <span className="error-text">{keepTurnsError}</span>}
              </label>

              <label className="field">
                Max Raw Chars
                <input
                  type="number"
                  min={2000}
                  max={500000}
                  step={1000}
                  value={maxCharsInput}
                  onChange={(e) => setMaxCharsInput(e.target.value)}
                />
                {maxCharsError && <span className="error-text">{maxCharsError}</span>}
              </label>
            </div>

            <div className="relay-prefs-footer">
              <div className="ws-inline">
                {prefsDirty ? (
                  <span className="badge ws-badge-amber">Unsaved numeric edits</span>
                ) : (
                  <span className="hint" style={{ marginTop: 0 }}>
                    Persisted across restarts &amp; CLI
                  </span>
                )}
              </div>
              <button
                type="button"
                className="button primary"
                disabled={savingConfig || !prefsDirty || !!keepTurnsError || !!maxCharsError}
                onClick={() => void handleSaveNumericPrefs()}
              >
                <Icon name="save" />
                {savingConfig ? "Saving…" : "Save"}
              </button>
            </div>
          </div>
        </article>

        {/* Native Compaction Harnesses Readiness Strip */}
        <article className="panel">
          <div className="panel-head">
            <div>
              <h2>Native Compaction Harnesses</h2>
              <p>Live auth &amp; quota check on native CLI providers (wrapper harnesses excluded)</p>
            </div>
            <span className="ws-row-meta">Checked {checkedAtLabel}</span>
          </div>

          <div className="ws-panel-body relay-readiness-list">
            {harnesses.length === 0 ? (
              <p className="muted">
                {probingHarnesses
                  ? "Probing installed native harnesses…"
                  : "No native compaction harness reports loaded."}
              </p>
            ) : (
              harnesses.map((h) => {
                const cooldownRem =
                  h.status === "quota_exhausted"
                    ? formatCooldownRemaining(h.cooldownUntil, nowMs)
                    : "";
                return (
                  <div key={h.id} className={healthRowClass(h.status)}>
                    <div className="relay-readiness-left">
                      <div className="relay-readiness-title">
                        <strong>{h.label}</strong>
                        <span className="ws-tag">{h.provider}</span>
                      </div>
                      <div className="relay-readiness-sub">
                        {h.status === "ready" ? (
                          <span>
                            {h.models.length > 0
                              ? `${h.models.length} model${h.models.length === 1 ? "" : "s"} detected`
                              : "Authenticated & ready (default CLI model)"}
                          </span>
                        ) : (
                          <span>
                            {h.reason ?? healthStatusLabel(h.status)}
                            {h.fixHint ? ` — ${h.fixHint}` : ""}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="relay-readiness-right">
                      <span className={healthStatusClass(h.status)}>
                        {h.status === "quota_exhausted" && cooldownRem
                          ? `Cooldown (${cooldownRem})`
                          : healthStatusLabel(h.status)}
                      </span>
                      {h.status === "quota_exhausted" && (
                        <button
                          type="button"
                          className="button relay-reset-btn"
                          disabled={resettingId === h.id}
                          onClick={() => void handleResetHarness(h.id)}
                        >
                          {resettingId === h.id ? "Resetting…" : "Reset"}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </article>
      </div>

      {/* Master-Detail Session Catalog + Extractor */}
      <div className="relay-workspace-split">
        {/* Left — Native Sessions Catalog */}
        <section className="panel relay-catalog-panel" aria-label="Native Sessions Catalog">
          <div className="panel-head">
            <h2>Native Sessions</h2>
            <span className="count">{filteredSessions.length} shown</span>
          </div>

          <div className="relay-catalog-controls">
            <div className="search">
              <Icon name="search" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search title, session ID, cwd…"
                aria-label="Search native sessions"
              />
            </div>

            <div className="ws-filter-group" role="group" aria-label="Filter sessions by harness">
              {SOURCE_FILTERS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  className="ws-pill"
                  aria-pressed={sourceFilter === f.id}
                  onClick={() => setSourceFilter(f.id)}
                >
                  <span>{f.label}</span>
                  <span className="relay-pill-count">{countsBySource[f.id]}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="relay-session-list">
            {loadingSessions && sessions.length === 0 ? (
              <div className="empty">Scanning local native session stores…</div>
            ) : filteredSessions.length === 0 ? (
              <div className="empty">
                <p>No native sessions matched your current filter.</p>
                {(query || sourceFilter !== "all") && (
                  <button
                    type="button"
                    className="button"
                    style={{ marginTop: 10 }}
                    onClick={() => {
                      setQuery("");
                      setSourceFilter("all");
                    }}
                  >
                    Reset Filters
                  </button>
                )}
              </div>
            ) : (
              filteredSessions.map((s) => {
                const selected = sessionKey(s) === selectedKey;
                return (
                  <button
                    key={sessionKey(s)}
                    type="button"
                    className={`relay-session-row ${selected ? "is-selected" : ""}`}
                    onClick={() => handleSelectSession(s)}
                  >
                    <div className="relay-session-top">
                      <div className="ws-inline" style={{ gap: 6 }}>
                        <span className={`relay-harness-badge relay-harness--${s.harness}`}>
                          {HARNESS_DISPLAY_NAMES[s.harness]}
                        </span>
                        <span className="ws-tag">{s.turnCount} turns</span>
                      </div>
                      <span className="ws-row-meta">{formatRelativeTime(s.mtimeMs)}</span>
                    </div>

                    <strong className="relay-session-title ws-clamp-2">{s.title}</strong>

                    <div className="relay-session-meta">
                      <span className="relay-session-cwd">{s.cwd ?? s.filePath}</span>
                      <code className="relay-session-id">{formatShortId(s.sessionId)}</code>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </section>

        {/* Right — Context Extractor & Output Preview */}
        <section className="panel relay-extractor-panel" aria-label="Context Extractor">
          {!selectedSession ? (
            <div className="empty" style={{ margin: 24 }}>
              Select a native session from the catalog to extract its context.
            </div>
          ) : (
            <>
              <div className="relay-detail-header">
                <div className="ws-row-top">
                  <div className="ws-inline" style={{ gap: 6 }}>
                    <span
                      className={`relay-harness-badge relay-harness--${selectedSession.harness}`}
                    >
                      {HARNESS_DISPLAY_NAMES[selectedSession.harness]}
                    </span>
                    <span className="ws-tag">{selectedSession.turnCount} turns</span>
                  </div>
                  <span className="ws-row-meta">
                    Updated {formatRelativeTime(selectedSession.mtimeMs)}
                  </span>
                </div>

                <h2>{selectedSession.title}</h2>

                <div className="relay-detail-meta-bar">
                  <div className="relay-detail-meta-item">
                    <span className="relay-detail-meta-label">SESSION ID</span>
                    <code>{selectedSession.sessionId}</code>
                    <button
                      type="button"
                      className="relay-micro-copy"
                      title="Copy session ID"
                      aria-label="Copy session ID"
                      onClick={() => void copyText(selectedSession.sessionId, "Session ID")}
                    >
                      <Icon name="copy" />
                    </button>
                  </div>
                  {selectedSession.cwd && (
                    <div className="relay-detail-meta-item">
                      <span className="relay-detail-meta-label">CWD</span>
                      <code>{selectedSession.cwd}</code>
                    </div>
                  )}
                </div>
              </div>

              <div className="relay-extractor-controls">
                <div className="relay-control-row">
                  <div>
                    <div className="relay-control-title">Extraction Mode</div>
                    <div className="hint" style={{ marginTop: 2 }}>
                      Choose raw verbatim transcript or explicit native CLI compaction.
                    </div>
                  </div>
                  <div className="relay-segmented" role="group" aria-label="Session extraction mode">
                    <button
                      type="button"
                      className={`relay-segmented-btn ${extractMode === "raw" ? "is-active" : ""}`}
                      aria-pressed={extractMode === "raw"}
                      onClick={() => {
                        setExtractMode("raw");
                        setExtractError(null);
                      }}
                    >
                      Raw Verbatim
                    </button>
                    <button
                      type="button"
                      className={`relay-segmented-btn ${extractMode === "compact" ? "is-active" : ""}`}
                      aria-pressed={extractMode === "compact"}
                      onClick={() => {
                        setExtractMode("compact");
                        setExtractError(null);
                      }}
                    >
                      AI Compact
                    </button>
                  </div>
                </div>

                {extractMode === "compact" && (
                  <div className="relay-compact-box">
                    <div>
                      <div className="relay-control-title">Explicit Compaction Harness</div>
                      <div className="hint" style={{ marginTop: 2 }}>
                        Select a ready native harness each time. Unavailable, unauthenticated, or
                        quota-exhausted harnesses are locked with their live reason.
                      </div>
                    </div>

                    <div
                      className="relay-picker-grid"
                      role="group"
                      aria-label="Select compaction harness"
                    >
                      {harnesses.map((h) => {
                        const ready = h.status === "ready";
                        const selected = ready && compactionHarness === h.id;
                        return (
                          <button
                            key={h.id}
                            type="button"
                            disabled={!ready}
                            className={`relay-picker-card ${selected ? "is-selected" : ""}`}
                            aria-pressed={selected}
                            onClick={() => handleSelectCompactionHarness(h)}
                          >
                            <div className="relay-picker-top">
                              <div>
                                <div className="relay-picker-name">{h.label}</div>
                                <div className="relay-picker-vendor">{h.provider}</div>
                              </div>
                              <span className="relay-picker-check" aria-hidden="true">
                                {selected && <Icon name="check" />}
                              </span>
                            </div>

                            <div className="ws-inline" style={{ justifyContent: "space-between" }}>
                              <span className={healthStatusClass(h.status)}>
                                {healthStatusLabel(h.status)}
                              </span>
                              {ready && (
                                <span className="ws-row-meta">{h.models.length} models</span>
                              )}
                            </div>

                            {!ready && (
                              <div className="relay-picker-reason">
                                {h.reason ?? healthStatusLabel(h.status)}
                                {h.fixHint ? ` · ${h.fixHint}` : ""}
                              </div>
                            )}
                          </button>
                        );
                      })}
                    </div>

                    <div className="relay-model-row">
                      <label className="field">
                        Compaction Model
                        <select
                          value={compactionModel}
                          disabled={!selectedReadyHarness}
                          onChange={(e) => setCompactionModel(e.target.value)}
                        >
                          {!selectedReadyHarness ? (
                            <option value="">Select a ready harness first</option>
                          ) : (
                            <>
                              <option value="">Default (harness CLI)</option>
                              {selectedReadyHarness.models.map((m) => (
                                <option key={m} value={m}>
                                  {m}
                                </option>
                              ))}
                            </>
                          )}
                        </select>
                      </label>
                      <span className="relay-model-hint">
                        {selectedReadyHarness
                          ? selectedReadyHarness.models.length > 0
                            ? `${selectedReadyHarness.models.length} detected model(s) from ${selectedReadyHarness.label}`
                            : `Uses ${selectedReadyHarness.label} CLI default model`
                          : "Disabled until a ready compaction harness is explicitly chosen"}
                      </span>
                    </div>
                  </div>
                )}

                {extractError && (
                  <div className="error-summary" role="alert">
                    {extractError}
                  </div>
                )}

                <div className="relay-action-bar">
                  <div className="ws-inline">
                    <button
                      type="button"
                      className="button primary"
                      disabled={extractDisabled}
                      onClick={() => void handleExtract()}
                    >
                      <Icon name="zap" />
                      {extracting ? "Extracting…" : "Extract Context"}
                    </button>

                    <button
                      type="button"
                      className="button"
                      disabled={!extractResult}
                      onClick={() =>
                        extractResult && void copyText(extractResult.content, "Extracted context")
                      }
                    >
                      <Icon name="copy" />
                      Copy Context
                    </button>

                    {extractResult?.cached && (
                      <span className="badge ws-badge-blue">
                        <Icon name="archive" />
                        Cached
                      </span>
                    )}
                  </div>

                  {extractMode === "compact" && !selectedReadyHarness && (
                    <span className="relay-guard-hint">
                      Select a ready native harness above to enable compaction
                    </span>
                  )}
                </div>
              </div>

              {/* Output Viewer */}
              <div className="relay-output-viewer">
                <div className="relay-output-tabs-bar">
                  <div className="tabs" role="tablist" aria-label="Output format">
                    <button
                      type="button"
                      role="tab"
                      className="ghost"
                      aria-selected={outputTab === "preview"}
                      onClick={() => setOutputTab("preview")}
                    >
                      <Icon name="eye" />
                      Preview
                    </button>
                    <button
                      type="button"
                      role="tab"
                      className="ghost"
                      aria-selected={outputTab === "raw"}
                      onClick={() => setOutputTab("raw")}
                    >
                      <Icon name="code" />
                      Raw Markdown
                    </button>
                  </div>
                  <span className="ws-row-meta">
                    {extractResult
                      ? extractResult.mode === "raw"
                        ? "Raw Verbatim"
                        : `AI Compact${extractResult.compactionHarness ? ` via ${extractResult.compactionHarness}` : ""}${extractResult.compactionModel ? ` / ${extractResult.compactionModel}` : ""}`
                      : extractMode === "raw"
                        ? "Raw Verbatim"
                        : "AI Compact"}
                  </span>
                </div>

                <div className="relay-output-stage">
                  {extracting ? (
                    <div className="relay-loading">
                      <span className="ws-row-meta">
                        {extractMode === "compact" && selectedReadyHarness
                          ? `Running AI compaction via ${selectedReadyHarness.label}…`
                          : "Reading native transcript turns…"}
                      </span>
                      <div className="relay-skeleton relay-skeleton--title" />
                      <div className="relay-skeleton relay-skeleton--wide" />
                      <div className="relay-skeleton relay-skeleton--med" />
                      <div className="relay-skeleton relay-skeleton--short" />
                    </div>
                  ) : !extractResult ? (
                    <div className="empty" style={{ margin: 0 }}>
                      <strong>Ready to extract context</strong>
                      <p>
                        Click <strong>Extract Context</strong> above to generate a portable Markdown
                        handoff for this session.
                      </p>
                    </div>
                  ) : outputTab === "preview" ? (
                    <MarkdownPreview content={extractResult.content} />
                  ) : (
                    <pre className="relay-raw-pre">
                      <code>{extractResult.content}</code>
                    </pre>
                  )}
                </div>

                <div className="relay-output-footer">
                  <div className="relay-output-stats">
                    <span>
                      Size:{" "}
                      <strong>
                        {extractResult ? `${extractResult.charCount.toLocaleString()} chars` : "—"}
                      </strong>
                    </span>
                    <span>
                      Turns: <strong>{extractResult ? extractResult.turnCount : "—"}</strong>
                    </span>
                    <span>
                      Est. Tokens:{" "}
                      <strong>
                        {extractResult
                          ? `~${Math.max(1, Math.round(extractResult.charCount / 4)).toLocaleString()}`
                          : "—"}
                      </strong>
                    </span>
                  </div>

                  <button
                    type="button"
                    className="relay-cli-bar"
                    title="Click to copy CLI extraction command"
                    onClick={() => void copyText(cliCommand, "CLI command")}
                  >
                    <span className="relay-cli-left">
                      <span className="relay-cli-prompt" aria-hidden="true">
                        $
                      </span>
                      <code className="relay-cli-text">{cliCommand}</code>
                    </span>
                    <span className="relay-cli-copy">
                      <Icon name="copy" />
                      Copy CLI
                    </span>
                  </button>
                </div>
              </div>
            </>
          )}
        </section>
      </div>
    </section>
  );
}

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "./Icons";
import { MarkdownPreview } from "./MarkdownPreview";
import {
  ApiError,
  metaRelayApi,
  type HarnessHealthReport,
  type HarnessHealthStatus,
  type HarnessModelOption,
  type HostHarness,
  type NativeCompactionHarnessId,
  type RelayConfig,
  type RelayExtractResult,
  type RelayHandoffSummary,
  type RelayHarness,
  type RelayMode,
  type RelaySessionSummary,
} from "../lib/api";

const EFFORT_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

function formatEffortLabel(level: string): string {
  return EFFORT_LABELS[level.toLowerCase()] ?? level;
}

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

function formatHandoffPrompt(id: string): string {
  return `Continue from MetaRelay handoff ${id} using the relay_pull MCP tool.`;
}

function formatExpiryRemaining(expiresAt: string): string {
  const diffMs = Date.parse(expiresAt) - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return "Expired";
  const mins = Math.ceil(diffMs / 60_000);
  if (mins < 60) return `Expires in ${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `Expires in ${hrs}h ${remMins}m` : `Expires in ${hrs}h`;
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

function describeLoadError(err: unknown): string {
  if (err instanceof ApiError && err.status === 404) {
    return "Session Relay is unavailable on the running daemon. Restart MetaRelay to load the latest version.";
  }
  return err instanceof Error ? err.message : String(err);
}

function toCompactionReports(list: HostHarness[]): HarnessHealthReport[] {
  return list
    .filter((h) => h.supportsCompaction && h.compactionId)
    .map((h) => ({
      id: h.compactionId!,
      label: h.label,
      provider: h.provider,
      status: h.status,
      models: h.models,
      modelOptions: h.modelOptions,
      reason: h.reason,
      fixHint: h.fixHint,
      cooldownUntil: h.cooldownUntil,
      checkedAt: h.checkedAt,
    }));
}

export function RelayView({
  onToast,
  hostHarnesses,
  harnessesLoading,
  onHarnessesChange,
}: {
  onToast: (msg: string) => void;
  hostHarnesses: HostHarness[];
  harnessesLoading: boolean;
  onHarnessesChange: (next: HostHarness[]) => void;
}) {
  // Preferences & live harness readiness
  const [savedConfig, setSavedConfig] = useState<RelayConfig>({
    mode: "raw",
    keepRecentTurns: 4,
  });
  const [prefMode, setPrefMode] = useState<RelayMode>("raw");
  const [keepTurnsInput, setKeepTurnsInput] = useState("4");
  const [savingConfig, setSavingConfig] = useState(false);

  const [probingHarnesses, setProbingHarnesses] = useState(false);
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
  const [compactionEffort, setCompactionEffort] = useState("medium");
  const [effortSliderPos, setEffortSliderPos] = useState<number | null>(null);
  const effortDraggingRef = useRef(false);
  const effortDragPosRef = useRef<number | null>(null);
  const effortAnimRef = useRef<number | null>(null);
  const [extracting, setExtracting] = useState(false);
  const [extractError, setExtractError] = useState<string | null>(null);
  const [extractResult, setExtractResult] = useState<RelayExtractResult | null>(null);
  const [outputTab, setOutputTab] = useState<"preview" | "raw">("preview");

  // Staged handoffs
  const [handoffs, setHandoffs] = useState<RelayHandoffSummary[]>([]);
  const [staging, setStaging] = useState(false);
  const [stagedHandoff, setStagedHandoff] = useState<{ id: string; prompt: string } | null>(null);
  const [loadingHandoffId, setLoadingHandoffId] = useState<string | null>(null);

  const sessionKey = (s: RelaySessionSummary) => `${s.harness}:${s.sessionId}`;

  const harnesses = useMemo(() => toCompactionReports(hostHarnesses), [hostHarnesses]);

  useEffect(() => {
    setCompactionHarness((prev) => {
      if (!prev) return "";
      const match = harnesses.find((h) => h.id === prev);
      if (!match || match.status !== "ready") {
        setCompactionModel("");
        return "";
      }
      return prev;
    });
  }, [harnesses]);

  const refreshHarnesses = useCallback(
    async (notify = false) => {
      setProbingHarnesses(true);
      try {
        const res = await metaRelayApi.getHarnesses();
        onHarnessesChange(res.harnesses);
        if (notify) {
          const reports = toCompactionReports(res.harnesses);
          const readyCount = reports.filter((h) => h.status === "ready").length;
          onToast(`Checked harnesses (${readyCount}/${reports.length} ready)`);
        }
      } catch (err) {
        setLoadError(describeLoadError(err));
      } finally {
        setProbingHarnesses(false);
      }
    },
    [onHarnessesChange, onToast],
  );

  const refreshRelayAll = useCallback(async () => {
    setProbingHarnesses(true);
    setLoadingSessions(true);
    try {
      const [harnessesRes, sessRes, handoffsRes] = await Promise.all([
        metaRelayApi.getHarnesses(),
        metaRelayApi.listRelaySessions({ harness: "all", limit: 150 }),
        metaRelayApi.listRelayHandoffs().catch(() => ({ handoffs: [] as RelayHandoffSummary[] })),
      ]);
      onHarnessesChange(harnessesRes.harnesses);
      setSessions(sessRes.sessions);
      setHandoffs(handoffsRes.handoffs);
      setSelectedKey((prev) => {
        if (prev && sessRes.sessions.some((s) => `${s.harness}:${s.sessionId}` === prev)) {
          return prev;
        }
        return sessRes.sessions[0]
          ? `${sessRes.sessions[0].harness}:${sessRes.sessions[0].sessionId}`
          : null;
      });
      setLoadError(null);
      const reports = toCompactionReports(harnessesRes.harnesses);
      const readyCount = reports.filter((h) => h.status === "ready").length;
      onToast(
        `Refreshed — ${sessRes.sessions.length} session${sessRes.sessions.length === 1 ? "" : "s"}, ${readyCount}/${reports.length} compaction harnesses ready`,
      );
    } catch (err) {
      setLoadError(describeLoadError(err));
    } finally {
      setProbingHarnesses(false);
      setLoadingSessions(false);
    }
  }, [onHarnessesChange, onToast]);

  const refreshing = harnessesLoading || probingHarnesses || loadingSessions;

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const [cfgRes, sessRes, handoffsRes] = await Promise.all([
          metaRelayApi.getRelayConfig(),
          metaRelayApi.listRelaySessions({ harness: "all", limit: 150 }),
          metaRelayApi.listRelayHandoffs().catch(() => ({ handoffs: [] as RelayHandoffSummary[] })),
        ]);
        if (!active) return;
        setSavedConfig(cfgRes.relay);
        setPrefMode(cfgRes.relay.mode);
        setKeepTurnsInput(String(cfgRes.relay.keepRecentTurns));
        setExtractMode(cfgRes.relay.mode);
        setSessions(sessRes.sessions);
        setHandoffs(handoffsRes.handoffs);
        if (sessRes.sessions[0]) {
          setSelectedKey(`${sessRes.sessions[0].harness}:${sessRes.sessions[0].sessionId}`);
        }
        setLoadError(null);
      } catch (err) {
        if (!active) return;
        setLoadError(describeLoadError(err));
      } finally {
        if (active) {
          setLoadingSessions(false);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, []);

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

  const prefsDirty =
    prefMode !== savedConfig.mode ||
    keepTurnsInput.trim() !== String(savedConfig.keepRecentTurns);

  async function handleSavePrefs() {
    if (keepTurnsError || !prefsDirty) return;
    setSavingConfig(true);
    try {
      const res = await metaRelayApi.updateRelayConfig({
        mode: prefMode,
        keepRecentTurns: parsedKeepTurns,
      });
      setSavedConfig(res.relay);
      setPrefMode(res.relay.mode);
      setKeepTurnsInput(String(res.relay.keepRecentTurns));
      setExtractMode(res.relay.mode);
      onToast("Saved relay preferences");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingConfig(false);
    }
  }

  async function handleResetHarness(id: NativeCompactionHarnessId) {
    setResettingId(id);
    try {
      const res = await metaRelayApi.resetHarness(id);
      onHarnessesChange(res.harnesses);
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

  const selectedHarnessModels = useMemo<HarnessModelOption[]>(() => {
    if (!selectedReadyHarness) return [];
    const rawOpts =
      selectedReadyHarness.modelOptions && selectedReadyHarness.modelOptions.length > 0
        ? selectedReadyHarness.modelOptions
        : selectedReadyHarness.models.map((id) => ({ id, effortLevels: [] as string[] }));
    return rawOpts.filter((opt) => opt.id.trim().toLowerCase() !== "default");
  }, [selectedReadyHarness]);

  const selectedModelOption = useMemo(
    () => selectedHarnessModels.find((m) => m.id === compactionModel) ?? null,
    [selectedHarnessModels, compactionModel],
  );

  const activeEffortLevels = useMemo(() => {
    if (!selectedReadyHarness) return [];
    if (selectedModelOption) {
      return selectedModelOption.effortLevels;
    }
    // Default harness model supports standard effort slider on Codex and Claude Code
    return selectedReadyHarness.id === "agy" ? [] : ["low", "medium", "high"];
  }, [selectedReadyHarness, selectedModelOption]);

  const cancelEffortAnim = useCallback(() => {
    if (effortAnimRef.current !== null) {
      window.cancelAnimationFrame(effortAnimRef.current);
      effortAnimRef.current = null;
    }
  }, []);

  useEffect(() => () => cancelEffortAnim(), [cancelEffortAnim]);

  useEffect(() => {
    cancelEffortAnim();
    effortDraggingRef.current = false;
    effortDragPosRef.current = null;
    setEffortSliderPos(null);
    if (activeEffortLevels.length === 0) return;
    setCompactionEffort((prev) => {
      if (activeEffortLevels.includes(prev)) return prev;
      return activeEffortLevels.includes("medium") ? "medium" : activeEffortLevels[0];
    });
  }, [activeEffortLevels, cancelEffortAnim]);

  const snapEffortSlider = useCallback(
    (rawPos: number) => {
      if (activeEffortLevels.length === 0) {
        setEffortSliderPos(null);
        return;
      }
      const maxIdx = activeEffortLevels.length - 1;
      const clamped = Math.min(maxIdx, Math.max(0, rawPos));
      const lower = Math.floor(clamped);
      const upper = Math.ceil(clamped);
      const frac = clamped - lower;

      let targetIdx: number;
      if (lower !== upper && Math.abs(frac - 0.5) <= 0.015) {
        targetIdx = Math.random() < 0.5 ? lower : upper;
      } else {
        targetIdx = Math.round(clamped);
      }

      const chosen = activeEffortLevels[targetIdx];
      if (chosen) {
        setCompactionEffort(chosen);
      }

      cancelEffortAnim();
      const startPos = clamped;
      if (Math.abs(targetIdx - startPos) < 0.002) {
        setEffortSliderPos(null);
        return;
      }

      const durationMs = 140;
      const startTime = performance.now();
      const stepFrame = (now: number) => {
        const progress = Math.min(1, (now - startTime) / durationMs);
        const eased = 1 - Math.pow(1 - progress, 3);
        const nextPos = startPos + (targetIdx - startPos) * eased;
        setEffortSliderPos(nextPos);
        if (progress < 1) {
          effortAnimRef.current = window.requestAnimationFrame(stepFrame);
        } else {
          effortAnimRef.current = null;
          setEffortSliderPos(null);
        }
      };
      effortAnimRef.current = window.requestAnimationFrame(stepFrame);
    },
    [activeEffortLevels, cancelEffortAnim],
  );

  const commitEffortDrag = useCallback(() => {
    if (!effortDraggingRef.current) return;
    effortDraggingRef.current = false;
    const pos = effortDragPosRef.current;
    effortDragPosRef.current = null;
    if (pos !== null) {
      snapEffortSlider(pos);
    }
  }, [snapEffortSlider]);

  useEffect(() => {
    window.addEventListener("pointerup", commitEffortDrag);
    window.addEventListener("pointercancel", commitEffortDrag);
    return () => {
      window.removeEventListener("pointerup", commitEffortDrag);
      window.removeEventListener("pointercancel", commitEffortDrag);
    };
  }, [commitEffortDrag]);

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
    setStagedHandoff(null);
  }

  function handleSelectCompactionHarness(report: HarnessHealthReport) {
    if (report.status !== "ready") return;
    setCompactionHarness(report.id);
    setCompactionModel("");
    setCompactionEffort("medium");
    setExtractError(null);
    setStagedHandoff(null);
  }

  async function handleExtract() {
    if (!selectedSession) return;
    if (extractMode === "compact" && !selectedReadyHarness) {
      setExtractError("Select an available harness before compacting.");
      return;
    }

    setExtracting(true);
    setExtractError(null);
    setStagedHandoff(null);
    try {
      const result = await metaRelayApi.extractRelaySession({
        harness: selectedSession.harness,
        sessionId: selectedSession.sessionId,
        mode: extractMode,
        ...(extractMode === "raw" ? { allowOversizePreview: true } : {}),
        ...(extractMode === "compact" && selectedReadyHarness
          ? {
              compactionHarness: selectedReadyHarness.id,
              ...(compactionModel.trim() ? { compactionModel: compactionModel.trim() } : {}),
              ...(activeEffortLevels.length > 0 ? { compactionEffort } : {}),
            }
          : {}),
      });
      setExtractResult(result);
      onToast(
        result.mode === "raw" && result.exceedsRawCap
          ? `Extracted ${result.turnCount} turns — compact required before copying`
          : result.cached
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

  async function refreshHandoffs() {
    try {
      const res = await metaRelayApi.listRelayHandoffs();
      setHandoffs(res.handoffs);
    } catch {
      // ignore background list error
    }
  }

  async function handleStageHandoff() {
    if (!extractResult || rawBlocked || extracting) return;
    setStaging(true);
    try {
      const res = await metaRelayApi.createRelayHandoff({
        sourceHarness: extractResult.session.harness,
        sessionId: extractResult.session.sessionId,
        title: extractResult.session.title,
        cwd: extractResult.session.cwd,
        mode: extractResult.mode,
        content: extractResult.content,
        charCount: extractResult.charCount,
        tokenCount: extractResult.tokenCount,
        tokenCountExact: extractResult.tokenCountExact,
        compactionHarness: extractResult.compactionHarness,
        compactionModel: extractResult.compactionModel,
        compactionEffort: extractResult.compactionEffort,
      });
      setStagedHandoff({ id: res.handoff.id, prompt: res.prompt });
      const { content: _c, ...summary } = res.handoff;
      setHandoffs((prev) => [summary, ...prev.filter((h) => h.id !== summary.id)]);
      try {
        await navigator.clipboard.writeText(res.prompt);
        onToast(`Staged ${res.handoff.id} and copied MCP handoff prompt`);
      } catch {
        onToast(`Staged ${res.handoff.id}`);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setStaging(false);
    }
  }

  async function handleLoadHandoff(id: string) {
    setLoadingHandoffId(id);
    try {
      const res = await metaRelayApi.getRelayHandoff(id);
      const h = res.handoff;
      const matchingSession = sessions.find(
        (s) => s.harness === h.sourceHarness && s.sessionId === h.sessionId,
      );
      if (matchingSession) {
        setSelectedKey(sessionKey(matchingSession));
      }
      setExtractMode(h.mode);
      setExtractResult({
        session: matchingSession ?? {
          harness: h.sourceHarness,
          sessionId: h.sessionId,
          title: h.title,
          cwd: h.cwd,
          filePath: "",
          updatedAt: h.createdAt,
          mtimeMs: Date.parse(h.createdAt) || Date.now(),
          turnCount: 0,
          sizeBytes: h.charCount,
        },
        mode: h.mode,
        cached: false,
        content: h.content,
        turnCount: matchingSession?.turnCount ?? 0,
        charCount: h.charCount,
        tokenCount: h.tokenCount,
        tokenCountExact: h.tokenCountExact,
        exceedsRawCap: false,
        maxRawChars: 200000,
        compactionHarness: h.compactionHarness as NativeCompactionHarnessId | undefined,
        compactionModel: h.compactionModel,
        compactionEffort: h.compactionEffort,
      });
      setStagedHandoff({ id: h.id, prompt: res.prompt });
      setExtractError(null);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
      void refreshHandoffs();
    } finally {
      setLoadingHandoffId(null);
    }
  }

  async function handleDeleteHandoff(id: string) {
    try {
      await metaRelayApi.deleteRelayHandoff(id);
      setHandoffs((prev) => prev.filter((h) => h.id !== id));
      setStagedHandoff((prev) => (prev?.id === id ? null : prev));
      onToast(`Removed staged handoff ${id}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  const cliCommand = selectedSession
    ? [
        "metarelay relay extract",
        selectedSession.harness,
        selectedSession.sessionId,
        extractMode === "compact" ? "--compact" : "--raw",
        extractMode === "compact" && selectedReadyHarness
          ? `--compaction-harness ${selectedReadyHarness.id}`
          : "",
        extractMode === "compact" && selectedReadyHarness && compactionModel.trim()
          ? `--model ${compactionModel.trim()}`
          : "",
        extractMode === "compact" && selectedReadyHarness && activeEffortLevels.length > 0
          ? `--effort ${compactionEffort}`
          : "",
      ]
        .filter(Boolean)
        .join(" ")
    : "metarelay relay list";

  const rawBlocked = Boolean(
    extractResult && extractResult.mode === "raw" && extractResult.exceedsRawCap,
  );

  const canStage = Boolean(
    extractResult &&
      !rawBlocked &&
      !extracting &&
      extractResult.mode === extractMode,
  );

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
            Transfer raw or AI-compacted context from any session to continue in another harness.
          </p>
        </div>
        <div className="ws-inline">
          <button
            type="button"
            className={`button ${refreshing ? "relay-busy" : ""}`}
            disabled={refreshing}
            onClick={() => void refreshRelayAll()}
          >
            <Icon name="reconnect" />
            {refreshing ? "Refreshing…" : "Refresh"}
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
          <strong>{savedConfig.mode === "raw" ? "Raw" : "AI Compact"}</strong>
          <small>Keep {savedConfig.keepRecentTurns} recent turns</small>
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
              : "None available"}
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
                  className={`relay-segmented-btn ${prefMode === "raw" ? "is-active" : ""}`}
                  aria-pressed={prefMode === "raw"}
                  disabled={savingConfig}
                  onClick={() => setPrefMode("raw")}
                >
                  <Icon name="file" />
                  Raw
                </button>
                <button
                  type="button"
                  className={`relay-segmented-btn ${prefMode === "compact" ? "is-active" : ""}`}
                  aria-pressed={prefMode === "compact"}
                  disabled={savingConfig}
                  onClick={() => setPrefMode("compact")}
                >
                  <Icon name="zap" />
                  AI Compact
                </button>
              </div>
            </div>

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

            <div className="relay-prefs-footer">
              <div className="ws-inline">
                {prefsDirty ? (
                  <span className="badge ws-badge-amber">Unsaved changes</span>
                ) : (
                  <span className="hint" style={{ marginTop: 0 }}>
                    All changes saved
                  </span>
                )}
              </div>
              <button
                type="button"
                className="button primary"
                disabled={savingConfig || !prefsDirty || !!keepTurnsError}
                onClick={() => void handleSavePrefs()}
              >
                <Icon name="save" />
                {savingConfig ? "Saving…" : "Save"}
              </button>
            </div>
          </div>
        </article>

        {/* Compaction Harnesses Readiness Strip */}
        <article className="panel">
          <div className="panel-head">
            <div>
              <h2>Compaction Harnesses</h2>
              <p>Live auth and quota availability for AI compaction.</p>
            </div>
            <span className="ws-row-meta">Checked {checkedAtLabel}</span>
          </div>

          <div className="ws-panel-body relay-readiness-list">
            {harnesses.length === 0 ? (
              <p className="muted">
                {probingHarnesses || harnessesLoading
                  ? "Checking available harnesses…"
                  : "No compaction harnesses available."}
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
                            {(() => {
                              const count = h.models.filter(
                                (m) => m.trim().toLowerCase() !== "default",
                              ).length;
                              return count > 0
                                ? `${count} model${count === 1 ? "" : "s"} detected`
                                : "Authenticated and ready";
                            })()}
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
        {/* Left — Sessions Catalog */}
        <section className="panel relay-catalog-panel" aria-label="Sessions Catalog">
          <div className="panel-head">
            <h2>Sessions</h2>
            <span className="count">{filteredSessions.length} shown</span>
          </div>

          <div className="relay-catalog-controls">
            <div className="search">
              <Icon name="search" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search sessions by title, ID, or folder…"
                aria-label="Search sessions"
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
              <div className="empty">Loading sessions…</div>
            ) : filteredSessions.length === 0 ? (
              <div className="empty">
                <p>No sessions matched your filter.</p>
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

                    {s.cwd && (
                      <div className="relay-session-meta">
                        <span className="relay-session-cwd">{s.cwd}</span>
                      </div>
                    )}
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
              Select a session to extract its context.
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
                      <span className="relay-detail-meta-label">FOLDER</span>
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
                      Copy the transcript as-is or compact it with AI.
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
                        setStagedHandoff(null);
                      }}
                    >
                      Raw
                    </button>
                    <button
                      type="button"
                      className={`relay-segmented-btn ${extractMode === "compact" ? "is-active" : ""}`}
                      aria-pressed={extractMode === "compact"}
                      onClick={() => {
                        setExtractMode("compact");
                        setExtractError(null);
                        setStagedHandoff(null);
                      }}
                    >
                      AI Compact
                    </button>
                  </div>
                </div>

                {extractMode === "compact" && (
                  <div className="relay-compact-box">
                    <div>
                      <div className="relay-control-title">Compaction Harness</div>
                      <div className="hint" style={{ marginTop: 2 }}>
                        Choose an available harness to compact this session.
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
                                <span className="ws-row-meta">
                                  {
                                    h.models.filter((m) => m.trim().toLowerCase() !== "default")
                                      .length
                                  }{" "}
                                  models
                                </span>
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
                          onChange={(e) => {
                            setCompactionModel(e.target.value);
                            setCompactionEffort("medium");
                          }}
                        >
                          {!selectedReadyHarness ? (
                            <option value="">Select a harness first</option>
                          ) : (
                            <>
                              <option value="">Default</option>
                              {selectedHarnessModels.map((opt) => (
                                <option key={opt.id} value={opt.id}>
                                  {opt.id}
                                </option>
                              ))}
                            </>
                          )}
                        </select>
                      </label>
                      <span className="relay-model-hint">
                        {selectedReadyHarness
                          ? selectedHarnessModels.length > 0
                            ? `${selectedHarnessModels.length} distinct model(s)`
                            : "Uses default model"
                          : "Select a harness above first"}
                      </span>
                    </div>

                    {(() => {
                      const committedEffortIdx = Math.max(
                        0,
                        activeEffortLevels.indexOf(compactionEffort),
                      );
                      const displayedPos = effortSliderPos ?? committedEffortIdx;
                      const previewEffortIdx =
                        activeEffortLevels.length > 0
                          ? Math.min(
                              activeEffortLevels.length - 1,
                              Math.max(0, Math.round(displayedPos)),
                            )
                          : 0;
                      const displayedEffort =
                        activeEffortLevels[previewEffortIdx] ?? compactionEffort;

                      return (
                        <div className="relay-effort-box">
                          <div className="relay-effort-head">
                            <label
                              className="relay-field-label"
                              htmlFor="relay-effort-slider"
                              style={{ marginBottom: 0 }}
                            >
                              Thinking Effort
                            </label>
                            <span className="badge ws-badge-blue">
                              {activeEffortLevels.length > 0
                                ? formatEffortLabel(displayedEffort)
                                : selectedReadyHarness
                                  ? "Fixed by model"
                                  : "Medium (default)"}
                            </span>
                          </div>
                          <input
                            id="relay-effort-slider"
                            type="range"
                            className="relay-effort-slider"
                            min={0}
                            max={Math.max(0, activeEffortLevels.length - 1)}
                            step="any"
                            disabled={activeEffortLevels.length <= 1}
                            value={displayedPos}
                            aria-valuetext={
                              activeEffortLevels.length > 0
                                ? formatEffortLabel(displayedEffort)
                                : "Default"
                            }
                            onPointerDown={() => {
                              cancelEffortAnim();
                              effortDraggingRef.current = true;
                            }}
                            onChange={(e) => {
                              const val = Number(e.target.value);
                              if (!Number.isFinite(val)) return;
                              if (effortDraggingRef.current) {
                                effortDragPosRef.current = val;
                                setEffortSliderPos(val);
                              } else {
                                cancelEffortAnim();
                                setEffortSliderPos(null);
                                const idx = Math.min(
                                  Math.max(0, activeEffortLevels.length - 1),
                                  Math.max(0, Math.round(val)),
                                );
                                const lvl = activeEffortLevels[idx];
                                if (lvl) setCompactionEffort(lvl);
                              }
                            }}
                            onPointerUp={commitEffortDrag}
                            onPointerCancel={commitEffortDrag}
                            onBlur={commitEffortDrag}
                            onKeyDown={(e) => {
                              if (activeEffortLevels.length <= 1) return;
                              if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
                                e.preventDefault();
                                cancelEffortAnim();
                                setEffortSliderPos(null);
                                const nextIdx = Math.max(0, committedEffortIdx - 1);
                                const lvl = activeEffortLevels[nextIdx];
                                if (lvl) setCompactionEffort(lvl);
                              } else if (e.key === "ArrowRight" || e.key === "ArrowUp") {
                                e.preventDefault();
                                cancelEffortAnim();
                                setEffortSliderPos(null);
                                const nextIdx = Math.min(
                                  activeEffortLevels.length - 1,
                                  committedEffortIdx + 1,
                                );
                                const lvl = activeEffortLevels[nextIdx];
                                if (lvl) setCompactionEffort(lvl);
                              }
                            }}
                          />
                          {activeEffortLevels.length > 0 ? (
                            <div
                              className="relay-effort-ticks"
                              role="group"
                              aria-label="Thinking effort levels"
                            >
                              {activeEffortLevels.map((lvl) => (
                                <button
                                  key={lvl}
                                  type="button"
                                  className={`relay-effort-tick ${displayedEffort === lvl ? "is-active" : ""}`}
                                  onClick={() => {
                                    cancelEffortAnim();
                                    effortDraggingRef.current = false;
                                    effortDragPosRef.current = null;
                                    setEffortSliderPos(null);
                                    setCompactionEffort(lvl);
                                  }}
                                >
                                  {formatEffortLabel(lvl)}
                                </button>
                              ))}
                            </div>
                          ) : (
                            <span className="hint" style={{ marginTop: 0 }}>
                              {selectedReadyHarness
                                ? "This model uses a fixed thinking level."
                                : "Choose a harness first to adjust thinking effort (defaults to Medium)."}
                            </span>
                          )}
                        </div>
                      );
                    })()}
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
                      {extracting
                        ? extractMode === "compact"
                          ? "Compacting…"
                          : "Extracting…"
                        : extractMode === "compact"
                          ? "Compact Context"
                          : "Extract Context"}
                    </button>

                    <button
                      type="button"
                      className="button"
                      disabled={!extractResult || rawBlocked}
                      title={
                        rawBlocked
                          ? `Context exceeds ${extractResult?.maxRawChars.toLocaleString()} chars — compact it first`
                          : "Copy extracted context"
                      }
                      onClick={() =>
                        extractResult &&
                        !rawBlocked &&
                        void copyText(extractResult.content, "Extracted context")
                      }
                    >
                      <Icon name="copy" />
                      Copy Context
                    </button>

                    {canStage && (
                      <button
                        type="button"
                        className="button primary"
                        disabled={staging}
                        onClick={() => void handleStageHandoff()}
                      >
                        <Icon name="relay" />
                        {staging ? "Staging…" : "Stage & Copy Handoff"}
                      </button>
                    )}

                    {extractResult?.cached && (
                      <span className="badge ws-badge-blue">
                        <Icon name="archive" />
                        Cached
                      </span>
                    )}
                  </div>

                  {extractMode === "compact" && !selectedReadyHarness && (
                    <span className="relay-guard-hint">
                      Select a harness above to compact
                    </span>
                  )}
                </div>
                {stagedHandoff && canStage && (
                  <div className="relay-handoff-ready" role="status">
                    <div>
                      <strong>Staged Handoff Ready</strong> <code>{stagedHandoff.id}</code> — Paste
                      this in Codex, Claude Code, OpenClaw, or Antigravity:
                      <div style={{ marginTop: 4 }}>
                        <code>{stagedHandoff.prompt}</code>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="button"
                      onClick={() => void copyText(stagedHandoff.prompt, "Handoff prompt")}
                    >
                      <Icon name="copy" />
                      Copy Prompt
                    </button>
                  </div>
                )}

                {rawBlocked && extractResult && (
                  <div className="relay-oversize-banner" role="alert">
                    <div>
                      <strong>Too large for raw handoff:</strong>{" "}
                      {extractResult.charCount.toLocaleString()} chars (
                      {extractResult.tokenCountExact ? "" : "~"}
                      {extractResult.tokenCount.toLocaleString()} tokens) exceeds the{" "}
                      {extractResult.maxRawChars.toLocaleString()}-character limit. Compact it
                      with AI first.
                    </div>
                    {extractMode !== "compact" && (
                      <button
                        type="button"
                        className="button"
                        onClick={() => {
                          setExtractMode("compact");
                          setExtractError(null);
                        }}
                      >
                        <Icon name="zap" />
                        Switch to AI Compact
                      </button>
                    )}
                  </div>
                )}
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
                        ? "Raw"
                        : `AI Compact${extractResult.compactionHarness ? ` via ${extractResult.compactionHarness}` : ""}${extractResult.compactionModel ? ` / ${extractResult.compactionModel}` : ""}${extractResult.compactionEffort ? ` (${formatEffortLabel(extractResult.compactionEffort)})` : ""}`
                      : extractMode === "raw"
                        ? "Raw"
                        : "AI Compact"}
                  </span>
                </div>

                <div className="relay-output-stage">
                  {extracting ? (
                    <div className="relay-loading">
                      <span className="ws-row-meta">
                        {extractMode === "compact" && selectedReadyHarness
                          ? `Compacting with ${selectedReadyHarness.label}…`
                          : "Extracting session…"}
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
                    <span className="relay-token-stat">
                      Tokens:{" "}
                      <strong>
                        {extractResult
                          ? `${extractResult.tokenCountExact ? "" : "~"}${extractResult.tokenCount.toLocaleString()}`
                          : "—"}
                      </strong>
                      {extractResult && !extractResult.tokenCountExact && (
                        <span
                          className="relay-token-hint"
                          data-tooltip="Token count may differ by 5–10% for non-GPT models."
                          aria-label="Token count may differ by 5–10% for non-GPT models."
                          tabIndex={0}
                        >
                          !
                        </span>
                      )}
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

      {/* Staged Handoffs Panel */}
      <section className="panel relay-handoffs-panel" aria-label="Staged Handoffs">
        <header className="panel-head">
          <div className="ws-inline">
            <span className="ws-square">
              <Icon name="relay" />
            </span>
            <div>
              <h2>Staged Handoffs</h2>
              <p>Saved context snapshots ready for any harness via MCP handoff ID</p>
            </div>
          </div>
          <span className="count">{handoffs.length} staged</span>
        </header>

        <div className="ws-panel-body">
          {handoffs.length === 0 ? (
            <div className="empty" style={{ margin: 0 }}>
              No staged context files yet. Finish extracting a raw context (≤ 200k) or running AI
              Compact, then click <strong>Stage &amp; Copy Handoff</strong>.
            </div>
          ) : (
            <div className="relay-handoffs-list">
              {handoffs.map((h) => {
                const isActive = stagedHandoff?.id === h.id;
                const prompt = formatHandoffPrompt(h.id);
                return (
                  <div
                    key={h.id}
                    className={`relay-handoff-row ${isActive ? "is-active" : ""}`}
                  >
                    <div className="relay-handoff-main">
                      <div className="ws-inline" style={{ gap: 6 }}>
                        <code className="badge ws-badge-blue">{h.id}</code>
                        <span className={`relay-harness-badge relay-harness--${h.sourceHarness}`}>
                          {HARNESS_DISPLAY_NAMES[h.sourceHarness]}
                        </span>
                        <span className="badge">
                          {h.mode === "raw" ? "Raw" : "AI Compact"}
                        </span>
                        {h.compactionHarness && (
                          <span className="ws-tag">
                            via {h.compactionHarness}
                            {h.compactionModel ? ` / ${h.compactionModel}` : ""}
                            {h.compactionEffort ? ` (${formatEffortLabel(h.compactionEffort)})` : ""}
                          </span>
                        )}
                      </div>
                      <div className="relay-handoff-title">{h.title}</div>
                      <div className="relay-handoff-meta">
                        <span>{h.charCount.toLocaleString()} chars</span>
                        <span>
                          {h.tokenCountExact ? "" : "~"}
                          {h.tokenCount.toLocaleString()} tokens
                        </span>
                        <span>{formatRelativeTime(h.createdAt)}</span>
                        <span>{formatExpiryRemaining(h.expiresAt)}</span>
                      </div>
                    </div>

                    <div className="actions">
                      <button
                        type="button"
                        className="button"
                        onClick={() => void copyText(prompt, `Prompt (${h.id})`)}
                      >
                        <Icon name="copy" />
                        Copy Prompt
                      </button>
                      <button
                        type="button"
                        className="button"
                        disabled={loadingHandoffId === h.id}
                        onClick={() => void handleLoadHandoff(h.id)}
                      >
                        <Icon name="eye" />
                        {loadingHandoffId === h.id ? "Loading…" : "Load"}
                      </button>
                      <button
                        type="button"
                        className="icon-button danger"
                        title={`Delete ${h.id}`}
                        aria-label={`Delete handoff ${h.id}`}
                        onClick={() => void handleDeleteHandoff(h.id)}
                      >
                        <Icon name="trash" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </section>
  );
}

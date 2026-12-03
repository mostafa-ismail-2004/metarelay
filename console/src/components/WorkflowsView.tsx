import { useCallback, useEffect, useMemo, useState } from "react";
import { Icon } from "./Icons";
import {
  ApiError,
  metaRelayApi,
  type HostHarness,
  type WorkflowDocument,
  type WorkflowHarness,
  type WorkflowMeta,
  type WorkflowRunRecord,
  type WorkflowRunStatus,
} from "../lib/api";

const CRON_PRESETS: Array<[string, string]> = [
  ["Weekdays 9am", "0 9 * * 1-5"],
  ["Fridays 5pm", "0 17 * * 5"],
  ["Daily midnight", "0 0 * * *"],
];

function parseTagsInput(raw: string): string[] {
  return [...new Set(raw.split(",").map((t) => t.trim()).filter(Boolean))];
}

function formatDate(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function formatDuration(ms?: number): string {
  if (ms === undefined || ms === null) return "—";
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function runStatusBadgeClass(status: WorkflowRunStatus): string {
  if (status === "succeeded") return "badge ws-badge-blue";
  if (status === "failed") return "badge ws-badge-red";
  if (status === "running") return "badge ws-badge-amber";
  return "badge";
}

export function WorkflowsView({
  onToast,
  hostHarnesses,
}: {
  onToast: (msg: string) => void;
  hostHarnesses: HostHarness[];
}) {
  const [workflows, setWorkflows] = useState<WorkflowMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "scheduled">("all");
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [selectedWorkflow, setSelectedWorkflow] = useState<WorkflowDocument | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const [inspectorTab, setInspectorTab] = useState<"definition" | "history">("definition");

  // Definition & Schedule form fields
  const [editTitle, setEditTitle] = useState("");
  const [editDesc, setEditDesc] = useState("");
  const [editTags, setEditTags] = useState("");
  const [editBody, setEditBody] = useState("");
  const [schedEnabled, setSchedEnabled] = useState(false);
  const [schedCron, setSchedCron] = useState("");
  const [schedHarness, setSchedHarness] = useState<WorkflowHarness>("auto");
  const [schedModel, setSchedModel] = useState("");
  const [schedTimeoutSec, setSchedTimeoutSec] = useState("300");
  const [saving, setSaving] = useState(false);
  const [conflictMsg, setConflictMsg] = useState<string | null>(null);

  // Runs & logs
  const [runs, setRuns] = useState<WorkflowRunRecord[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [runningNames, setRunningNames] = useState<Record<string, boolean>>({});
  const [runLogs, setRunLogs] = useState<Record<string, string>>({});
  const [loadingLogId, setLoadingLogId] = useState<string | null>(null);

  // New Workflow Modal
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [newTags, setNewTags] = useState("");
  const [newBody, setNewBody] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  // Delete Confirm Modal
  const [deleteTarget, setDeleteTarget] = useState<WorkflowDocument | null>(null);

  const syncFormFromDoc = useCallback((doc: WorkflowDocument) => {
    setSelectedWorkflow(doc);
    setEditTitle(doc.title);
    setEditDesc(doc.description);
    setEditTags(doc.tags.join(", "));
    setEditBody(doc.body);
    setSchedEnabled(Boolean(doc.schedule?.enabled));
    setSchedCron(doc.schedule?.cron ?? "");
    setSchedHarness(doc.schedule?.harness ?? "auto");
    setSchedModel(doc.schedule?.model ?? "");
    setSchedTimeoutSec(String(Math.round((doc.schedule?.timeoutMs ?? 300_000) / 1000)));
    setConflictMsg(null);
  }, []);

  const loadRuns = useCallback(async (workflowName: string) => {
    setRunsLoading(true);
    try {
      const res = await metaRelayApi.listWorkflowRuns(workflowName, 25);
      setRuns(res.runs);
    } catch {
      setRuns([]);
    } finally {
      setRunsLoading(false);
    }
  }, []);

  const loadWorkflowDetail = useCallback(
    async (workflowName: string) => {
      setDetailLoading(true);
      setConflictMsg(null);
      try {
        const res = await metaRelayApi.loadWorkflow(workflowName);
        syncFormFromDoc(res.workflow);
        void loadRuns(workflowName);
      } catch (err) {
        onToast(err instanceof Error ? err.message : String(err));
      } finally {
        setDetailLoading(false);
      }
    },
    [loadRuns, onToast, syncFormFromDoc],
  );

  const refreshWorkflows = useCallback(
    async (preferredName?: string) => {
      try {
        const res = await metaRelayApi.listWorkflows();
        setWorkflows(res.workflows);
        setLoadError(null);

        const nextName =
          preferredName ??
          (selectedName && res.workflows.some((w) => w.name === selectedName)
            ? selectedName
            : res.workflows[0]?.name ?? null);

        setSelectedName(nextName);
        if (nextName) {
          await loadWorkflowDetail(nextName);
        } else {
          setSelectedWorkflow(null);
          setRuns([]);
        }
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [loadWorkflowDetail, selectedName],
  );

  useEffect(() => {
    void refreshWorkflows();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const filteredWorkflows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return workflows.filter((item) => {
      if (filter === "scheduled" && !item.schedule?.enabled) return false;
      if (!q) return true;
      return `${item.title} ${item.name} ${item.id} ${item.description} ${item.tags.join(" ")} ${item.schedule?.harness ?? ""} ${item.schedule?.model ?? ""}`
        .toLowerCase()
        .includes(q);
    });
  }, [workflows, query, filter]);

  async function handleSeedDefaults() {
    try {
      const res = await metaRelayApi.seedWorkflows();
      onToast(
        res.created.length > 0
          ? `Added default workflows: ${res.created.join(", ")}`
          : "Default workflows are already present",
      );
      await refreshWorkflows(res.created[0]);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSyncOsSchedules() {
    try {
      const res = await metaRelayApi.syncWorkflowSchedules();
      onToast(
        `Schedules synced (${res.scheduled.length} active)`,
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleQuickScheduleToggle(item: WorkflowMeta) {
    if (!item.schedule?.cron) {
      setSelectedName(item.name);
      setInspectorTab("definition");
      await loadWorkflowDetail(item.name);
      onToast("Add a cron expression before enabling a schedule.");
      return;
    }
    try {
      const res = await metaRelayApi.updateWorkflowSchedule(
        item.name,
        {
          ...item.schedule,
          enabled: !item.schedule.enabled,
        },
        true,
      );
      onToast(
        res.workflow.schedule?.enabled
          ? `Schedule enabled & synced (${res.workflow.schedule.cron})`
          : `Schedule disabled & synced for "${item.name}"`,
      );
      await refreshWorkflows(item.name);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleRun(item: WorkflowMeta, dryRun: boolean) {
    setRunningNames((prev) => ({ ...prev, [item.name]: true }));
    onToast(dryRun ? `Running dry run for "${item.name}"…` : `Executing "${item.name}"…`);
    try {
      const res = await metaRelayApi.runWorkflow(item.name, { dryRun });
      setSelectedName(item.name);
      setInspectorTab("history");
      await loadWorkflowDetail(item.name);
      onToast(
        res.run.status === "failed"
          ? `Run failed: ${res.run.error ?? res.run.summary ?? "Check run log"}`
          : dryRun
            ? `Dry run recorded (${formatDuration(res.run.durationMs)})`
            : `Run ${res.run.status} (${formatDuration(res.run.durationMs)})`,
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningNames((prev) => ({ ...prev, [item.name]: false }));
    }
  }

  async function handleSaveAndSync(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedWorkflow) return;
    if (!editTitle.trim() || !editDesc.trim()) {
      onToast("Title and description are required.");
      return;
    }

    const timeoutSec = Math.max(5, Number(schedTimeoutSec) || 300);
    const trimmedCron = schedCron.trim();
    if (schedEnabled && !trimmedCron) {
      onToast("Enter a 5-field cron expression or pick a preset before enabling.");
      return;
    }

    const schedulePayload =
      trimmedCron || schedEnabled
        ? {
            cron: trimmedCron,
            enabled: schedEnabled,
            harness: schedHarness,
            ...(schedModel.trim() ? { model: schedModel.trim() } : {}),
            timeoutMs: timeoutSec * 1000,
          }
        : null;

    setSaving(true);
    setConflictMsg(null);
    try {
      const written = await metaRelayApi.writeWorkflow({
        name: selectedWorkflow.name,
        title: editTitle.trim(),
        description: editDesc.trim(),
        tags: parseTagsInput(editTags),
        schedule: schedulePayload,
        body: editBody,
        expectedRevision: selectedWorkflow.revision,
      });

      const syncRes = await metaRelayApi.syncWorkflowSchedules();
      void syncRes;
      syncFormFromDoc(written.workflow);
      await refreshWorkflows(written.workflow.name);
      onToast(`Saved "${written.workflow.title}" and synced schedules`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setConflictMsg(err.message);
      } else {
        onToast(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleCreateWorkflow(e: React.FormEvent) {
    e.preventDefault();
    const cleaned = newName.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(cleaned)) {
      setCreateError(
        "Slug must start with lowercase alphanumeric and contain only a-z, 0-9, -, _.",
      );
      return;
    }
    if (!newTitle.trim() || !newDesc.trim()) {
      setCreateError("Title and description are required.");
      return;
    }

    setCreating(true);
    setCreateError(null);
    try {
      const res = await metaRelayApi.writeWorkflow({
        name: cleaned,
        title: newTitle.trim(),
        description: newDesc.trim(),
        tags: parseTagsInput(newTags),
        body: newBody || `# ${newTitle.trim()}\n\nDescribe workflow steps.\n`,
      });
      setCreateOpen(false);
      setInspectorTab("definition");
      onToast(`Created workflow "${res.workflow.title}"`);
      await refreshWorkflows(res.workflow.name);
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  }

  async function handleDeleteWorkflow() {
    if (!deleteTarget) return;
    try {
      await metaRelayApi.deleteWorkflow(deleteTarget.name);
      const removed = deleteTarget.name;
      setDeleteTarget(null);
      setSelectedName(null);
      await metaRelayApi.syncWorkflowSchedules().catch(() => null);
      onToast(`Deleted workflow "${removed}"`);
      await refreshWorkflows();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleToggleRunLog(workflowName: string, runId: string, open: boolean) {
    if (!open || runLogs[runId] !== undefined) return;
    setLoadingLogId(runId);
    try {
      const detail = await metaRelayApi.readWorkflowRunLog(workflowName, runId);
      setRunLogs((prev) => ({
        ...prev,
        [runId]: detail.log || "(empty log output)",
      }));
    } catch (err) {
      setRunLogs((prev) => ({
        ...prev,
        [runId]: `Failed to load log: ${err instanceof Error ? err.message : String(err)}`,
      }));
    } finally {
      setLoadingLogId(null);
    }
  }

  const harnessOptions = useMemo(() => {
    const opts: Array<{ id: string; label: string }> = [{ id: "auto", label: "Auto" }];
    const seen = new Set<string>(["auto"]);
    for (const h of hostHarnesses) {
      if (h.supportsWorkflow && h.installed) {
        seen.add(h.id);
        opts.push({ id: h.id, label: h.name });
      }
    }
    if (schedHarness && !seen.has(schedHarness)) {
      opts.push({ id: schedHarness, label: schedHarness });
    }
    return opts;
  }, [hostHarnesses, schedHarness]);

  return (
    <section>
      <div className="page-heading">
        <div>
          <h1>Workflows</h1>
          <p>
            Configure automated workflows, recurring schedules, and inspect run history.
          </p>
        </div>
        <div className="actions">
          <button
            type="button"
            className="button"
            onClick={() => void handleSyncOsSchedules()}
          >
            <Icon name="reconnect" />
            Sync Schedules
          </button>
          <button type="button" className="button" onClick={() => void handleSeedDefaults()}>
            Add Defaults
          </button>
          <button
            type="button"
            className="button primary"
            onClick={() => {
              setNewName("");
              setNewTitle("");
              setNewDesc("");
              setNewTags("");
              setNewBody("# Workflow Prompt\n\n1. Inspect workspace memory and recent updates.\n2. Produce a concise handoff note.\n");
              setCreateError(null);
              setCreateOpen(true);
            }}
          >
            <Icon name="plus" />
            New Workflow
          </button>
        </div>
      </div>

      {loadError && (
        <div className="error-summary" style={{ marginTop: 16 }} role="alert">
          Cannot load workflows ({loadError}).
        </div>
      )}

      <div className="ws-toolbar" style={{ marginTop: 20 }}>
        <label className="search" style={{ minWidth: 220, flex: "1 1 220px", maxWidth: 340 }}>
          <Icon name="search" />
          <input
            aria-label="Search workflows"
            placeholder="Search workflows by title, tag, or harness…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <div className="ws-filter-group" role="group" aria-label="Workflow filters">
          <button
            type="button"
            className="ws-pill"
            aria-pressed={filter === "all"}
            onClick={() => setFilter("all")}
          >
            All
          </button>
          <button
            type="button"
            className="ws-pill"
            aria-pressed={filter === "scheduled"}
            onClick={() => setFilter("scheduled")}
          >
            Scheduled
          </button>
        </div>
      </div>

      <div className="ws-split">
        <section className="panel ws-collection">
          <header className="panel-head">
            <div className="ws-inline">
              <span className="ws-square">
                <Icon name="flow" />
              </span>
              <h2>Workflow Catalog</h2>
            </div>
            <span className="badge">{filteredWorkflows.length} items</span>
          </header>

          <div>
            {loading ? (
              <p className="empty">Loading workflows…</p>
            ) : filteredWorkflows.length === 0 ? (
              <p className="empty">
                {workflows.length === 0
                  ? "No workflows yet. Click Add Defaults or New Workflow to get started."
                  : "No workflows match your search or filter."}
              </p>
            ) : (
              filteredWorkflows.map((item) => {
                const isSelected = item.name === selectedName;
                const isRunning = Boolean(runningNames[item.name]);
                const sched = item.schedule;

                const harnessOptions = useMemo(() => {
    const opts: Array<{ id: string; label: string }> = [{ id: "auto", label: "Auto" }];
    const seen = new Set<string>(["auto"]);
    for (const h of hostHarnesses) {
      if (h.supportsWorkflow && h.installed) {
        seen.add(h.id);
        opts.push({ id: h.id, label: h.name });
      }
    }
    if (schedHarness && !seen.has(schedHarness)) {
      opts.push({ id: schedHarness, label: schedHarness });
    }
    return opts;
  }, [hostHarnesses, schedHarness]);

  return (
                  <article
                    key={item.id}
                    className={`ws-collection-item ${isSelected ? "selected" : ""}`}
                  >
                    <button
                      type="button"
                      className="ws-item-select"
                      aria-pressed={isSelected}
                      onClick={() => {
                        setSelectedName(item.name);
                        void loadWorkflowDetail(item.name);
                      }}
                    >
                      <div className="ws-row-top">
                        <strong>{item.title}</strong>
                      </div>
                      <p className="ws-clamp-2">{item.description}</p>
                    </button>

                    <div className="ws-tag-row">
                      {item.tags.map((tag) => (
                        <span className="ws-tag" key={tag}>
                          {tag}
                        </span>
                      ))}
                      {sched?.enabled && sched.cron ? (
                        <>
                          <span className="badge ws-badge-blue">
                            Scheduled: {sched.cron}
                          </span>
                          <span className="badge">
                            {sched.harness} / {sched.model || "default"}
                          </span>
                        </>
                      ) : (
                        <span className="badge">Manual only</span>
                      )}
                    </div>

                    <div className="actions" style={{ marginTop: 10 }}>
                      <button
                        type="button"
                        className="button"
                        style={{ padding: "5px 9px", fontSize: 12 }}
                        disabled={isRunning}
                        onClick={() => void handleRun(item, false)}
                      >
                        <Icon name="play" />
                        {isRunning ? "Running…" : "Run Now"}
                      </button>
                      <button
                        type="button"
                        className="button"
                        style={{ padding: "5px 9px", fontSize: 12 }}
                        disabled={isRunning}
                        onClick={() => void handleRun(item, true)}
                      >
                        Dry Run
                      </button>
                      <button
                        type="button"
                        className="switch"
                        role="switch"
                        aria-label={`Enable schedule for ${item.title}`}
                        aria-checked={Boolean(sched?.enabled)}
                        onClick={() => void handleQuickScheduleToggle(item)}
                      />
                      <small className="muted" style={{ fontSize: 12 }}>
                        Schedule
                      </small>
                    </div>
                  </article>
                );
              })
            )}
          </div>
        </section>

        <section className="panel ws-inspector">
          {detailLoading ? (
            <p className="empty">Loading workflow…</p>
          ) : !selectedWorkflow ? (
            <p className="empty">Select a workflow or create a new one.</p>
          ) : (
            <>
              <header className="panel-head">
                <div className="ws-inline">
                  <span className="ws-square">
                    <Icon name="flow" />
                  </span>
                  <div>
                    <h2>Workflow Inspector</h2>
                    <p>{selectedWorkflow.title}</p>
                  </div>
                </div>
                <div className="actions">
                  <button
                    type="button"
                    className="button danger"
                    onClick={() => setDeleteTarget(selectedWorkflow)}
                  >
                    <Icon name="trash" />
                    Delete
                  </button>
                </div>
              </header>

              <div className="ws-panel-body ws-editor">
                <div className="tabs" role="tablist">
                  <button
                    type="button"
                    className="button"
                    role="tab"
                    aria-selected={inspectorTab === "definition"}
                    onClick={() => setInspectorTab("definition")}
                  >
                    Definition &amp; Schedule
                  </button>
                  <button
                    type="button"
                    className="button"
                    role="tab"
                    aria-selected={inspectorTab === "history"}
                    onClick={() => {
                      setInspectorTab("history");
                      void loadRuns(selectedWorkflow.name);
                    }}
                  >
                    Run History ({runs.length})
                  </button>
                </div>

                {inspectorTab === "definition" ? (
                  <form className="ws-editor" onSubmit={(e) => void handleSaveAndSync(e)}>
                    {conflictMsg && (
                      <div className="error-summary ws-conflict-bar" role="alert">
                        <span>{conflictMsg}</span>
                        <button
                          type="button"
                          className="button"
                          onClick={() => void loadWorkflowDetail(selectedWorkflow.name)}
                        >
                          Reload Latest
                        </button>
                      </div>
                    )}

                    <label className="field">
                      Title *
                      <input
                        required
                        value={editTitle}
                        onChange={(e) => setEditTitle(e.target.value)}
                      />
                    </label>

                    <label className="field">
                      Description *
                      <input
                        required
                        value={editDesc}
                        onChange={(e) => setEditDesc(e.target.value)}
                      />
                    </label>

                    <label className="field">
                      Tags (comma-separated)
                      <input
                        value={editTags}
                        onChange={(e) => setEditTags(e.target.value)}
                        placeholder="maintenance, workspace"
                      />
                    </label>

                    <label className="field">
                      Prompt
                      <textarea
                        className="ws-textarea"
                        rows={8}
                        value={editBody}
                        onChange={(e) => setEditBody(e.target.value)}
                      />
                    </label>

                    <fieldset className="ws-fieldset">
                      <legend>Schedule</legend>
                      <label className="ws-check">
                        <input
                          type="checkbox"
                          checked={schedEnabled}
                          onChange={(e) => setSchedEnabled(e.target.checked)}
                        />
                        <span>Enable recurring schedule</span>
                      </label>

                      <label className="field">
                        Schedule (cron)
                        <input
                          style={{ fontFamily: "var(--mono)" }}
                          value={schedCron}
                          onChange={(e) => setSchedCron(e.target.value)}
                          placeholder="0 17 * * 5"
                        />
                      </label>

                      <div className="actions">
                        {CRON_PRESETS.map(([label, expr]) => (
                          <button
                            key={expr}
                            type="button"
                            className="ghost"
                            style={{ fontSize: 12, padding: "4px 8px" }}
                            onClick={() => setSchedCron(expr)}
                          >
                            {label} (<code>{expr}</code>)
                          </button>
                        ))}
                      </div>

                      <div className="field-grid">
                        <label className="field">
                          Harness
                          <select
                            value={schedHarness}
                            onChange={(e) =>
                              setSchedHarness(e.target.value as WorkflowHarness)
                            }
                          >
                            {harnessOptions.map((h) => (
                              <option key={h.id} value={h.id}>
                                {h.label}
                              </option>
                            ))}
                          </select>
                        </label>

                        <label className="field">
                          Model (optional)
                          <input
                            value={schedModel}
                            onChange={(e) => setSchedModel(e.target.value)}
                            placeholder="Default for harness"
                          />
                        </label>

                        <label className="field">
                          Timeout (seconds)
                          <input
                            type="number"
                            min={5}
                            max={3600}
                            value={schedTimeoutSec}
                            onChange={(e) => setSchedTimeoutSec(e.target.value)}
                          />
                        </label>
                      </div>
                    </fieldset>

                    <div className="ws-foot">
                      <span className="ws-row-meta">
                        Updated {formatDate(selectedWorkflow.updatedAt)}
                      </span>
                      <button type="submit" className="button primary" disabled={saving}>
                        <Icon name="reconnect" />
                        {saving ? "Saving…" : "Save Changes"}
                      </button>
                    </div>
                  </form>
                ) : runsLoading ? (
                  <p className="empty">Loading run history…</p>
                ) : runs.length === 0 ? (
                  <p className="empty">
                    No runs yet. Use Run Now or Dry Run on a workflow card to create a run record.
                  </p>
                ) : (
                  <div className="ws-history">
                    {runs.map((run) => (
                      <article className="ws-run-card" key={run.runId}>
                        <div className="ws-row-top">
                          <div className="ws-tag-row" style={{ marginTop: 0 }}>
                            <span className={runStatusBadgeClass(run.status)}>
                              {run.status}
                            </span>
                            <span className="badge">{run.trigger}</span>
                          </div>
                          <time className="ws-row-meta" dateTime={run.startedAt}>
                            {formatDate(run.startedAt)} · {formatDuration(run.durationMs)}
                          </time>
                        </div>

                        <div className="ws-row-meta" style={{ marginTop: 4 }}>
                          {run.harness} · {run.model || "default model"}
                        </div>

                        {(run.summary || run.error) && (
                          <p>{run.error || run.summary}</p>
                        )}

                        <details
                          onToggle={(e) =>
                            void handleToggleRunLog(
                              selectedWorkflow.name,
                              run.runId,
                              (e.currentTarget as HTMLDetailsElement).open,
                            )
                          }
                        >
                          <summary>
                            Run Log{" "}
                            {loadingLogId === run.runId ? "(loading…)" : ""}
                          </summary>
                          <pre className="ws-log">
                            {runLogs[run.runId] ?? "Opening log…"}
                          </pre>
                        </details>
                      </article>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      </div>

      {/* New Workflow Modal */}
      {createOpen && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setCreateOpen(false);
          }}
        >
          <div className="modal-panel" role="dialog" aria-modal="true">
            <header className="panel-head">
              <div>
                <h2>New Workflow</h2>
                <p>Create a reusable automated workflow.</p>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="Close"
                onClick={() => setCreateOpen(false)}
              >
                <Icon name="close" />
              </button>
            </header>

            <form
              className="panel-content stack"
              onSubmit={(e) => void handleCreateWorkflow(e)}
            >
              {createError && (
                <div className="error-summary" role="alert">
                  {createError}
                </div>
              )}

              <div className="field-grid">
                <label className="field">
                  Title *
                  <input
                    required
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    placeholder="e.g. Friday Workspace Review"
                  />
                </label>

                <label className="field">
                  Identifier *
                  <input
                    required
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder="e.g. friday-review"
                  />
                </label>
              </div>

              <label className="field">
                Description *
                <input
                  required
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                  placeholder="Short description of what this workflow accomplishes"
                />
              </label>

              <label className="field">
                Tags (comma-separated)
                <input
                  value={newTags}
                  onChange={(e) => setNewTags(e.target.value)}
                  placeholder="review, maintenance"
                />
              </label>

              <label className="field">
                Prompt
                <textarea
                  className="ws-textarea"
                  rows={8}
                  value={newBody}
                  onChange={(e) => setNewBody(e.target.value)}
                />
              </label>

              <footer className="panel-footer" style={{ marginInline: -20, marginBottom: -16 }}>
                <button
                  type="button"
                  className="button"
                  onClick={() => setCreateOpen(false)}
                >
                  Cancel
                </button>
                <button type="submit" className="button primary" disabled={creating}>
                  {creating ? "Creating…" : "Create Workflow"}
                </button>
              </footer>
            </form>
          </div>
        </div>
      )}

      {/* Delete Workflow Confirm Modal */}
      {deleteTarget && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setDeleteTarget(null);
          }}
        >
          <div className="modal-panel confirm" role="dialog" aria-modal="true">
            <header className="panel-head">
              <div>
                <h2>Delete Workflow</h2>
                <p>Remove this workflow and disable its schedule.</p>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="Close"
                onClick={() => setDeleteTarget(null)}
              >
                <Icon name="close" />
              </button>
            </header>
            <div className="panel-content">
              <p>
                Delete workflow <strong>{deleteTarget.title}</strong>? This cannot be undone.
              </p>
            </div>
            <footer className="panel-footer">
              <button
                type="button"
                className="button"
                onClick={() => setDeleteTarget(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="button danger"
                onClick={() => void handleDeleteWorkflow()}
              >
                Delete Workflow
              </button>
            </footer>
          </div>
        </div>
      )}
    </section>
  );
}

import { useCallback, useEffect, useMemo, useState } from "react";
import { Icon } from "./Icons";
import { MarkdownPreview } from "./MarkdownPreview";
import {
  ApiError,
  metaRelayApi,
  type LongTermMemoryType,
  type MemoryBrief,
  type MemoryDocument,
  type MemoryMeta,
  type MemoryTemplate,
} from "../lib/api";

const MEMORY_TYPES: LongTermMemoryType[] = [
  "profile",
  "decision",
  "lesson",
  "project",
  "review",
  "note",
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

function extractScratchpadEntries(doc: MemoryDocument | null): string[] {
  if (!doc) return [];
  return doc.body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- ") && !line.startsWith("- _No notes"))
    .map((line) => line.slice(2).trim());
}

export function MemoryView({ onToast }: { onToast: (msg: string) => void }) {
  const [brief, setBrief] = useState<MemoryBrief | null>(null);
  const [templates, setTemplates] = useState<MemoryTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [typeFilter, setTypeFilter] = useState<"all" | LongTermMemoryType>("all");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [selectedDoc, setSelectedDoc] = useState<MemoryDocument | null>(null);
  const [docLoading, setDocLoading] = useState(false);

  // Scratchpad quick log
  const [noteText, setNoteText] = useState("");
  const [noteTags, setNoteTags] = useState("");
  const [loggingNote, setLoggingNote] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);

  // Inspector editor state
  const [editorMode, setEditorMode] = useState<"edit" | "preview">("edit");
  const [editTitle, setEditTitle] = useState("");
  const [editSummary, setEditSummary] = useState("");
  const [editTags, setEditTags] = useState("");
  const [editBody, setEditBody] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [conflictMsg, setConflictMsg] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<MemoryDocument | null>(null);

  // Create modal
  const [createOpen, setCreateOpen] = useState(false);
  const [newType, setNewType] = useState<LongTermMemoryType>("note");
  const [newSlug, setNewSlug] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newSummary, setNewSummary] = useState("");
  const [newTags, setNewTags] = useState("");
  const [newBody, setNewBody] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const syncEditorFromDoc = useCallback((doc: MemoryDocument) => {
    setSelectedDoc(doc);
    setEditTitle(doc.title);
    setEditSummary(doc.summary);
    setEditTags(doc.tags.join(", "));
    setEditBody(doc.body);
    setConflictMsg(null);
  }, []);

  const loadSelectedDoc = useCallback(
    async (relPath: string) => {
      setDocLoading(true);
      setConflictMsg(null);
      try {
        const res = await metaRelayApi.readMemory(relPath);
        syncEditorFromDoc(res.document);
      } catch (err) {
        onToast(err instanceof Error ? err.message : String(err));
      } finally {
        setDocLoading(false);
      }
    },
    [onToast, syncEditorFromDoc],
  );

  const refreshBrief = useCallback(
    async (preferredPath?: string) => {
      try {
        const [briefRes, tplRes] = await Promise.all([
          metaRelayApi.getMemoryBrief(),
          templates.length
            ? Promise.resolve({ templates })
            : metaRelayApi.getMemoryTemplates(),
        ]);
        setBrief(briefRes);
        if (!templates.length) setTemplates(tplRes.templates);
        setLoadError(null);

        const nextPath =
          preferredPath ??
          (selectedPath && briefRes.catalog.some((c) => c.path === selectedPath)
            ? selectedPath
            : briefRes.catalog[0]?.path ?? null);

        setSelectedPath(nextPath);
        if (nextPath) {
          await loadSelectedDoc(nextPath);
        } else {
          setSelectedDoc(null);
        }
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [loadSelectedDoc, selectedPath, templates],
  );

  useEffect(() => {
    void refreshBrief();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const catalog = useMemo(() => brief?.catalog ?? [], [brief]);
  const shortTermEntries = useMemo(
    () => extractScratchpadEntries(brief?.shortTerm ?? null),
    [brief],
  );
  const profileCount = useMemo(
    () => (brief?.profile ? 1 : catalog.filter((d) => d.type === "profile").length),
    [brief, catalog],
  );

  const filteredCatalog = useMemo(() => {
    const q = query.trim().toLowerCase();
    return catalog.filter((item: MemoryMeta) => {
      if (typeFilter !== "all" && item.type !== typeFilter) return false;
      if (!q) return true;
      return `${item.title} ${item.summary} ${item.tags.join(" ")} ${item.type} ${item.updatedBy} ${item.path}`
        .toLowerCase()
        .includes(q);
    });
  }, [catalog, query, typeFilter]);

  async function handleSelectDoc(relPath: string) {
    setSelectedPath(relPath);
    setEditorMode("edit");
    await loadSelectedDoc(relPath);
  }

  async function handleLogNote(e: React.FormEvent) {
    e.preventDefault();
    if (!noteText.trim()) return;
    setLoggingNote(true);
    try {
      const res = await metaRelayApi.logShortTerm({
        text: noteText.trim(),
        harness: "console",
        tags: parseTagsInput(noteTags),
      });
      setBrief((prev) => (prev ? { ...prev, shortTerm: res.document } : prev));
      setNoteText("");
      setNoteTags("");
      onToast("Logged note to short-term.md");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setLoggingNote(false);
    }
  }

  async function handleConfirmArchive() {
    const rev = brief?.shortTerm?.revision;
    if (!rev) return;
    try {
      const res = await metaRelayApi.clearShortTerm(rev, true);
      setBrief((prev) => (prev ? { ...prev, shortTerm: res.document } : prev));
      setArchiveOpen(false);
      onToast(
        res.archivedPath
          ? `Scratchpad archived to ${res.archivedPath}`
          : "Scratchpad cleared",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSaveDoc(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedDoc) return;
    if (!editTitle.trim() || !editSummary.trim()) {
      onToast("Title and summary are both required.");
      return;
    }
    setSavingEdit(true);
    setConflictMsg(null);
    try {
      const res = await metaRelayApi.writeMemory({
        path: selectedDoc.path,
        title: editTitle.trim(),
        summary: editSummary.trim(),
        tags: parseTagsInput(editTags),
        body: editBody,
        updatedBy: "console",
        expectedRevision: selectedDoc.revision,
      });
      syncEditorFromDoc(res.document);
      await refreshBrief(res.document.path);
      onToast(`Saved ${res.document.path}`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setConflictMsg(err.message);
      } else {
        onToast(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleDeleteDoc() {
    if (!deleteTarget) return;
    try {
      await metaRelayApi.deleteMemory(deleteTarget.path, deleteTarget.revision);
      const removedPath = deleteTarget.path;
      setDeleteTarget(null);
      onToast(`Deleted ${removedPath}`);
      setSelectedPath(null);
      await refreshBrief();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  function openCreateModal() {
    const defaultTpl = templates.find((t) => t.type === "note");
    setNewType("note");
    setNewSlug("");
    setNewTitle("");
    setNewSummary("");
    setNewTags("");
    setNewBody(defaultTpl ? defaultTpl.sections.map((s) => `${s}\n\n`).join("") : "");
    setCreateError(null);
    setCreateOpen(true);
  }

  function handleNewTypeChange(nextType: LongTermMemoryType) {
    setNewType(nextType);
    const tpl = templates.find((t) => t.type === nextType);
    if (tpl && !newBody.trim()) {
      setNewBody(tpl.sections.map((s) => `${s}\n\n`).join(""));
    }
  }

  async function handleCreateSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!newTitle.trim() || !newSummary.trim()) {
      setCreateError("Title and a one-line summary are required.");
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const res = await metaRelayApi.writeMemory({
        type: newType,
        slug: newSlug.trim() || undefined,
        title: newTitle.trim(),
        summary: newSummary.trim(),
        tags: parseTagsInput(newTags),
        body: newBody,
        updatedBy: "console",
      });
      setCreateOpen(false);
      onToast(`Created ${res.document.path}`);
      await refreshBrief(res.document.path);
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  }

  const selectedTemplateDesc = useMemo(
    () => templates.find((t) => t.type === newType)?.description,
    [templates, newType],
  );

  return (
    <section>
      <div className="page-heading">
        <div>
          <h1>Memory</h1>
          <p>
            Manage durable workspace knowledge and capture short-term notes shared across all harnesses.
          </p>
        </div>
        <button type="button" className="button primary" onClick={openCreateModal}>
          <Icon name="plus" />
          New Memory
        </button>
      </div>

      {loadError && (
        <div className="error-summary" style={{ marginTop: 16 }} role="alert">
          Cannot load memory store ({loadError}).
        </div>
      )}

      <div className="metrics" aria-live="polite">
        <div className="metric">
          <div className="metric-top">
            Long-Term Docs
            <span className="metric-icon">
              <Icon name="file" />
            </span>
          </div>
          <strong>{String(catalog.length).padStart(2, "0")}</strong>
          <small>Markdown files under ~/metarelay/memory</small>
        </div>
        <div className="metric">
          <div className="metric-top">
            Short-Term Notes
            <span className="metric-icon">
              <Icon name="clock" />
            </span>
          </div>
          <strong>{String(shortTermEntries.length).padStart(2, "0")}</strong>
          <small>
            {shortTermEntries.length
              ? "Active notes in short-term.md"
              : "Scratchpad is clean"}
          </small>
        </div>
        <div className="metric">
          <div className="metric-top">
            User Profile
            <span className="metric-icon">
              <Icon name="user" />
            </span>
          </div>
          <strong>{String(profileCount).padStart(2, "0")}</strong>
          <small>{profileCount ? "USER.md active" : "Profile not created yet"}</small>
        </div>
      </div>

      {/* Short-Term Scratchpad */}
      <section className="panel scratch" aria-label="Short-Term Scratchpad">
        <header className="panel-head">
          <div className="ws-inline">
            <span className="ws-square">
              <Icon name="clock" />
            </span>
            <div>
              <h2>Short-Term Scratchpad</h2>
              <small className="muted">
                Shared working log for active tasks &amp; handoffs
              </small>
            </div>
          </div>
          <div className="actions">
            <span className="badge">short-term.md</span>
            {brief?.shortTerm && (
              <span className="badge">rev {brief.shortTerm.revision}</span>
            )}
            <button
              type="button"
              className="button"
              disabled={shortTermEntries.length === 0}
              onClick={() => setArchiveOpen(true)}
            >
              <Icon name="archive" />
              Archive &amp; Clear
            </button>
          </div>
        </header>

        <div className="ws-panel-body">
          <form className="scratch-form" onSubmit={(e) => void handleLogNote(e)}>
            <label className="field">
              Quick note
              <input
                required
                placeholder="Capture a working note or handoff…"
                value={noteText}
                onChange={(e) => setNoteText(e.target.value)}
              />
            </label>
            <label className="field">
              Tags
              <input
                placeholder="e.g. runtime, review"
                value={noteTags}
                onChange={(e) => setNoteTags(e.target.value)}
              />
            </label>
            <button
              type="submit"
              className="button primary"
              disabled={loggingNote || !noteText.trim()}
            >
              {loggingNote ? "Logging…" : "Log Note"}
            </button>
          </form>

          <div className="scratch-notes">
            {shortTermEntries.length === 0 ? (
              <small className="muted">Scratchpad is empty.</small>
            ) : (
              shortTermEntries.map((entry, i) => (
                <div className="scratch-note" key={`${i}-${entry.slice(0, 24)}`}>
                  <i className="ws-dot" />
                  <span>{entry}</span>
                </div>
              ))
            )}
          </div>
        </div>
      </section>

      {/* Toolbar */}
      <div className="ws-toolbar">
        <label className="search" style={{ minWidth: 220, flex: "1 1 220px", maxWidth: 340 }}>
          <Icon name="search" />
          <input
            aria-label="Search memory"
            placeholder="Search memory by title, summary, tag…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <div className="ws-filter-group" role="group" aria-label="Memory type filters">
          {(["all", ...MEMORY_TYPES] as const).map((t) => (
            <button
              key={t}
              type="button"
              className="ws-pill"
              aria-pressed={typeFilter === t}
              onClick={() => setTypeFilter(t)}
            >
              {t === "all" ? "All" : t}
            </button>
          ))}
        </div>
      </div>

      {/* Master-Detail Split */}
      <div className="ws-split">
        <section className="panel ws-collection">
          <header className="panel-head">
            <div className="ws-inline">
              <span className="ws-square">
                <Icon name="file" />
              </span>
              <h2>Long-Term Memory</h2>
            </div>
            <span className="badge">{filteredCatalog.length} items</span>
          </header>

          <div>
            {loading ? (
              <p className="empty">Loading memory files…</p>
            ) : filteredCatalog.length === 0 ? (
              <p className="empty">
                {catalog.length === 0
                  ? "No long-term memory documents yet. Click New Memory to create one."
                  : "No matches. Try a different search or filter."}
              </p>
            ) : (
              filteredCatalog.map((item) => {
                const isSelected = item.path === selectedPath;
                return (
                  <article
                    key={item.path}
                    className={`ws-collection-item ${isSelected ? "selected" : ""}`}
                  >
                    <button
                      type="button"
                      className="ws-item-select"
                      aria-pressed={isSelected}
                      onClick={() => void handleSelectDoc(item.path)}
                    >
                      <div className="ws-row-top">
                        <span className="badge ws-badge-blue">{item.type}</span>
                        <span className="ws-row-meta">
                          {item.updatedBy} · {formatDate(item.updatedAt)}
                        </span>
                      </div>
                      <strong>{item.title}</strong>
                      <p>{item.summary}</p>
                    </button>
                    {item.tags.length > 0 && (
                      <div className="ws-tag-row">
                        {item.tags.map((tag) => (
                          <span className="ws-tag" key={tag}>
                            {tag}
                          </span>
                        ))}
                      </div>
                    )}
                  </article>
                );
              })
            )}
          </div>
        </section>

        <section className="panel ws-inspector">
          {docLoading ? (
            <p className="empty">Loading document…</p>
          ) : !selectedDoc ? (
            <p className="empty">Select a memory document or create a new one.</p>
          ) : (
            <>
              <header className="panel-head">
                <div className="ws-inline">
                  <span className="ws-square">
                    <Icon name="edit" />
                  </span>
                  <div>
                    <h2>Memory Inspector</h2>
                    <p>
                      <code>{selectedDoc.path}</code>
                    </p>
                  </div>
                </div>
                <div className="actions">
                  <span className="badge">rev {selectedDoc.revision}</span>
                  <span className="badge ws-badge-blue">{selectedDoc.type}</span>
                </div>
              </header>

              <form
                className="ws-panel-body ws-editor"
                onSubmit={(e) => void handleSaveDoc(e)}
              >
                {conflictMsg && (
                  <div className="error-summary ws-conflict-bar" role="alert">
                    <span>{conflictMsg}</span>
                    <button
                      type="button"
                      className="button"
                      onClick={() => void loadSelectedDoc(selectedDoc.path)}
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
                  Summary *
                  <input
                    required
                    value={editSummary}
                    onChange={(e) => setEditSummary(e.target.value)}
                  />
                </label>

                <label className="field">
                  Tags (comma-separated)
                  <input
                    value={editTags}
                    onChange={(e) => setEditTags(e.target.value)}
                    placeholder="architecture, runtime"
                  />
                </label>

                <div className="ws-row-top">
                  <strong style={{ fontSize: 13 }}>Markdown Body</strong>
                  <div className="tabs" role="tablist" style={{ width: "auto" }}>
                    <button
                      type="button"
                      className="button"
                      role="tab"
                      aria-selected={editorMode === "edit"}
                      onClick={() => setEditorMode("edit")}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="button"
                      role="tab"
                      aria-selected={editorMode === "preview"}
                      onClick={() => setEditorMode("preview")}
                    >
                      Preview
                    </button>
                  </div>
                </div>

                {editorMode === "edit" ? (
                  <label className="field">
                    Markdown source
                    <textarea
                      className="ws-textarea"
                      rows={10}
                      value={editBody}
                      onChange={(e) => setEditBody(e.target.value)}
                    />
                  </label>
                ) : (
                  <MarkdownPreview content={editBody} />
                )}

                <div className="ws-foot">
                  <small className="muted">
                    Updated by <code>{selectedDoc.updatedBy}</code> ·{" "}
                    {formatDate(selectedDoc.updatedAt)}
                  </small>
                  <div className="actions">
                    {selectedDoc.path !== "USER.md" && (
                      <button
                        type="button"
                        className="button danger"
                        onClick={() => setDeleteTarget(selectedDoc)}
                      >
                        <Icon name="trash" />
                        Delete
                      </button>
                    )}
                    <button
                      type="submit"
                      className="button primary"
                      disabled={savingEdit}
                    >
                      {savingEdit ? "Saving…" : "Save"}
                    </button>
                  </div>
                </div>
              </form>
            </>
          )}
        </section>
      </div>

      {/* Create Memory Modal */}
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
                <h2>New Memory Document</h2>
                <p>Structured long-term Markdown stored under ~/metarelay/memory.</p>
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
              onSubmit={(e) => void handleCreateSubmit(e)}
            >
              {createError && (
                <div className="error-summary" role="alert">
                  {createError}
                </div>
              )}

              <div className="field-grid">
                <label className="field">
                  Template type
                  <select
                    value={newType}
                    onChange={(e) =>
                      handleNewTypeChange(e.target.value as LongTermMemoryType)
                    }
                  >
                    {MEMORY_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </label>

                {newType !== "profile" && (
                  <label className="field">
                    Slug (optional)
                    <input
                      value={newSlug}
                      onChange={(e) => setNewSlug(e.target.value)}
                      placeholder="auto-generated-from-title"
                    />
                  </label>
                )}
              </div>

              {selectedTemplateDesc && <p className="hint">{selectedTemplateDesc}</p>}

              <label className="field">
                Title *
                <input
                  required
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="e.g. Keep MCP proxy state local"
                />
              </label>

              <label className="field">
                One-line summary *
                <input
                  required
                  value={newSummary}
                  onChange={(e) => setNewSummary(e.target.value)}
                  placeholder="Concise summary indexed for search and brief listings"
                />
              </label>

              <label className="field">
                Tags (comma-separated)
                <input
                  value={newTags}
                  onChange={(e) => setNewTags(e.target.value)}
                  placeholder="architecture, runtime"
                />
              </label>

              <label className="field">
                Markdown body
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
                  {creating ? "Creating…" : "Create Memory"}
                </button>
              </footer>
            </form>
          </div>
        </div>
      )}

      {/* Archive Short-Term Confirm Modal */}
      {archiveOpen && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setArchiveOpen(false);
          }}
        >
          <div className="modal-panel confirm" role="dialog" aria-modal="true">
            <header className="panel-head">
              <div>
                <h2>Archive &amp; Clear Scratchpad</h2>
                <p>Snapshot short-term.md before resetting it.</p>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="Close"
                onClick={() => setArchiveOpen(false)}
              >
                <Icon name="close" />
              </button>
            </header>
            <div className="panel-content">
              <p>
                Archive the current <strong>{shortTermEntries.length}</strong> note(s) to{" "}
                <code>~/metarelay/memory/.archive/</code> and reset <code>short-term.md</code>?
              </p>
            </div>
            <footer className="panel-footer">
              <button
                type="button"
                className="button"
                onClick={() => setArchiveOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="button primary"
                onClick={() => void handleConfirmArchive()}
              >
                Archive &amp; Clear
              </button>
            </footer>
          </div>
        </div>
      )}

      {/* Delete Memory Confirm Modal */}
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
                <h2>Delete Memory</h2>
                <p>Remove {deleteTarget.path} from long-term memory.</p>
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
                Are you sure you want to delete <strong>{deleteTarget.title}</strong>? This removes{" "}
                <code>{deleteTarget.path}</code> from disk.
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
                onClick={() => void handleDeleteDoc()}
              >
                Delete Memory
              </button>
            </footer>
          </div>
        </div>
      )}
    </section>
  );
}

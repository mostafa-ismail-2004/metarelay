import { useCallback, useEffect, useMemo, useState } from "react";
import { Icon } from "./Icons";
import { MarkdownPreview } from "./MarkdownPreview";
import {
  metaRelayApi,
  type SkillDocument,
  type SkillMeta,
} from "../lib/api";

function parseCsvInput(raw: string): string[] {
  return [...new Set(raw.split(",").map((v) => v.trim()).filter(Boolean))];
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

export function SkillsView({ onToast }: { onToast: (msg: string) => void }) {
  const [skills, setSkills] = useState<SkillMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [tagFilter, setTagFilter] = useState<string>("all");
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [selectedSkill, setSelectedSkill] = useState<SkillDocument | null>(null);
  const [skillLoading, setSkillLoading] = useState(false);

  const [inspectorTab, setInspectorTab] = useState<"instructions" | "files">("instructions");
  const [selectedFile, setSelectedFile] = useState<string>("");
  const [fileContent, setFileContent] = useState<string>("");
  const [fileLoading, setFileLoading] = useState(false);

  // Create/Edit Modal
  const [modalOpen, setModalOpen] = useState(false);
  const [editingSkill, setEditingSkill] = useState<SkillDocument | null>(null);
  const [formName, setFormName] = useState("");
  const [formDesc, setFormDesc] = useState("");
  const [formTriggers, setFormTriggers] = useState("");
  const [formTags, setFormTags] = useState("");
  const [formBody, setFormBody] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Delete confirm
  const [deleteTarget, setDeleteTarget] = useState<SkillDocument | null>(null);

  const loadSkillFile = useCallback(
    async (skillName: string, relPath: string) => {
      setSelectedFile(relPath);
      if (!relPath) {
        setFileContent("");
        return;
      }
      setFileLoading(true);
      try {
        const res = await metaRelayApi.readSkillFile(skillName, relPath);
        setFileContent(res.content);
      } catch (err) {
        setFileContent(`Failed to load file: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setFileLoading(false);
      }
    },
    [],
  );

  const loadSkillDetail = useCallback(
    async (skillName: string) => {
      setSkillLoading(true);
      try {
        const res = await metaRelayApi.loadSkill(skillName);
        setSelectedSkill(res.skill);
        const files = res.skill.files ?? [];
        const first = files[0] ?? "";
        setSelectedFile(first);
        if (first) {
          void loadSkillFile(skillName, first);
        } else {
          setFileContent("");
        }
      } catch (err) {
        onToast(err instanceof Error ? err.message : String(err));
      } finally {
        setSkillLoading(false);
      }
    },
    [loadSkillFile, onToast],
  );

  const refreshSkills = useCallback(
    async (preferredName?: string) => {
      try {
        const res = await metaRelayApi.listSkills();
        setSkills(res.skills);
        setLoadError(null);

        const nextName =
          preferredName ??
          (selectedName && res.skills.some((s) => s.name === selectedName)
            ? selectedName
            : res.skills[0]?.name ?? null);

        setSelectedName(nextName);
        if (nextName) {
          await loadSkillDetail(nextName);
        } else {
          setSelectedSkill(null);
        }
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [loadSkillDetail, selectedName],
  );

  useEffect(() => {
    void refreshSkills();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const allTags = useMemo(
    () => [...new Set(skills.flatMap((s) => s.tags))].sort(),
    [skills],
  );

  const filteredSkills = useMemo(() => {
    const q = query.trim().toLowerCase();
    return skills.filter((item) => {
      if (tagFilter !== "all" && !item.tags.includes(tagFilter)) return false;
      if (!q) return true;
      return `${item.name} ${item.description} ${item.triggers.join(" ")} ${item.tags.join(" ")}`
        .toLowerCase()
        .includes(q);
    });
  }, [skills, query, tagFilter]);

  function openNewModal() {
    setEditingSkill(null);
    setFormName("");
    setFormDesc("");
    setFormTriggers("");
    setFormTags("");
    setFormBody("# Instructions\n\nDescribe step-by-step guidance for harnesses.\n");
    setFormError(null);
    setModalOpen(true);
  }

  function openEditModal(skill: SkillDocument) {
    setEditingSkill(skill);
    setFormName(skill.name);
    setFormDesc(skill.description);
    setFormTriggers(skill.triggers.join(", "));
    setFormTags(skill.tags.join(", "));
    setFormBody(skill.body);
    setFormError(null);
    setModalOpen(true);
  }

  async function handleSaveSkill(e: React.FormEvent) {
    e.preventDefault();
    const cleanedName = formName.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(cleanedName)) {
      setFormError(
        "Skill slug must start with lowercase alphanumeric and use only lowercase letters, numbers, hyphens, or underscores.",
      );
      return;
    }
    if (!formDesc.trim()) {
      setFormError("Description is required.");
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      const res = await metaRelayApi.writeSkill({
        name: cleanedName,
        description: formDesc.trim(),
        triggers: parseCsvInput(formTriggers),
        tags: parseCsvInput(formTags),
        body: formBody,
        expectedRevision: editingSkill?.revision,
      });
      setModalOpen(false);
      setInspectorTab("instructions");
      onToast(editingSkill ? `Updated skill "${res.skill.name}"` : `Created skill "${res.skill.name}"`);
      await refreshSkills(res.skill.name);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteSkill() {
    if (!deleteTarget) return;
    try {
      await metaRelayApi.deleteSkill(deleteTarget.name);
      const deletedName = deleteTarget.name;
      setDeleteTarget(null);
      setSelectedName(null);
      onToast(`Deleted skill "${deletedName}"`);
      await refreshSkills();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <section>
      <div className="page-heading">
        <div>
          <h1>Skills</h1>
          <p>
            Browse reusable instructions, triggers, and companion files served via progressive disclosure.
          </p>
        </div>
        <button type="button" className="button primary" onClick={openNewModal}>
          <Icon name="plus" />
          New Skill
        </button>
      </div>

      {loadError && (
        <div className="error-summary" style={{ marginTop: 16 }} role="alert">
          Cannot load skills store ({loadError}).
        </div>
      )}

      <div className="ws-toolbar" style={{ marginTop: 20 }}>
        <label className="search" style={{ minWidth: 220, flex: "1 1 220px", maxWidth: 340 }}>
          <Icon name="search" />
          <input
            aria-label="Search skills"
            placeholder="Search skills by name, trigger, tag…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <div className="ws-filter-group" role="group" aria-label="Skill tag filters">
          <button
            type="button"
            className="ws-pill"
            aria-pressed={tagFilter === "all"}
            onClick={() => setTagFilter("all")}
          >
            All
          </button>
          {allTags.map((tag) => (
            <button
              key={tag}
              type="button"
              className="ws-pill"
              aria-pressed={tagFilter === tag}
              onClick={() => setTagFilter(tag)}
            >
              {tag}
            </button>
          ))}
        </div>
      </div>

      <div className="ws-split">
        <section className="panel ws-collection">
          <header className="panel-head">
            <div className="ws-inline">
              <span className="ws-square">
                <Icon name="skills" />
              </span>
              <h2>Skill Catalog</h2>
            </div>
            <span className="badge">{filteredSkills.length} items</span>
          </header>

          <div>
            {loading ? (
              <p className="empty">Loading skills…</p>
            ) : filteredSkills.length === 0 ? (
              <p className="empty">
                {skills.length === 0
                  ? "No skills registered yet under ~/metarelay/skills. Click New Skill to create one."
                  : "No skills match your search or tag filter."}
              </p>
            ) : (
              filteredSkills.map((item) => {
                const isSelected = item.name === selectedName;
                return (
                  <article
                    key={item.name}
                    className={`ws-collection-item ${isSelected ? "selected" : ""}`}
                  >
                    <button
                      type="button"
                      className="ws-item-select"
                      aria-pressed={isSelected}
                      onClick={() => {
                        setSelectedName(item.name);
                        setInspectorTab("instructions");
                        void loadSkillDetail(item.name);
                      }}
                    >
                      <div className="ws-row-top">
                        <strong>{item.name}</strong>
                        <span className="badge">
                          {item.files.length} {item.files.length === 1 ? "file" : "files"}
                        </span>
                      </div>
                      <p className="ws-clamp-2">{item.description}</p>
                    </button>
                    {(item.triggers.length > 0 || item.tags.length > 0) && (
                      <div className="ws-tag-row">
                        {item.triggers.map((trigger) => (
                          <span className="badge ws-badge-blue" key={`tr-${trigger}`}>
                            {trigger}
                          </span>
                        ))}
                        {item.tags.map((tag) => (
                          <span className="ws-tag" key={`tg-${tag}`}>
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
          {skillLoading ? (
            <p className="empty">Loading skill instructions…</p>
          ) : !selectedSkill ? (
            <p className="empty">Select a skill from the catalog or create a new one.</p>
          ) : (
            <>
              <header className="panel-head">
                <div className="ws-inline">
                  <span className="ws-square">
                    <Icon name="skills" />
                  </span>
                  <div>
                    <h2>Skill Inspector</h2>
                    <p>
                      <code>~/metarelay/skills/{selectedSkill.name}/SKILL.md</code> ·{" "}
                      {formatDate(selectedSkill.updatedAt)}
                    </p>
                  </div>
                </div>
                <div className="actions">
                  <button
                    type="button"
                    className="button"
                    onClick={() => openEditModal(selectedSkill)}
                  >
                    <Icon name="edit" />
                    Edit Skill
                  </button>
                  <button
                    type="button"
                    className="button danger"
                    onClick={() => setDeleteTarget(selectedSkill)}
                  >
                    <Icon name="trash" />
                    Delete
                  </button>
                </div>
              </header>

              <div className="ws-panel-body ws-editor">
                <div>
                  <h3>{selectedSkill.name}</h3>
                  <p className="muted" style={{ marginTop: 4 }}>
                    {selectedSkill.description}
                  </p>
                </div>

                {selectedSkill.triggers.length > 0 && (
                  <div className="ws-inline">
                    <span className="ws-meta-label">TRIGGERS</span>
                    {selectedSkill.triggers.map((trigger) => (
                      <span className="badge ws-badge-blue" key={trigger}>
                        {trigger}
                      </span>
                    ))}
                  </div>
                )}

                {selectedSkill.tags.length > 0 && (
                  <div className="ws-inline">
                    <span className="ws-meta-label">TAGS</span>
                    {selectedSkill.tags.map((tag) => (
                      <span className="ws-tag" key={tag}>
                        {tag}
                      </span>
                    ))}
                  </div>
                )}

                <div className="tabs" role="tablist">
                  <button
                    type="button"
                    className="button"
                    role="tab"
                    aria-selected={inspectorTab === "instructions"}
                    onClick={() => setInspectorTab("instructions")}
                  >
                    Instructions (Level 2)
                  </button>
                  <button
                    type="button"
                    className="button"
                    role="tab"
                    aria-selected={inspectorTab === "files"}
                    onClick={() => setInspectorTab("files")}
                  >
                    Attached Files ({selectedSkill.files.length})
                  </button>
                </div>

                {inspectorTab === "instructions" ? (
                  <MarkdownPreview
                    content={selectedSkill.body}
                    emptyText="No instructions body written yet."
                  />
                ) : selectedSkill.files.length === 0 ? (
                  <p className="empty">
                    This skill has no companion files under references/ or scripts/.
                  </p>
                ) : (
                  <div className="stack">
                    <div className="ws-files">
                      {selectedSkill.files.map((relPath) => (
                        <button
                          key={relPath}
                          type="button"
                          className="ws-file-btn"
                          aria-pressed={selectedFile === relPath}
                          onClick={() => void loadSkillFile(selectedSkill.name, relPath)}
                        >
                          <Icon name="file" />
                          <span>{relPath}</span>
                        </button>
                      ))}
                    </div>

                    {selectedFile && (
                      <div className="stack">
                        <code style={{ fontSize: 12, color: "var(--muted)" }}>
                          {selectedFile}
                        </code>
                        {fileLoading ? (
                          <p className="empty">Loading {selectedFile}…</p>
                        ) : selectedFile.endsWith(".md") ? (
                          <MarkdownPreview content={fileContent} />
                        ) : (
                          <pre className="ws-log">{fileContent}</pre>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      </div>

      {/* Create / Edit Skill Modal */}
      {modalOpen && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setModalOpen(false);
          }}
        >
          <div className="modal-panel" role="dialog" aria-modal="true">
            <header className="panel-head">
              <div>
                <h2>{editingSkill ? `Edit ${editingSkill.name}` : "Create Skill"}</h2>
                <p>Structured skill definition (stored as SKILL.md without raw YAML editing).</p>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="Close"
                onClick={() => setModalOpen(false)}
              >
                <Icon name="close" />
              </button>
            </header>

            <form
              className="panel-content stack"
              onSubmit={(e) => void handleSaveSkill(e)}
            >
              {formError && (
                <div className="error-summary" role="alert">
                  {formError}
                </div>
              )}

              <label className="field">
                Slug name *
                <input
                  required
                  disabled={Boolean(editingSkill)}
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  placeholder="e.g. deploy-checks"
                />
              </label>

              <label className="field">
                Description *
                <input
                  required
                  value={formDesc}
                  onChange={(e) => setFormDesc(e.target.value)}
                  placeholder="Concise Level-1 catalog summary of when to use this skill"
                />
              </label>

              <div className="field-grid">
                <label className="field">
                  Triggers (comma-separated)
                  <input
                    value={formTriggers}
                    onChange={(e) => setFormTriggers(e.target.value)}
                    placeholder="review workspace, friday review"
                  />
                </label>

                <label className="field">
                  Tags (comma-separated)
                  <input
                    value={formTags}
                    onChange={(e) => setFormTags(e.target.value)}
                    placeholder="workspace, maintenance"
                  />
                </label>
              </div>

              <label className="field">
                Markdown instructions *
                <textarea
                  required
                  className="ws-textarea"
                  rows={10}
                  value={formBody}
                  onChange={(e) => setFormBody(e.target.value)}
                />
              </label>

              <footer className="panel-footer" style={{ marginInline: -20, marginBottom: -16 }}>
                <button
                  type="button"
                  className="button"
                  onClick={() => setModalOpen(false)}
                >
                  Cancel
                </button>
                <button type="submit" className="button primary" disabled={saving}>
                  {saving ? "Saving…" : "Save Skill"}
                </button>
              </footer>
            </form>
          </div>
        </div>
      )}

      {/* Delete Skill Confirm Modal */}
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
                <h2>Delete Skill</h2>
                <p>Remove {deleteTarget.name} from shared skills.</p>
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
                Delete skill <strong>{deleteTarget.name}</strong> and its companion files from{" "}
                <code>~/metarelay/skills/{deleteTarget.name}</code>?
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
                onClick={() => void handleDeleteSkill()}
              >
                Delete Skill
              </button>
            </footer>
          </div>
        </div>
      )}
    </section>
  );
}

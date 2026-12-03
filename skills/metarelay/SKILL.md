---
name: metarelay
description: Use MetaRelay's shared MCP tools for cross-harness memory, skills, workflows, and session relay handoffs across Codex, Claude Code, OpenClaw, and Antigravity. Load this skill whenever starting a non-trivial task, switching harnesses or pulling a handoff, recording a decision or user correction, or checking shared skills.
---

# MetaRelay — Shared Workspace Skill

MetaRelay connects your local AI harnesses (Codex, Claude Code, OpenClaw, Antigravity) to one shared workspace. Always interact with shared skills, memory, workflows, and session relay through MetaRelay's MCP tools (`skill_*`, `memory_*`, `workflow_*`, `relay_*`) — **never** read or write `~/.metarelay/` via raw shell or filesystem tools.

---

## 1. Shared Skills (Progressive Disclosure)

Skills follow 3-level Progressive Disclosure so your context stays lean:
1. **Level 1 — Metadata**: Scan the 1-line skill catalog in MetaRelay's MCP instructions, or call `skill_list()` / `skill_search(query)` when looking for specialized procedures.
2. **Level 2 — Full Instructions**: When a skill matches the current task, call `skill_load(name)` to read its `SKILL.md` and see any companion files (`references/`, `scripts/`).
3. **Level 3 — Companion Files**: Only call `skill_read_file(name, path)` if `SKILL.md` points you to a specific reference or script needed for the current step.

---

## 2. Shared Workflows (Reusable & Scheduled Procedures)

Know when to use **Workflow** vs. **Skill** vs. **Memory**:
- **Workflow (`workflow_*`)**: A repeatable, step-by-step procedure or scheduled job (e.g. Friday secretary review, weekly memory consolidation, release checklist).
- **Skill (`skill_*`)**: Domain expertise, standards, or tool patterns applied across many different tasks.
- **Memory (`memory_*`)**: Facts, preferences, decisions, lessons, and outputs produced *by* tasks or workflows.

### Running & Discovering Workflows
1. Check the 1-line workflow catalog in MetaRelay's MCP instructions, or call `workflow_list(tag?, scheduledOnly?)`.
2. When the user asks to run a named or recurring procedure, call `workflow_load(name)` first and follow its steps verbatim.
3. To check what a scheduled workflow did on previous runs, call `workflow_runs(name, limit?)`.

### Creating & Updating Workflows (`workflow_write`)
1. Provide a lowercase slug `name`, clear `title`, concise 1–2 sentence `description` (shown in MCP instructions), and explicit step-by-step Markdown `body`.
2. Each workflow gets a stable auto-generated `id` (`wf_<hex>`) preserved across edits — do not overwrite or invent IDs manually.
3. Optional `schedule` block for OS-cron execution:
   - `cron`: standard 5-field expression (e.g. `"0 17 * * 5"` for Fridays at 17:00)
   - `enabled`: default `false` unless the user explicitly asks to activate the schedule
   - `harness`: `"auto"` | `"codex"` | `"claude"` | `"openclaw"` (omit `model` to use the harness's default)
   - Note: enabling or changing a schedule in Markdown only updates the file; tell the user to run `metarelay workflows sync-schedules` (or toggle it in the Console) if OS cron sync is needed.
4. **Conflict safety**: Before editing an existing workflow, call `workflow_load(name)` and pass its `revision` as `expectedRevision`. On conflict, merge and retry — never blindly overwrite.

---

## 3. Reading Shared Memory

1. **Start of a non-trivial task, handoff, or past-work question**:
   - Call `memory_brief()` first.
   - It returns `USER.md` (persistent user preferences), `short-term.md` (recent timestamped highlights), and a compact catalog (`path`, `type`, `title`, `summary`, `tags`) of all long-term memories in **one call**.
2. **Targeted deep reads**:
   - Scan the `title` and `summary` fields returned by `memory_brief()` or `memory_list()`.
   - Call `memory_read(path)` **only** on the 1–2 files relevant to the current task.
   - Use `memory_search(query, type?, tag?)` when looking for specific terms, identifiers, or past decisions.

---

## 4. Writing Shared Memory (2-Tier Model)

You have full authority to write directly to **long-term** memory OR log to **short-term** memory depending on durability:

### Write Directly to Long-Term (`memory_write`)
Use `memory_write` immediately when the signal is clearly durable:

| `type` | Target Path | When to use |
| --- | --- | --- |
| `profile` | `USER.md` | Enduring user preferences, tone, stack, or communication rules |
| `decision` | `decisions/<slug>.md` | Architectural, product, or workflow decisions and their rationale |
| `lesson` | `lessons/<slug>.md` | User corrections or gotchas so **no other harness repeats the mistake** |
| `project` | `projects/<slug>.md` | Repo architecture, key invariants, and milestone status |
| `review` | `reviews/<YYYY-MM-DD>-<slug>.md` | Periodic reviews (e.g. Friday review) and cross-harness handoff summaries |
| `note` | `notes/<slug>.md` | Reusable reference material or runbooks |

### Log to Short-Term (`memory_log`)
Use `memory_log(text, { harness, tags? })` for working highlights, intermediate findings, or tentative context that might matter across harnesses this week. `short-term.md` is triaged and wiped weekly.

### Never Store in Memory
- API keys, tokens, passwords, OAuth secrets, or private credentials
- Raw build/compiler/test logs or transient debugging noise
- Unverified speculation presented as fact

---

## 5. Metadata & Conflict-Safety Rules

1. **Always write a crisp `summary`** (1–2 sentences) and concise `tags` in every `memory_write` call so other harnesses can decide whether to open the file from `memory_list()` alone.
2. **Always pass `updatedBy`** with your harness name (`codex`, `claude`, `openclaw`, or `antigravity`).
3. **Conflict detection (`expectedRevision`)**:
   - Before updating an existing file, call `memory_read(path)` and pass its `revision` as `expectedRevision` to `memory_write`.
   - If `memory_write` returns a `CONFLICT` error with the latest `currentRevision` and `currentContent`, **merge** your edits with the latest content and retry once. Never blindly overwrite another harness's changes.

---

## 6. Weekly Consolidation Protocol

When asked to consolidate short-term memory:
1. Call `memory_read("short-term.md")` and record its exact `revision`.
2. Call `memory_list()` to inspect existing long-term files so you merge rather than duplicate.
3. Promote genuinely durable highlights into the proper long-term templates via `memory_write` (respecting `expectedRevision` when updating existing files).
4. Discard ephemeral or obsolete lines.
---

## 7. Cross-Harness Session Relay (`relay_*`)

Use Session Relay whenever continuing work started in another harness (Codex, Claude Code, OpenClaw, or Antigravity):

1. **Pulling a Staged Handoff (`relay_pull`)**:
   - When the user pastes a handoff prompt containing an ID (e.g. `hr_a1b2c3d4`), call `relay_pull(handoffId)` immediately to load the prepared context and workspace metadata (`title`, `cwd`, `content`).
2. **Pulling Directly From Another Harness (`relay_list_sessions` + `relay_extract`)**:
   - Call `relay_list_sessions(harness?, limit?)` to find the target session, then call `relay_extract(harness, sessionId?)`.
3. **Oversize Raw Transcripts (`RAW_CONTEXT_TOO_LARGE`)**:
   - MetaRelay never silently drops turns in raw mode and caps raw harness handoffs at 200,000 characters.
   - If `relay_extract` returns `code: "RAW_CONTEXT_TOO_LARGE"`, inspect `readyHarnesses` in the error payload — pick a healthy harness/model or ask the user which one to compact with, then re-call `relay_extract` with `mode: "compact"`, `compactionHarness`, optional `compactionModel`, and `compactionEffort` (defaults to `"medium"`).

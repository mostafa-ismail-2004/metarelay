# MetaRelay Web Console

Single-page React + Vite web console served by the MetaRelay daemon (default `http://127.0.0.1:3847`) with a unified Light / Dark / System theme (`console/index.html`, `console/src/styles.css`).

## Workspace Views

- **Session Relay (`console/src/components/RelayView.tsx`)**: Live cross-harness session transfer workspace backed by `/api/relay/*`:
  - **AI Compaction Setting**: `Keep Recent Turns` persisted on **Save** in `~/.metarelay/config.yml`. Raw vs AI Compact is chosen per extraction, not saved.
  - **Native Compaction Harnesses Readiness**: Live auth probes of native-provider harnesses (`codex`, `claude`, `agy` — wrapper harnesses excluded) showing `Ready` or `Auth Required` hints; runtime errors from ready harnesses surface directly.
  - **Native Sessions Catalog & Context Extractor**: Searchable, source-filtered list of local Codex, Claude Code, OpenClaw, and Antigravity sessions, explicit compaction harness, distinct model & Thinking Effort slider, Preview / Raw Markdown output, **Stage & Copy Handoff** (after valid preparation), **Staged Handoffs** list (`hr_...` IDs for `relay_pull`), and CLI command bar.
- **MCP Proxy (`console/src/App.tsx`)**: Live server registry backed by `/api/mcp/*` (Quick Connect presets, custom `stdio` / `http` / `sse` forms, OAuth 2.1 connect/revoke, enable toggles, tool inspector drawer).
- **Memory (`console/src/components/MemoryView.tsx`)**: Live 2-tier shared Markdown workspace backed by `/api/memory/*`:
  - **Short-Term Scratchpad** (`short-term.md`): inline quick-note logger with tags and revision-guarded Archive & Clear into `.archive/`.
  - **Long-Term Memory**: search, template-type filter pills (`profile`, `decision`, `lesson`, `project`, `review`, `note`), structured Edit/Preview Markdown inspector with 409 conflict detection, and `+ New Memory` modal (no raw YAML editing).
- **Skills (`console/src/components/SkillsView.tsx`)**: Live Progressive Disclosure catalog backed by `/api/skills/*`:
  - Level 1 searchable, tag-filtered skill catalog with triggers and file counts.
  - Level 2 instructions viewer and structured Create/Edit modal (`expectedRevision`-checked).
  - Level 3 companion files browser (`references/`, `scripts/`) fetched on demand via `/api/skills/:name/file`.
- **Workflows (`console/src/components/WorkflowsView.tsx`)**: Live OS-cron-backed workflow studio backed by `/api/workflows/*`:
  - Searchable catalog with immutable `wf_...` IDs, `Seed Defaults`, `Sync OS Schedules`, quick `Run Now` / `Dry Run`, and schedule toggles.
  - Two-tab inspector: **Definition & Schedule** (cron presets, `auto | codex | claude | openclaw` harness selector, optional model override, timeout, Save & Sync OS) and **Run History** (status/trigger pills, duration, expandable monospace run logs).

## Development & Build

- `npm --workspace console run dev` — standalone Vite dev server (proxies `/api` and `/mcp` to the daemon).
- `npm --workspace console run build` — compiles `console/dist/`, which the MetaRelay daemon serves directly.

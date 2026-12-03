<!-- metarelay -->

## MetaRelay — Shared Workspace, Skills, Memory & Session Relay

Use MetaRelay's MCP tools (`memory_*`, `skill_*`, `workflow_*`, `relay_*`) for shared context across harnesses — never read or write `~/.metarelay/` with raw file or shell tools.

- **Session Relay & Handoffs**: When given a staged handoff ID (`hr_...`), call `relay_pull(handoffId)` first to load the prepared context. To pull directly from another harness, call `relay_list_sessions` + `relay_extract(harness, sessionId?, mode?, compactionHarness?, compactionEffort?)` (if `RAW_CONTEXT_TOO_LARGE` is returned, choose one of the returned `readyHarnesses` or ask the user and re-call with `mode: "compact"`).
- **Before non-trivial tasks or handoffs**: call `memory_brief` to load `USER.md`, recent `short-term.md` highlights, and the summary catalog of all long-term memories.
- **Shared skills (Progressive Disclosure)**: check the skill catalog in MetaRelay's MCP instructions or call `skill_list` / `skill_search(query)`. When a task matches a skill, call `skill_load(name)` before acting, and `skill_read_file(name, path)` only if it references companion files.
- **Shared workflows**: check the workflow catalog in MetaRelay's MCP instructions or call `workflow_list()`. Before running a recurring procedure (e.g. Friday review, memory consolidation), call `workflow_load(name)`; use `workflow_write` to save/update reusable or scheduled procedures and `workflow_runs(name)` to inspect past executions.
- **Targeted memory lookup**: call `memory_read(path)` only on relevant files, or `memory_search(query)` for specific terms.
- **Write back**: call `memory_write` directly for durable decisions, user preferences/corrections, project invariants, or reviews (always include a 1–2 line `summary` and pass `expectedRevision` on updates); call `memory_log` for working highlights.
- **Full rules & templates**: load the `metarelay` skill (`SKILL.md`).
<!-- /metarelay -->

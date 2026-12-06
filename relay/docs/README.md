# MetaRelay Session Relay (`relay/`)

Retroactive cross-harness context extraction & optional AI compaction so you can stop in **Codex**, **Claude Code**, **OpenClaw**, or **Antigravity** and pick up right where you left off in any other harness.

## Design

- **Tolerant JSONL Extractors (`relay/extractors.ts`)**: Reads local native session logs (`~/.codex/sessions`, `~/.claude/projects`, `~/.openclaw/agents`, `~/.gemini/antigravity/brain`) without touching or mutating any harness's private state. Extracts clean `user` / `assistant` turns cleanly, stripping base64 media payloads.
- **Two Transfer Modes (`relay/compactor.ts`)**:
  - **`raw` (Verbatim)**: Extracts all conversation turns verbatim without dropping content, computes `charCount` and `o200k_base` `tokenCount`, and guards harness handoffs at an internal `200,000`-char limit (`RAW_CONTEXT_TOO_LARGE` returns live ready compaction harnesses so the agent can choose or ask the user).
  - **`compact` (AI-Compacted)**: Uses an explicitly chosen, healthy native-provider harness CLI (`codex | claude | agy | cursor | opencode`) + optional `compactionModel` + `compactionEffort` (`low | medium | high | xhigh | max`, defaulting to `medium`) to summarize older turns into Goal / Decisions / Touched Files / Next Steps, keeping the last `keepRecentTurns` verbatim, recalculating `charCount` and `tokenCount`, and caching results under `~/.metarelay/.state/relay-cache/`.
- **Native Harness Auth Readiness (`relay/health.ts`)**:
  - Probes installed native-provider CLIs (e.g. `codex login status`, `claude auth status`, `agy models`, plus Cursor and OpenCode) dynamically for installation, authentication status, and supported models — unauthenticated harnesses are disabled/greyed out in the Console UI, while runtime errors from ready harnesses are returned as-is.
- **Agents and the CLI always get compacted context**: `relay_extract` and `metarelay relay extract` have no raw option. Without a compaction harness they fail with `COMPACTION_HARNESS_REQUIRED` and the list of ready harnesses, so the agent can pick one or ask the user. Raw extraction remains only in the Web Console (and its REST API) for previewing a session verbatim.
- **Persisted Setting (`config.yml` / `~/.metarelay/config.yml`)**: only `keepRecentTurns` (turns kept verbatim after the AI-compacted brief) persists, atomically, without overwriting other config sections. Retired `mode` / `maxRawChars` keys in older user files are dropped on the next save.

## Interfaces

- **Staged Handoffs (`relay/handoffs.ts`)**: Once a valid context is prepared (`raw` ≤ 200k or AI-compacted), staging saves a temporary file (`hr_<8-hex>.json`, 24h TTL) under `~/.metarelay/.state/relay-handoffs/` so any harness can pull it in one MCP call via `relay_pull`.
- **MCP Tools (`relay/mcp-provider.ts`)**: `relay_list_sessions`, `relay_extract` (always AI-compacted; without `compactionHarness` it returns `COMPACTION_HARNESS_REQUIRED` with the ready harnesses), `relay_pull`
- **REST API (`relay/api.ts`)**: `GET /api/relay/config`, `PUT /api/relay/config`, `GET /api/relay/sessions`, `POST /api/relay/extract`, `GET /api/relay/handoffs`, `POST /api/relay/handoffs`, `GET /api/relay/handoffs/:id`, `DELETE /api/relay/handoffs/:id` (harness detection & auth status use unified `GET /api/harnesses`)
- **CLI (`cli/commands/relay.ts`)**:
  - `metarelay relay list [--harness all|codex|claude|openclaw|antigravity] [--limit N] [--json]`
  - `metarelay relay harnesses [--json]`
  - `metarelay relay extract <harness> [sessionId] --compaction-harness <codex|claude|agy|cursor|opencode> [--model <m>] [--effort <none|minimal|low|default|medium|high|xhigh|max>]` (always compacted; without `--compaction-harness` it lists the ready harnesses)
  - `metarelay relay config [get | set --keep-turns <n>]`

# MetaRelay Session Relay (`relay/`)

Retroactive cross-harness context extraction & optional AI compaction so you can stop in **Codex**, **Claude Code**, **OpenClaw**, or **Antigravity** and pick up right where you left off in any other harness.

## Design

- **Tolerant JSONL Extractors (`relay/extractors.ts`)**: Reads local native session logs (`~/.codex/sessions`, `~/.claude/projects`, `~/.openclaw/agents`, `~/.gemini/antigravity/brain`) without touching or mutating any harness's private state. Extracts clean `user` / `assistant` turns cleanly, stripping base64 media payloads.
- **Two Transfer Modes (`relay/compactor.ts`)**:
  - **`raw` (Verbatim)**: Extracts all conversation turns verbatim without dropping content, computes `charCount` and `o200k_base` `tokenCount`, and guards harness handoffs at an internal `200,000`-char limit (`RAW_CONTEXT_TOO_LARGE` returns live ready compaction harnesses so the agent can choose or ask the user).
  - **`compact` (AI-Compacted)**: Uses an explicitly chosen, healthy native-provider harness CLI (`codex | claude | agy`) + optional `compactionModel` + `compactionEffort` (`low | medium | high | xhigh | max`, defaulting to `medium`) to summarize older turns into Goal / Decisions / Touched Files / Next Steps, keeping the last `keepRecentTurns` verbatim, recalculating `charCount` and `tokenCount`, and caching results under `~/metarelay/.state/relay-cache/`.
- **Native Harness Readiness & Quota Cooldowns (`relay/health.ts`)**:
  - Probes installed native-provider CLIs (`codex login status`, `claude auth status`, `agy models`) dynamically to detect missing binaries, auth/expiry issues, and supported models — problematic harnesses are disabled/greyed out in the Console UI.
  - Records mid-flight quota/rate-limit cooldowns in `~/metarelay/.state/harness-health.json` so exhausted harnesses cannot be picked until reset or cooled down.
- **Persisted Preferences (`config.yml` / `~/metarelay/config.yml`)**: User-chosen default mode (`raw` vs `compact`) and `keepRecentTurns` persist atomically in `~/metarelay/config.yml` without overwriting other config sections.

## Interfaces

- **Staged Handoffs (`relay/handoffs.ts`)**: Once a valid context is prepared (`raw` ≤ 200k or AI-compacted), staging saves a temporary file (`hr_<8-hex>.json`, 24h TTL) under `~/metarelay/.state/relay-handoffs/` so any harness can pull it in one MCP call via `relay_pull`.
- **MCP Tools (`relay/mcp-provider.ts`)**: `relay_list_sessions`, `relay_extract`, `relay_pull`
- **REST API (`relay/api.ts`)**: `GET /api/relay/config`, `PUT /api/relay/config`, `GET /api/relay/sessions`, `POST /api/relay/extract`, `GET /api/relay/handoffs`, `POST /api/relay/handoffs`, `GET /api/relay/handoffs/:id`, `DELETE /api/relay/handoffs/:id` (harness readiness uses unified `GET /api/harnesses` & `POST /api/harnesses/:id/reset`)
- **CLI (`cli/commands/relay.ts`)**:
  - `metarelay relay list [--harness all|codex|claude|openclaw|antigravity] [--limit N] [--json]`
  - `metarelay relay harnesses [--json]`
  - `metarelay relay extract <harness> [sessionId] [--raw | --compact --compaction-harness <codex|claude|agy> [--model <m>] [--effort <low|medium|high|xhigh|max>]]`
  - `metarelay relay config [get | set --mode raw|compact --keep-turns <n>]`

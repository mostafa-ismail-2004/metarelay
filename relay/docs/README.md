# MetaRelay Session Relay (`relay/`)

Retroactive cross-harness context extraction & optional AI compaction so you can stop in **Codex**, **Claude Code**, **OpenClaw**, or **Antigravity** and pick up right where you left off in any other harness.

## Design

- **Tolerant JSONL Extractors (`relay/extractors.ts`)**: Reads local native session logs (`~/.codex/sessions`, `~/.claude/projects`, `~/.openclaw/agents`, `~/.gemini/antigravity/brain`) without touching or mutating any harness's private state. Extracts clean `user` / `assistant` turns cleanly, stripping base64 media payloads.
- **Two Transfer Modes (`relay/compactor.ts`)**:
  - **`raw` (Verbatim)**: Passes conversation turns verbatim up to `maxRawChars`, preserving the opening goal and newest turns if capped. Instant, zero AI cost.
  - **`compact` (AI-Compacted)**: Uses your configured harness CLI (`auto | codex | claude | openclaw | agy`) + optional `compactionModel` to summarize older turns into Goal / Decisions / Touched Files / Next Steps, keeping the last `keepRecentTurns` verbatim and caching results under `~/metarelay/.state/relay-cache/`.
- **Persisted Preferences (`config.yml` / `~/metarelay/config.yml`)**: User-chosen mode, compaction harness/model, `keepRecentTurns`, and `maxRawChars` persist atomically in `~/metarelay/config.yml` without overwriting other config sections.

## Interfaces

- **MCP Tools (`relay/mcp-provider.ts`)**: `relay_list_sessions`, `relay_extract`
- **REST API (`relay/api.ts`)**: `GET /api/relay/config`, `PUT /api/relay/config`, `GET /api/relay/sessions`, `POST /api/relay/extract`
- **CLI (`cli/commands/relay.ts`)**:
  - `metarelay relay list [--harness all|codex|claude|openclaw|antigravity] [--limit N] [--json]`
  - `metarelay relay extract <harness> [sessionId] [--raw | --compact] [--compaction-harness <h>] [--model <m>] [--json]`
  - `metarelay relay config [get | set --mode raw|compact --harness auto|codex|claude|openclaw|agy --model <m> --keep-turns <n>]`

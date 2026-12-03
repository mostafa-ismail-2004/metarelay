# Shared Workflows & OS-Native Cron Scheduling (`workflows/`)

The `workflows/` module manages named reusable Markdown workflows under `~/.metarelay/workflows/` with optional **OS-native cron scheduling** (Linux `crontab`, macOS `launchd`, Windows `schtasks`), non-interactive harness execution, and structured run history for the Web Console UI.

---

## Architecture

```text
OS Scheduler (crontab / launchd / Task Scheduler)
  └─► metarelay workflows run <name> --trigger schedule
        ├─ 1. Reads ~/.metarelay/workflows/<name>.md (prompt + harness + optional model)
        ├─ 2. Prevents overlapping runs with per-workflow lock
        ├─ 3. Invokes chosen harness CLI (`codex exec`, `claude -p`, `openclaw agent --local`)
        └─ 4. Writes structured JSON + log history to ~/.metarelay/.state/workflow-runs/<name>/
```

Changing a workflow's harness or model only edits the Markdown frontmatter — OS cron always targets the uniform `metarelay workflows run <name>` wrapper, so no crontab/plist regeneration is needed.

---

## Markdown Format & Built-in Seeds

Workflows live at `~/.metarelay/workflows/<name>.md`:

```yaml
---
id: wf_a1b2c3d4
name: secretary
title: Friday Secretary Review
description: Review weekly highlights, extract open follow-ups, and record a Friday review.
tags: [review, weekly, secretary]
schedule:
  cron: "0 17 * * 5"
  enabled: false
  harness: auto   # auto | codex | claude | openclaw
  model: gpt-6.2-sol # optional; omits to use harness default
  timeoutMs: 300000
---

# Friday Secretary Review
...
```

Built-in starter seeds (`metarelay workflows seed` or `POST /api/workflows/seed`):
- **`secretary`** — Friday weekly review workflow writing to `memory/` (`type: "review"`).
- **`consolidate-memory`** — Weekly short-term memory consolidation (`short-term.md` → long-term templates + revision-guarded archive/clear).

---

## Module Map

| File | Responsibility |
| --- | --- |
| `workflows/store.ts` | `WorkflowStore`, Zod schema + 5-field cron validator, `expectedRevision` conflict detection, built-in seeds. |
| `workflows/history.ts` | `WorkflowHistoryStore` storing `<runId>.json` metadata and `<runId>.log` output under `~/.metarelay/.state/workflow-runs/<name>/`. |
| `workflows/scheduler.ts` | Cross-OS schedule sync: marker-fenced Linux `crontab`, macOS `launchd` plists (`~/Library/LaunchAgents/`), and Windows `schtasks` (`\MetaRelay\workflow-<name>`). |
| `workflows/runner.ts` | Non-interactive harness CLI builder (`codex`, `claude`, `openclaw`) with overlap locking, timeouts, dry-run support, and history recording. |
| `workflows/mcp-provider.ts` | Built-in `/mcp` tools (`workflow_list`, `workflow_load`, `workflow_write`, `workflow_delete`, `workflow_runs`) + live MCP `instructions` catalog. |
| `workflows/api.ts` | REST endpoints (`/api/workflows/*`) for listing, editing, scheduling, OS sync, triggering runs, and inspecting logs. |

---

## CLI (`cli/commands/workflows.ts`)

```bash
metarelay workflows seed
metarelay workflows list [--tag <tag>] [--scheduled] [--json]
metarelay workflows load <name> [--json]
metarelay workflows write --name <slug> --title <t> --description <d> --body <md>
metarelay workflows schedule <name> --cron "0 17 * * 5" [--harness codex] [--model <id>]
metarelay workflows unschedule <name>
metarelay workflows sync-schedules
metarelay workflows run <name> [--harness <h>] [--model <m>] [--dry-run] [--json]
metarelay workflows logs <name> [--run <runId>] [--json]
```

---

## Testing

```bash
npm test
```

`workflows/__tests__/workflows.test.ts` tests path validation, store CRUD & revision conflicts, built-in seeds, Linux/macOS/Windows scheduler generators, harness CLI invocation builders, runner history/locking, `/mcp` integration, and CLI commands.

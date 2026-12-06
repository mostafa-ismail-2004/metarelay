# Harness execution and failure handling

All harness CLI calls use `runHarnessProcess` in `harnesses/process.ts`.
Adapters describe commands and parse harness-specific responses; they must not
launch their own processes or install global uncaught-exception handlers.

The runner owns child-process and stdin/stdout/stderr error listeners. It returns
`exitCode`, separate output streams, combined failure diagnostics, and optional
`errorCode`/`error`. Missing executables, rejected requests, closed input pipes,
signals, timeouts, and excessive output resolve as failures rather than rejecting
from an unhandled stream event. Successful compaction uses stdout only.

Timeouts first send SIGTERM, then SIGKILL after 250 ms. POSIX execution uses a
process group so descendants are terminated too; Windows terminates the direct
child. A bounded close deadline prevents inherited pipes from hanging requests.
Captured output is capped at 4 MiB; exceeding it explicitly fails the operation.
Common credential patterns and known secret environment values are redacted
from failure diagnostics. This filtering cannot recognize arbitrary unlabeled secrets.

Consumers retain their existing interfaces:

- `defaultProbeRunner` feeds authentication/model discovery; individual adapter
  exceptions become error reports so other harnesses remain discoverable.
- Relay compaction returns diagnostics through its existing REST/MCP/CLI errors.

No automatic retry, fallback harness, or authentication attempt is performed.

## Adapter execution policies

Compaction passes through `executeHarness` in `harnesses/execution.ts` before
reaching the shared process runner. Each compaction adapter owns an `execution`
policy that prepares a read-only, tool-free command and interprets its result.

Every compaction runs in MetaRelay's own empty workspace,
`~/.metarelay/.state/compaction-workspace/` (`config.compactionWorkspaceDir`, created `0700` on
first use by `createRelayExecutor`). Trust flags (Cursor `--trust --workspace`, Antigravity
`trustedWorkspaces`) name only that folder, per run; nothing is written into the harnesses' own
trust settings. A policy given an invocation without a working directory refuses to run
(`EXECUTION_POLICY`) instead of falling back to the daemon's current directory.

- Codex uses supported per-run configuration, not the version-dependent `--trust`
  flag. It runs in a read-only sandbox and excludes personal config/rules.
  Approval-required actions are denied instead of waiting for an interactive prompt.
- Claude disables tools, MCP, and slash commands. JSON errors and permission
  denials fail the operation.
- Cursor receives `--trust` and an explicit `--workspace`, and keeps ask mode.
- Antigravity receives session-only trusted-workspace settings in plan mode with
  commands, writes, and MCP denied. It streams the transcript over stdin as a user
  event, checks the terminal result, and treats explicit permission-denial
  diagnostics as failure even with exit code zero.
- OpenCode selects plan mode.
- OpenClaw, Hermes, and VS Code have no compaction adapter and no execution
  policy. MetaRelay only runs `openclaw --version` / `hermes --version` to report
  whether the CLI is installed.

The default data directory is `~/.metarelay`; `METARELAY_HOME` and explicit home
overrides still take precedence. The source checkout keeps its existing name.

Cursor discovery groups native model IDs by thinking effort and retains an
`effortModelIds` map to the exact advertised IDs. Fast and Thinking variants
remain separate model choices. The existing slider includes None and Minimal
where advertised; a bare alias is exposed as Default when its catalog doesn't
state the effort. No Medium alias or model ID is invented for that case.

Run `npm test` for real subprocess failure tests and an API integration test that
checks daemon health and successful retries after compaction failures.

## Setup (`harnesses/setup.ts`, `metarelay setup`)

`metarelay setup` connects every detected harness to MetaRelay in one idempotent pass; `--dry-run`
shows the plan, `--only codex,claude` narrows it, and `--remove` undoes everything.

| Harness | MCP entry (`mcpEntry`) | Global instructions (`globalInstructions`) |
| --- | --- | --- |
| Codex | `~/.codex/config.toml` `[mcp_servers.metarelay]` | `~/.codex/AGENTS.md` |
| Claude Code | `~/.claude.json` `mcpServers.metarelay` | `~/.claude/CLAUDE.md` |
| OpenClaw | `~/.openclaw/openclaw.json` `mcp.servers.metarelay` | `~/.openclaw/workspace/AGENTS.md` |
| Antigravity | `~/.gemini/config/mcp_config.json` `mcpServers.metarelay` | `~/.gemini/GEMINI.md` (shared with Gemini CLI) |
| OpenCode | `opencode.json` `mcp.metarelay` | `~/.config/opencode/AGENTS.md`, only if it exists or `~/.claude/CLAUDE.md` does not (creating it would hide CLAUDE.md from OpenCode) |
| Cursor | `~/.cursor/mcp.json` `mcpServers.metarelay` | `~/.cursor/rules/metarelay.mdc`, a whole file MetaRelay owns (`alwaysApply: true`). Cursor documents user rules only in its settings UI; this home-level rules folder is what lean-ctx relies on too, and is harmless if ignored. |
| Hermes | `~/.hermes/config.yaml` `mcp_servers.metarelay` | `~/.hermes/SOUL.md`, the only file Hermes loads from its home every session (`HERMES.md` / `AGENTS.md` are found from the working directory up to the git root). Appended only: Hermes seeds SOUL.md on first run, and creating it would make the snippet its whole identity. |
| VS Code | `mcp.json` `servers.metarelay` | none: user instructions live in profile storage |

- The snippet (`skills/metarelay/GLOBAL_SNIPPET.md`) sits between `<!-- metarelay -->` and
  `<!-- /metarelay -->`; re-running replaces it in place and leaves the rest of the file alone.
  Removing it deletes a file only if nothing else was in it. Owned files (Cursor's rule) are
  rewritten whole and deleted on `--remove`, but never if they lack the MetaRelay markers.
- The `metarelay` skill (`skills/metarelay/SKILL.md`) is installed once into
  `~/.metarelay/skills/metarelay/` and reaches every harness through `skill_load`.
- Writes are atomic and keep file permissions. Only detected harnesses are touched.
- The daemon's start-up sync (`harnesses.autoSyncOnStart`) only refreshes entries that already
  exist, so it keeps them on the right port without re-adding what `--remove` took out.

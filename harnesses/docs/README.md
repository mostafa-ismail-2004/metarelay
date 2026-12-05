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
policy that prepares a read-only, tool-free command and interprets its result. Policies set an
explicit working directory; they do not create a managed workspace or persist
global trust. Workspace provisioning and the setup script are deferred.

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

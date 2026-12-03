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
- Workflow execution persists a failed run with its diagnostic and log, including
  scheduled runs, and releases the workflow lock so retry is possible.

No automatic retry, fallback harness, or authentication attempt is performed.

## Adapter execution policies

Compaction and workflows pass through `executeHarness` in `harnesses/execution.ts`
before reaching the shared process runner. Each adapter owns an `execution`
policy that prepares the command and interprets its result. Policies set an
explicit working directory; they do not create a managed workspace or persist
global trust. Workspace provisioning and the setup script are deferred.

- Codex uses supported per-run configuration, not the version-dependent `--trust`
  flag. Compaction is read-only and excludes personal config/rules; workflows use
  workspace-write and scoped project trust. Approval-required actions are denied
  instead of waiting for an interactive prompt.
- Claude compaction disables tools and MCP. Workflow calls allow the file/shell
  tools and MetaRelay MCP tools without interactive prompts, respecting configured
  deny rules. JSON errors and permission denials fail the operation.
- Cursor receives `--trust` and an explicit `--workspace`. Compaction keeps ask
  mode; existing workflow execution options are preserved.
- Antigravity receives session-only trusted-workspace settings. It streams the
  transcript over stdin as a user event, checks the terminal result, and treats
  explicit permission-denial diagnostics as failure even with exit code zero.
- OpenCode compaction selects plan mode. OpenClaw and Hermes retain their own
  configured agent/unattended permissions rather than receiving a global bypass.

The default data directory is `~/.metarelay`; `METARELAY_HOME` and explicit home
overrides still take precedence. The source checkout keeps its existing name.

Cursor discovery groups native model IDs by thinking effort and retains an
`effortModelIds` map to the exact advertised IDs. Fast and Thinking variants
remain separate model choices. The existing slider includes None and Minimal
where advertised; a bare alias is exposed as Default when its catalog doesn't
state the effort. No Medium alias or model ID is invented for that case.

Run `npm test` for real subprocess failure tests and an API integration test that
checks daemon health, workflow history, and successful retries after failures.

## Native session extraction

Session adapters return an ordered `events` stream alongside the existing chat
`turns` projection. Titles and chat counts still use turns. Raw exports and AI
compaction use native events, retaining tool calls/results, errors, metadata,
unknown fields and event types. Malformed JSONL lines are retained as unparsed
records. There is no whitelist of tools or event types.

JSONL adapters preserve the records in file order. Cursor preserves composer
metadata and ordered bubble payloads. VS Code preserves the original journal
(including tool rounds/results) or JSON snapshot; replay is only for chat/title
extraction. OpenCode preserves message rows and every associated part, with
orphan parts retained separately. Hermes preserves every message role and all
columns. OpenClaw uses the selected active branch and decodes plain/zstd rows;
replaced branches are not merged into the active conversation.

Compaction receives native evidence and keeps recent records with their associated
chat turns. Snapshot/journal formats without per-turn boundaries are summarized
whole, with recent chat text retained separately. If the recent native tail alone
exceeds the raw size limit, the whole stream is summarized. Existing raw handoff
limits still apply; oversized raw previews use approximate token counts to avoid
expensive tokenization of tool payloads. Large tool-only sessions cannot bypass
compaction. Native CLI input/context limits still apply and failures use the shared
error path; this change does not add multi-pass AI compaction. Cache keys
include an extraction version and history digest so earlier chat-only summaries
are not reused. Legacy adapters without events still render their chat turns.

Extraction does not fetch referenced artifacts, child sessions, or external files.
Inline payloads and references remain in their native records. Neither missing
source details nor tool outcomes are inferred. OpenCode/Hermes format coverage is
fixture-tested; those CLIs are not installed on the development machine.

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { hasMcpEntry, removeTomlTable, withoutMcpEntry } from "../mcp-entry.js";
import { syncAllRegisteredHarnesses } from "../registry.js";
import {
  SNIPPET_END,
  SNIPPET_START,
  defaultSetupSourceDir,
  removeSnippet,
  runSetup,
  setupHasErrors,
  upsertSnippet,
  type SetupReport,
} from "../setup.js";

const MCP_URL = "http://127.0.0.1:3847/mcp";
const block = (body: string) => `${SNIPPET_START}\n${body}\n${SNIPPET_END}`;

test("snippet blocks are appended once, replaced in place, and removed without touching other content", () => {
  const other = "# Global Agent Instructions\n\n<!-- lean-ctx -->\nUse ctx_read.\n<!-- /lean-ctx -->\n";
  const first = upsertSnippet(other, block("v1"));
  assert.equal(first.changed, true);
  assert.equal(first.next, `${other}\n${block("v1")}\n`);
  assert.equal(upsertSnippet(first.next, block("v1")).changed, false, "idempotent");

  // A newer snippet replaces the old block where it is, even with content after it.
  const withTail = `${first.next}\n## My notes\nKeep these.\n`;
  const updated = upsertSnippet(withTail, block("v2"));
  assert.equal(updated.next, withTail.replace(block("v1"), block("v2")));

  const removed = removeSnippet(updated.next);
  assert.equal(removed.changed, true);
  assert.equal(removed.next, `${other}\n## My notes\nKeep these.\n`);
  assert.equal(removeSnippet(other).changed, false);
  assert.equal(removeSnippet(first.next).next, other);

  assert.equal(upsertSnippet("", block("x")).next, `${block("x")}\n`);
  assert.throws(() => upsertSnippet(`${SNIPPET_START}\nhalf`, block("x")), /without/);
});

test("MCP entries are found and removed in TOML, JSON, and YAML without disturbing siblings", async () => {
  const toml = [
    "model = \"gpt-5\"",
    "",
    "[mcp_servers.metarelay]",
    "url = \"http://127.0.0.1:3847/mcp\"",
    "",
    "[mcp_servers.metarelay.env]",
    "A = \"1\"",
    "",
    "[mcp_servers.other]",
    "url = \"https://example.com\"",
    "",
  ].join("\n");
  const stripped = removeTomlTable(toml, ["mcp_servers", "metarelay"]);
  assert.equal(stripped.changed, true);
  assert.equal(stripped.next, "model = \"gpt-5\"\n\n[mcp_servers.other]\nurl = \"https://example.com\"\n");
  assert.equal(removeTomlTable(stripped.next, ["mcp_servers", "metarelay"]).changed, false);

  const json = JSON.stringify({ theme: "dark", mcpServers: { metarelay: { url: MCP_URL }, other: { url: "x" } } });
  const jsonNext = withoutMcpEntry({ format: "json", keys: ["mcpServers", "metarelay"] }, json);
  assert.deepEqual(JSON.parse(jsonNext!), { theme: "dark", mcpServers: { other: { url: "x" } } });
  assert.equal(withoutMcpEntry({ format: "json", keys: ["mcpServers", "metarelay"] }, jsonNext!), null);

  const yaml = YAML.stringify({ model: "m", mcp_servers: { metarelay: { url: MCP_URL } } });
  const yamlNext = withoutMcpEntry({ format: "yaml", keys: ["mcp_servers", "metarelay"] }, yaml);
  assert.deepEqual(YAML.parse(yamlNext!), { model: "m", mcp_servers: {} });

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "metarelay-entry-"));
  try {
    const file = path.join(dir, "config.toml");
    await fs.writeFile(file, toml);
    assert.equal(await hasMcpEntry({ format: "toml", keys: ["mcp_servers", "metarelay"] }, file), true);
    assert.equal(await hasMcpEntry({ format: "toml", keys: ["mcp_servers", "metarelay"] }, path.join(dir, "none")), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

/**
 * A home folder with Codex, Claude Code, Cursor, and OpenCode installed (Hermes, VS Code,
 * OpenClaw, and Antigravity absent), plus pre-existing user content in the instruction files.
 */
async function fakeHome(): Promise<{ home: string; skillsDir: string; claudeMd: string; codexMd: string }> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "metarelay-setup-"));
  await fs.mkdir(path.join(home, ".codex"), { recursive: true });
  await fs.writeFile(path.join(home, ".codex", "config.toml"), "model = \"gpt-5\"\n");
  await fs.writeFile(path.join(home, ".claude.json"), JSON.stringify({ theme: "dark" }));
  const claudeMd = path.join(home, ".claude", "CLAUDE.md");
  await fs.mkdir(path.dirname(claudeMd), { recursive: true });
  await fs.writeFile(claudeMd, "# Mine\n\nAlways answer briefly.\n", { mode: 0o600 });
  await fs.mkdir(path.join(home, ".cursor"), { recursive: true });
  await fs.mkdir(path.join(home, ".config", "opencode"), { recursive: true });
  return { home, skillsDir: path.join(home, ".metarelay", "skills"), claudeMd, codexMd: path.join(home, ".codex", "AGENTS.md") };
}

const byId = (report: SetupReport) => new Map(report.harnesses.map((h) => [h.id, h]));

test("setup installs MCP entries, snippets, and the skill, is idempotent, and --remove undoes it", async (t) => {
  if (process.platform === "win32") t.skip("POSIX paths and modes");
  const { home, skillsDir, claudeMd, codexMd } = await fakeHome();
  const xdg = process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_CONFIG_HOME;
  const base = { homeDir: home, mcpUrl: MCP_URL, skillsDir, only: ["codex", "claude", "cursor", "opencode", "hermes"] };
  try {
    const snippet = (await fs.readFile(path.join(defaultSetupSourceDir(), "GLOBAL_SNIPPET.md"), "utf8")).trim();

    // Dry run reports the plan and writes nothing.
    const dry = await runSetup({ ...base, dryRun: true });
    assert.equal(byId(dry).get("codex")?.mcp.action, "added");
    await assert.rejects(fs.access(codexMd));
    assert.equal(await fs.readFile(path.join(home, ".codex", "config.toml"), "utf8"), "model = \"gpt-5\"\n");
    await assert.rejects(fs.access(skillsDir));

    const report = await runSetup(base);
    assert.equal(setupHasErrors(report), false, JSON.stringify(report, null, 2));
    const h = byId(report);
    assert.equal(h.get("codex")?.mcp.action, "added");
    assert.equal(h.get("codex")?.instructions.action, "added");
    assert.equal(h.get("claude")?.instructions.action, "added");
    assert.equal(h.get("cursor")?.mcp.action, "added");
    assert.equal(h.get("cursor")?.instructions.action, "skipped");
    assert.match(h.get("cursor")?.instructions.note ?? "", /Cursor Settings/);
    // OpenCode would stop reading ~/.claude/CLAUDE.md if we created its own global file.
    assert.equal(h.get("opencode")?.instructions.action, "skipped");
    await assert.rejects(fs.access(path.join(home, ".config", "opencode", "AGENTS.md")));
    assert.equal(h.get("hermes")?.detected, false);
    assert.equal(report.skill.action, "added");

    assert.match(await fs.readFile(path.join(home, ".codex", "config.toml"), "utf8"), /\[mcp_servers\.metarelay\]/);
    assert.equal(JSON.parse(await fs.readFile(path.join(home, ".claude.json"), "utf8")).mcpServers.metarelay.url, MCP_URL);
    assert.equal(await fs.readFile(codexMd, "utf8"), `${snippet}\n`);
    assert.equal(await fs.readFile(claudeMd, "utf8"), `# Mine\n\nAlways answer briefly.\n\n${snippet}\n`);
    assert.equal((await fs.stat(claudeMd)).mode & 0o777, 0o600, "file permissions are kept");
    assert.equal(
      await fs.readFile(path.join(skillsDir, "metarelay", "SKILL.md"), "utf8"),
      await fs.readFile(path.join(defaultSetupSourceDir(), "SKILL.md"), "utf8"),
    );

    // Running again changes nothing.
    const again = await runSetup(base);
    for (const entry of again.harnesses.filter((x) => x.detected)) {
      assert.ok(["unchanged", "skipped"].includes(entry.mcp.action), `${entry.id} mcp ${entry.mcp.action}`);
      assert.ok(["unchanged", "skipped"].includes(entry.instructions.action), `${entry.id} ${entry.instructions.action}`);
    }
    assert.equal(again.skill.action, "unchanged");

    // A port change updates the entry in place.
    const moved = await runSetup({ ...base, mcpUrl: "http://127.0.0.1:4999/mcp", only: ["codex"] });
    assert.equal(moved.harnesses[0]?.mcp.action, "updated");

    // --remove takes everything back out and keeps the user's own content.
    const removed = await runSetup({ ...base, remove: true });
    assert.equal(setupHasErrors(removed), false, JSON.stringify(removed, null, 2));
    assert.equal(byId(removed).get("codex")?.mcp.action, "removed");
    assert.equal(byId(removed).get("claude")?.instructions.action, "removed");
    assert.equal(removed.skill.action, "removed");
    assert.equal(await fs.readFile(path.join(home, ".codex", "config.toml"), "utf8"), "model = \"gpt-5\"\n");
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(home, ".claude.json"), "utf8")), { theme: "dark", mcpServers: {} });
    assert.equal(await fs.readFile(claudeMd, "utf8"), "# Mine\n\nAlways answer briefly.\n");
    await assert.rejects(fs.access(codexMd), "a file that only held our block is deleted");
    await assert.rejects(fs.access(path.join(skillsDir, "metarelay")));

    const removedAgain = await runSetup({ ...base, remove: true });
    assert.equal(byId(removedAgain).get("codex")?.mcp.action, "absent");
    assert.equal(byId(removedAgain).get("claude")?.instructions.action, "absent");
    assert.equal(removedAgain.skill.action, "absent");

    // The daemon's start-up sync does not bring removed entries back.
    await syncAllRegisteredHarnesses(MCP_URL, { homeDir: home, onlyIds: ["codex", "claude"], existingOnly: true });
    assert.equal(await fs.readFile(path.join(home, ".codex", "config.toml"), "utf8"), "model = \"gpt-5\"\n");
  } finally {
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdg;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("setup creates OpenCode's global file when no ~/.claude/CLAUDE.md would be hidden, and rejects unknown harnesses", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "metarelay-setup-oc-"));
  const xdg = process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_CONFIG_HOME;
  try {
    await fs.mkdir(path.join(home, ".config", "opencode"), { recursive: true });
    const base = { homeDir: home, mcpUrl: MCP_URL, skillsDir: path.join(home, "skills") };
    const report = await runSetup({ ...base, only: ["opencode"] });
    assert.equal(report.harnesses[0]?.instructions.action, "added");
    await fs.access(path.join(home, ".config", "opencode", "AGENTS.md"));

    await assert.rejects(runSetup({ ...base, only: ["codex", "nope"] }), /Unknown harness: nope/);
    // Aliases work too.
    assert.equal((await runSetup({ ...base, only: ["agy"], dryRun: true })).harnesses[0]?.id, "antigravity");
  } finally {
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdg;
    await fs.rm(home, { recursive: true, force: true });
  }
});

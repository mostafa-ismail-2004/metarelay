import assert from "node:assert/strict";
import test from "node:test";
import { parseCursorModelOptions } from "../cursor-models.js";
import { getCompactionAdapter } from "../registry.js";

const catalog = `Available models
auto - Auto (default)
\u001b[32mgpt-demo-low\u001b[0m - GPT Demo Low
gpt-demo-low-fast - GPT Demo Low Fast
gpt-demo - GPT Demo
gpt-demo-fast - GPT Demo Fast
gpt-demo-high - GPT Demo High
gpt-demo-high-fast - GPT Demo High Fast
gpt-demo-extra-high - GPT Demo Extra High
gpt-demo-extra-high-fast - GPT Demo Extra High Fast
claude-demo-thinking-low - Claude Demo Low Thinking
claude-demo-thinking-high - Claude Demo High Thinking
claude-demo-low - Claude Demo Low No Thinking
claude-demo-high - Claude Demo High No Thinking
claude-legacy-medium-thinking - Claude Legacy Medium Thinking
claude-legacy-max-thinking - Claude Legacy Max Thinking
deepseek-demo-none - DeepSeek Demo None
deepseek-demo-low - DeepSeek Demo Low
deepseek-demo-medium - DeepSeek Demo Medium
muse-demo-minimal - Muse Demo Minimal
muse-demo-low - Muse Demo Low
muse-demo-medium - Muse Demo Medium
muse-demo-max - Muse Demo Max
composer-demo - Composer Demo (current)
composer-demo - Composer Demo (current)
Tip: use --model <id> to switch
Error: diagnostics must not become models
Login successful
`;

test("Cursor groups advertised effort variants while preserving Fast and Thinking model choices", () => {
  const options = parseCursorModelOptions(catalog);
  assert.deepEqual(options.map((m) => m.id), [
    "auto", "gpt-demo", "gpt-demo-fast", "claude-demo-thinking", "claude-demo", "claude-legacy-thinking", "deepseek-demo", "muse-demo", "composer-demo",
  ]);
  const get = (id: string) => options.find((m) => m.id === id)!;
  assert.deepEqual(get("gpt-demo").effortLevels, ["low", "default", "high", "xhigh"]);
  assert.equal(get("gpt-demo").label, "GPT Demo");
  assert.equal(get("gpt-demo").effortModelIds!.default, "gpt-demo");
  assert.equal(get("gpt-demo").effortModelIds!.xhigh, "gpt-demo-extra-high");
  assert.equal(get("gpt-demo-fast").label, "GPT Demo Fast");
  assert.equal(get("gpt-demo-fast").effortModelIds!.high, "gpt-demo-high-fast");
  assert.equal(get("claude-demo-thinking").label, "Claude Demo Thinking");
  assert.equal(get("claude-demo").label, "Claude Demo No Thinking");
  assert.equal(get("claude-legacy-thinking").effortModelIds!.max, "claude-legacy-max-thinking");
  assert.deepEqual(get("deepseek-demo").effortLevels, ["none", "low", "medium"]);
  assert.deepEqual(get("muse-demo").effortLevels, ["minimal", "low", "medium", "max"]);
  assert.deepEqual(get("auto").effortLevels, []);
  assert.deepEqual(get("composer-demo").effortLevels, []);
  assert.equal(get("composer-demo").label, "Composer Demo");
});

test("Cursor slider choices resolve to exact native model IDs, including default and legacy aliases", () => {
  const adapter = getCompactionAdapter("cursor")!;
  const options = parseCursorModelOptions(catalog);
  for (const model of options) {
    for (const effort of model.effortLevels) {
      const invocation = adapter.compaction.buildInvocation({ model: model.id, effort, effortModelIds: model.effortModelIds, prompt: "Summarize" });
      assert.equal(invocation.args[invocation.args.indexOf("--model") + 1], model.effortModelIds![effort]);
      assert.equal(invocation.stdin, "Summarize");
    }
  }
  assert.throws(() => adapter.compaction.buildInvocation({
    model: "gpt-demo", effort: "max", effortModelIds: options.find((m) => m.id === "gpt-demo")!.effortModelIds, prompt: "Summarize",
  }), /does not support thinking effort/);
});

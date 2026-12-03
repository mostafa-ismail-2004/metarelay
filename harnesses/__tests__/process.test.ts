import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultProbeRunner } from "../registry.js";
import { harnessErrorMessage, runHarnessProcess } from "../process.js";

test("Shared harness runner contains process failures and remains usable afterward", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "metarelay-process-"));
  const fixture = path.join(dir, "harness.cjs");
  await fs.writeFile(fixture, `
const fs = require("node:fs");
switch (process.argv[2]) {
  case "success":
    process.stdout.write(fs.readFileSync(0, "utf8"));
    process.stderr.write("startup warning");
    break;
  case "auth":
  case "quota":
    process.stdout.write("Harness startup\\n");
    process.stderr.write(process.argv[2] === "auth" ? "Authentication required" : "429 quota exceeded");
    process.exitCode = 2;
    break;
  case "pipe":
    fs.closeSync(0);
    process.stderr.write("CLI rejected the request");
    setTimeout(() => process.exit(2), 50);
    break;
  case "hang":
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    break;
  case "signal":
    process.kill(process.pid, "SIGTERM");
    break;
  case "flood":
    process.stdout.write(Buffer.alloc(5 * 1024 * 1024, "x"));
    break;
}
`);
  const invoke = (mode: string, stdin?: string, timeout = 3_000) =>
    runHarnessProcess({ command: process.execPath, args: [fixture, mode], stdin }, timeout);
  try {
    await t.test("missing executable also returns a probe error", async () => {
      const result = await defaultProbeRunner(path.join(dir, "missing-cli"), [], 1_000);
      assert.equal(result.errorCode, "ENOENT");
      assert.match(result.stderr, /executable not found/);
    });
    for (const mode of ["auth", "quota"]) {
      await t.test(mode, async () => {
        const result = await invoke(mode);
        assert.equal(result.exitCode, 2);
        assert.equal(result.errorCode, "EXIT");
        assert.match(result.output, /Harness startup/);
        assert.match(result.error!, mode === "auth" ? /Authentication required/ : /quota exceeded/);
      });
    }
    await t.test("early stdin closure", async () => {
      const result = await invoke("pipe", "x".repeat(8 * 1024 * 1024));
      assert.equal(result.errorCode, "EPIPE");
      assert.match(result.output, /CLI rejected/);
    });
    await t.test("timeout escalates when SIGTERM is ignored", async () => {
      const start = Date.now();
      const result = await invoke("hang", undefined, 500);
      assert.equal(result.exitCode, 124);
      assert.equal(result.errorCode, "ETIMEDOUT");
      assert.match(result.error!, /timed out after 500ms/);
      assert.ok(Date.now() - start < 3_000);
    });
    await t.test("unexpected signal", async () => {
      const result = await invoke("signal");
      assert.equal(result.errorCode, "SIGNAL");
      assert.match(result.error!, /SIGTERM/);
    });
    await t.test("excessive output fails explicitly instead of exhausting memory", async () => {
      const result = await invoke("flood");
      assert.equal(result.errorCode, "OUTPUT_LIMIT");
      assert.match(result.error!, /output exceeded/);
    });
    await t.test("subsequent success preserves the prompt and excludes stderr from its answer", async () => {
      const result = await invoke("success", "Summary العربية");
      assert.equal(result.exitCode, 0);
      assert.equal(result.error, undefined);
      assert.equal(result.output, "Summary العربية");
      assert.equal(result.stderr, "startup warning");
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Harness diagnostic redaction preserves the error without common credentials", () => {
  const message = harnessErrorMessage(new Error('Authentication failed: Bearer example-token api_key="example-key"'));
  assert.match(message, /Authentication failed/);
  assert.ok(!message.includes("example-token"));
  assert.ok(!message.includes("example-key"));
});

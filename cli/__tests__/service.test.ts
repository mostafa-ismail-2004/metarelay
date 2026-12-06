import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveConfig } from "../../mcp/config.js";
import { runSetupCommand } from "../commands/setup.js";
import {
  installService,
  removeService,
  renderLaunchAgent,
  renderSystemdUnit,
  type CommandResult,
  type ServiceDeps,
  type ServiceSpec,
} from "../service.js";

const spec: ServiceSpec = {
  nodePath: "/opt/node 24/bin/node",
  cliPath: "/usr/lib/node_modules/metarelay/dist/cli/index.js",
  workingDir: "/home/u/.metarelay",
  logFile: "/home/u/.metarelay/logs/daemon.log",
  env: { PATH: '/home/u/.local/bin:/usr/bin:/odd "$dir%' },
};

async function tempHome(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "metarelay-service-test-"));
}

/** A fake service manager: records every command and answers like a working one. */
function fakeManager(platform: ServiceDeps["platform"], homeDir: string) {
  const calls: string[] = [];
  let running = false;
  let daemonUp = true;
  let manualDaemon = false;
  let available = true;
  /** The version the running daemon reports; a restart loads the installed one. */
  let version = "1.0.0";
  const run = async (command: string, args: string[]): Promise<CommandResult> => {
    const line = `${command} ${args.join(" ")}`;
    calls.push(line);
    const ok = { code: 0, stdout: "", stderr: "" };
    if (line.includes("show-environment")) return available ? ok : { code: 1, stdout: "", stderr: "no bus" };
    if (line.includes("is-active")) return running ? ok : { code: 3, stdout: "inactive", stderr: "" };
    if (line.includes("restart") || line.includes("bootstrap")) {
      running = true;
      version = "1.0.0";
    }
    if (line.includes("disable") || line.includes("bootout")) running = false;
    if (line.startsWith("launchctl print")) return running ? { code: 0, stdout: "state = running", stderr: "" } : { code: 113, stdout: "", stderr: "" };
    return ok;
  };
  const deps: ServiceDeps = {
    platform,
    homeDir,
    run,
    waitForDaemon: async (_url, timeoutMs) => (timeoutMs === 0 ? manualDaemon : daemonUp),
    daemonVersion: async () => (running ? version : null),
    installedVersion: "1.0.0",
    spec,
    uid: 501,
  };
  return {
    deps,
    calls,
    set: (s: { running?: boolean; daemonUp?: boolean; manualDaemon?: boolean; available?: boolean; version?: string }) => {
      if (s.version !== undefined) version = s.version;
      if (s.running !== undefined) running = s.running;
      if (s.daemonUp !== undefined) daemonUp = s.daemonUp;
      if (s.manualDaemon !== undefined) manualDaemon = s.manualDaemon;
      if (s.available !== undefined) available = s.available;
    },
  };
}

test("systemd unit quotes paths and escapes specifiers", () => {
  const unit = renderSystemdUnit(spec);
  assert.match(unit, /^ExecStart="\/opt\/node 24\/bin\/node" "\/usr\/lib\/node_modules\/metarelay\/dist\/cli\/index\.js" "start"$/m);
  assert.match(unit, /^Environment="PATH=\/home\/u\/\.local\/bin:\/usr\/bin:\/odd \\"\$dir%%"$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^StandardOutput=append:\/home\/u\/\.metarelay\/logs\/daemon\.log$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
});

test("LaunchAgent escapes XML and keeps the daemon alive on crashes", () => {
  const plist = renderLaunchAgent(spec);
  assert.ok(plist.includes("<string>/home/u/.local/bin:/usr/bin:/odd &quot;$dir%</string>"));
  assert.ok(plist.includes("<key>RunAtLoad</key>\n    <true/>"));
  assert.ok(plist.includes("<key>SuccessfulExit</key>\n      <false/>"));
});

test("systemd: install, re-run, update, restart when stopped, remove", async () => {
  const home = await tempHome();
  const config = resolveConfig({ homeDir: path.join(home, ".metarelay") });
  const fake = fakeManager("linux", home);
  const unitFile = path.join(home, ".config", "systemd", "user", "metarelay.service");

  const dry = await installService(config, fake.deps, { dryRun: true });
  assert.equal(dry.action, "added");
  await assert.rejects(fs.access(unitFile));
  assert.ok(!fake.calls.some((c) => c.includes("enable") || c.includes("restart")));

  const first = await installService(config, fake.deps);
  assert.deepEqual(first, { path: unitFile, action: "added" });
  assert.equal(await fs.readFile(unitFile, "utf8"), renderSystemdUnit(spec));
  assert.deepEqual(
    fake.calls.filter((c) => /daemon-reload|enable|restart/.test(c)),
    ["systemctl --user daemon-reload", "systemctl --user enable metarelay.service", "systemctl --user restart metarelay.service"],
  );
  await fs.access(path.join(config.homeDir, "logs"));

  fake.calls.length = 0;
  assert.equal((await installService(config, fake.deps)).action, "unchanged");
  assert.ok(!fake.calls.some((c) => c.includes("restart")));

  fake.set({ running: false });
  const restarted = await installService(config, fake.deps);
  assert.equal(restarted.action, "updated");
  assert.match(restarted.note ?? "", /not running/);

  const changed = await installService(config, { ...fake.deps, spec: { ...spec, nodePath: "/usr/bin/node" } });
  assert.equal(changed.action, "updated");
  assert.match(await fs.readFile(unitFile, "utf8"), /ExecStart="\/usr\/bin\/node"/);

  fake.calls.length = 0;
  assert.deepEqual(await removeService(fake.deps, { dryRun: true }), { path: unitFile, action: "removed" });
  assert.equal(fake.calls.length, 0);
  await fs.access(unitFile);

  assert.deepEqual(await removeService(fake.deps), { path: unitFile, action: "removed" });
  await assert.rejects(fs.access(unitFile));
  assert.deepEqual(fake.calls, ["systemctl --user disable --now metarelay.service", "systemctl --user daemon-reload"]);
  assert.equal((await removeService(fake.deps)).action, "absent");
});

test("re-running setup after an upgrade restarts a service still running the old version", async () => {
  const home = await tempHome();
  const config = resolveConfig({ homeDir: path.join(home, ".metarelay") });
  const fake = fakeManager("linux", home);
  await installService(config, fake.deps);

  fake.set({ version: "0.9.0" });
  fake.calls.length = 0;
  const dry = await installService(config, fake.deps, { dryRun: true });
  assert.equal(dry.action, "updated");
  assert.match(dry.note ?? "", /Would restart it to load version 1\.0\.0 \(it is running 0\.9\.0\)/);
  assert.ok(!fake.calls.some((c) => c.includes("restart")));

  const upgraded = await installService(config, fake.deps);
  assert.equal(upgraded.action, "updated");
  assert.match(upgraded.note ?? "", /Restarted it to load version 1\.0\.0/);
  assert.ok(fake.calls.includes("systemctl --user restart metarelay.service"));

  assert.equal((await installService(config, fake.deps)).action, "unchanged");
});

test("systemd: reports a daemon that never answers, one already running by hand, and no systemd", async () => {
  const home = await tempHome();
  const config = resolveConfig({ homeDir: path.join(home, ".metarelay") });

  const silent = fakeManager("linux", home);
  silent.set({ daemonUp: false });
  const failed = await installService(config, silent.deps);
  assert.equal(failed.action, "error");
  assert.ok(failed.note?.includes(path.join(config.homeDir, "logs", "daemon.log")));

  const home2 = await tempHome();
  const manual = fakeManager("linux", home2);
  manual.set({ manualDaemon: true });
  const takeover = await installService(config, manual.deps);
  assert.equal(takeover.action, "added");
  assert.match(takeover.note ?? "", /started by hand/);

  const home3 = await tempHome();
  const none = fakeManager("linux", home3);
  none.set({ available: false });
  const skipped = await installService(config, none.deps);
  assert.equal(skipped.action, "skipped");
  assert.match(skipped.note ?? "", /metarelay start/);
  assert.deepEqual(none.calls, ["systemctl --user show-environment"]);
});

test("launchd: bootstraps the LaunchAgent in the user's GUI domain and boots it out on remove", async () => {
  const home = await tempHome();
  const config = resolveConfig({ homeDir: path.join(home, ".metarelay") });
  const fake = fakeManager("darwin", home);
  const plist = path.join(home, "Library", "LaunchAgents", "com.metarelay.daemon.plist");

  assert.deepEqual(await installService(config, fake.deps), { path: plist, action: "added" });
  assert.ok(fake.calls.includes(`launchctl bootstrap gui/501 ${plist}`));
  assert.equal((await installService(config, fake.deps)).action, "unchanged");

  assert.equal((await removeService(fake.deps)).action, "removed");
  assert.ok(fake.calls.at(-1)?.startsWith("launchctl bootout gui/501/com.metarelay.daemon"));
  await assert.rejects(fs.access(plist));
});

test("windows: the service is skipped with a pointer to metarelay start", async () => {
  const home = await tempHome();
  const config = resolveConfig({ homeDir: path.join(home, ".metarelay") });
  const fake = fakeManager("win32", home);
  const item = await installService(config, fake.deps);
  assert.equal(item.action, "skipped");
  assert.match(item.note ?? "", /Windows/);
  assert.equal(fake.calls.length, 0);
});

test("metarelay setup installs the service by default, --no-service leaves it, --remove takes it out", async () => {
  const home = await tempHome();
  const config = resolveConfig({ homeDir: path.join(home, ".metarelay") });
  const fake = fakeManager("linux", home);
  const unitFile = path.join(home, ".config", "systemd", "user", "metarelay.service");
  let out = "";
  const ctx = {
    config,
    homeDir: home,
    platform: "linux" as const,
    io: { stdout: (t: string) => void (out += t), stderr: () => {} },
    service: fake.deps,
  };

  assert.equal(await runSetupCommand(["--no-service"], ctx), 0);
  assert.equal(fake.calls.length, 0);
  assert.match(out, /No background service: run `metarelay start`/);
  await assert.rejects(fs.access(unitFile));

  out = "";
  assert.equal(await runSetupCommand([], ctx), 0);
  await fs.access(unitFile);
  assert.match(out, /Background service added/);
  assert.match(out, /runs in the background and starts when you log in/);

  out = "";
  assert.equal(await runSetupCommand(["--remove", "--json"], ctx), 0);
  assert.equal(JSON.parse(out).service.action, "removed");
  await assert.rejects(fs.access(unitFile));
});

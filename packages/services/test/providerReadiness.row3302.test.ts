// Real filesystem lookup, simulated directory notifications and time. No agent is started.
import assert from "node:assert/strict";
import type { FSWatcher } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { MissingAgentCommands } from "../src/external-agents/missingAgentCommands.js";
import { ProviderHostPathWatcher, ProviderSessionEvictionManager } from "../src/runtime-scaling/index.js";

const custom = {
  id: "fixture", title: "Fixture", command: "fixture", source: "custom" as const,
  env: [], installed: false, installHint: "",
};

test("disposing during an executable lookup drops the result and stops later checks", async () => {
  const result = Promise.withResolvers<string>();
  let lookups = 0;
  let changes = 0;
  const monitor = new MissingAgentCommands(() => ({ PATH: "/bin" }), async () => {
    lookups++;
    return result.promise;
  });
  monitor.onDidChangeAvailability(() => { changes++; });
  const load = () => monitor.observe(async () => ({ agents: [custom] }));
  await load();
  const pending = monitor.refresh();
  assert.equal(lookups, 1);
  monitor.dispose();
  monitor.dispose();
  result.resolve("/bin/fixture");
  await pending;
  await load();
  await monitor.refresh();
  assert.equal(changes, 0);
  assert.equal(lookups, 1);
});

test("late executable becomes available once, without executing it or leaking its path", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "row3302-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, custom.command);
  const monitor = new MissingAgentCommands(() => ({ PATH: [".", "bin", dir].join(delimiter) }));
  const changes: unknown[] = [];
  const subscription = monitor.onDidChangeAvailability((event) => changes.push(event));
  t.after(() => subscription.dispose());
  await monitor.observe(async () => ({ agents: [custom] }));
  await monitor.refresh();
  await writeFile(executable, "not a program", { mode: 0o600 });
  await monitor.refresh();
  assert.deepEqual(changes, []);
  await chmod(executable, 0o700);
  await Promise.all([monitor.refresh(), monitor.refresh()]);
  await monitor.refresh();
  assert.deepEqual(changes, [undefined]);
});

test("only the newest list and enabled missing commands are checked, including changes during discovery", async () => {
  const checked: string[] = [];
  let changes = 0;
  const monitor = new MissingAgentCommands(() => ({ PATH: "/bin", HOME: "/private" }), async (name, env) => {
    assert.deepEqual(env, { PATH: "/bin" });
    checked.push(name);
    return "/bin/" + name;
  });
  const subscription = monitor.onDidChangeAvailability(() => { changes++; });
  let release!: () => void;
  const stale = monitor.observe(async () => {
    await new Promise<void>((resolve) => { release = resolve; });
    return { agents: [{ ...custom, command: "stale" }] };
  });
  await monitor.observe(async () => {
    await monitor.refresh();
    return { agents: [
      custom,
      { ...custom, command: "forbidden", blockedReason: "operator" },
      { ...custom, command: "disabled", disabled: true },
      { ...custom, command: "conflict", accountConflict: "account" },
      { ...custom, command: "installed", installed: true },
    ] };
  });
  release();
  await stale;
  await monitor.refresh();
  assert.deepEqual(checked, ["fixture"]);
  assert.equal(changes, 1);
  subscription.dispose();
});

test("late directories, changed absolute PATH, stale callbacks and disposal", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1 });
  const events: string[] = [];
  const callbacks = new Map<string, () => void>();
  const closed: string[] = [];
  let path = [".", "", "bin", "/old", "/old/.", "/late"].join(delimiter);
  let installed = false;
  const watcher = new ProviderHostPathWatcher({
    initialPath: path,
    readHostPath: () => path,
    debounceMs: 10,
    watchDir(dir, callback) {
      if (dir === "/late" && !installed) throw new Error("absent");
      callbacks.set(dir, () => callback("rename", "agent"));
      return { close() { closed.push(dir); } } as FSWatcher;
    },
    onRefresh(reason) { events.push(reason.kind); },
  });
  assert.deepEqual(watcher.watchedDirectories, ["/old"]);
  installed = true;
  t.mock.timers.tick(5_000);
  t.mock.timers.tick(10);
  await Promise.resolve();
  assert.deepEqual(watcher.watchedDirectories, ["/old", "/late"]);
  assert.deepEqual(events, ["path-updated"]);
  callbacks.get("/late")!();
  callbacks.get("/late")!();
  t.mock.timers.tick(10);
  await Promise.resolve();
  path = "/new";
  t.mock.timers.tick(5_000);
  t.mock.timers.tick(10);
  await Promise.resolve();
  assert.deepEqual(watcher.watchedDirectories, ["/new"]);
  callbacks.get("/old")!();
  t.mock.timers.tick(10);
  await Promise.resolve();
  callbacks.get("/new")!();
  watcher.dispose();
  t.mock.timers.tick(10_000);
  await Promise.resolve();
  assert.deepEqual(closed, ["/old", "/late", "/new"]);
  assert.deepEqual(events, ["path-updated", "dir-changed", "path-updated"]);
});

test("a pending close cannot consume a replacement generation or a newly active candidate", async () => {
  let now = 0;
  let finish!: () => void;
  const manager = new ProviderSessionEvictionManager({ now: () => now });
  const removed: string[] = [];
  const register = (sessionKey: string) => manager.register({
    sessionKey, supportsNativeResume: true, evict() { removed.push(sessionKey); },
  });
  manager.register({
    sessionKey: "slow", supportsNativeResume: true,
    evict: () => new Promise<void>((resolve) => { finish = resolve; }),
  });
  const old = register("replaced");
  register("busy");
  register("touched");
  now = 120_000;
  const sweeping = manager.sweep();
  assert.equal(manager.unregister("replaced", old), true);
  const fresh = register("replaced");
  assert.notEqual(old, fresh);
  assert.equal(manager.unregister("replaced", old), false);
  const release = manager.acquireActivity("busy");
  assert.ok(release);
  assert.equal(manager.touch("touched"), true);
  finish();
  assert.deepEqual(await sweeping, ["slow"]);
  assert.deepEqual(removed, []);
  now += 120_000;
  assert.deepEqual(await manager.sweep(), ["touched", "replaced"]);
  release();
  assert.deepEqual(await manager.sweep(), []);
  now += 120_000;
  assert.deepEqual(await manager.sweep(), ["busy"]);
  manager.dispose();
});

test("PATH replacement during a scan cannot consume a still-missing integration candidate", async () => {
  let path: string | undefined = "/old";
  let changes = 0;
  const checked: string[] = [];
  const monitor = new MissingAgentCommands(() => ({ PATH: path }), async (name, env) => {
    checked.push(name);
    if (env?.PATH === "/old" && name === "claude-code-acp") path = undefined;
    return name === "claude-agent-acp" && env?.PATH ? env.PATH + "/" + name : null;
  });
  const subscription = monitor.onDidChangeAvailability(() => { changes++; });
  await monitor.observe(async () => ({ agents: [
    { ...custom, integration: "claude-code", command: "claude-agent-acp" },
  ] }));
  await monitor.refresh();
  assert.equal(changes, 0);
  assert.ok(checked.includes("claude"));
  path = "/new";
  await monitor.refresh();
  assert.equal(changes, 1);
  subscription.dispose();
});

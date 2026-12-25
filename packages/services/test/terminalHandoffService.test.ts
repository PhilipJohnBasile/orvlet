// Run with: pnpm exec tsx --test packages/services/test/terminalHandoffService.test.ts
// specs/terminal-handoff.md: the Local Host's handoff owner. Order of grant, launch, exit and
// release; one handoff per task; launches taken once and expiring; take back; stale tokens;
// "still running" retries; remote projects refused. The token never appears in what it returns.
import assert from "node:assert/strict";
import test from "node:test";
import type { TerminalHandoffReleaseResult } from "@orvlet/shared/terminal-handoff";
import {
  createTerminalHandoffService,
  TERMINAL_HANDOFF_LAUNCH_TTL_MS,
  type TerminalHandoffPorts,
} from "../src/terminalHandoff/terminalHandoffService.js";

const TOKEN = "t".repeat(43);
const TARGET = { workspacePath: "/w", taskId: "sess_1" };

class FakeClock {
  now = 0;
  private timers: Array<{ at: number; callback: () => void; id: number }> = [];
  private nextId = 1;
  setTimeout = (callback: () => void, ms: number) => {
    const id = this.nextId++;
    this.timers.push({ at: this.now + ms, callback, id });
    return id;
  };
  clearTimeout = (handle: unknown) => {
    this.timers = this.timers.filter((timer) => timer.id !== handle);
  };
  async advance(ms: number) {
    const until = this.now + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at);
      const next = this.timers[0];
      if (!next || next.at > until) break;
      this.timers.shift();
      this.now = next.at;
      next.callback();
      await new Promise((resolve) => setImmediate(resolve));
    }
    this.now = until;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function harness(overrides: Partial<TerminalHandoffPorts> = {}) {
  const clock = new FakeClock();
  const log: string[] = [];
  const releases: TerminalHandoffReleaseResult["status"][] = [];
  let stopped: ((id: string) => void) | null = null;
  const ports: TerminalHandoffPorts = {
    grant: async (target) => {
      log.push(`grant:${target.sessionId}`);
      return { token: TOKEN };
    },
    release: async (target) => {
      log.push(`release:${target.sessionId}:${target.token === TOKEN ? "token" : "other"}`);
      return { status: releases.shift() ?? "released" };
    },
    resolveProgram: (_target, taskId) => ({ file: "/app/Electron", args: ["/app/orvlet.cjs", "--resume", taskId], env: { ELECTRON_RUN_AS_NODE: "1" } }),
    baseEnv: () => ({ PATH: "/usr/bin" }),
    stopTerminal: async (id) => {
      log.push(`stop:${id}`);
      stopped?.(id);
    },
    createId: () => "handoff-1",
    now: () => clock.now,
    timers: { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout },
    ...overrides,
  };
  const service = createTerminalHandoffService(ports);
  const changes: string[] = [];
  service.onDidChange((entries) => changes.push(entries.map((entry) => entry.state).join(",") || "none"));
  return { service, clock, log, releases, changes, onStop: (fn: (id: string) => void) => (stopped = fn) };
}

test("begin grants, the launch starts the TUI once, and its exit hands the task back", async () => {
  const { service, log, changes } = harness();
  const entry = await service.begin(TARGET);
  assert.equal(entry.state, "starting");
  assert.equal(entry.handoffId, "handoff-1");
  assert.doesNotMatch(JSON.stringify(entry), new RegExp(TOKEN, "u"));
  const launch = service.takeLaunch("handoff-1");
  assert.ok(launch);
  assert.deepEqual(launch.args, ["/app/orvlet.cjs", "--resume", "sess_1"]);
  assert.equal(launch.cwd, "/w");
  assert.equal(launch.env.ORVLET_SESSION_HANDOFF_TOKEN, TOKEN);
  assert.equal(launch.env.PATH, "/usr/bin");
  assert.equal(service.takeLaunch("handoff-1"), null, "a launch is taken once");
  launch.onStarted("7");
  assert.deepEqual(
    (await service.list()).map((item) => [item.state, item.terminalId]),
    [["active", "7"]],
  );
  launch.onExit(0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await service.list(), []);
  assert.deepEqual(log, ["grant:sess_1", "release:sess_1:token"]);
  assert.deepEqual(changes, ["starting", "active", "returning", "none"]);
  assert.doesNotMatch(JSON.stringify(await service.list()), new RegExp(TOKEN, "u"));
});

test("one handoff per task; a refused grant leaves nothing behind", async () => {
  const { service } = harness();
  await service.begin(TARGET);
  await assert.rejects(service.begin(TARGET), /already open in a terminal/u);
  const refused = harness({
    grant: async () => {
      throw new Error("Error: The task is still working. Wait for it to finish or stop it first.");
    },
  });
  await assert.rejects(refused.service.begin(TARGET), /^TerminalHandoffRequestError: The task is still working/u);
  assert.deepEqual(await refused.service.list(), []);
});

test("remote projects and missing programs are refused before any grant", async () => {
  const { service, log } = harness({ resolveProgram: () => null });
  await assert.rejects(service.begin({ ...TARGET, workspaceIdentity: "remote:ssh:host" }), /local project/u);
  await assert.rejects(service.begin(TARGET), /not available in this build/u);
  await assert.rejects(service.begin({ workspacePath: "relative", taskId: "t" }), /project folder/u);
  assert.deepEqual(log, []);
});

test("a handoff is refused before any grant while the Host says it is unavailable (encrypted storage)", async () => {
  let reason: string | null = "Open in terminal is not available while local data encryption is on.";
  const { service, log } = harness({ unavailableReason: async () => reason });
  await assert.rejects(service.begin(TARGET), /local data encryption is on/u);
  assert.deepEqual(log, []);
  assert.deepEqual(await service.list(), []);
  reason = null;
  await service.begin(TARGET);
  assert.deepEqual(log, ["grant:sess_1"]);
});

test("a launch that is never taken expires and releases the lease", async () => {
  const { service, clock, log } = harness();
  await service.begin(TARGET);
  await clock.advance(TERMINAL_HANDOFF_LAUNCH_TTL_MS + 1);
  assert.equal(service.takeLaunch("handoff-1"), null);
  assert.deepEqual(await service.list(), []);
  assert.deepEqual(log, ["grant:sess_1", "release:sess_1:token"]);
});

test("take back stops the terminal, waits for its exit, then releases", async () => {
  const context = harness();
  const { service, log } = context;
  await service.begin(TARGET);
  const launch = service.takeLaunch("handoff-1")!;
  launch.onStarted("9");
  context.onStop(() => launch.onExit(129));
  const result = await service.takeBack(TARGET);
  assert.equal(result, null);
  assert.deepEqual(log, ["grant:sess_1", "stop:9", "release:sess_1:token"]);
  assert.equal(await service.takeBack(TARGET), null, "nothing left to take back");
});

test("a program that keeps running keeps the entry with a message until released", async () => {
  const context = harness();
  const { service, clock, releases } = context;
  releases.push(...Array.from({ length: 100 }, () => "stillRunning" as const));
  await service.begin(TARGET);
  const launch = service.takeLaunch("handoff-1")!;
  launch.onStarted("3");
  const exit = new Promise<void>((resolve) => context.onStop(() => resolve()));
  const takeBack = service.takeBack(TARGET);
  await exit;
  launch.onExit(0);
  let settled = false;
  const pending = takeBack.finally(() => {
    settled = true;
  });
  for (let step = 0; step < 40 && !settled; step += 1) await clock.advance(1_000);
  const entry = await pending;
  assert.equal(entry?.state, "returning");
  assert.match(entry?.message ?? "", /still running/u);
  // Once the program is gone the next take back releases.
  releases.length = 0;
  assert.equal(await service.takeBack(TARGET), null);
});

test("taking back while the grant is in flight returns the lease at once", async () => {
  let finishGrant!: (value: { token: string }) => void;
  const context = harness({
    grant: () =>
      new Promise((resolve) => {
        finishGrant = resolve;
      }),
  });
  const begin = context.service.begin(TARGET);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await context.service.takeBack(TARGET), null);
  finishGrant({ token: TOKEN });
  await assert.rejects(begin, /cancelled/u);
  assert.deepEqual(context.log, ["release:sess_1:token"]);
  assert.equal(context.service.takeLaunch("handoff-1"), null);
});

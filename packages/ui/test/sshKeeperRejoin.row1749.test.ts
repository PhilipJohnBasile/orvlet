// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sshKeeperRejoin.row1749.test.ts
// Row 1749 (specs/ssh-remote-workspaces.md): the rejoin controller's backoff, outcomes and notices,
// with a fake clock and fake reconnects.
import assert from "node:assert/strict";
import test from "node:test";
import {
  KEEPER_HINT_STORAGE_KEY,
  REJOIN_DELAYS_MS,
  REJOIN_GIVE_UP_MS,
  createKeeperHints,
  createSshKeeperRejoinController,
  isPermanentRejoinFailure,
  nextRejoinDelayMs,
  type RejoinNotice,
} from "../src/root/sshKeeperRejoin.js";

function setup(options: { reconnect?: (key: string, attempt: number) => Promise<void>; hinted?: boolean; storage?: Map<string, string> } = {}) {
  let now = 1_000_000;
  const timers: Array<{ at: number; run: () => void; cancelled: boolean }> = [];
  const connected = new Set<string>();
  const notices: RejoinNotice[] = [];
  const interrupted: Array<{ keys: string[]; reason: string }> = [];
  const reconnects: string[] = [];
  const storage = options.storage ?? new Map<string, string>();
  const hints = createKeeperHints({
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => void storage.set(key, value),
  });
  if (options.hinted) hints.remember("host-A");
  const controller = createSshKeeperRejoinController({
    schedule: (run, delayMs) => {
      const timer = { at: now + delayMs, run, cancelled: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    },
    now: () => now,
    hints,
    describeWorkspace: (key) => (key.startsWith("ssh:") ? { hostKey: "host-A", label: "me@host-a" } : null),
    isConnected: (key) => connected.has(key),
    reconnect: async (key) => {
      reconnects.push(key);
      await (options.reconnect?.(key, reconnects.length) ?? Promise.resolve());
      connected.add(key);
    },
    notify: (notice) => notices.push(notice),
    markInterrupted: (keys, reason) => interrupted.push({ keys, reason }),
  });
  /** Advances the clock to the next pending timer and runs it. */
  const tick = async (): Promise<number | undefined> => {
    const next = timers.filter((timer) => !timer.cancelled).sort((a, b) => a.at - b.at)[0];
    if (!next) return undefined;
    const delay = next.at - now;
    now = next.at;
    next.cancelled = true;
    next.run();
    await new Promise((resolve) => setImmediate(resolve));
    return delay;
  };
  return { controller, notices, interrupted, reconnects, tick, connected, advance: (ms: number) => { now += ms; }, storage, pending: () => timers.filter((t) => !t.cancelled).length };
}

test("the delays grow 2, 5, 10, 30 then 60 seconds and stay at 60", () => {
  assert.deepEqual([...REJOIN_DELAYS_MS], [2_000, 5_000, 10_000, 30_000, 60_000]);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 9, 100].map(nextRejoinDelayMs), [2_000, 5_000, 10_000, 30_000, 60_000, 60_000, 60_000, 60_000]);
  assert.equal(nextRejoinDelayMs(-3), 2_000);
});

test("a loss in a window that has a keeper is rejoined by the app, with backoff, and tasks are left alone", async () => {
  const h = setup({ reconnect: async (_key, attempt) => { if (attempt < 3) throw new Error("connect ETIMEDOUT"); } });
  h.controller.noteWindowKeeperSeen();
  const owned = h.controller.handleSessionClosed(["ssh:a", "ssh:b", "local:c"]);
  assert.deepEqual(owned, ["ssh:a", "ssh:b"], "the local workspace is not the controller's");
  assert.equal(await h.tick(), 2_000);
  assert.equal(await h.tick(), 5_000);
  assert.equal(await h.tick(), 10_000);
  assert.deepEqual(h.reconnects, ["ssh:a", "ssh:a", "ssh:a"]);
  assert.equal(h.interrupted.length, 0, "running tasks were not marked failed during the outage");
  assert.equal(h.pending(), 0, "no further attempt after the rejoin");
});

test("during a long outage the attempts settle at one a minute and stop after the give-up time", async () => {
  const h = setup({ reconnect: async () => { throw new Error("connect ENETUNREACH"); } });
  h.controller.noteWindowKeeperSeen();
  h.controller.handleSessionClosed(["ssh:a"]);
  const delays: number[] = [];
  for (let i = 0; i < 12; i += 1) {
    const delay = await h.tick();
    if (delay === undefined) break;
    delays.push(delay);
  }
  assert.deepEqual(delays.slice(0, 6), [2_000, 5_000, 10_000, 30_000, 60_000, 60_000]);
  // Jump to the end of the window: the next failure gives up.
  h.advance(REJOIN_GIVE_UP_MS);
  while ((await h.tick()) !== undefined) { /* run remaining */ }
  const last = h.notices.at(-1)!;
  assert.equal(last.kind, "gave-up");
  assert.match(last.message, /still unreachable/u);
  assert.deepEqual(h.interrupted.at(-1)?.keys, ["ssh:a"]);
  assert.equal(h.pending(), 0);
});

test("a failure that needs the user (host key, credentials) stops the attempts without a prompt", async () => {
  for (const message of ["Connection cancelled: the host key of h (SHA256:x) was not trusted.", "All configured authentication methods failed", "Permission denied (publickey)"]) {
    assert.ok(isPermanentRejoinFailure(new Error(message)), message);
    const h = setup({ reconnect: async () => { throw new Error(message); } });
    h.controller.noteWindowKeeperSeen();
    h.controller.handleSessionClosed(["ssh:a"]);
    await h.tick();
    assert.equal(h.pending(), 0);
    assert.equal(h.notices.at(-1)!.kind, "stopped");
    assert.match(h.notices.at(-1)!.message, /Press Reconnect/u);
  }
  assert.equal(isPermanentRejoinFailure(new Error("connect ETIMEDOUT")), false);
});

test("without a keeper the controller leaves the loss to the caller", () => {
  const h = setup();
  assert.deepEqual(h.controller.handleSessionClosed(["ssh:a"]), []);
  assert.equal(h.pending(), 0);
  const hinted = setup({ hinted: true });
  assert.deepEqual(hinted.controller.handleSessionClosed(["ssh:a"]), ["ssh:a"], "a stored hint from an earlier run counts");
});

test("a rejoined keeper says so with the time away; no notice for a new keeper the first time", () => {
  const h = setup();
  h.controller.noteKeeperState(["ssh:a"], { resumed: true, detachedMs: 125_000 });
  assert.equal(h.notices[0]!.kind, "rejoined");
  assert.match(h.notices[0]!.message, /Rejoined me@host-a; your tasks kept running while you were away for 2 minutes/u);
  const fresh = setup();
  fresh.controller.noteKeeperState(["ssh:a"], { resumed: false });
  assert.equal(fresh.notices.length, 0, "the first start of a keeper is not news");
  assert.equal(fresh.storage.has(KEEPER_HINT_STORAGE_KEY), true, "but it is remembered");
});

test("a keeper that is gone marks the tasks interrupted and offers them from history", () => {
  const h = setup({ hinted: true });
  h.controller.noteKeeperState(["ssh:a", "ssh:b"], { resumed: false });
  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0]!.kind, "gone");
  assert.match(h.notices[0]!.message, /remote process on me@host-a ended while you were away/u);
  assert.match(h.notices[0]!.message, /continue from its history/u);
  assert.equal(h.notices[0]!.actionLabel, "Open tasks");
  assert.deepEqual(h.interrupted[0]!.keys, ["ssh:a", "ssh:b"]);
  assert.match(h.interrupted[0]!.reason, /remote process ended/u);
});

test("the hint survives a restart through storage, and a non-SSH workspace is ignored", () => {
  const storage = new Map<string, string>();
  const first = setup({ storage });
  first.controller.noteKeeperState(["ssh:a"], { resumed: true });
  const second = setup({ storage });
  second.controller.noteKeeperState(["ssh:a"], { resumed: false });
  assert.equal(second.notices[0]!.kind, "gone", "a new run still knows this host had a keeper");
  const local = setup();
  local.controller.noteKeeperState(["local:x"], { resumed: true });
  assert.equal(local.notices.length, 0);
});

test("cancelling (the user reconnected or closed the tab) stops the attempts", async () => {
  const h = setup({ reconnect: async () => { throw new Error("connect ETIMEDOUT"); } });
  h.controller.noteWindowKeeperSeen();
  h.controller.handleSessionClosed(["ssh:a"]);
  assert.equal(h.controller.isRejoining("ssh:a"), true);
  h.controller.cancel(["ssh:a"]);
  assert.equal(h.controller.isRejoining("ssh:a"), false);
  assert.equal(await h.tick(), undefined);
  assert.equal(h.reconnects.length, 0);
});

test("a workspace that connected another way before the attempt needs no attempt", async () => {
  const h = setup();
  h.controller.noteWindowKeeperSeen();
  h.controller.handleSessionClosed(["ssh:a"]);
  h.connected.add("ssh:a");
  await h.tick();
  assert.equal(h.reconnects.length, 0);
  assert.equal(h.controller.isRejoining("ssh:a"), false);
});

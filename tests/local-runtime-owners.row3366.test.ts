// Row 3366: Main's broker for one agent runtime per local project across main windows.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { LocalRuntimeOwners } from "../packages/desktop/src/main/localRuntimeOwners.ts";

class FakeChild extends EventEmitter {
  sent: Array<{ message: Record<string, unknown>; transfer?: unknown[] }> = [];
  postMessage(message: Record<string, unknown>, transfer?: unknown[]) {
    this.sent.push({ message, ...(transfer ? { transfer } : {}) });
  }
  ask(requestId: string, workspaceKey: string) {
    this.emit("message", { type: "local-runtime-owner-request", requestId, workspaceKey });
  }
}

/** A fake clock: `wait` resolves when the test advances time; processes live in `alive`. */
function setup() {
  const closed: string[] = [];
  const alive = new Set<number>();
  const logs: Array<{ message: string; details: Record<string, unknown> }> = [];
  let clock = 0;
  const sleepers: Array<{ at: number; resolve: () => void }> = [];
  let next = 0;
  const owners = new LocalRuntimeOwners({
    createChannel: () => {
      next += 1;
      const n = next;
      return { port1: { name: `p1-${n}`, close: () => closed.push(`p1-${n}`) }, port2: { name: `p2-${n}`, close: () => closed.push(`p2-${n}`) } } as never;
    },
    log: (message, details) => logs.push({ message, details }),
    isAlive: (pid) => alive.has(pid),
    now: () => clock,
    wait: (ms) => new Promise<void>((resolve) => sleepers.push({ at: clock + ms, resolve })),
  });
  /** Advances the fake clock step by step, letting every timer and promise run. */
  const advance = async (ms: number) => {
    const end = clock + ms;
    while (clock < end) {
      clock = Math.min(end, clock + 50);
      for (const sleeper of sleepers.filter((entry) => entry.at <= clock)) {
        sleepers.splice(sleepers.indexOf(sleeper), 1);
        sleeper.resolve();
      }
      for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
    }
  };
  return { owners, closed, alive, logs, advance };
}

test("the first Host to ask owns the key; a later Host gets a port and the owner gets the other end", () => {
  const { owners } = setup();
  const a = new FakeChild();
  const b = new FakeChild();
  owners.registerHost("A", a);
  owners.registerHost("B", b);
  a.ask("r1", "/p");
  assert.deepEqual(a.sent[0]!.message, { type: "local-runtime-owner-result", requestId: "r1", workspaceKey: "/p", role: "owner" });
  b.ask("r2", "/p");
  const attach = a.sent[1]!;
  assert.equal(attach.message.type, "local-runtime-peer-attach");
  assert.equal(attach.message.workspaceKey, "/p");
  assert.deepEqual((attach.transfer as Array<{ name: string }>).map((port) => port.name), ["p2-1"]);
  assert.deepEqual(b.sent[0]!.message, { type: "local-runtime-owner-result", requestId: "r2", workspaceKey: "/p", role: "peer" });
  assert.deepEqual((b.sent[0]!.transfer as Array<{ name: string }>).map((port) => port.name), ["p1-1"]);
  // The owner asking again stays the owner; other keys are independent.
  a.ask("r3", "/p");
  b.ask("r4", "/q");
  assert.equal(a.sent[2]!.message.role, "owner");
  assert.equal(b.sent[1]!.message.role, "owner");
  assert.deepEqual(owners.ownersSnapshot(), { "/p": "A", "/q": "B" });
});

test("when the owner Host exits its peers are told and the next asker becomes the owner once the key has drained", async () => {
  const { owners, advance } = setup();
  const a = new FakeChild();
  const b = new FakeChild();
  owners.registerHost("A", a);
  owners.registerHost("B", b);
  a.ask("r1", "/p");
  b.ask("r2", "/p");
  a.emit("exit");
  assert.deepEqual(b.sent.at(-1)!.message, { type: "local-runtime-owner-lost", workspaceKey: "/p" });
  b.ask("r3", "/p");
  await advance(200);
  assert.equal(b.sent.at(-1)!.message.role, "owner");
  assert.deepEqual(owners.ownersSnapshot(), { "/p": "B" });
});

test("a failed transfer closes both ports while preserving ownership", () => {
  const { owners, closed } = setup();
  const a = new FakeChild();
  const b = new FakeChild();
  owners.registerHost("A", a);
  owners.registerHost("B", b);
  a.ask("r1", "/p");
  a.postMessage = () => {
    throw new Error("Host gone");
  };
  b.ask("r2", "/p");
  assert.equal(b.sent.at(-1)!.message.role, "unavailable");
  assert.deepEqual(owners.ownersSnapshot(), { "/p": "A" });
  assert.deepEqual(closed.sort(), ["p1-1", "p2-1"]);
});

test("malformed or unrelated messages are ignored", () => {
  const { owners } = setup();
  const a = new FakeChild();
  owners.registerHost("A", a);
  a.emit("message", { type: "local-runtime-owner-request", requestId: "", workspaceKey: "/p" });
  a.emit("message", { type: "log", message: "x" });
  assert.equal(a.sent.length, 0);
});

test("a Host that Main starts closing stops owning at once; the next owner is chosen only after it exits", async () => {
  const { owners, advance } = setup();
  const a = new FakeChild();
  const b = new FakeChild();
  owners.registerHost("A", a);
  owners.registerHost("B", b);
  a.ask("r1", "/p");
  b.ask("r2", "/p");
  owners.releaseHostProcess(a);
  assert.deepEqual(b.sent.at(-1)!.message, { type: "local-runtime-owner-lost", workspaceKey: "/p" });
  // B asks again while A's process is still shutting down: no answer yet, and never a port to A.
  const sentToB = b.sent.length;
  b.ask("r3", "/p");
  await advance(1_000);
  assert.equal(b.sent.length, sentToB, "no answer while A's Host is still running");
  assert.deepEqual(owners.drainingSnapshot(), ["/p"]);
  a.emit("exit");
  await advance(200);
  assert.equal(b.sent.at(-1)!.message.role, "owner");
  assert.equal(b.sent.at(-1)!.message.requestId, "r3");
  assert.deepEqual(owners.ownersSnapshot(), { "/p": "B" });
  assert.deepEqual(owners.drainingSnapshot(), []);
});

test("the next owner waits until the old owner's agent process has exited, not only its Host", async () => {
  const { owners, alive, advance } = setup();
  const a = new FakeChild();
  const b = new FakeChild();
  owners.registerHost("A", a);
  owners.registerHost("B", b);
  a.ask("r1", "/p");
  owners.agentSpawned(a, 4242);
  alive.add(4242);
  b.ask("r2", "/p");
  owners.releaseHostProcess(a);
  b.ask("r3", "/p");
  a.emit("exit");
  const sentToB = b.sent.length;
  await advance(1_500);
  assert.equal(b.sent.length, sentToB, "no owner while the old agent still runs");
  alive.delete(4242);
  await advance(200);
  assert.equal(b.sent.at(-1)!.message.role, "owner");
});

test("a surviving agent prevents transfer even after a timeout and an explicit retry", async () => {
  const { owners, alive, logs, advance } = setup();
  const a = new FakeChild();
  const b = new FakeChild();
  owners.registerHost("A", a);
  owners.registerHost("B", b);
  a.ask("r1", "/p");
  owners.agentSpawned(a, 777);
  alive.add(777);
  b.ask("r2", "/p");
  a.emit("exit"); // a crash: no agent-process-exited arrives
  b.ask("r3", "/p");
  const sentToB = b.sent.length;
  await advance(3_900);
  assert.equal(b.sent.length, sentToB, "still waiting inside the bound");
  await advance(400);
  assert.equal(b.sent.at(-1)!.message.role, "unavailable");
  assert.equal(logs.some((entry) => entry.message.includes("deferred")), true);
  b.ask("r4", "/p");
  assert.equal(b.sent.at(-1)!.message.role, "unavailable");
  assert.deepEqual(owners.ownersSnapshot(), {});
  alive.delete(777);
  b.ask("r5", "/p");
  assert.equal(b.sent.at(-1)!.message.role, "owner");
  assert.deepEqual(owners.drainingSnapshot(), []);
});

test("a replaced window ID survives a delayed old Host exit and late agent launch", async () => {
  const { owners, alive, advance } = setup();
  const a = new FakeChild();
  const fresh = new FakeChild();
  owners.registerHost("A", a);
  a.ask("r1", "/p");
  owners.registerHost("A", fresh);
  fresh.ask("r2", "/p");
  fresh.ask("r3", "/new");
  await advance(8_100);
  assert.equal(fresh.sent.at(-1)!.message.role, "unavailable");
  owners.agentSpawned(a, 712);
  alive.add(712);
  a.emit("exit");
  fresh.ask("r4", "/p");
  assert.equal(fresh.sent.at(-1)!.message.role, "unavailable");
  assert.deepEqual(owners.ownersSnapshot(), { "/new": "A" });
  alive.delete(712);
  fresh.ask("r5", "/p");
  assert.deepEqual(owners.ownersSnapshot(), { "/new": "A", "/p": "A" });
});

test("remote identities cannot claim local ownership, trailing spaces in paths are significant", () => {
  const { owners } = setup();
  const a = new FakeChild();
  owners.registerHost("A", a);
  a.ask("r1", " remote:ssh:other ");
  a.ask("r2", "/project");
  a.ask("r3", "/project ");
  assert.equal(a.sent.length, 2);
  assert.deepEqual(owners.ownersSnapshot(), { "/project": "A", "/project ": "A" });
});

test("requests queued during a drain are answered in order: the first owns, the next is connected to it", async () => {
  const { owners, advance } = setup();
  const a = new FakeChild();
  const b = new FakeChild();
  const c = new FakeChild();
  owners.registerHost("A", a);
  owners.registerHost("B", b);
  owners.registerHost("C", c);
  a.ask("r1", "/p");
  owners.releaseHostProcess(a);
  c.ask("rc", "/p");
  b.ask("rb", "/p");
  a.emit("exit");
  await advance(200);
  const cResult = c.sent.find((entry) => entry.message.type === "local-runtime-owner-result")!;
  assert.deepEqual(cResult.message, { type: "local-runtime-owner-result", requestId: "rc", workspaceKey: "/p", role: "owner" });
  assert.equal(c.sent.at(-1)!.message.type, "local-runtime-peer-attach", "the new owner is handed the later asker's port");
  assert.equal(b.sent.at(-1)!.message.role, "peer");
  assert.deepEqual(owners.ownersSnapshot(), { "/p": "C" });
});

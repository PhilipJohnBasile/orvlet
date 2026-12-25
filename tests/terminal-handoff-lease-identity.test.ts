// Run with: pnpm exec tsx --test tests/terminal-handoff-lease-identity.test.ts
// specs/terminal-handoff-after-quit.md, "Process identity": the real lease code records process start
// times and never trusts a reused process id; a stale lease lock whose pid is alive again is reclaimed.
// The reused pid is a real live process (`/bin/sleep`) whose recorded start time is not its own,
// exactly what the lease sees after the original program exited and the id was handed out again.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  bindSessionDriverLease,
  claimSessionDriverLeaseForLoad,
  grantSessionDriverLease,
  readLiveSessionDriverLease,
  readSessionDriverLease,
  removeRecoveredSessionDriverLease,
} from "../apps/orvlet-cli/packages/bootstrap/src/app/session-driver-lease.ts";
import { readProcessStart } from "../apps/orvlet-cli/packages/bootstrap/src/app/session-driver-identity.ts";
import { handleTerminalHandoff } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/session-terminal-handoff.ts";

async function store(t: test.TestContext) {
  const storeDirectory = await mkdtemp(join(tmpdir(), "orvlet-lease-id-"));
  t.after(() => rm(storeDirectory, { recursive: true, force: true }));
  return storeDirectory;
}
function sleeper(t: test.TestContext): ChildProcess {
  const child = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  return child;
}
async function deadPid(): Promise<number> {
  const child = spawn("/usr/bin/true");
  await new Promise((done) => child.once("exit", done));
  return child.pid!;
}
async function rewrite(storeDirectory: string, sessionId: string, patch: Record<string, unknown>) {
  const path = join(storeDirectory, "session-drivers", `${sessionId}.json`);
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), ...patch }), { mode: 0o600 });
}
const context = (storeDirectory: string) =>
  ({ deps: { sessionStore: { getDatabasePath: () => join(storeDirectory, "sessions.db") } }, sessions: new Map() }) as never;

test("the lease records start times and a reused owner pid neither keeps it nor blocks Take back", async (t) => {
  const storeDirectory = await store(t);
  const options = { storeDirectory };
  const owner = sleeper(t);
  await new Promise((done) => setTimeout(done, 100));
  const lease = await grantSessionDriverLease(options, "task-1");
  assert.equal(lease.grantedByStart, (await readProcessStart(process.pid)) ?? undefined);
  assert.equal(await bindSessionDriverLease(options, "task-1", lease.token, { handoffId: "h-1", ownerPid: owner.pid! }), true);
  const bound = await readSessionDriverLease(options, "task-1");
  assert.ok(bound?.ownerStart, "the owner's start time is recorded");
  assert.equal(bound.ownerStart, await readProcessStart(owner.pid!));
  // The grantor is gone; the genuine owner keeps the lease, inspect says owned, release waits.
  await rewrite(storeDirectory, "task-1", { grantedByPid: await deadPid() });
  assert.ok(await readLiveSessionDriverLease(options, "task-1"));
  const binding = { op: "inspect", sessionId: "task-1", handoffId: "h-1", ownerPid: owner.pid! };
  assert.deepEqual(await handleTerminalHandoff(context(storeDirectory), binding), { status: "owned" });
  assert.equal(await removeRecoveredSessionDriverLease(options, "task-1", { handoffId: "h-1", ownerPid: owner.pid! }), "stillRunning");

  // The recorded owner exited and its pid now belongs to another live process (start time differs).
  await rewrite(storeDirectory, "task-1", { ownerStart: "ps:Thu Jan  1 00:00:00 1970" });
  assert.equal(await readLiveSessionDriverLease(options, "task-1"), null, "a reused pid does not keep the lease");
  assert.deepEqual(await handleTerminalHandoff(context(storeDirectory), binding), { status: "notOwned" });
  const released = await handleTerminalHandoff(context(storeDirectory), { ...binding, op: "releaseRecovered" });
  assert.deepEqual(released, { status: "released" }, "Take back control can release");
  assert.equal(await readSessionDriverLease(options, "task-1"), null);
});

test("a claimant whose pid was reused no longer refuses a new claim or a release", async (t) => {
  const storeDirectory = await store(t);
  const options = { storeDirectory };
  const tui = sleeper(t);
  await new Promise((done) => setTimeout(done, 100));
  const lease = await grantSessionDriverLease(options, "task-2");
  assert.ok(await claimSessionDriverLeaseForLoad({ ...options, pid: tui.pid! }, "task-2", lease.token));
  const claimed = await readSessionDriverLease(options, "task-2");
  assert.equal(claimed?.claimedByStart, await readProcessStart(tui.pid!));
  // Genuine claimant alive: release waits.
  assert.deepEqual(await handleTerminalHandoff(context(storeDirectory), { op: "release", sessionId: "task-2", token: lease.token }), { status: "stillRunning" });
  // Reused pid: the recorded start time no longer matches.
  await rewrite(storeDirectory, "task-2", { claimedByStart: "ps:Thu Jan  1 00:00:00 1970" });
  assert.deepEqual(await handleTerminalHandoff(context(storeDirectory), { op: "release", sessionId: "task-2", token: lease.token }), { status: "released" });
});

test("a lease lock left by a crashed holder whose pid is alive again is reclaimed", async (t) => {
  const storeDirectory = await store(t);
  const options = { storeDirectory };
  const lease = await grantSessionDriverLease(options, "task-3");
  const lockDir = join(storeDirectory, "session-drivers", "task-3.json.lock");
  await mkdir(lockDir);
  // pid 1 is always alive: it stands in for the reused pid of a holder that crashed an hour ago.
  await writeFile(join(lockDir, "owner-dead.json"), JSON.stringify({ pid: 1, createdAt: Date.now() - 3_600_000, token: "dead" }));
  const started = Date.now();
  assert.equal(await bindSessionDriverLease(options, "task-3", lease.token, { handoffId: "h-3", ownerPid: process.pid }), true);
  assert.ok(Date.now() - started < 2_000, `reclaimed quickly (${Date.now() - started} ms)`);
});

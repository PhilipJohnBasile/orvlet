// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/session-driver-lease.test.ts
// specs/terminal-handoff.md: the session driver lease file. Exclusive grants, stale leases, claims by
// token only, and releases that never remove a newer handoff.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertSessionNotDrivenElsewhere,
  claimSessionDriverLeaseForLoad,
  grantSessionDriverLease,
  readLiveSessionDriverLease,
  readSessionDriverLease,
  removeSessionDriverLease,
  SessionDrivenElsewhereError,
  sessionDriverLeaseDirectory,
  type SessionDriverLeaseOptions,
} from "../src/app/session-driver-lease.ts";

const SESSION = "sess_11111111-2222-3333-4444-555555555555";
const DESKTOP_PID = 1001;
const TUI_PID = 2002;
const OTHER_PID = 3003;

async function withStore(run: (options: SessionDriverLeaseOptions & { alive: Set<number> }) => Promise<void>) {
  const storeDirectory = await mkdtemp(join(tmpdir(), "orvlet-lease-test-"));
  const alive = new Set<number>([DESKTOP_PID]);
  try {
    await run({ storeDirectory, alive, isAlive: (pid) => alive.has(pid), pid: DESKTOP_PID, now: () => 1_000 });
  } finally {
    await rm(storeDirectory, { recursive: true, force: true });
  }
}

test("the lease folder sits next to the session database", () => {
  assert.equal(sessionDriverLeaseDirectory("/data/.orvlet/sessions.db"), "/data/.orvlet/session-drivers");
});

test("a grant is exclusive while its granter lives and replaced once stale", async () => {
  await withStore(async (options) => {
    const lease = await grantSessionDriverLease(options, SESSION);
    assert.equal(lease.grantedByPid, DESKTOP_PID);
    assert.match(lease.token, /^[A-Za-z0-9_-]{43}$/u);
    const path = join(options.storeDirectory, "session-drivers", `${SESSION}.json`);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await assert.rejects(grantSessionDriverLease(options, SESSION), /already open in a terminal/u);
    // The granting runtime died: the lease is stale and a new grant replaces it.
    options.alive.delete(DESKTOP_PID);
    assert.equal(await readLiveSessionDriverLease(options, SESSION), null);
    options.alive.add(OTHER_PID);
    const next = await grantSessionDriverLease({ ...options, pid: OTHER_PID }, SESSION);
    assert.notEqual(next.token, lease.token);
    assert.equal(next.grantedByPid, OTHER_PID);
  });
});

test("loads are refused without the token and claimed with it", async () => {
  await withStore(async (options) => {
    const lease = await grantSessionDriverLease(options, SESSION);
    // A desktop load (no token) and a hand-started TUI (wrong token) are refused.
    await assert.rejects(claimSessionDriverLeaseForLoad(options, SESSION, undefined), SessionDrivenElsewhereError);
    await assert.rejects(claimSessionDriverLeaseForLoad(options, SESSION, "x".repeat(43)), SessionDrivenElsewhereError);
    await assert.rejects(assertSessionNotDrivenElsewhere(options, SESSION), SessionDrivenElsewhereError);

    options.alive.add(TUI_PID);
    const claim = await claimSessionDriverLeaseForLoad({ ...options, pid: TUI_PID }, SESSION, lease.token);
    assert.ok(claim);
    const claimed = await readSessionDriverLease(options, SESSION);
    assert.equal(claimed?.claimedByPid, TUI_PID);
    // The granter's death no longer matters: the claimant keeps the lease live.
    options.alive.delete(DESKTOP_PID);
    await assert.rejects(assertSessionNotDrivenElsewhere(options, SESSION), SessionDrivenElsewhereError);
    // A second process with the same token cannot take a lease a live claimant holds.
    options.alive.add(OTHER_PID);
    await assert.rejects(
      claimSessionDriverLeaseForLoad({ ...options, pid: OTHER_PID }, SESSION, lease.token),
      /another terminal/u,
    );
    await claim.release();
    assert.equal(await readSessionDriverLease(options, SESSION), null);
    await assertSessionNotDrivenElsewhere(options, SESSION);
  });
});

test("a dead claimant leaves a stale lease that no longer blocks loads", async () => {
  await withStore(async (options) => {
    const lease = await grantSessionDriverLease(options, SESSION);
    options.alive.add(TUI_PID);
    await claimSessionDriverLeaseForLoad({ ...options, pid: TUI_PID }, SESSION, lease.token);
    options.alive.delete(TUI_PID);
    assert.equal(await claimSessionDriverLeaseForLoad(options, SESSION, undefined), null);
    await assertSessionNotDrivenElsewhere(options, SESSION);
  });
});

test("release only removes the lease that still holds its token", async () => {
  await withStore(async (options) => {
    const old = await grantSessionDriverLease(options, SESSION);
    options.alive.delete(DESKTOP_PID);
    options.alive.add(OTHER_PID);
    const newer = await grantSessionDriverLease({ ...options, pid: OTHER_PID }, SESSION);
    assert.equal(await removeSessionDriverLease(options, SESSION, old.token), false);
    assert.equal((await readSessionDriverLease(options, SESSION))?.token, newer.token);
    assert.equal(await removeSessionDriverLease(options, SESSION, newer.token), true);
  });
});

test("an unreadable lease file counts as no lease; unsafe task ids are refused", async () => {
  await withStore(async (options) => {
    await grantSessionDriverLease(options, SESSION);
    const path = join(options.storeDirectory, "session-drivers", `${SESSION}.json`);
    await writeFile(path, "{not json");
    assert.equal(await readSessionDriverLease(options, SESSION), null);
    assert.ok((await readFile(path, "utf8")).length > 0);
    await assert.rejects(grantSessionDriverLease(options, "../escape"), /not valid/u);
  });
});

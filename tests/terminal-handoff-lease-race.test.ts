// Run with: pnpm exec tsx --test tests/terminal-handoff-lease-race.test.ts
// specs/terminal-handoff-after-quit.md: the runtime's `bind` and the terminal program's claim both
// rewrite the lease file. Under the lease's file lock neither can overwrite the other's fields. The
// race is driven from two real processes (this one binds, a child claims) many times in a row; each
// round must end with both the bound owner and the claimant recorded.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  bindSessionDriverLease,
  claimSessionDriverLeaseForLoad,
  grantSessionDriverLease,
  readSessionDriverLease,
  removeSessionDriverLease,
} from "../apps/orvlet-cli/packages/bootstrap/src/app/session-driver-lease.ts";

const LEASE_MODULE = fileURLToPath(new URL("../apps/orvlet-cli/packages/bootstrap/src/app/session-driver-lease.ts", import.meta.url));
const ROUNDS = 40;

test("bind and claim on the same lease never lose each other's fields", { timeout: 120_000 }, async (t) => {
  const storeDirectory = await mkdtemp(join(tmpdir(), "orvlet-lease-race-"));
  t.after(() => rm(storeDirectory, { recursive: true, force: true }));
  const options = { storeDirectory };
  // A child process that claims on demand: each stdin line is "<sessionId> <token>".
  const claimer = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `import { claimSessionDriverLeaseForLoad } from ${JSON.stringify(LEASE_MODULE)};
       import { createInterface } from "node:readline";
       for await (const line of createInterface({ input: process.stdin })) {
         const [sessionId, token] = line.split(" ");
         await claimSessionDriverLeaseForLoad({ storeDirectory: ${JSON.stringify(storeDirectory)} }, sessionId, token);
         process.stdout.write("claimed\\n");
       }`,
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  t.after(() => claimer.kill("SIGKILL"));
  let pendingClaim: (() => void) | null = null;
  claimer.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    for (const _ of chunk.split("\n").filter(Boolean)) pendingClaim?.();
  });
  const claimInChild = (sessionId: string, token: string) =>
    new Promise<void>((done) => {
      pendingClaim = done;
      claimer.stdin.write(`${sessionId} ${token}\n`);
    });
  // Warm the child (tsx start) before racing.
  const warm = await grantSessionDriverLease(options, "warm-up");
  await claimInChild("warm-up", warm.token);

  let lost = 0;
  for (let round = 0; round < ROUNDS; round += 1) {
    const sessionId = `task-${round}`;
    const lease = await grantSessionDriverLease(options, sessionId);
    await Promise.all([
      claimInChild(sessionId, lease.token),
      bindSessionDriverLease(options, sessionId, lease.token, { handoffId: `handoff-${round}`, ownerPid: claimer.pid! }),
    ]);
    const final = await readSessionDriverLease(options, sessionId);
    if (final?.claimedByPid !== claimer.pid || final?.ownerPid !== claimer.pid || final?.handoffId !== `handoff-${round}`) lost += 1;
    await removeSessionDriverLease(options, sessionId, lease.token);
  }
  assert.equal(lost, 0, `${lost} of ${ROUNDS} rounds lost a field`);
});

test("in-process concurrent bind and claim keep both fields", async (t) => {
  const storeDirectory = await mkdtemp(join(tmpdir(), "orvlet-lease-race-"));
  t.after(() => rm(storeDirectory, { recursive: true, force: true }));
  const options = { storeDirectory };
  for (let round = 0; round < ROUNDS; round += 1) {
    const sessionId = `local-${round}`;
    const lease = await grantSessionDriverLease(options, sessionId);
    await Promise.all([
      claimSessionDriverLeaseForLoad({ ...options, pid: process.pid }, sessionId, lease.token),
      bindSessionDriverLease(options, sessionId, lease.token, { handoffId: `h-${round}`, ownerPid: process.pid }),
    ]);
    const final = await readSessionDriverLease(options, sessionId);
    assert.equal(final?.claimedByPid, process.pid, `round ${round} lost the claim`);
    assert.equal(final?.handoffId, `h-${round}`, `round ${round} lost the binding`);
  }
});

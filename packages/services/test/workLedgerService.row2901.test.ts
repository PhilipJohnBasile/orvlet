// Row 2901: the Local Host's work-ledger service against a real ledger folder — the user's add and
// hold, an agent's claim and filed Have, stale claims and refused stale revisions. Run:
// pnpm exec tsx --test packages/services/test/workLedgerService.row2901.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { commitWorkLedgerEvents, workLedgerDir } from "@orvlet/shared/work-ledger-node";
import { getOrvletDataRootDir, setDataBaseDir } from "../src/paths.ts";
import { createWorkLedgerService } from "../src/work-ledger/workLedgerService.ts";

const T0 = 1_700_000_000_000;

test("the service reads the same ledger the agents write, and surfaces claims, holds and stale claims", async () => {
  const project = await mkdtemp(join(tmpdir(), "work-ledger-service-"));
  const dataBase = await mkdtemp(join(tmpdir(), "work-ledger-data-"));
  setDataBaseDir(dataBase);
  const service = createWorkLedgerService();
  const ref = { workspacePath: project };
  const dir = workLedgerDir(getOrvletDataRootDir(), { workspacePath: project });
  const commit = (actor: string, events: Parameters<typeof commitWorkLedgerEvents>[2], now = T0) =>
    commitWorkLedgerEvents(dir, { name: actor }, events, () => now);
  try {
    const empty = await service.getWorkLedger(ref);
    assert.deepEqual(empty.summary, { Missing: 0, Partial: 0, Have: 0 });
    assert.equal(empty.next, undefined);

    const added = await service.changeWorkLedger({ ...ref, change: { kind: "add", i: 2, requirement: "Wire the queue panel", size: "M" } });
    assert.equal(added.ok, true);
    const another = await service.changeWorkLedger({ ...ref, change: { kind: "add", i: 1, requirement: "Small fix", size: "S" } });
    assert.ok(another.ok);
    const duplicate = await service.changeWorkLedger({ ...ref, change: { kind: "add", i: 1, requirement: "Again", size: "S" } });
    assert.equal(duplicate.ok, false);
    assert.match(duplicate.message, /already exists/u);
    assert.equal((await service.getWorkLedger(ref)).next?.i, 1, "S comes before M regardless of number");

    // An agent claims row 1; the user cannot claim it again, and its revision moved.
    const claimedRevision = (await service.getWorkLedger(ref)).rows.find((row) => row.i === 1)!.revision;
    await commit("alpha", [{ type: "row.claimed", i: 1, expectedRevision: claimedRevision, by: "alpha", token: "tok-alpha" }]);
    const afterClaim = await service.getWorkLedger(ref);
    assert.equal(afterClaim.rows.find((row) => row.i === 1)?.claim?.by, "alpha");
    const contested = await service.changeWorkLedger({ ...ref, change: { kind: "claim", i: 1, revision: afterClaim.rows.find((row) => row.i === 1)!.revision } });
    assert.equal(contested.ok, false);
    assert.match(contested.message, /claimed by alpha|Another agent has claimed/u);

    // The user parks the other row; it leaves the queue with the reason shown.
    const parked = await service.changeWorkLedger({ ...ref, change: { kind: "hold", i: 2, revision: afterClaim.rows.find((row) => row.i === 2)!.revision, reason: "Owner decision" } });
    assert.ok(parked.ok);
    assert.deepEqual(parked.ok ? parked.ledger.holds.map((hold) => hold.i) : [], [2]);
    assert.equal(parked.ok ? parked.ledger.next : undefined, undefined);

    // A stale revision is refused with the current ledger, not applied.
    const stale = await service.changeWorkLedger({ ...ref, change: { kind: "unhold", i: 2, revision: 1 } });
    assert.equal(stale.ok, false);
    assert.match(stale.message, /changed in the meantime/u);

    // The agent files Have with the real run; the service shows the filed row.
    const current = await service.getWorkLedger(ref);
    const revision = current.rows.find((row) => row.i === 1)!.revision;
    await commit("alpha", [
      {
        type: "row.verdict",
        i: 1,
        expectedRevision: revision,
        token: "tok-alpha",
        verdict: { verdict: "HAVE", evidence: "The panel ran", realRun: { kind: "app", receipt: "docs/receipts/row1/receipt.json" }, by: "alpha", at: T0 },
      },
    ]);
    const filed = await service.getWorkLedger(ref);
    const row = filed.rows.find((candidate) => candidate.i === 1)!;
    assert.equal(row.status, "Have");
    assert.equal(row.verdict?.realRun?.kind, "app");
    assert.deepEqual(filed.summary, { Missing: 1, Partial: 0, Have: 1 });

    // A claim older than two hours is surfaced with its age.
    await service.changeWorkLedger({ ...ref, change: { kind: "add", i: 3, requirement: "Slow row", size: "S" } });
    const third = await service.getWorkLedger(ref);
    await commit("beta", [{ type: "row.claimed", i: 3, expectedRevision: third.rows.find((candidate) => candidate.i === 3)!.revision, by: "beta", token: "tok-beta" }], T0 - 3 * 60 * 60_000);
    const staleClaims = await service.getWorkLedger(ref);
    assert.deepEqual(staleClaims.staleClaims.map((claim) => [claim.i, claim.by]), [[3, "beta"]]);
  } finally {
    await rm(project, { recursive: true, force: true });
    await rm(dataBase, { recursive: true, force: true });
  }
});

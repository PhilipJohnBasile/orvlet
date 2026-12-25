// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { openRoleBudgetStore, RoleBudgetStoreError, type RoleBudgetStore } from "../src/role-budget-store-node.ts";
import { effectiveRole, remainingFor } from "../src/role-budget-policy.ts";

const WS = { kind: "workspace" } as const;
const JOURNAL = "role-budget-journal.jsonl";
let dir: string;
const open: RoleBudgetStore[] = [];

async function store(): Promise<RoleBudgetStore> {
  const s = await openRoleBudgetStore({ dir, workspaceId: "synthetic-workspace" });
  open.push(s);
  return s;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "role-budget-row1509-"));
});

afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
  await rm(dir, { recursive: true, force: true });
});

async function seed(s: RoleBudgetStore): Promise<void> {
  // Synthetic identities only.
  assert.equal((await s.submit(1, { type: "bootstrapOwner", userId: "owner" })).outcome, "allowed");
  assert.equal((await s.submit(2, { type: "grant", actorId: "owner", subject: { kind: "user", id: "admin" }, scope: WS, role: "admin" })).outcome, "allowed");
  assert.equal((await s.submit(3, { type: "grant", actorId: "owner", subject: { kind: "user", id: "alice" }, scope: WS, role: "member" })).outcome, "allowed");
  assert.equal((await s.submit(4, { type: "setGroupMembership", actorId: "owner", groupId: "eng", userId: "alice", member: true })).outcome, "allowed");
  assert.equal((await s.submit(5, { type: "setBudget", actorId: "admin", scope: WS, limit: 100 })).outcome, "allowed");
}

describe("role and budget journal (row 1509 persistence slice)", () => {
  it("replays the same state after a restart", async () => {
    const first = await store();
    await seed(first);
    const r = await first.submit(6, { type: "reserve", userId: "alice", amount: 30 });
    assert.equal(r.outcome, "allowed");
    await first.close();

    const second = await store();
    assert.equal(effectiveRole(second.snapshot() as never, "alice", WS), "member");
    assert.deepEqual(remainingFor(second.snapshot() as never, "alice"), [{ scope: WS, remaining: 70 }]);
    // Ids continue deterministically after restart.
    const next = await second.submit(7, { type: "reserve", userId: "alice", amount: 10 });
    assert.equal(next.seq, 7);
    assert.equal(next.outcome, "allowed");
  });

  it("drops a torn trailing write and keeps the chain valid", async () => {
    const first = await store();
    await seed(first);
    await first.close();
    // Simulate a crash in the middle of appending record 6.
    await appendFile(join(dir, JOURNAL), '{"seq":6,"prevHash":"', "utf8");

    const second = await store();
    assert.deepEqual(remainingFor(second.snapshot() as never, "alice"), [{ scope: WS, remaining: 100 }]);
    const ok = await second.submit(6, { type: "reserve", userId: "alice", amount: 5 });
    assert.equal(ok.seq, 6);
    await second.close();

    const third = await store();
    assert.deepEqual(remainingFor(third.snapshot() as never, "alice"), [{ scope: WS, remaining: 95 }]);
  });

  it("refuses to load a journal whose recorded amount was altered", async () => {
    const first = await store();
    await seed(first);
    await first.submit(6, { type: "reserve", userId: "alice", amount: 30 });
    await first.close();

    const file = join(dir, JOURNAL);
    const text = await readFile(file, "utf8");
    await writeFile(file, text.replace('"amount":30', '"amount":3'), "utf8");

    await assert.rejects(openRoleBudgetStore({ dir, workspaceId: "synthetic-workspace" }), (error: unknown) => {
      return error instanceof RoleBudgetStoreError && error.code === "role_budget_journal_corrupt";
    });
  });

  it("refuses a malformed line that is not the trailing write", async () => {
    const first = await store();
    await seed(first);
    await first.close();
    const file = join(dir, JOURNAL);
    const text = await readFile(file, "utf8");
    await writeFile(file, `not-json\n${text}`, "utf8");

    await assert.rejects(openRoleBudgetStore({ dir, workspaceId: "synthetic-workspace" }), (error: unknown) => {
      return error instanceof RoleBudgetStoreError && error.code === "role_budget_journal_corrupt";
    });
  });

  it("never settles the same reservation twice, including across a restart", async () => {
    const first = await store();
    await seed(first);
    const r = await first.submit(6, { type: "reserve", userId: "alice", amount: 40 });
    assert.equal((await first.submit(7, { type: "settle", reservationId: r.id!, actualAmount: 25 })).outcome, "allowed");
    assert.equal((await first.submit(8, { type: "settle", reservationId: r.id!, actualAmount: 25 })).outcome, "denied");
    await first.close();

    const second = await store();
    const again = await second.submit(9, { type: "settle", reservationId: r.id!, actualAmount: 25 });
    assert.equal(again.outcome, "denied");
    assert.deepEqual(remainingFor(second.snapshot() as never, "alice"), [{ scope: WS, remaining: 75 }]);
  });

  it("keeps an over-settlement as a discrepancy and does not double-count it", async () => {
    const s = await store();
    await seed(s);
    const r = await s.submit(6, { type: "reserve", userId: "alice", amount: 10 });
    assert.equal((await s.submit(7, { type: "settle", reservationId: r.id!, actualAmount: 14 })).outcome, "allowed");
    const state = s.snapshot() as unknown as { reservations: Map<string, { discrepancy?: number }> };
    assert.equal(state.reservations.get(r.id!)?.discrepancy, 4);
    assert.deepEqual(remainingFor(s.snapshot() as never, "alice"), [{ scope: WS, remaining: 86 }]);
  });

  it("admits concurrent reservations one at a time and never overshoots the limit", async () => {
    const s = await store();
    await seed(s);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => s.submit(100 + i, { type: "reserve", userId: "alice", amount: 10 })),
    );
    assert.equal(results.filter((r) => r.outcome === "allowed").length, 10);
    assert.deepEqual(results.map((r) => r.seq), Array.from({ length: 20 }, (_, i) => 6 + i));
    await s.close();

    const replayed = await store();
    assert.deepEqual(remainingFor(replayed.snapshot() as never, "alice"), [{ scope: WS, remaining: 0 }]);
  });

  it("rejects invalid commands without journaling them", async () => {
    const s = await store();
    await seed(s);
    await assert.rejects(s.submit(6, { type: "reserve", userId: "alice", amount: -1 }), (error: unknown) => {
      return error instanceof RoleBudgetStoreError && error.code === "role_budget_command_invalid";
    });
    const text = await readFile(join(dir, JOURNAL), "utf8");
    assert.equal(text.trim().split("\n").length, 5);
  });
  it("refuses a second writer while the lock is held by a live process", async () => {
    const s = await store();
    await seed(s);
    await assert.rejects(openRoleBudgetStore({ dir, workspaceId: "synthetic-workspace" }), (error: unknown) => {
      return error instanceof RoleBudgetStoreError && error.code === "role_budget_store_locked";
    });
    // The rejected open must not touch the journal or release the live holder lock.
    const text = await readFile(join(dir, JOURNAL), "utf8");
    assert.equal(text.trim().split("\n").length, 5);
    assert.equal((await s.submit(6, { type: "setBudget", actorId: "admin", scope: WS, limit: 120 })).outcome, "allowed");
  });

  it("releases the lock on close so the journal can be reopened", async () => {
    const s = await store();
    await seed(s);
    await s.close();
    const reopened = await store();
    assert.equal((await reopened.submit(6, { type: "setBudget", actorId: "admin", scope: WS, limit: 120 })).outcome, "allowed");
  });

  it("reclaims a stale lock whose holder process no longer exists", async () => {
    // Synthetic pid far above any real process id on this host.
    await writeFile(join(dir, "role-budget-journal.lock"), JSON.stringify({ pid: 2147483646, token: "stale" }) + "\n");
    const s = await store();
    await seed(s);
    assert.equal((await readFile(join(dir, "role-budget-journal.lock"), "utf8")).includes("stale"), false);
  });
});

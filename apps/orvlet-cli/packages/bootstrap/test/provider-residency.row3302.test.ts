import assert from "node:assert/strict";
import test from "node:test";
import { createSessionResidentPoolHost } from "../src/orvlet-protocol/session-residency.js";
import { SessionResidentPool } from "../src/orvlet-protocol/session-resident-pool.js";

test("the ordinary residency TTL cannot terminate a non-resuming child early", async () => {
  const fixture = (resume: boolean, id?: string) => ({
    app: {
      externalAgent: { capabilities: () => ({ session: { resume } }), binding: () => ({ acpSessionId: id }) },
      runtime: { hasResidencyBlockingWork: () => false },
    },
    persistence: "immediate", updatedAt: 0,
  });
  const sessions = new Map([
    ["non-resuming", fixture(false, "native-id")],
    ["resuming", fixture(true, "native-id")],
    ["no-id", fixture(true)],
  ]);
  const host = createSessionResidentPoolHost({
    sessions, v4Interactions: { hasPendingForSession: () => false },
  } as never);
  let now = 0;
  const decisions: Array<[string, number]> = [];
  const pool = new SessionResidentPool({
    ...host,
    deactivate: async (id) => { sessions.delete(id); },
    onDeactivated: (id, decision) => decisions.push([id, decision.idleTimeoutMs]),
  }, { now: () => now });
  pool.rebalance();
  now = 600_000;
  pool.rebalance();
  await pool.waitForDeactivation("resuming");
  assert.deepEqual(decisions, [["resuming", 600_000]]);
  now = 1_799_999;
  pool.rebalance();
  assert.equal(sessions.size, 2);
  now++;
  pool.rebalance();
  await pool.waitForDeactivation("non-resuming");
  assert.equal(sessions.size, 0);
  assert.deepEqual(decisions.slice(1), [["no-id", 1_800_000], ["non-resuming", 1_800_000]]);
});

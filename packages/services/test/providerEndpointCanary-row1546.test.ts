// Run with: pnpm exec tsx --test packages/services/test/providerEndpointCanary-row1546.test.ts
// Ledger row 1546, specs/ollama-endpoint-pools.md "Circuit and canary": the Host's endpoint pool
// owner admits one half-open trial, doubles the cooldown of consecutive failures, sends an
// explicitly selected canary only its share, records partial-stream failures, recommends (never
// performs) a rollback, survives a concurrent config reload, and never re-places a request.
import assert from "node:assert/strict";
import test from "node:test";
import {
  ProviderEndpointPoolState,
  type ProviderEndpointCandidate,
} from "../src/model-provider/providerEndpointPool.v153Row1226.js";

const candidates: readonly ProviderEndpointCandidate[] = [
  { endpointId: "primary", baseUrl: "http://127.0.0.1:18080/v1", modelIds: ["m"], configuredOrder: 0 },
  { endpointId: "member", baseUrl: "http://127.0.0.1:18081/v1", modelIds: ["m"], configuredOrder: 1 },
  { endpointId: "canary", baseUrl: "http://127.0.0.1:18082/v1", modelIds: ["m"], configuredOrder: 2 },
];

function pool(cooldownMs = 100) {
  let now = 1_000;
  let id = 0;
  return {
    state: new ProviderEndpointPoolState(() => now, () => `lease-${++id}`, cooldownMs),
    advance(ms: number) { now += ms; },
  };
}

const pick = (state: ProviderEndpointPoolState, requestId: string, extra: Record<string, unknown> = {}, list = candidates) =>
  state.select({ poolId: "p", requestId, modelId: "m", candidates: list, ...extra });

test("after a cooldown one half-open trial is admitted; others wait until it succeeds", () => {
  const { state, advance } = pool();
  const only = [candidates[0]!, candidates[1]!];
  const first = pick(state, "r1", {}, only)!;
  assert.equal(first.endpointId, "primary");
  state.release({ poolId: "p", leaseId: first.leaseId, outcome: "transient-failure" });
  assert.equal(state.circuit("p", "primary"), "open");
  assert.equal(pick(state, "r2", {}, only)!.endpointId, "member", "open: not admitted");
  advance(101);
  assert.equal(state.circuit("p", "primary"), "half-open");
  const trial = pick(state, "r3", {}, only)!;
  assert.equal(trial.endpointId, "primary", "the one trial");
  assert.equal(pick(state, "r4", {}, only)!.endpointId, "member", "a second request does not join the trial");
  assert.equal(state.isHealthy("p", "primary"), false, "the trial is taken");
  // The trial's own later attempt finds its lease; nobody else's does.
  assert.deepEqual(state.lookup({ poolId: "p", leaseId: trial.leaseId, modelId: "m", candidates: only }), trial);
  state.release({ poolId: "p", leaseId: trial.leaseId, outcome: "success" });
  assert.equal(state.circuit("p", "primary"), "closed");
  assert.equal(state.isHealthy("p", "primary"), true);
});

test("a failed trial reopens the circuit for twice as long; a cancelled trial frees the trial slot", () => {
  const { state, advance } = pool();
  const only = [candidates[0]!];
  const a = pick(state, "a", {}, only)!;
  state.release({ poolId: "p", leaseId: a.leaseId, outcome: "transient-failure" });
  advance(101);
  const trial = pick(state, "b", {}, only)!;
  state.release({ poolId: "p", leaseId: trial.leaseId, outcome: "transient-failure" });
  advance(150);
  assert.equal(state.circuit("p", "primary"), "open", "second failure: 200 ms");
  advance(51);
  const cancelled = pick(state, "c", {}, only)!;
  assert.equal(pick(state, "d", {}, only), undefined, "trial in flight: nothing else admitted");
  state.release({ poolId: "p", leaseId: cancelled.leaseId, outcome: "cancelled" });
  assert.equal(state.circuit("p", "primary"), "half-open", "a client abort is not an upstream verdict");
  assert.ok(pick(state, "e", {}, only), "the trial slot is free again");
});

test("a canary receives only its share of new requests, with its exact backend recorded", () => {
  const { state } = pool();
  const canary = { endpointId: "canary", percent: 25 };
  const sent: string[] = [];
  for (let index = 0; index < 20; index += 1) {
    const lease = pick(state, `r${index}`, { canary })!;
    sent.push(lease.endpointId);
    state.release({ poolId: "p", leaseId: lease.leaseId, outcome: "success" });
  }
  assert.equal(sent.filter((id) => id === "canary").length, 5);
  assert.ok(sent.includes("primary"));
  const status = state.canaryStatus("p", canary)!;
  assert.deepEqual(
    { admitted: status.admitted, succeeded: status.succeeded, failed: status.failed, baseUrl: status.baseUrl, circuit: status.circuit, rollbackRecommended: status.rollbackRecommended },
    { admitted: 5, succeeded: 5, failed: 0, baseUrl: "http://127.0.0.1:18082/v1", circuit: "closed", rollbackRecommended: false },
  );
});

test("a failing canary is paused and a rollback is recommended; its request is never re-placed", () => {
  const { state } = pool(10_000);
  const canary = { endpointId: "canary", percent: 50 };
  const first = pick(state, "r0", { canary })!;
  assert.equal(first.endpointId, "canary");
  state.release({ poolId: "p", leaseId: first.leaseId, outcome: "partial-stream-failure" });
  // The failed request's later attempt gets nothing (no replay on another endpoint).
  assert.equal(state.lookup({ poolId: "p", leaseId: first.leaseId, modelId: "m", candidates }), undefined);
  const status = state.canaryStatus("p", canary)!;
  assert.equal(status.partialStreamFailures, 1);
  assert.equal(status.circuit, "open");
  assert.equal(status.rollbackRecommended, true);
  for (let index = 1; index < 10; index += 1) {
    const lease = pick(state, `r${index}`, { canary })!;
    assert.notEqual(lease.endpointId, "canary", "no traffic to an open canary");
    state.release({ poolId: "p", leaseId: lease.leaseId, outcome: "success" });
  }
  // The recommendation stays until the user acts; Orvlet changes no configuration.
  assert.equal(state.canaryStatus("p", canary)!.rollbackRecommended, true);
});

test("authentication failures and cancellations neither open a circuit nor count against a canary", () => {
  const { state } = pool();
  const canary = { endpointId: "canary", percent: 50 };
  const a = pick(state, "a", { canary })!;
  state.release({ poolId: "p", leaseId: a.leaseId, outcome: "authentication-failure" });
  const b = pick(state, "b", { canary })!;
  const c = pick(state, "c", { canary })!;
  const onCanary = [b, c].find((lease) => lease.endpointId === "canary")!;
  state.release({ poolId: "p", leaseId: onCanary.leaseId, outcome: "cancelled" });
  assert.equal(state.circuit("p", "canary"), "closed");
  const status = state.canaryStatus("p", canary)!;
  assert.equal(status.failed, 0);
  assert.equal(status.cancelled, 1);
  assert.equal(status.rollbackRecommended, false);
});

test("a concurrent config reload: a changed canary starts a new record; in-flight leases end cleanly and are not re-placed", () => {
  const { state } = pool();
  const before = { endpointId: "canary", percent: 50 };
  const inFlight = pick(state, "r0", { canary: before })!;
  assert.equal(inFlight.endpointId, "canary");
  // Reload: the share changes and the member list drops the canary while its request runs.
  const after = { endpointId: "canary", percent: 25 };
  const next = pick(state, "r1", { canary: after })!;
  assert.ok(next);
  const withoutCanary = candidates.filter((candidate) => candidate.endpointId !== "canary");
  assert.equal(
    state.lookup({ poolId: "p", leaseId: inFlight.leaseId, modelId: "m", candidates: withoutCanary }),
    undefined,
    "the removed endpoint's request is not moved elsewhere",
  );
  assert.equal(state.release({ poolId: "p", leaseId: inFlight.leaseId, outcome: "success" }), true);
  assert.equal(state.inFlightCount("p", "canary"), next.endpointId === "canary" ? 1 : 0, "only the newer request is still in flight");
  assert.equal(state.canaryStatus("p", before), undefined, "the old selection's record is gone");
  const fresh = state.canaryStatus("p", after);
  assert.equal(fresh?.succeeded ?? 0, 0, "a lease admitted under the old selection is not counted in the new one");
  // With the canary removed from the configuration, no canary record and no canary routing.
  const lease = pick(state, "r2", {}, withoutCanary)!;
  assert.notEqual(lease.endpointId, "canary");
});

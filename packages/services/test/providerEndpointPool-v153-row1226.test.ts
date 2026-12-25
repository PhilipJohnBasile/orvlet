import assert from "node:assert/strict";
import test from "node:test";
import {
  ProviderEndpointPoolState,
  isSafeLocalEndpoint,
  type ProviderEndpointCandidate,
} from "../src/model-provider/providerEndpointPool.v153Row1226.js";

const candidates: readonly ProviderEndpointCandidate[] = [
  { endpointId: "first", baseUrl: "http://192.168.1.20:11434/v1", modelIds: ["qwen"], configuredOrder: 0 },
  { endpointId: "second", baseUrl: "http://192.168.1.21:11434/v1", modelIds: ["qwen"], configuredOrder: 1 },
];

function pool() {
  let now = 1_000;
  let id = 0;
  return {
    state: new ProviderEndpointPoolState(() => now, () => `lease-${++id}`, 100),
    advance(ms: number) { now += ms; },
  };
}

test("endpoint pool accepts local HTTP(S) URLs without embedded credentials or query secrets", () => {
  assert.equal(isSafeLocalEndpoint("http://192.168.1.20:11434/v1"), true);
  assert.equal(isSafeLocalEndpoint("https://engine.local/v1"), true);
  assert.equal(isSafeLocalEndpoint("http://public.example/v1"), false);
  assert.equal(isSafeLocalEndpoint("http://user:pass@192.168.1.20/v1"), false);
  assert.equal(isSafeLocalEndpoint("http://192.168.1.20/v1?api_key=secret"), false);
  assert.equal(isSafeLocalEndpoint("ftp://192.168.1.20/v1"), false);
});

test("each new request reserves the least-busy endpoint with stable configured-order ties", () => {
  const { state } = pool();
  const first = state.select({ poolId: "local-qwen", requestId: "r1", modelId: "qwen", candidates });
  const second = state.select({ poolId: "local-qwen", requestId: "r2", modelId: "qwen", candidates });
  const third = state.select({ poolId: "local-qwen", requestId: "r3", modelId: "qwen", candidates });

  assert.equal(first?.endpointId, "first");
  assert.equal(second?.endpointId, "second");
  assert.equal(third?.endpointId, "first");
  assert.equal(state.inFlightCount("local-qwen", "first"), 2);
  assert.equal(state.inFlightCount("local-qwen", "second"), 1);
});

test("selection requires the exact configured model and a healthy safe endpoint", () => {
  const { state } = pool();
  assert.equal(
    state.select({
      poolId: "local-qwen",
      requestId: "wrong-model",
      modelId: "llama",
      candidates,
    }),
    undefined,
  );
  assert.equal(
    state.select({
      poolId: "local-qwen",
      requestId: "unsafe",
      modelId: "qwen",
      candidates: [
        { endpointId: "public", baseUrl: "https://public.example/v1", modelIds: ["qwen"], configuredOrder: 0 },
      ],
    }),
    undefined,
  );
});

test("transient failures cool down one endpoint and it becomes eligible after expiry", () => {
  const { state, advance } = pool();
  const first = state.select({ poolId: "local-qwen", requestId: "r1", modelId: "qwen", candidates });
  assert.ok(first);
  assert.equal(
    state.release({ poolId: "local-qwen", leaseId: first.leaseId, outcome: "transient-failure" }),
    true,
  );
  assert.equal(state.isHealthy("local-qwen", "first"), false);

  const second = state.select({ poolId: "local-qwen", requestId: "r2", modelId: "qwen", candidates });
  assert.equal(second?.endpointId, "second");
  assert.ok(second);
  assert.equal(state.release({ poolId: "local-qwen", leaseId: second.leaseId, outcome: "success" }), true);
  advance(101);
  assert.equal(state.isHealthy("local-qwen", "first"), true);
  assert.equal(state.select({ poolId: "local-qwen", requestId: "r3", modelId: "qwen", candidates })?.endpointId, "first");
});

test("duplicate headers resolution is idempotent and stale completion cannot release a newer lease", () => {
  const { state } = pool();
  const original = state.select({ poolId: "local-qwen", requestId: "same-request", modelId: "qwen", candidates });
  assert.ok(original);
  assert.deepEqual(
    state.select({ poolId: "local-qwen", requestId: "same-request", modelId: "qwen", candidates }),
    original,
  );
  assert.equal(state.inFlightCount("local-qwen", "first"), 1);
  assert.equal(
    state.select({
      poolId: "local-qwen",
      requestId: "same-request",
      modelId: "qwen",
      candidates: [candidates[1]!],
    }),
    undefined,
  );
  assert.equal(state.release({ poolId: "local-qwen", leaseId: "stale-lease", outcome: "success" }), false);
  assert.equal(state.release({ poolId: "local-qwen", leaseId: original.leaseId, outcome: "cancelled" }), true);
  assert.equal(state.release({ poolId: "local-qwen", leaseId: original.leaseId, outcome: "success" }), false);
  assert.equal(state.inFlightCount("local-qwen", "first"), 0);
  assert.equal(state.isHealthy("local-qwen", "first"), true);
});

test("authentication failure does not cause silent endpoint reselection", () => {
  const { state } = pool();
  const selected = state.select({ poolId: "local-qwen", requestId: "r1", modelId: "qwen", candidates });
  assert.ok(selected);
  assert.equal(
    state.release({ poolId: "local-qwen", leaseId: selected.leaseId, outcome: "authentication-failure" }),
    true,
  );
  assert.equal(state.isHealthy("local-qwen", "first"), true);
  assert.equal(state.inFlightCount("local-qwen", "first"), 0);
});

test("a later attempt finds its own lease only while the endpoint still serves the model and is healthy", () => {
  const { state } = pool();
  const lease = state.select({ poolId: "local-qwen", requestId: "r1", modelId: "qwen", candidates, ownerKey: "agent-a" });
  assert.ok(lease);
  assert.deepEqual(state.lookup({ poolId: "local-qwen", leaseId: lease.leaseId, modelId: "qwen", candidates, ownerKey: "agent-a" }), lease);
  // Another agent process, a revoked member, a model the endpoint no longer serves, a changed URL.
  assert.equal(state.lookup({ poolId: "local-qwen", leaseId: lease.leaseId, modelId: "qwen", candidates, ownerKey: "agent-b" }), undefined);
  assert.equal(state.lookup({ poolId: "local-qwen", leaseId: lease.leaseId, modelId: "qwen", candidates: [candidates[1]!] }), undefined);
  assert.equal(state.lookup({ poolId: "local-qwen", leaseId: lease.leaseId, modelId: "llama", candidates }), undefined);
  assert.equal(
    state.lookup({ poolId: "local-qwen", leaseId: lease.leaseId, modelId: "qwen", candidates: [{ ...candidates[0]!, baseUrl: "http://192.168.1.99:11434/v1" }, candidates[1]!] }),
    undefined,
  );
  // The lookup never moved the request: still one in flight on the first endpoint, none elsewhere.
  assert.equal(state.inFlightCount("local-qwen", "first"), 1);
  assert.equal(state.inFlightCount("local-qwen", "second"), 0);
  assert.equal(state.release({ poolId: "local-qwen", leaseId: lease.leaseId, outcome: "success" }), true);
  assert.equal(state.lookup({ poolId: "local-qwen", leaseId: lease.leaseId, modelId: "qwen", candidates }), undefined);
});

test("an agent process that goes away releases only its own leases, and a foreign owner cannot release a lease", () => {
  const { state } = pool();
  const a1 = state.select({ poolId: "local-qwen", requestId: "a1", modelId: "qwen", candidates, ownerKey: "agent-a" });
  const b1 = state.select({ poolId: "local-qwen", requestId: "b1", modelId: "qwen", candidates, ownerKey: "agent-b" });
  const a2 = state.select({ poolId: "local-qwen", requestId: "a2", modelId: "qwen", candidates, ownerKey: "agent-a" });
  assert.ok(a1 && b1 && a2);
  assert.equal(state.release({ poolId: "local-qwen", leaseId: b1.leaseId, outcome: "success", ownerKey: "agent-a" }), false);
  assert.equal(state.releaseOwner("agent-a"), 2);
  assert.equal(state.inFlightCount("local-qwen", "first"), 0);
  assert.equal(state.inFlightCount("local-qwen", "second"), 1);
  assert.deepEqual(state.status("local-qwen", ["first", "second"]), [
    { endpointId: "first", inFlight: 0, healthy: true, circuit: "closed" },
    { endpointId: "second", inFlight: 1, healthy: true, circuit: "closed" },
  ]);
  assert.equal(state.release({ poolId: "local-qwen", leaseId: b1.leaseId, outcome: "rate-limited", retryAfterMs: 50, ownerKey: "agent-b" }), true);
  const [, second] = state.status("local-qwen", ["first", "second"]);
  assert.equal(second?.healthy, false);
  assert.equal(second?.unavailableUntil, 1_050);
});

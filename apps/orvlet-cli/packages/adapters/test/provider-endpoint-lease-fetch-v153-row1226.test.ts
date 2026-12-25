import assert from "node:assert/strict";
import test from "node:test";
import {
  createProviderEndpointLeaseFetch,
  type ProviderEndpointCompletion,
} from "../src/model/provider-endpoint-lease-fetch.v153Row1226.js";

function completions() {
  const values: Array<{ leaseId: string; completion: ProviderEndpointCompletion }> = [];
  return {
    values,
    complete: async (leaseId: string, completion: ProviderEndpointCompletion) => {
      values.push({ leaseId, completion });
    },
  };
}

test("a successful reservation is released only after the response body is consumed", async () => {
  const calls = completions();
  const fetch = createProviderEndpointLeaseFetch(
    async () => new Response("streamed answer", { status: 200 }),
    { leaseId: "lease-a", complete: calls.complete },
  );

  const response = await fetch("http://192.168.1.20/v1/chat/completions");
  assert.equal(calls.values.length, 0);
  assert.equal(await response.text(), "streamed answer");
  assert.deepEqual(calls.values, [{ leaseId: "lease-a", completion: { outcome: "success" } }]);
});

test("cancelling a response releases the reservation once without marking the peer unhealthy", async () => {
  const calls = completions();
  const fetch = createProviderEndpointLeaseFetch(
    async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("first")); },
    })),
    { leaseId: "lease-b", complete: calls.complete },
  );

  const response = await fetch("http://192.168.1.21/v1/chat/completions");
  const reader = response.body!.getReader();
  await reader.read();
  await reader.cancel();
  assert.deepEqual(calls.values, [{ leaseId: "lease-b", completion: { outcome: "cancelled" } }]);
});

test("provider rate limits release the lease with a bounded cooldown hint", async () => {
  const calls = completions();
  const fetch = createProviderEndpointLeaseFetch(
    async () => new Response("busy", { status: 429, headers: { "retry-after": "2" } }),
    { leaseId: "lease-c", complete: calls.complete },
  );

  const response = await fetch("http://192.168.1.22/v1/chat/completions");
  await response.text();
  assert.deepEqual(calls.values, [{ leaseId: "lease-c", completion: { outcome: "rate-limited", retryAfterMs: 2_000 } }]);
});

test("authentication responses do not mark an endpoint healthy or trigger a retry", async () => {
  const calls = completions();
  let sends = 0;
  const fetch = createProviderEndpointLeaseFetch(
    async () => { sends += 1; return new Response("unauthorized", { status: 401 }); },
    { leaseId: "lease-d", complete: calls.complete },
  );

  const response = await fetch("http://192.168.1.23/v1/chat/completions");
  await response.text();
  assert.equal(sends, 1);
  assert.deepEqual(calls.values, [{ leaseId: "lease-d", completion: { outcome: "authentication-failure" } }]);
});

test("a network failure releases the reservation as transient and rethrows the failure", async () => {
  const calls = completions();
  const fetch = createProviderEndpointLeaseFetch(
    async () => { throw new TypeError("connection reset"); },
    { leaseId: "lease-e", complete: calls.complete },
  );

  await assert.rejects(fetch("http://192.168.1.24/v1/chat/completions"), /connection reset/u);
  assert.deepEqual(calls.values, [{ leaseId: "lease-e", completion: { outcome: "transient-failure" } }]);
});

test("an aborted request is released as cancelled, not as a peer failure", async () => {
  const calls = completions();
  const controller = new AbortController();
  controller.abort();
  const fetch = createProviderEndpointLeaseFetch(
    async () => { throw controller.signal.reason; },
    { leaseId: "lease-f", complete: calls.complete },
  );

  await assert.rejects(fetch("http://192.168.1.25/v1/chat/completions", { signal: controller.signal }));
  assert.deepEqual(calls.values, [{ leaseId: "lease-f", completion: { outcome: "cancelled" } }]);
});

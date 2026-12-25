// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/privacy-neural-endpoint.row1493.test.ts
// The neural lane's Orvlet Engine endpoint (specs/privacy-filter.md, "Neural detection"): resolved
// through the Host's provider credentials for the Orvlet Engine provider; only an Orvlet Engine
// loopback address is accepted, and nothing without a Host port.
import assert from "node:assert/strict";
import test from "node:test";
import { resolvePrivacyNeuralEndpoint } from "../src/runtime/methods/privacy-neural-endpoint.ts";

function runtime(result: unknown, seen: unknown[] = []) {
  return {
    sessionId: "s1",
    rootTraceContext: { traceId: "t" },
    providerRuntimeHeadersPort: { refreshBeforeModelRequest: async (input: unknown) => (seen.push(input), result) },
  } as never;
}

test("the engine endpoint comes from the Host for the Orvlet Engine provider", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const endpoint = await resolvePrivacyNeuralEndpoint(
    runtime({ headersApplied: true, requestAuth: { baseUrl: "http://127.0.0.1:41234/v1", apiKey: "k" } }, seen),
    { modelId: "bert-task:/m" },
  );
  assert.deepEqual(endpoint, { baseUrl: "http://127.0.0.1:41234/v1", headers: { authorization: "Bearer k" } });
  assert.equal(seen[0]?.providerId, "orvlet-engine");
  assert.equal(seen[0]?.modelId, "bert-task:/m");
  assert.equal(await resolvePrivacyNeuralEndpoint(runtime({ headersApplied: true, requestAuth: { baseUrl: "https://api.example.com/v1", apiKey: "k" } }), { modelId: "m" }), undefined, "never a non-engine address");
  assert.equal(await resolvePrivacyNeuralEndpoint(runtime({ headersApplied: true, requestAuth: { baseUrl: "http://127.0.0.1:0/v1" } }), { modelId: "m" }), undefined, "never the placeholder");
  assert.equal(await resolvePrivacyNeuralEndpoint(runtime({ headersApplied: false }), { modelId: "m" }), undefined);
  assert.equal(await resolvePrivacyNeuralEndpoint({ sessionId: "s1" } as never, { modelId: "m" }), undefined, "no Host, no lane");
});

import assert from "node:assert/strict";
import test from "node:test";
import { createProviderRequestAuthResolver } from "../src/model-provider/providerRequestAuth.js";
const request = { requestId: "native-admission", sessionId: "child", providerId: "engine", workspace: { workspacePath: "/work", workspaceKey: "/work" }, modelSelection: { providerId: "engine", modelId: "large" }, reason: "model-request" } as never;
function resolver(refused: boolean) {
  const calls: string[] = [];
  const model = { config: { enabled: true, properties: {} } };
  const resolve = createProviderRequestAuthResolver({
    start: async () => {}, registry: { getProvider: () => ({ templateId: "orvlet-engine", models: [{ modelId: "small", config: { enabled: true, properties: {} } }] }), getModel: () => model } as never,
    credentialStore: { load: async () => { throw new Error("Unexpected credential read"); } },
    orvletEngine: { memoryLease: async () => { calls.push("lease"); return { outcome: "not-enrolled" }; }, load: async () => { calls.push("native-load"); if (refused) throw new Error("resource_pressure: native model reservation cannot fit"); return {}; }, endpoint: async () => { calls.push("endpoint"); return { baseUrl: "http://127.0.0.1:1/v1", token: "synthetic-test-token" }; }, state: async () => ({}) } as never,
  });
  return { resolve, calls };
}
test("native memory admission happens after the broker and before endpoint disclosure", async () => {
  const { resolve, calls } = resolver(false); assert.equal((await resolve(request)).headersApplied, true);
  assert.deepEqual(calls, ["lease", "native-load", "endpoint"]);
});
test("native refusal names its reason and alternatives and discloses no endpoint", async () => {
  const { resolve, calls } = resolver(true); const result = await resolve(request);
  assert.equal(result.headersApplied, false); assert.match(result.errorMessage ?? "", /native model reservation cannot fit/u); assert.match(result.errorMessage ?? "", /small/u);
  assert.deepEqual(calls, ["lease", "native-load"]);
});

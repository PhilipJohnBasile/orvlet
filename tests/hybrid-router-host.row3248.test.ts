import assert from "node:assert/strict";
import test from "node:test";
import { createProviderRequestAuthResolver } from "../packages/services/src/model-provider/providerRequestAuth.ts";
import { orvletProviderRuntimeHeadersResponseSchema } from "../packages/shared/src/orvlet-protocol/index.ts";
import { hybridMachineLoaded } from "../packages/shared/src/hybrid-routing.ts";

for (const conditions of [{ memoryPressure: 0, thermalState: 0 }, { memoryPressure: 1, thermalState: 0 }, { memoryPressure: 0, thermalState: 2 }]) {
  test(`Host load probe preserves governor evidence and never starts inference: ${JSON.stringify(conditions)}`, async () => {
    const resolve = createProviderRequestAuthResolver({
      start: async () => {},
      registry: { getProvider: () => ({ templateId: "orvlet-engine" }), getModel: () => assert.fail("No model resolution") } as never,
      credentialStore: { load: async () => assert.fail("No credentials") },
      orvletEngine: {
        state: async () => ({ status: { conditions } }) as never,
        endpoint: async () => assert.fail("No Engine startup"),
        memoryLease: async () => assert.fail("No lease"),
      },
    });
    const result = orvletProviderRuntimeHeadersResponseSchema.parse(await resolve({
      requestId: "probe", sessionId: "task", workspace: { workspaceKey: "/fixture", workspacePath: "/fixture" },
      providerId: "engine", modelSelection: { providerId: "engine", modelId: "installed" }, reason: "hybrid-load",
    }));
    assert.equal(result.headersApplied, true);
    if (!result.headersApplied) assert.fail();
    assert.deepEqual(result.requestAuth, {});
    assert.equal(result.hybridLoad?.memoryPressure, conditions.memoryPressure);
    assert.equal(result.hybridLoad?.thermalState, conditions.thermalState);
    if (conditions.memoryPressure || conditions.thermalState) assert.equal(hybridMachineLoaded(result.hybridLoad!), true);
  });
}

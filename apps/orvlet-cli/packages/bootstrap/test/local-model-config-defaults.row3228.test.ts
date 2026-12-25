import assert from "node:assert/strict";
import test from "node:test";
import { applyRequestedSessionConfig, modelConfigHandlers } from "../src/orvlet-protocol-v4/commands/handlers/model-config.js";

for (const [provider, model, thought] of [["apple", "apple-foundation-model", "disabled"], ["engine", "library/small", "none"]]) {
  for (const operation of ["create", "switch"]) {
    test(`${operation} preserves the resolved ${provider} reasoning level before input admission`, async () => {
      let selection: Record<string, unknown> = { providerId: "cloud", modelId: "cloud-model", options: { reasoningLevel: "low" } };
      let actual = "low";
      const app = {
        sessionId: "child",
        runtime: { getSessionModelSelection: () => selection, emitModelSelected: async (event: { modelSelection: Record<string, unknown> }) => { selection = event.modelSelection; } },
        getThoughtLevel: () => actual,
        setModel: async () => { actual = thought!; return { thoughtLevel: actual }; },
        listThoughtLevels: () => [thought],
      };
      const record = { app, traceContext: {} } as never;
      const host = { getRecord: () => record } as never;
      if (operation === "create") await applyRequestedSessionConfig(host, record, { provider, model });
      else await modelConfigHandlers.switchModelConfig(host, { sessionId: "child", payload: { provider, model, thought: "" } } as never);
      assert.deepEqual(selection, { providerId: provider, modelId: model, options: { reasoningLevel: thought } });
    });
  }
}

for (const operation of ["create", "switch"]) for (const alreadySelected of [false, true]) {
  test(`${operation} ${alreadySelected ? "retains" : "completes"} a no-reasoning model through the existing registry facade`, async () => {
    let selection: Record<string, unknown> = alreadySelected ? { providerId: "apple", modelId: "apple-foundation-model" } : { providerId: "cloud", modelId: "cloud-model" };
    const app = {
      sessionId: "child",
      runtime: { getSessionModelSelection: () => selection, emitModelSelected: async (event: { modelSelection: Record<string, unknown> }) => { selection = event.modelSelection; } },
      getThoughtLevel: () => undefined,
      setModel: async () => ({}),
      listThoughtLevels: () => [],
      completeModelSelection: (next: Record<string, unknown>) => ({ ...next, options: { reasoningLevel: "disabled" } }),
    };
    const record = { app, traceContext: {} } as never;
    const host = { getRecord: () => record } as never;
    if (operation === "create") await applyRequestedSessionConfig(host, record, { provider: "apple", model: "apple-foundation-model" });
    else await modelConfigHandlers.switchModelConfig(host, { sessionId: "child", payload: { provider: "apple", model: "apple-foundation-model", thought: "" } } as never);
    assert.deepEqual(selection, { providerId: "apple", modelId: "apple-foundation-model", options: { reasoningLevel: "disabled" } });
  });
}

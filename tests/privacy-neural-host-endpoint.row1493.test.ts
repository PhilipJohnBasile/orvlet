// Run with: pnpm exec tsx --test tests/privacy-neural-host-endpoint.row1493.test.ts
// The privacy filter's neural lane asks the Host for the Orvlet Engine endpoint with a `bert-task:<folder>`
// selector (specs/privacy-filter.md, "Engine endpoint"). The selector is not one of the provider's chat
// models, so the Host must answer it for an Orvlet Engine provider without a registered model, and must
// still refuse it for any other provider, an unknown provider and a malformed selector. Found by the row
// 1493 Electron run: before the fix the lane always reported "unavailable" in the real app.
import assert from "node:assert/strict";
import test from "node:test";
import { createProviderRequestAuthResolver } from "../packages/services/src/model-provider/providerRequestAuth.ts";
import { ORVLET_ENGINE_PLACEHOLDER_BASE_URL } from "../packages/shared/src/orvlet-engine.ts";

const TOKEN = "ab".repeat(32);
const CHECKPOINT = "bert-task:/Users/someone/.orvlet/models/gravitee-io--bert-small-pii-detection";

function request(providerId: string, modelId: string) {
  return {
    requestId: "synthetic-request", sessionId: "synthetic-session", reason: "model-request" as const,
    workspace: { workspaceKey: "/qa", workspacePath: "/qa" },
    providerId, modelSelection: { providerId, modelId },
  };
}

function resolver() {
  const providers: Record<string, { templateId?: string; config: unknown }> = {
    "orvlet-engine": { templateId: "orvlet-engine", config: { access: {}, api: { type: "openai-chat-completions", baseUrl: ORVLET_ENGINE_PLACEHOLDER_BASE_URL } } },
    cloud: { templateId: "local-openai-compatible", config: { access: { type: "api-key" }, api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:9/v1" } } },
  };
  let endpoints = 0;
  const resolve = createProviderRequestAuthResolver({
    start: async () => {},
    registry: {
      getProvider: (id: string) => providers[id],
      // No chat model is registered for any provider: a bert-task selector never is one.
      getModel: () => undefined,
    } as never,
    credentialStore: { load: async () => null },
    orvletEngine: { endpoint: async () => (endpoints++, { baseUrl: "http://127.0.0.1:50999/v1", token: TOKEN, generation: 1 }) },
  });
  return { resolve, endpoints: () => endpoints };
}

test("a bert-task checkpoint of an Orvlet Engine provider gets the engine endpoint without a registered model", async () => {
  const { resolve, endpoints } = resolver();
  assert.deepEqual(await resolve(request("orvlet-engine", CHECKPOINT)), {
    headersApplied: true,
    requestAuth: { apiKey: TOKEN, baseUrl: "http://127.0.0.1:50999/v1" },
  });
  assert.equal(endpoints(), 1);
});

test("anything else still needs an enabled registered model, and never reaches the engine", async () => {
  const { resolve, endpoints } = resolver();
  for (const [providerId, modelId] of [
    ["orvlet-engine", "mlx-community/not-registered"],
    ["orvlet-engine", "bert-task:relative/folder"],
    ["cloud", CHECKPOINT],
    ["missing", CHECKPOINT],
  ] as const) {
    const response = await resolve(request(providerId, modelId));
    assert.equal(response.headersApplied, false, `${providerId} ${modelId}`);
  }
  assert.equal(endpoints(), 0);
});

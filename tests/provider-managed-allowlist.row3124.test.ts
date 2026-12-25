// Row 3124: the administrator's allowedProviders list blocks provider starts with the same
// message the Settings card shows (specs/managed-policy.md). The real request-auth resolver is
// used; no credential is loaded and no provider is started for a blocked id.
// Run with: pnpm exec tsx --test tests/provider-managed-allowlist.row3124.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { createProviderRequestAuthResolver } from "../packages/services/src/model-provider/providerRequestAuth.ts";
import { providerManagedBlockedReason } from "../packages/ui/src/lib/providerManagedPolicy.ts";
import {
  MANAGED_REQUIREMENT_BLOCKED_MESSAGE,
  isProviderAllowed,
  type ManagedRequirements,
} from "../packages/shared/src/managed-requirements.ts";
import {
  orvletProviderRuntimeHeadersRequestParamsSchema,
  orvletProviderRuntimeHeadersResponseSchema,
} from "../packages/shared/src/index.ts";

const allowedRequirements = {
  version: 1,
  allowedProviders: ["local-a"],
} as ManagedRequirements;
const blockedRequirements = {
  version: 1,
  allowedProviders: ["remote-b"],
} as ManagedRequirements;

function fixture(requirements: ManagedRequirements, readWorkspaceProviders?: Parameters<typeof createProviderRequestAuthResolver>[0]["readWorkspaceProviders"]) {
  const provider = {
    providerId: "local-a",
    templateId: "local-openai-compatible",
    config: {
      access: { type: "api-key", credentialRef: "provider:11111111-1111-4111-8111-111111111111" },
      api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:11434/v1" },
    },
  };
  const model = { config: { enabled: true } };
  const state = { starts: 0, loads: 0, reads: 0 };
  const resolve = createProviderRequestAuthResolver({
    start: async () => {
      state.starts += 1;
    },
    registry: {
      getProvider: (id: string) => (id === "local-a" ? provider : undefined),
      getModel: (id: string, modelId: string) => (id === "local-a" && modelId === "qwen" ? model : undefined),
    } as never,
    credentialStore: {
      load: async () => {
        state.loads += 1;
        return JSON.stringify({ schemaVersion: 1, providerId: "local-a", apiKey: "synthetic-key" });
      },
    },
    readWorkspaceProviders,
    readManagedRequirements: async () => {
      state.reads += 1;
      return requirements;
    },
  });
  const request = orvletProviderRuntimeHeadersRequestParamsSchema.parse({
    requestId: "r1",
    sessionId: "s",
    reason: "model-request",
    workspace: { workspaceKey: "/qa", workspacePath: "/qa" },
    providerId: "local-a",
    modelSelection: { providerId: "local-a", modelId: "qwen" },
    credentialBinding: {
      credentialRef: "provider:11111111-1111-4111-8111-111111111111",
      apiType: "openai-chat-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
    },
  });
  return {
    state,
    async resolve() {
      return orvletProviderRuntimeHeadersResponseSchema.parse(await resolve(request));
    },
  };
}

test("a provider outside allowedProviders is refused before start or credential access", async () => {
  const f = fixture(blockedRequirements, async () => {
    assert.fail("Administrator refusal must precede workspace policy reads.");
  });
  const response = await f.resolve();
  assert.equal(response.headersApplied, false);
  assert.equal(response.errorMessage, MANAGED_REQUIREMENT_BLOCKED_MESSAGE);
  assert.deepEqual(f.state, { starts: 0, loads: 0, reads: 1 });
});

test("a provider inside allowedProviders resolves its credential as before", async () => {
  const f = fixture(allowedRequirements);
  const response = await f.resolve();
  assert.equal(response.headersApplied, true);
  assert.deepEqual(response.requestAuth, { apiKey: "synthetic-key", credentialRef: "provider:11111111-1111-4111-8111-111111111111" });
  assert.deepEqual(f.state, { starts: 1, loads: 1, reads: 1 });
});

test("the Settings card shows the same message the start path returns", () => {
  assert.equal(providerManagedBlockedReason(blockedRequirements, "local-a"), MANAGED_REQUIREMENT_BLOCKED_MESSAGE);
  assert.equal(providerManagedBlockedReason(allowedRequirements, "local-a"), undefined);
  assert.equal(providerManagedBlockedReason(null, "local-a"), undefined);
  assert.equal(isProviderAllowed(blockedRequirements, "local-a"), false);
});

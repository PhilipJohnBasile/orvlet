// Row 3182: provider request authentication refuses a provider turned off for the workspace before
// any process starts or credential is read, while another workspace and an enabled provider work.
// Run with: pnpm exec tsx --test tests/workspace-provider-request-auth.row3182.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { createProviderRequestAuthResolver } from "../packages/services/src/model-provider/providerRequestAuth.ts";
import {
  orvletProviderRuntimeHeadersRequestParamsSchema,
  orvletProviderRuntimeHeadersResponseSchema,
} from "../packages/shared/src/index.ts";
import type { WorkspaceProvidersFile } from "../packages/shared/src/workspace-model-providers.ts";

const provider = {
  providerId: "local-a",
  templateId: "local-openai-compatible",
  config: {
    access: { type: "api-key", credentialRef: "provider:11111111-1111-4111-8111-111111111111" },
    api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:11434/v1" },
  },
};
const model = { config: { enabled: true } };

function fixture(policy: WorkspaceProvidersFile, workspace = { workspaceKey: "/qa", workspacePath: "/qa" }) {
  const state = { starts: 0, loads: 0 };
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
    readWorkspaceProviders: async () => policy,
  });
  const request = orvletProviderRuntimeHeadersRequestParamsSchema.parse({
    requestId: "r1",
    sessionId: "s",
    reason: "model-request",
    workspace,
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

test("a provider turned off for the workspace is refused before start or a credential read", async () => {
  const f = fixture({ version: 1, projects: { "/qa": { disabledProviders: ["local-a"] } } });
  const response = await f.resolve();
  assert.equal(response.headersApplied, false);
  assert.match(response.errorMessage ?? "", /local-a/u);
  assert.match(response.errorMessage ?? "", /off for this project/u);
  assert.match(response.errorMessage ?? "", /queued and delegated work/u);
  assert.deepEqual(f.state, { starts: 0, loads: 0 });
});

test("the same provider works in another workspace", async () => {
  const f = fixture(
    { version: 1, projects: { "/qa": { disabledProviders: ["local-a"] } } },
    { workspaceKey: "/other", workspacePath: "/other" },
  );
  const response = await f.resolve();
  assert.equal(response.headersApplied, true);
  assert.deepEqual(response.requestAuth, { apiKey: "synthetic-key", credentialRef: "provider:11111111-1111-4111-8111-111111111111" });
  assert.deepEqual(f.state, { starts: 1, loads: 1 });
});

test("an empty workspace policy and a provider left on resolve as before", async () => {
  const empty = fixture({ version: 1, projects: {} });
  assert.equal((await empty.resolve()).headersApplied, true);
  assert.deepEqual(empty.state, { starts: 1, loads: 1 });

  const otherProvider = fixture({ version: 1, projects: { "/qa": { disabledProviders: ["other"] } } });
  assert.equal((await otherProvider.resolve()).headersApplied, true);
  assert.deepEqual(otherProvider.state, { starts: 1, loads: 1 });
});

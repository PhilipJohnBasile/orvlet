import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkspaceOrvletApp } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/workspace-model-runtime.js";

async function captureOptions(overrides: Record<string, unknown> = {}, dependencies: Record<string, unknown> = {}) {
  let received: Record<string, unknown> | undefined;
  const context = {
    deps: {
      platform: {},
      createOrvletApp: async (options: Record<string, unknown>) => {
        received = options;
        return {};
      },
      ...dependencies,
    },
  } as never;
  const workspace = {
    workspaceKey: "local:/qa-project",
    workspacePath: "/tmp/orvlet-qa-project",
  } as never;
  const options = {
    env: {},
    eventStore: {},
    runtimeConfig: { workingDirectory: "/tmp/orvlet-qa-project" },
    sessionStore: {},
    version: "test",
    ...overrides,
  } as never;

  await createWorkspaceOrvletApp(context, workspace, options);
  assert.ok(received, "workspace app factory should be called");
  return received;
}

test("workspace inference does not require product-account header refresh by default", async () => {
  const options = await captureOptions();
  assert.equal(options.providerRuntimeHeadersPort, undefined);
});

test("workspace inference preserves an explicitly supplied provider auth adapter", async () => {
  const port = { shouldRefreshBeforeModelRequest: () => false };
  const options = await captureOptions({ providerRuntimeHeadersPort: port });
  assert.equal(options.providerRuntimeHeadersPort, port);
});

test("only a provider with a saved credential requests Host authentication", async () => {
  const options = await captureOptions({}, {
    requiresProviderRequestAuth: ({ providerId }: { providerId: string }) => providerId === "saved-cloud-provider",
  });
  const port = options.providerRuntimeHeadersPort as { shouldRefreshBeforeModelRequest(input: { providerId: string; modelId: string }): boolean };
  assert.equal(port.shouldRefreshBeforeModelRequest({ providerId: "local-keyless", modelId: "model" }), false);
  assert.equal(port.shouldRefreshBeforeModelRequest({ providerId: "saved-cloud-provider", modelId: "model" }), true);
});

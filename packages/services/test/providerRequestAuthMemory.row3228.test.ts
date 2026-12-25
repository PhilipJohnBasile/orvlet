// Run with: pnpm exec tsx --test packages/services/test/providerRequestAuthMemory.row3228.test.ts
// Row 3228 (specs/multi-ai-chat.md): a memory-admission refusal for a local model names the reason
// and the alternatives, and never claims an alternative fits.
import assert from "node:assert/strict";
import test from "node:test";
import { createProviderRequestAuthResolver, memoryRefusalMessage } from "../src/model-provider/providerRequestAuth.js";

const provider = (models: Array<{ modelId: string; enabled?: boolean; memoryBytes?: number }>) =>
  ({
    providerId: "engine",
    models: models.map((model) => ({
      modelId: model.modelId,
      config: {
        enabled: model.enabled ?? true,
        properties: { ...(model.memoryBytes === undefined ? {} : { memoryBytes: model.memoryBytes }) },
      },
    })),
  }) as never;

test("the refusal names the reason and up to three other enabled models, smallest first", () => {
  const message = memoryRefusalMessage(
    "Not enough memory for the Orvlet Engine now.",
    "the unified-memory lease is full",
    provider([
      { modelId: "big-model", memoryBytes: 80 },
      { modelId: "mid-model", memoryBytes: 40 },
      { modelId: "small-model", memoryBytes: 10 },
      { modelId: "tiny-model", memoryBytes: 5 },
      { modelId: "extra-model", memoryBytes: 20 },
      { modelId: "off-model", enabled: false, memoryBytes: 1 },
    ]),
    "big-model",
  );
  assert.match(message, /Not enough memory for the Orvlet Engine now\. the unified-memory lease is full/u);
  assert.match(message, /tiny-model, small-model, extra-model/u, "alternatives are named, smallest first, capped at three");
  assert.match(message, /Each alternative still needs memory admission/u);
  assert.doesNotMatch(message, /big-model/u, "the refused model is not its own alternative");
  assert.doesNotMatch(message, /off-model/u, "a disabled model is not an alternative");
  assert.doesNotMatch(message, /will fit|fits/u, "no alternative is promised to fit");
});

test("without enabled alternatives the refusal explains the remaining action", () => {
  assert.equal(
    memoryRefusalMessage("Not enough memory for this local model now.", undefined, provider([{ modelId: "only-model" }]), "only-model"),
    "Not enough memory for this local model now. No other enabled models are available from this provider. Free memory and retry, or choose another configured provider.",
  );
  assert.equal(
    memoryRefusalMessage("Not enough memory for this local model now.", "  ", undefined, "only-model"),
    "Not enough memory for this local model now. No other enabled models are available from this provider. Free memory and retry, or choose another configured provider.",
  );
});

// Synthetic Host port: production admission order, not Engine inference or remote routing proof.
test("an Engine refusal stops before endpoint or credential access", async () => {
  const calls: string[] = [];
  const resolver = createProviderRequestAuthResolver({
    start: async () => {},
    registry: {
      getProvider: () => ({ ...(provider([{ modelId: "large" }, { modelId: "small" }]) as object), templateId: "orvlet-engine" }),
      getModel: () => ({ config: { enabled: true } }),
    } as never,
    credentialStore: { load: async () => { throw new Error("Unexpected credential access"); } },
    orvletEngine: {
      memoryLease: async (request: unknown) => {
        calls.push("lease");
        assert.deepEqual(request, { engine: { kind: "orvlet-engine" }, model: "large", priority: "foreground" });
        return { outcome: "refused", reason: "The current memory reservation is full." };
      },
      endpoint: async () => { calls.push("endpoint"); throw new Error("Unexpected endpoint access"); },
    } as never,
  });
  const result = await resolver({
    requestId: "memory-refusal", sessionId: "child", providerId: "engine",
    workspace: { workspaceKey: "remote:ssh:one", workspaceIdentity: "remote:ssh:one", workspacePath: "/same/path", remoteSessionId: "remote-session" },
    modelSelection: { providerId: "engine", modelId: "large" }, reason: "model-request",
  } as never);
  assert.equal(result.headersApplied, false);
  assert.match(result.errorMessage ?? "", /current memory reservation is full/u);
  assert.match(result.errorMessage ?? "", /small/u);
  assert.match(result.errorMessage ?? "", /Each alternative still needs memory admission/u);
  assert.deepEqual(calls, ["lease"]);
});

test("model_not_found for an unregistered library folder explains how to restore it instead of a memory refusal", async () => {
  const resolver = createProviderRequestAuthResolver({
    start: async () => {},
    registry: {
      getProvider: () => ({
        ...(provider([
          { modelId: "library/my-models/oQ/Ornith-1.5-35B-A3B-oQ6e-fixed-mtp" },
          { modelId: "library/my-models/stale-other" },
        ]) as object),
        templateId: "orvlet-engine",
      }),
      getModel: () => ({ config: { enabled: true } }),
    } as never,
    credentialStore: { load: async () => { throw new Error("Unexpected credential access"); } },
    orvletEngine: {
      memoryLease: async () => ({ outcome: "not-enrolled" }),
      load: async () => {
        throw new Error(
          "No model named 'library/my-models/oQ/Ornith-1.5-35B-A3B-oQ6e-fixed-mtp' was found on this Mac. Refresh the model list.",
        );
      },
      state: async () => ({
        process: "running",
        generation: 1,
        status: { libraryFolders: [], libraryFolderStatus: [], modelsDirectory: "/Users/me/.orvlet/models" },
      }),
      endpoint: async () => { throw new Error("Unexpected endpoint access"); },
    } as never,
  });
  const result = await resolver({
    requestId: "missing-library-folder",
    sessionId: "s1",
    providerId: "engine",
    workspace: { workspaceKey: "/work", workspacePath: "/work" },
    modelSelection: {
      providerId: "engine",
      modelId: "library/my-models/oQ/Ornith-1.5-35B-A3B-oQ6e-fixed-mtp",
    },
    reason: "model-request",
  } as never);
  assert.equal(result.headersApplied, false);
  assert.match(result.errorMessage ?? "", /library folder 'my-models' is not registered/u);
  assert.match(result.errorMessage ?? "", /Restore 'my-models'|restore 'my-models'/u);
  assert.doesNotMatch(result.errorMessage ?? "", /memory admission/u);
  assert.doesNotMatch(result.errorMessage ?? "", /stale-other/u);
});

test("model_not_found for an unavailable library volume or wrong Models folder names the exact cause", async () => {
  const unavailableResolver = createProviderRequestAuthResolver({
    start: async () => {},
    registry: {
      getProvider: () => ({ ...(provider([{ modelId: "library/external-models/m" }]) as object), templateId: "orvlet-engine" }),
      getModel: () => ({ config: { enabled: true } }),
    } as never,
    credentialStore: { load: async () => null },
    orvletEngine: {
      load: async () => { throw new Error("No model named 'library/external-models/m' was found on this Mac."); },
      state: async () => ({
        process: "running",
        generation: 1,
        status: {
          libraryFolders: [{ id: "external-models", path: "/Volumes/ExternalModels/Models" }],
          libraryFolderStatus: [{ id: "external-models", path: "/Volumes/ExternalModels/Models", state: "unavailable", modelCount: 0 }],
          modelsDirectory: "/Users/me/.orvlet/models",
        },
      }),
      endpoint: async () => { throw new Error("Unexpected endpoint access"); },
    } as never,
  });
  const unavailableResult = await unavailableResolver({
    requestId: "unmounted-volume",
    sessionId: "s1",
    providerId: "engine",
    workspace: { workspaceKey: "/work", workspacePath: "/work" },
    modelSelection: { providerId: "engine", modelId: "library/external-models/m" },
    reason: "model-request",
  } as never);
  assert.equal(unavailableResult.headersApplied, false);
  assert.match(unavailableResult.errorMessage ?? "", /\/Volumes\/ExternalModels\/Models.*unavailable/u);
  assert.match(unavailableResult.errorMessage ?? "", /Reconnect its volume/u);

  const orvletDirResolver = createProviderRequestAuthResolver({
    start: async () => {},
    registry: {
      getProvider: () => ({ ...(provider([{ modelId: "orvlet/RecursiveSI--flint-int4" }]) as object), templateId: "orvlet-engine" }),
      getModel: () => ({ config: { enabled: true } }),
    } as never,
    credentialStore: { load: async () => null },
    orvletEngine: {
      load: async () => { throw new Error("No model named 'orvlet/RecursiveSI--flint-int4' was found on this Mac."); },
      state: async () => ({
        process: "running",
        generation: 1,
        status: { libraryFolders: [], modelsDirectory: "/Users/me/.orvlet/models" },
      }),
      endpoint: async () => { throw new Error("Unexpected endpoint access"); },
    } as never,
  });
  const orvletDirResult = await orvletDirResolver({
    requestId: "wrong-models-dir",
    sessionId: "s1",
    providerId: "engine",
    workspace: { workspaceKey: "/work", workspacePath: "/work" },
    modelSelection: { providerId: "engine", modelId: "orvlet/RecursiveSI--flint-int4" },
    reason: "model-request",
  } as never);
  assert.equal(orvletDirResult.headersApplied, false);
  assert.match(orvletDirResult.errorMessage ?? "", /active Models folder \(\/Users\/me\/\.orvlet\/models\)/u);
  assert.doesNotMatch(orvletDirResult.errorMessage ?? "", /memory admission/u);
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  resolvePendingProviderDraftSave,
  shouldClearProviderCredentialDraft,
  type ProviderDraftValues,
} from "../packages/ui/src/settings/model-provider-section/ProviderDraftSave.ts";
import {
  getProviderFormApiKey,
  getProviderFormHasApiKey,
  type ProviderSettingsFormProvider,
} from "../packages/ui/src/lib/providerSettingsFormTypes.ts";

function provider(): ProviderSettingsFormProvider {
  const config = {
    group: "standard-personal" as const,
    access: {
      type: "api-key" as const,
      credentialRef: "provider:11111111-1111-4111-8111-111111111111",
      hasApiKey: true,
    },
    api: {
      type: "openai-chat-completions" as const,
      baseUrl: "https://provider.example/v1",
      headerNames: ["X-Custom-Secret"],
    },
  };
  return {
    providerId: "example",
    providerName: "Example",
    enabled: true,
    executable: true,
    hasPersonalConfig: true,
    personalConfig: config,
    config,
    models: [],
  };
}

function draft(): ProviderDraftValues {
  return {
    nameValue: "Example",
    apiFormat: "openai-chat-completions",
    baseUrlValue: "https://provider.example/v1",
    apiKeyValue: "",
  };
}

test("stored keys have presence state and never prefill the replacement input", () => {
  assert.equal(getProviderFormHasApiKey(provider()), true);
  assert.equal(getProviderFormApiKey(provider()), "");
  const legacy = provider();
  legacy.config = { ...legacy.config, access: { type: "api-key", apiKey: "synthetic-legacy-key" } };
  assert.equal(getProviderFormApiKey(legacy), "");
});

test("an untouched empty key draft neither removes nor resubmits the saved credential", () => {
  assert.equal(
    resolvePendingProviderDraftSave({ provider: provider(), draft: draft(), now: Date.now }),
    null,
  );
  const changed = resolvePendingProviderDraftSave({
    provider: provider(),
    draft: { ...draft(), nameValue: "Renamed" },
    nameConfirmed: true,
    now: Date.now,
  })!;
  assert.equal(changed.personalConfig.access!.apiKey, undefined);
  assert.equal(
    changed.personalConfig.access!.credentialRef,
    provider().config.access!.credentialRef,
  );
  assert.deepEqual(changed.personalConfig.api!.headerNames, ["X-Custom-Secret"]);
});

test("replacement submits the new key with the existing reference so other secrets survive", () => {
  const changed = resolvePendingProviderDraftSave({
    provider: provider(),
    draft: { ...draft(), apiKeyValue: "synthetic-replacement-key" },
    now: Date.now,
  })!;
  assert.equal(changed.personalConfig.access!.apiKey, "synthetic-replacement-key");
  assert.equal(
    changed.personalConfig.access!.credentialRef,
    provider().config.access!.credentialRef,
  );
});

test("removal requires an explicit action and clears only the API key", () => {
  const changed = resolvePendingProviderDraftSave({
    provider: provider(),
    draft: { ...draft(), apiKeyRemovalRequested: true },
    now: Date.now,
  })!;
  assert.equal(changed.personalConfig.access!.apiKey, null);
  assert.equal(
    changed.personalConfig.access!.credentialRef,
    provider().config.access!.credentialRef,
  );
  assert.equal(changed.personalConfig.api!.headers, undefined);
  assert.deepEqual(changed.personalConfig.api!.headerNames, ["X-Custom-Secret"]);
});

test("a completed save clears only the matching credential draft", () => {
  assert.equal(
    shouldClearProviderCredentialDraft(
      { providerId: "a", revision: 4 },
      { providerId: "a", revision: 4 },
    ),
    true,
  );
  assert.equal(
    shouldClearProviderCredentialDraft(
      { providerId: "a", revision: 4 },
      { providerId: "a", revision: 5 },
    ),
    false,
  );
  assert.equal(
    shouldClearProviderCredentialDraft(
      { providerId: "a", revision: 4 },
      { providerId: "b", revision: 4 },
    ),
    false,
  );
});

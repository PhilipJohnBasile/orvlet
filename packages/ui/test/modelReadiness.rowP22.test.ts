import assert from "node:assert/strict";
import test from "node:test";
import { notReadyProviders } from "../src/lib/modelReadiness.js";

const provider = (over: Record<string, unknown>) =>
  ({ providerId: "p", providerName: "P", enabled: true, executable: false, models: [{ modelId: "m" }], effectiveConfig: { access: { type: "api-key" } }, ...over }) as never;
const view = (...providers: unknown[]) => ({ providers }) as never;

test("an enabled provider with models and no key is not ready, with the reason", () => {
  assert.deepEqual(notReadyProviders(view(provider({ providerId: "cloud", providerName: " Cloud " }))), [{ providerId: "cloud", label: "Cloud", reason: "needs-key", placement: "cloud" }]);
});

test("a provider that has a key or a credential source but still cannot serve is incomplete, not key-less", () => {
  const keyed = provider({ effectiveConfig: { access: { type: "api-key", hasApiKey: true } } });
  const sourced = provider({ effectiveConfig: { access: { type: "api-key", credentialSource: { type: "command" } } } });
  assert.deepEqual(notReadyProviders(view(keyed, sourced)).map((p) => p.reason), ["incomplete", "incomplete"]);
});

test("ready, disabled and model-less providers are left out; an unnamed provider shows its id", () => {
  const list = notReadyProviders(view(provider({ executable: true }), provider({ enabled: false }), provider({ models: [] }), provider({ providerId: "only-id", providerName: undefined })));
  assert.deepEqual(list, [{ providerId: "only-id", label: "only-id", reason: "needs-key", placement: "cloud" }]);
});

test("a key-less provider on this Mac is placed under Local, a remote one under Cloud (row 3226)", () => {
  const local = provider({ providerId: "mac", effectiveConfig: { access: { type: "api-key" }, api: { baseUrl: "http://127.0.0.1:9/v1" } } });
  const remote = provider({ providerId: "far", effectiveConfig: { access: { type: "api-key" }, api: { baseUrl: "https://api.example.com/v1" } } });
  assert.deepEqual(notReadyProviders(view(local, remote)).map((p) => [p.providerId, p.placement]), [["mac", "local"], ["far", "cloud"]]);
});

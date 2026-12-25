import assert from "node:assert/strict";
import test from "node:test";
import { createProviderRequestAuthResolver, providerAuthWorkspaceMatches } from "../packages/services/src/model-provider/providerRequestAuth.ts";
import { sanitizeModelNetworkHeaders } from "../apps/orvlet-cli/packages/adapters/src/model/runner-network-headers.ts";
import { redactStdioLine } from "../scripts/dev/stdio-log-redaction.mjs";
import type { OrvletProviderRuntimeHeadersRequestParams } from "../packages/shared/src/index.ts";

const ref = "provider:11111111-1111-4111-8111-111111111111";
const request: OrvletProviderRuntimeHeadersRequestParams = {
  requestId: "synthetic-request", sessionId: "synthetic-session", reason: "model-request",
  workspace: { workspaceKey: "/qa", workspacePath: "/qa" },
  providerId: "example", modelSelection: { providerId: "example", modelId: "model" },
  credentialBinding: { credentialRef: ref, apiType: "openai-chat-completions", baseUrl: "https://provider.example/v1" },
};
const payload = { schemaVersion: 1, providerId: "example", apiKey: "synthetic-key", headers: { "X-Custom": "synthetic-header-value" } };

function setup(load: (key: string) => Promise<string | null> = async () => JSON.stringify(payload)) {
  const provider = { config: { access: { credentialRef: ref }, api: { type: "openai-chat-completions", baseUrl: "https://provider.example/v1" } } };
  const model = { config: { enabled: true } };
  const registry = {
    getProvider: (id: string) => id === "example" ? provider : undefined,
    getModel: (providerId: string, id: string) => providerId === "example" && id === "model" ? model : undefined,
  };
  return { provider, model, registry, resolve: createProviderRequestAuthResolver({ start: async () => {}, registry: registry as never, credentialStore: { load } }) };
}

test("only a selected existing provider/model resolves its own credential", async () => {
  const loaded: string[] = [];
  const { resolve, provider } = setup(async (key) => { loaded.push(key); return JSON.stringify(payload); });
  assert.deepEqual(await resolve(request), { headersApplied: true, requestAuth: { apiKey: payload.apiKey, headers: payload.headers, credentialRef: ref } });
  assert.deepEqual(loaded, [ref]);
  assert.equal("apiKey" in provider.config.access, false);
  loaded.length = 0;
  assert.equal((await resolve({ ...request, providerId: "other" })).headersApplied, false);
  assert.equal((await resolve({ ...request, modelSelection: { providerId: "example", modelId: "missing" } })).headersApplied, false);
  assert.deepEqual(loaded, []);
});

test("an old endpoint, API type, or credential reference fails before loading any secret", async () => {
  let loads = 0;
  const { resolve } = setup(async () => { loads++; return JSON.stringify(payload); });
  for (const binding of [
    undefined,
    { ...request.credentialBinding!, baseUrl: "https://old-endpoint.example/v1" },
    { ...request.credentialBinding!, apiType: "anthropic-messages" },
    { ...request.credentialBinding!, credentialRef: "provider:22222222-2222-4222-8222-222222222222" },
  ]) {
    assert.equal((await resolve({ ...request, credentialBinding: binding })).headersApplied, false);
  }
  assert.equal(loads, 0);
});

test("missing or wrongly bound secrets fail without returning credential material", async () => {
  for (const raw of [null, "malformed", JSON.stringify({ ...payload, providerId: "other" })]) {
    const result = await setup(async () => raw).resolve(request);
    assert.equal(result.headersApplied, false);
    assert.equal(JSON.stringify(result).includes(payload.apiKey), false);
  }
  const result = await setup(async () => { throw new Error(payload.apiKey); }).resolve(request);
  assert.equal(result.headersApplied, false);
  assert.equal(JSON.stringify(result).includes(payload.apiKey), false);
});

test("a provider change during keychain access discards the stale result", async () => {
  let release!: (value: string) => void;
  const pending = new Promise<string>((resolve) => { release = resolve; });
  const fixture = setup(async () => pending);
  const result = fixture.resolve(request);
  await Promise.resolve();
  fixture.registry.getProvider = () => undefined;
  release(JSON.stringify(payload));
  assert.equal((await result).headersApplied, false);
});

test("equal filesystem paths never merge remote credential request identities", () => {
  const owner = { workspacePath: "/qa", workspaceIdentity: "remote:ssh:host:22:user:/qa", remoteSessionId: "remote-a" };
  const remote = { ...owner, workspaceKey: owner.workspaceIdentity };
  assert.equal(providerAuthWorkspaceMatches(remote, owner), true);
  assert.equal(providerAuthWorkspaceMatches({ ...remote, remoteSessionId: "remote-b" }, owner), false);
  assert.equal(providerAuthWorkspaceMatches({ ...remote, workspaceIdentity: "remote:ssh:other:22:user:/qa" }, owner), false);
  assert.equal(providerAuthWorkspaceMatches(request.workspace, owner), false);
});

test("diagnostics redact arbitrary header values and both raw/parsed auth frames", () => {
  assert.deepEqual(sanitizeModelNetworkHeaders(payload.headers), { "x-custom": "[redacted]" });
  const logged = redactStdioLine(JSON.stringify({ id: "r", result: { headersApplied: true, requestAuth: payload } }));
  assert.equal(JSON.stringify(logged).includes(payload.apiKey), false);
  assert.equal(JSON.stringify(logged).includes("synthetic-header-value"), false);
  assert.deepEqual(logged.message, { id: "r", result: { headersApplied: true, requestAuth: "[redacted]" } });
  assert.equal(JSON.stringify(redactStdioLine(`partial ${payload.apiKey}`)).includes(payload.apiKey), false);
});

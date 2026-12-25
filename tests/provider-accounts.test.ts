// Run with: pnpm exec tsx --test tests/provider-accounts.test.ts
// specs/provider-account-switcher.md: several accounts per provider in the real personal provider
// repository with an in-memory credential store, then the real model adapter and the real Host
// request-auth resolver against a local OpenAI-compatible server: requests carry the active
// account's key and headers, and a switch changes them. Nothing contacts a real provider.
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runWithModelInvocationContext } from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import {
  ApiKeyAccessConfig,
  createRegistryProviderConfig,
  ModelConfigRules,
  ProviderApiConfig,
  ProviderConfig,
  ProviderConfigMap,
  serializePublicProviderConfig,
  serializeRegistryProviderConfig,
  type ApiKeyAccessConfigObject,
} from "../packages/provider/src/index.ts";
import {
  NodePersonalProviderConfigRepository,
  parseProviderCredentialPayload,
  type ProviderCredentialStore,
} from "../packages/provider-node/src/index.ts";
import { createProviderRequestAuthResolver } from "../packages/services/src/model-provider/providerRequestAuth.ts";
import {
  orvletProviderRuntimeHeadersRequestParamsSchema,
  type OrvletProviderRuntimeHeadersRequestParams,
} from "../packages/shared/src/index.ts";

const providerId = "accounts-example";
const KEY_PERSONAL = "synthetic-account-key-personal-00001a2b";
const KEY_WORK = "synthetic-account-key-work-000000003c4d";
const KEY_WORK_2 = "synthetic-account-key-work-rotated-5e6f";
const ORG_WORK = "org-synthetic-work";
const ID_PERSONAL = "a-000000000001";
const ID_WORK = "a-000000000002";
type Accounts = NonNullable<ApiKeyAccessConfigObject["accounts"]>;

function baseConfig(access: ConstructorParameters<typeof ApiKeyAccessConfig>[0], baseUrl = "https://accounts.example/v1", headers?: Record<string, string>) {
  return new ProviderConfig({
    group: "standard-personal",
    access: new ApiKeyAccessConfig(access),
    api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl, ...(headers ? { headers } : {}) }),
    personalModelIds: ["fixture-model"],
    modelOrder: ["fixture-model"],
  });
}

function layer(config: ProviderConfig) {
  return {
    providers: new ProviderConfigMap([{ providerId, providerName: "Accounts", config }]),
    models: ModelConfigRules.empty(),
    providerOrder: [providerId],
    defaultModelSelection: { providerId, modelId: "fixture-model" },
  };
}

function fakeStore() {
  const values = new Map<string, string>();
  const store: ProviderCredentialStore = {
    async load(key) {
      return values.get(key) ?? null;
    },
    async save(key, value) {
      values.set(key, value);
    },
    async delete(key) {
      values.delete(key);
    },
  };
  return { values, store };
}

async function fixture(store: ProviderCredentialStore) {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-provider-accounts-"));
  const filePath = join(directory, "providers.json");
  const repository = new NodePersonalProviderConfigRepository({ filePath, credentialStore: store, pollingIntervalMs: false });
  return {
    filePath,
    repository,
    async dispose() {
      repository.dispose();
      await chmod(directory, 0o700);
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** What the renderer sends: the current overlay with an access and api patch. */
function saveOverlay(
  repository: NodePersonalProviderConfigRepository,
  access: Partial<ApiKeyAccessConfigObject>,
  api?: { headers: Record<string, string> },
) {
  return repository.update((current) => {
    const rule = current.providers.getRule(providerId)!;
    return {
      ...current,
      providers: current.providers.setRule({
        ...rule,
        config: new ProviderConfig({
          ...rule.config,
          access: new ApiKeyAccessConfig({ ...rule.config.access!.toJSON(), ...access }),
          ...(api ? { api: new ProviderApiConfig({ ...rule.config.api!.toJSON(), ...api }) } : {}),
        }),
      }),
    };
  });
}

function assertNoSecrets(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of [KEY_PERSONAL, KEY_WORK, KEY_WORK_2, ORG_WORK]) assert.equal(text.includes(secret), false, secret);
}

async function addWorkAccount(repository: NodePersonalProviderConfigRepository) {
  const accounts: Accounts = {
    activeId: ID_WORK,
    entries: [
      { id: ID_PERSONAL, name: "Personal" },
      { id: ID_WORK, name: "Work" },
    ],
  };
  return saveOverlay(repository, { accounts, apiKey: KEY_WORK }, { headers: { "OpenAI-Organization": ORG_WORK } });
}

test("adding an account keeps the current key as a named account and stores the new one separately", async () => {
  const { store, values } = fakeStore();
  const f = await fixture(store);
  try {
    const first = await f.repository.update(() => layer(baseConfig({ apiKey: KEY_PERSONAL }, undefined, { "X-Team": "personal" })));
    const personalRef = first.providers.get(providerId)!.access!.credentialRef!;
    const snapshot = await addWorkAccount(f.repository);
    const config = snapshot.providers.get(providerId)!;
    const access = config.access!;
    const accounts = access.accounts!;
    assert.equal(accounts.activeId, ID_WORK);
    const personal = accounts.entries.find((entry) => entry.id === ID_PERSONAL)!;
    const work = accounts.entries.find((entry) => entry.id === ID_WORK)!;
    assert.equal(personal.credentialRef, personalRef, "the existing key became the Personal account");
    assert.deepEqual(personal.headerNames, ["X-Team"]);
    assert.notEqual(work.credentialRef, personalRef);
    assert.equal(access.credentialRef, work.credentialRef, "the provider uses the active account");
    assert.deepEqual(config.api!.headerNames, ["OpenAI-Organization"]);
    assert.equal(work.hint, "…3c4d");
    assert.equal(work.hasApiKey, true);
    // The new account inherited no header of the other account.
    const workPayload = parseProviderCredentialPayload(values.get(work.credentialRef!)!, providerId);
    assert.deepEqual(workPayload, { schemaVersion: 1, providerId, apiKey: KEY_WORK, headers: { "OpenAI-Organization": ORG_WORK } });
    const personalPayload = parseProviderCredentialPayload(values.get(personalRef)!, providerId);
    assert.equal(personalPayload.apiKey, KEY_PERSONAL);
    // No key or header value outside the credential store; no accounts in the agent's projection.
    assertNoSecrets(await readFile(f.filePath, "utf8"));
    assertNoSecrets(serializePublicProviderConfig(config));
    const registry = createRegistryProviderConfig(config);
    assert.equal(registry.ok, true);
    if (registry.ok) {
      const projection = serializeRegistryProviderConfig(registry.config);
      assertNoSecrets(projection);
      assert.equal("accounts" in projection.access, false);
    }
  } finally {
    await f.dispose();
  }
});

test("a switch by activeId alone moves the provider's credential and a switch back restores it", async () => {
  const { store, values } = fakeStore();
  const f = await fixture(store);
  try {
    await f.repository.update(() => layer(baseConfig({ apiKey: KEY_PERSONAL })));
    const added = await addWorkAccount(f.repository);
    const workRef = added.providers.get(providerId)!.access!.credentialRef!;
    const personalRef = added.providers.get(providerId)!.access!.accounts!.entries[0]!.credentialRef!;
    // The renderer sends the current overlay with only activeId changed; it never reads the store.
    const load = store.load;
    store.load = async () => {
      throw new Error("A switch must not read the credential store");
    };
    let snapshot = await saveOverlay(f.repository, {
      accounts: { ...added.providers.get(providerId)!.access!.accounts!, activeId: ID_PERSONAL },
    });
    store.load = load;
    let config = snapshot.providers.get(providerId)!;
    assert.equal(config.access!.credentialRef, personalRef);
    assert.deepEqual(config.api!.headerNames, []);
    assert.equal(config.access!.accounts!.entries.find((entry) => entry.id === ID_WORK)!.credentialRef, workRef);
    assert.deepEqual(config.access!.accounts!.entries.find((entry) => entry.id === ID_WORK)!.headerNames, ["OpenAI-Organization"]);

    // A renderer that sends a stale credentialRef with the switch cannot override the account's own.
    snapshot = await saveOverlay(f.repository, {
      credentialRef: personalRef,
      accounts: { ...config.access!.accounts!, activeId: ID_WORK },
    });
    config = snapshot.providers.get(providerId)!;
    assert.equal(config.access!.credentialRef, workRef);
    assert.deepEqual(config.api!.headerNames, ["OpenAI-Organization"]);

    // Replacing the active account's key updates only that account.
    snapshot = await saveOverlay(f.repository, { apiKey: KEY_WORK_2 });
    config = snapshot.providers.get(providerId)!;
    const work = config.access!.accounts!.entries.find((entry) => entry.id === ID_WORK)!;
    assert.notEqual(work.credentialRef, workRef);
    assert.equal(work.credentialRef, config.access!.credentialRef);
    assert.equal(work.hint, "…5e6f");
    assert.equal(config.access!.accounts!.entries.find((entry) => entry.id === ID_PERSONAL)!.credentialRef, personalRef);

    // Removing the inactive account keeps the active one.
    snapshot = await saveOverlay(f.repository, {
      accounts: { activeId: ID_WORK, entries: config.access!.accounts!.entries.filter((entry) => entry.id === ID_WORK) },
    });
    config = snapshot.providers.get(providerId)!;
    assert.deepEqual(config.access!.accounts!.entries.map((entry) => entry.id), [ID_WORK]);
    assert.equal(config.access!.credentialRef, work.credentialRef);
    // The removed account's record is deleted from the credential store; the active one's stays.
    assert.equal(values.has(personalRef), false, "the removed account's key is deleted");
    assert.equal(values.has(work.credentialRef!), true);
  } finally {
    await f.dispose();
  }
});

test("removing or replacing a provider key deletes the previous credential record after commit", async () => {
  const { values, store } = fakeStore();
  const f = await fixture(store);
  try {
    const saved = await f.repository.update(() => layer(baseConfig({ apiKey: KEY_PERSONAL })));
    const firstRef = saved.providers.get(providerId)!.access!.credentialRef!;
    assert.equal(values.has(firstRef), true, "the saved key's record exists");
    // Replacement mints a new record; once the file commits, the superseded record is deleted.
    const replaced = await saveOverlay(f.repository, { apiKey: KEY_WORK });
    const secondRef = replaced.providers.get(providerId)!.access!.credentialRef!;
    assert.notEqual(secondRef, firstRef);
    assert.equal(values.has(firstRef), false, "the replaced key's record is deleted");
    assert.equal(values.has(secondRef), true);
    // An explicit Remove key deletes the record too, leaving no provider record behind.
    await saveOverlay(f.repository, { apiKey: null });
    assert.equal(values.has(secondRef), false, "Remove key deletes the stored record");
    assert.equal([...values.keys()].filter((key) => key.startsWith("provider:")).length, 0);
  } finally {
    await f.dispose();
  }
});

test("invalid account changes are refused and leave the file unchanged", async () => {
  const { store } = fakeStore();
  const f = await fixture(store);
  try {
    await f.repository.update(() => layer(baseConfig({ apiKey: KEY_PERSONAL })));
    const added = await addWorkAccount(f.repository);
    const accounts = added.providers.get(providerId)!.access!.accounts!;
    const before = await readFile(f.filePath, "utf8");
    await assert.rejects(saveOverlay(f.repository, { accounts: { ...accounts, activeId: "a-00000000ffff" } }));
    await assert.rejects(
      saveOverlay(f.repository, { accounts: { activeId: ID_WORK, entries: [...accounts.entries, { id: ID_WORK, name: "Twin" }] } }),
    );
    await assert.rejects(
      saveOverlay(f.repository, { accounts: { activeId: ID_WORK, entries: accounts.entries.filter((entry) => entry.id !== ID_WORK) } }),
    );
    await assert.rejects(
      saveOverlay(f.repository, { keyPool: { strategy: "round-robin", keys: [{ apiKey: KEY_WORK_2 }] } }),
      /Accounts cannot be combined/,
    );
    assert.equal(await readFile(f.filePath, "utf8"), before);
  } finally {
    await f.dispose();
  }
});

// ---- Requests carry the active account's credential ----

async function withServer(run: (baseUrl: string, captured: IncomingHttpHeaders[]) => Promise<void>) {
  const captured: IncomingHttpHeaders[] = [];
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) {
      // Drain the body.
    }
    captured.push(request.headers);
    const base = { id: "chatcmpl-fixture", model: "fixture-model", created: 1, object: "chat.completion.chunk" };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await run(`http://127.0.0.1:${address.port}/v1`, captured);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

function createModel(config: ProviderConfig) {
  const registry = createRegistryProviderConfig(config);
  if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
  const adapter = new AiSdkModelAdapter({ env: {}, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false } });
  return adapter.createModel({
    providerId,
    modelId: "fixture-model",
    providerConfig: registry.config,
    modelConfig: {
      enabled: true,
      properties: {
        contextWindow: 8192,
        requiresMfjsToolSchema: false,
        inputFormat: { supportsText: true },
        outputFormat: { supportsText: true },
        supportsToolCall: false,
        supportsJsonSchemaOutput: false,
        supportsNativeWebSearch: false,
        supportsMidConversationSystem: true,
      },
      optionSpecs: { maxOutputTokens: { max: 128, map: "{}" }, reasoningLevel: { values: ["default"], map: "{}" } },
    } as never,
    options: { maxOutputTokens: 64, reasoningLevel: "default" },
  });
}

function hostFor(current: () => ProviderConfig, store: ProviderCredentialStore) {
  const model = { config: { enabled: true } };
  let providerView: { config: ReturnType<ProviderConfig["toJSON"]> } | undefined;
  let viewSource: ProviderConfig | undefined;
  const resolve = createProviderRequestAuthResolver({
    start: async () => {},
    registry: {
      // The registry object changes identity whenever the provider file changes, like the real one.
      getProvider: (id: string) => {
        if (id !== providerId) return undefined;
        const config = current();
        if (config !== viewSource) {
          viewSource = config;
          providerView = { config: config.toJSON() };
        }
        return providerView;
      },
      getModel: (id: string, modelId: string) => (id === providerId && modelId === "fixture-model" ? model : undefined),
    } as never,
    credentialStore: store,
  });
  return async (input: {
    credentialBinding?: OrvletProviderRuntimeHeadersRequestParams["credentialBinding"];
    providerId: string;
    modelId: string;
  }) => {
    const request: OrvletProviderRuntimeHeadersRequestParams = {
      requestId: "r",
      sessionId: "s",
      reason: "model-request",
      workspace: { workspaceKey: "/qa", workspacePath: "/qa" },
      providerId: input.providerId,
      modelSelection: { providerId: input.providerId, modelId: input.modelId },
      ...(input.credentialBinding ? { credentialBinding: input.credentialBinding } : {}),
    };
    if (!orvletProviderRuntimeHeadersRequestParamsSchema.safeParse(request).success) throw new Error("invalid params");
    const response = await resolve(request);
    if (!response.headersApplied) throw new Error(response.errorMessage ?? "no auth");
    return response;
  };
}

async function drain(model: ReturnType<typeof createModel>, refresh: ReturnType<typeof hostFor>) {
  let text = "";
  let error: unknown;
  await runWithModelInvocationContext({ refreshRuntimeHeadersBeforeAttempt: refresh } as never, async () => {
    try {
      for await (const event of model.streamText({ messages: [{ role: "user", content: "Hi" }] } as never)) {
        const typed = event as { type?: string; text?: string; error?: unknown };
        if (typed.type === "text_delta") text += typed.text ?? "";
        if (typed.type === "error") error = typed.error ?? event;
      }
    } catch (caught) {
      error = caught;
    }
  });
  return { text, error };
}

test("requests carry the active account's key and headers, and a switch changes them", { timeout: 30_000 }, async () => {
  await withServer(async (baseUrl, captured) => {
    const { store } = fakeStore();
    const f = await fixture(store);
    try {
      let current = (await f.repository.update(() => layer(baseConfig({ apiKey: KEY_PERSONAL }, baseUrl)))).providers.get(providerId)!;
      const refresh = hostFor(() => current, store);
      assert.equal((await drain(createModel(current), refresh)).text, "ok");
      assert.equal(captured[0]!.authorization, `Bearer ${KEY_PERSONAL}`);
      assert.equal(captured[0]!["openai-organization"], undefined);

      current = (await addWorkAccount(f.repository)).providers.get(providerId)!;
      const prepared = createModel(current);
      assert.equal((await drain(prepared, refresh)).text, "ok");
      assert.equal(captured[1]!.authorization, `Bearer ${KEY_WORK}`);
      assert.equal(captured[1]!["openai-organization"], ORG_WORK);

      // Switch back to Personal: the next request prepared now uses Personal without the header.
      current = (
        await saveOverlay(f.repository, { accounts: { ...current.access!.accounts!, activeId: ID_PERSONAL } })
      ).providers.get(providerId)!;
      assert.equal((await drain(createModel(current), refresh)).text, "ok");
      assert.equal(captured[2]!.authorization, `Bearer ${KEY_PERSONAL}`);
      assert.equal(captured[2]!["openai-organization"], undefined);

      // A model prepared before the switch fails the binding check instead of mixing accounts.
      const stale = await drain(prepared, refresh);
      assert.equal(stale.text, "");
      assert.match(String((stale.error as Error | undefined)?.message ?? JSON.stringify(stale.error)), /Provider settings changed/u);
      assert.equal(captured.length, 3, "nothing was sent with the stale binding");
    } finally {
      await f.dispose();
    }
  });
});

test("a switch that carries only new headers keeps the target account's key", async () => {
  const { store, values } = fakeStore();
  const f = await fixture(store);
  try {
    await f.repository.update(() => layer(baseConfig({ apiKey: KEY_PERSONAL })));
    const added = await addWorkAccount(f.repository);
    const accounts = added.providers.get(providerId)!.access!.accounts!;
    const snapshot = await saveOverlay(
      f.repository,
      { accounts: { ...accounts, activeId: ID_PERSONAL } },
      { headers: { "OpenAI-Project": "proj-personal" } },
    );
    const config = snapshot.providers.get(providerId)!;
    const payload = parseProviderCredentialPayload(values.get(config.access!.credentialRef!)!, providerId);
    assert.equal(payload.apiKey, KEY_PERSONAL, "the Personal account keeps its own key");
    assert.deepEqual(payload.headers, { "OpenAI-Project": "proj-personal" });
    const work = config.access!.accounts!.entries.find((entry) => entry.id === ID_WORK)!;
    assert.equal(parseProviderCredentialPayload(values.get(work.credentialRef!)!, providerId).apiKey, KEY_WORK);
  } finally {
    await f.dispose();
  }
});

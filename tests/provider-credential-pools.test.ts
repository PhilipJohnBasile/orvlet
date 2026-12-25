// Run with: pnpm exec tsx --test tests/provider-credential-pools.test.ts
// specs/credential-pools.md: pool keys live only in the credential store; the provider file, the
// public view and the registry projection carry ids and hints only; the Host selects keys of the
// requested provider's own pool.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ApiKeyAccessConfig,
  createRegistryProviderConfig,
  ModelConfigRules,
  ProviderApiConfig,
  ProviderConfig,
  ProviderConfigMap,
  serializePublicProviderConfig,
  serializeRegistryProviderConfig,
} from "../packages/provider/src/index.ts";
import {
  NodePersonalProviderConfigRepository,
  parseProviderCredentialPayload,
  type ProviderCredentialStore,
} from "../packages/provider-node/src/index.ts";
import { createProviderRequestAuthResolver } from "../packages/services/src/model-provider/providerRequestAuth.ts";
import { createCredentialPoolState } from "../packages/services/src/model-provider/credentialPool.ts";
import type { OrvletProviderRuntimeHeadersRequestParams } from "../packages/shared/src/index.ts";

const providerId = "pool-example";
const KEY_A = "synthetic-pool-key-A-0000000000001a2b";
const KEY_B = "synthetic-pool-key-B-0000000000003c4d";
const KEY_C = "synthetic-pool-key-C-0000000000005e6f";
const SHORT_KEY = "short-key-9";

function baseConfig(access: ConstructorParameters<typeof ApiKeyAccessConfig>[0]) {
  return new ProviderConfig({
    group: "standard-personal",
    access: new ApiKeyAccessConfig(access),
    api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: "https://pool.example/v1" }),
    personalModelIds: ["model-a"],
    modelOrder: ["model-a"],
  });
}

function layer(config: ProviderConfig) {
  return {
    providers: new ProviderConfigMap([{ providerId, providerName: "Pool", config }]),
    models: ModelConfigRules.empty(),
    providerOrder: [providerId],
    defaultModelSelection: { providerId, modelId: "model-a" },
  };
}

function fakeStore() {
  const values = new Map<string, string>();
  let loads = 0;
  const store: ProviderCredentialStore = {
    async load(key) {
      loads += 1;
      return values.get(key) ?? null;
    },
    async save(key, value) {
      values.set(key, value);
    },
    async delete(key) {
      values.delete(key);
    },
  };
  return { values, store, loads: () => loads };
}

async function fixture(store: ProviderCredentialStore) {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-credential-pools-"));
  const filePath = join(directory, "providers.json");
  const repository = new NodePersonalProviderConfigRepository({
    filePath,
    credentialStore: store,
    pollingIntervalMs: false,
  });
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

function assertNoKeyValues(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const key of [KEY_A, KEY_B, KEY_C, SHORT_KEY]) assert.equal(text.includes(key), false, key);
  assert.equal(text.includes('"apiKey"'), false);
}

async function savePool(
  repository: NodePersonalProviderConfigRepository,
  keyPool: NonNullable<ConstructorParameters<typeof ApiKeyAccessConfig>[0]>["keyPool"],
) {
  return repository.update((current) => {
    const rule = current.providers.getRule(providerId)!;
    const access = rule.config.access!.toJSON();
    return {
      ...current,
      providers: current.providers.setRule({
        ...rule,
        config: new ProviderConfig({
          ...rule.config,
          access: new ApiKeyAccessConfig({ ...access, keyPool }),
        }),
      }),
    };
  });
}

test("pool keys are stored only in the credential payload, with ids and hints in the file", async () => {
  const { store, values } = fakeStore();
  const f = await fixture(store);
  try {
    await f.repository.update(() => layer(baseConfig({ apiKey: KEY_A })));
    const snapshot = await savePool(f.repository, {
      strategy: "round-robin",
      keys: [{ apiKey: KEY_B }, { apiKey: SHORT_KEY }],
    });
    const access = snapshot.providers.get(providerId)!.access!;
    const pool = access.keyPool!;
    assert.equal(pool.strategy, "round-robin");
    assert.equal(pool.primaryHint, "…1a2b");
    assert.equal(pool.keys.length, 2);
    assert.match(pool.keys[0]!.id!, /^k-[0-9a-f]{12}$/);
    assert.equal(pool.keys[0]!.hint, "…3c4d");
    // Keys shorter than 16 characters get no hint.
    assert.equal(pool.keys[1]!.hint, undefined);
    const payload = parseProviderCredentialPayload(values.get(access.credentialRef!)!, providerId);
    assert.equal(payload.apiKey, KEY_A);
    assert.deepEqual(payload.poolKeys, [
      { id: pool.keys[0]!.id, apiKey: KEY_B },
      { id: pool.keys[1]!.id, apiKey: SHORT_KEY },
    ]);
    // Nothing that leaves the credential store carries a key value.
    assertNoKeyValues(await readFile(f.filePath, "utf8"));
    const config = snapshot.providers.get(providerId)!;
    assertNoKeyValues(config.toJSON());
    assertNoKeyValues(serializePublicProviderConfig(config));
    const registryResult = createRegistryProviderConfig(config);
    assert.equal(registryResult.ok, true);
    if (registryResult.ok) {
      const registry = serializeRegistryProviderConfig(registryResult.config);
      assertNoKeyValues(registry);
      assert.equal("keyPool" in registry.access, false);
    }
  } finally {
    await f.dispose();
  }
});

test("strategy changes are metadata only; removing, replacing and promoting keys rewrite the payload", async () => {
  const { store, values } = fakeStore();
  const f = await fixture(store);
  try {
    await f.repository.update(() => layer(baseConfig({ apiKey: KEY_A })));
    let snapshot = await savePool(f.repository, {
      strategy: "round-robin",
      keys: [{ apiKey: KEY_B }, { apiKey: KEY_C }],
    });
    const [idB, idC] = snapshot.providers.get(providerId)!.access!.keyPool!.keys.map((key) => key.id!);
    const ref = snapshot.providers.get(providerId)!.access!.credentialRef;

    // A strategy change keeps the reference and never reads the store.
    const load = store.load;
    store.load = async () => {
      throw new Error("A strategy change must not read the credential store");
    };
    snapshot = await savePool(f.repository, { strategy: "fill-first", keys: [{ id: idB }, { id: idC }] });
    store.load = load;
    assert.equal(snapshot.providers.get(providerId)!.access!.credentialRef, ref);
    assert.equal(snapshot.providers.get(providerId)!.access!.keyPool!.strategy, "fill-first");

    // Removing key B keeps key C's value under its id.
    snapshot = await savePool(f.repository, { strategy: "fill-first", keys: [{ id: idC }] });
    let access = snapshot.providers.get(providerId)!.access!;
    let payload = parseProviderCredentialPayload(values.get(access.credentialRef!)!, providerId);
    assert.deepEqual(payload.poolKeys, [{ id: idC, apiKey: KEY_C }]);

    // Replacing key C's value gives it a new id.
    snapshot = await savePool(f.repository, { strategy: "fill-first", keys: [{ id: idC, apiKey: KEY_B }] });
    access = snapshot.providers.get(providerId)!.access!;
    const replacedId = access.keyPool!.keys[0]!.id!;
    assert.notEqual(replacedId, idC);
    payload = parseProviderCredentialPayload(values.get(access.credentialRef!)!, providerId);
    assert.deepEqual(payload.poolKeys, [{ id: replacedId, apiKey: KEY_B }]);

    // Removing Key 1 promotes the next key; with no additional key left the pool is cleared.
    snapshot = await f.repository.update((current) => {
      const rule = current.providers.getRule(providerId)!;
      return {
        ...current,
        providers: current.providers.setRule({
          ...rule,
          config: new ProviderConfig({
            ...rule.config,
            access: new ApiKeyAccessConfig({ ...rule.config.access!.toJSON(), apiKey: null }),
          }),
        }),
      };
    });
    access = snapshot.providers.get(providerId)!.access!;
    payload = parseProviderCredentialPayload(values.get(access.credentialRef!)!, providerId);
    assert.equal(payload.apiKey, KEY_B);
    assert.equal(payload.poolKeys, undefined);
    assert.equal(access.hasApiKey, true);
    assert.equal(access.keyPool ?? null, null);
    assertNoKeyValues(await readFile(f.filePath, "utf8"));
  } finally {
    await f.dispose();
  }
});

test("a kept pool id without a stored value fails closed and leaves the file unchanged", async () => {
  const { store } = fakeStore();
  const f = await fixture(store);
  try {
    await f.repository.update(() => layer(baseConfig({ apiKey: KEY_A })));
    const before = await readFile(f.filePath, "utf8");
    await assert.rejects(
      savePool(f.repository, { strategy: "round-robin", keys: [{ id: "k-000000000000" }] }),
      /missing on this host/,
    );
    assert.equal(await readFile(f.filePath, "utf8"), before);
  } finally {
    await f.dispose();
  }
});

test("an empty key is never added to a pool", async () => {
  const { store } = fakeStore();
  const f = await fixture(store);
  try {
    await f.repository.update(() => layer(baseConfig({ apiKey: KEY_A })));
    const before = await readFile(f.filePath, "utf8");
    await assert.rejects(
      savePool(f.repository, { strategy: "round-robin", keys: [{ apiKey: "   " }] }),
      /empty API key/,
    );
    assert.equal(await readFile(f.filePath, "utf8"), before);
    // A blank Key 1 cannot head a pool either.
    await assert.rejects(
      f.repository.update(() =>
        layer(baseConfig({ apiKey: "  ", keyPool: { strategy: "round-robin", keys: [{ apiKey: KEY_B }] } })),
      ),
      /empty API key/,
    );
    assert.equal(await readFile(f.filePath, "utf8"), before);
  } finally {
    await f.dispose();
  }
});

// ── Host request auth with a pool ─────────────────────────────────────────────

const ref = "provider:11111111-1111-4111-8111-111111111111";
const request: OrvletProviderRuntimeHeadersRequestParams = {
  requestId: "synthetic-request",
  sessionId: "synthetic-session",
  reason: "model-request",
  workspace: { workspaceKey: "/qa", workspacePath: "/qa" },
  providerId: "example",
  modelSelection: { providerId: "example", modelId: "model" },
  credentialBinding: {
    credentialRef: ref,
    apiType: "openai-chat-completions",
    baseUrl: "https://provider.example/v1",
  },
};

function poolResolver(options: { strategy?: "round-robin" | "fill-first"; withPool?: boolean } = {}) {
  const payload = {
    schemaVersion: 1,
    providerId: "example",
    apiKey: KEY_A,
    ...(options.withPool === false ? {} : { poolKeys: [{ id: "k-bbbbbbbbbbbb", apiKey: KEY_B }] }),
  };
  const provider = {
    config: {
      access: {
        credentialRef: ref,
        ...(options.withPool === false
          ? {}
          : { keyPool: { strategy: options.strategy ?? "round-robin", keys: [{ id: "k-bbbbbbbbbbbb" }] } }),
      },
      api: { type: "openai-chat-completions", baseUrl: "https://provider.example/v1" },
    },
  };
  const model = { config: { enabled: true } };
  const registry = {
    getProvider: (id: string) => (id === "example" ? provider : undefined),
    getModel: (providerId: string, id: string) =>
      providerId === "example" && id === "model" ? model : undefined,
  };
  const pools = createCredentialPoolState();
  return {
    pools,
    resolve: createProviderRequestAuthResolver({
      start: async () => {},
      registry: registry as never,
      credentialStore: { load: async () => JSON.stringify(payload) },
      credentialPools: pools,
    }),
  };
}

test("a single key resolves exactly as before, with no pool information", async () => {
  const { resolve } = poolResolver({ withPool: false });
  assert.deepEqual(await resolve(request), { headersApplied: true, requestAuth: { apiKey: KEY_A, credentialRef: ref } });
});

test("the Host rotates to the next key of the same provider after a rate limit", async () => {
  const { resolve, pools } = poolResolver({ strategy: "fill-first" });
  const first = await resolve(request);
  assert.deepEqual(first, {
    headersApplied: true,
    requestAuth: { apiKey: KEY_A, credentialRef: ref },
    credentialPool: { keyId: "primary", available: true, poolSize: 2 },
  });
  const rotated = await resolve({
    ...request,
    credentialOutcome: { keyId: "primary", outcome: "rate_limited", retryAfterMs: 30_000 },
  });
  assert.deepEqual(rotated, {
    headersApplied: true,
    requestAuth: { apiKey: KEY_B, credentialRef: ref },
    credentialPool: { keyId: "k-bbbbbbbbbbbb", available: true, poolSize: 2 },
  });
  assert.equal(pools.status("example", ["primary", "k-bbbbbbbbbbbb"])[0]?.state, "cooling");
  // Key B is found invalid: no key is available, and the rotation request says so.
  const exhausted = await resolve({
    ...request,
    credentialOutcome: { keyId: "k-bbbbbbbbbbbb", outcome: "invalid" },
  });
  assert.equal(exhausted.headersApplied && exhausted.credentialPool?.available, false);
  assert.equal(pools.status("example", ["primary", "k-bbbbbbbbbbbb"])[1]?.state, "invalid");
});

test("a pool never serves another provider or a request that fails the binding check", async () => {
  const { resolve } = poolResolver();
  const other = await resolve({ ...request, providerId: "other" });
  assert.equal(other.headersApplied, false);
  const stale = await resolve({
    ...request,
    credentialBinding: { ...request.credentialBinding!, baseUrl: "https://elsewhere.example/v1" },
    credentialOutcome: { keyId: "primary", outcome: "rate_limited" },
  });
  assert.equal(stale.headersApplied, false);
  assert.equal(JSON.stringify(stale).includes(KEY_B), false);
});

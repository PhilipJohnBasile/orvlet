import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ApiKeyAccessConfig,
  ModelConfigRules,
  ProviderApiConfig,
  ProviderConfig,
  ProviderConfigMap,
  serializePublicProviderConfig,
  serializeRegistryProviderConfig,
  createRegistryProviderConfig,
} from "../packages/provider/src/index.ts";
import {
  NodePersonalProviderConfigRepository,
  ProviderCredentialStorageError,
  encodeProviderConfigFile,
  isProviderCredentialReference,
  parseProviderCredentialPayload,
  type ProviderCredentialStore,
} from "../packages/provider-node/src/index.ts";

const providerId = "cloud-example";
const secretKey = "synthetic-provider-key-never-a-live-credential";
const secretHeader = "synthetic-header-secret";

function providerConfig() {
  return new ProviderConfig({
    group: "standard-personal",
    access: new ApiKeyAccessConfig({ apiKey: secretKey }),
    api: new ProviderApiConfig({
      type: "openai-chat-completions",
      baseUrl: "https://provider.example/v1",
      headers: { Authorization: `Bearer ${secretHeader}`, "X-Empty": "" },
    }),
    personalModelIds: ["model-a"],
    modelOrder: ["model-a"],
  });
}

function update(config = providerConfig()) {
  return {
    providers: new ProviderConfigMap([{ providerId, providerName: "Example", config }]),
    models: ModelConfigRules.empty(),
    providerOrder: [providerId],
    defaultModelSelection: { providerId, modelId: "model-a" },
  };
}

function fakeStore() {
  const values = new Map<string, string>();
  const loads: string[] = [];
  const store: ProviderCredentialStore = {
    async load(key) {
      loads.push(key);
      return values.get(key) ?? null;
    },
    async save(key, value) {
      values.set(key, value);
    },
    async delete(key) {
      values.delete(key);
    },
  };
  return { values, loads, store };
}

async function fixture(store?: ProviderCredentialStore) {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-provider-credentials-"));
  const filePath = join(directory, "providers.json");
  const recoveries: unknown[] = [];
  const repository = new NodePersonalProviderConfigRepository({
    filePath,
    credentialStore: store,
    pollingIntervalMs: false,
    onRecovery: ({ error }) => recoveries.push(error),
  });
  return {
    directory,
    filePath,
    repository,
    recoveries,
    async dispose() {
      repository.dispose();
      await chmod(directory, 0o700);
      await rm(directory, { recursive: true, force: true });
    },
  };
}

function assertSecretFree(value: unknown) {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  assert.equal(serialized.includes(secretKey), false);
  assert.equal(serialized.includes(secretHeader), false);
  assert.equal(serialized.includes('"apiKey":'), false);
  assert.equal(serialized.includes('"headers":'), false);
}

test("API keys and all custom header values are vaulted before provider configuration commits", async () => {
  const { store, values, loads } = fakeStore();
  const f = await fixture(store);
  try {
    const snapshot = await f.repository.update(() => update());
    const config = snapshot.providers.get(providerId)!;
    const ref = config.access!.credentialRef!;
    assert.ok(isProviderCredentialReference(ref));
    assert.equal(config.access!.hasApiKey, true);
    assert.deepEqual(config.api!.headerNames, ["Authorization", "X-Empty"]);
    assert.deepEqual(parseProviderCredentialPayload(values.get(ref)!, providerId), {
      schemaVersion: 1,
      providerId,
      apiKey: secretKey,
      headers: { Authorization: `Bearer ${secretHeader}`, "X-Empty": "" },
    });
    assertSecretFree(config.toJSON());
    assertSecretFree(await readFile(f.filePath, "utf8"));
    loads.length = 0;
    const reread = await f.repository.read();
    assert.equal(reread.revision, snapshot.revision);
    assert.deepEqual(loads, []);
    assert.deepEqual(reread.defaultModelSelection, update().defaultModelSelection);
  } finally {
    await f.dispose();
  }
});

test("keyless providers need no credential storage capability", async () => {
  const f = await fixture();
  try {
    const local = new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ apiKey: "" }),
      api: new ProviderApiConfig({
        type: "openai-chat-completions",
        baseUrl: "http://127.0.0.1:1234/v1",
      }),
    });
    const snapshot = await f.repository.update(() => update(local));
    assert.equal(snapshot.providers.get(providerId)!.access!.hasApiKey, false);
    assertSecretFree(await readFile(f.filePath, "utf8"));
  } finally {
    await f.dispose();
  }
});

test("an unavailable secure store rejects a new secret without creating a provider file", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      f.repository.update(() => update()),
      ProviderCredentialStorageError,
    );
    await assert.rejects(readFile(f.filePath), { code: "ENOENT" });
  } finally {
    await f.dispose();
  }
});

test("legacy key/header migration retains unrelated state and publishes only the secured snapshot", async () => {
  const { store, values } = fakeStore();
  const f = await fixture(store);
  try {
    await writeFile(f.filePath, JSON.stringify(encodeProviderConfigFile(update())));
    const snapshot = await f.repository.read();
    assertSecretFree(await readFile(f.filePath, "utf8"));
    assertSecretFree(snapshot.providers.toJSON());
    assert.deepEqual(snapshot.providerOrder, [providerId]);
    assert.equal(snapshot.providers.getRule(providerId)!.providerName, "Example");
    assert.deepEqual(snapshot.providers.get(providerId)!.personalModelIds, ["model-a"]);
    assert.deepEqual(snapshot.defaultModelSelection, update().defaultModelSelection);
    assert.equal(values.size, 1);
    assert.deepEqual(f.recoveries, []);
  } finally {
    await f.dispose();
  }
});

for (const failure of ["unavailable", "save", "readback"] as const) {
  test(`legacy migration ${failure} failure retains exact original bytes and propagates an error`, async () => {
    const { store } = fakeStore();
    if (failure === "save")
      store.save = async () => {
        throw new Error(secretKey);
      };
    if (failure === "readback") store.load = async () => null;
    const f = await fixture(failure === "unavailable" ? undefined : store);
    const original = JSON.stringify(encodeProviderConfigFile(update()), null, 4);
    try {
      await writeFile(f.filePath, original);
      await assert.rejects(f.repository.read(), (error: unknown) => {
        assert.ok(error instanceof ProviderCredentialStorageError);
        assert.equal(String(error).includes(secretKey), false);
        return true;
      });
      assert.equal(await readFile(f.filePath, "utf8"), original);
      assert.deepEqual(f.recoveries, []);
    } finally {
      await f.dispose();
    }
  });
}

test("migration retry succeeds after a store failure without losing either secret", async () => {
  const { store } = fakeStore();
  const save = store.save;
  store.save = async () => {
    throw new Error("Synthetic unavailable store");
  };
  const f = await fixture(store);
  try {
    await writeFile(f.filePath, JSON.stringify(encodeProviderConfigFile(update())));
    await assert.rejects(f.repository.read(), ProviderCredentialStorageError);
    store.save = save;
    const snapshot = await f.repository.read();
    const payload = parseProviderCredentialPayload(
      (await store.load(snapshot.providers.get(providerId)!.access!.credentialRef!))!,
      providerId,
    );
    assert.equal(payload.apiKey, secretKey);
    assert.equal(payload.headers!.Authorization, `Bearer ${secretHeader}`);
  } finally {
    await f.dispose();
  }
});

test("metadata-only edits preserve credentials without decrypting them", async () => {
  const { store } = fakeStore();
  const f = await fixture(store);
  try {
    const initial = await f.repository.update(() => update());
    const ref = initial.providers.get(providerId)!.access!.credentialRef;
    store.load = async () => {
      throw new Error("Metadata edits must not read the store");
    };
    const snapshot = await f.repository.update((current) => ({
      ...current,
      providers: current.providers.setRule({
        ...current.providers.getRule(providerId)!,
        providerName: "Renamed",
        // A sparse metadata save must not remove previously stored credentials.
        config: new ProviderConfig({ group: "standard-personal" }),
      }),
    }));
    assert.equal(snapshot.providers.get(providerId)!.access!.credentialRef, ref);
    assert.equal(snapshot.providers.get(providerId)!.access!.hasApiKey, true);
    assert.deepEqual(snapshot.providers.get(providerId)!.api!.headerNames, [
      "Authorization",
      "X-Empty",
    ]);
    assertSecretFree(await readFile(f.filePath, "utf8"));
  } finally {
    await f.dispose();
  }
});

test("removing an API key preserves custom headers and replacing headers preserves the key", async () => {
  const { store, values } = fakeStore();
  const f = await fixture(store);
  try {
    const initial = await f.repository.update(() => update());
    const originalRef = initial.providers.get(providerId)!.access!.credentialRef!;
    const removed = await f.repository.update((current) => ({
      ...current,
      providers: current.providers.mapConfigs((config) =>
        config.overlay(new ProviderConfig({ access: new ApiKeyAccessConfig({ apiKey: null }) })),
      ),
    }));
    const removedConfig = removed.providers.get(providerId)!;
    const removedRef = removedConfig.access!.credentialRef!;
    assert.notEqual(removedRef, originalRef);
    // The superseded record is collected after the new file commits (specs/provider-credentials.md).
    assert.equal(values.has(originalRef), false);
    assert.equal(removedConfig.access!.hasApiKey, false);
    assert.equal(
      parseProviderCredentialPayload(values.get(removedRef)!, providerId).apiKey,
      undefined,
    );
    assert.equal(
      parseProviderCredentialPayload(values.get(removedRef)!, providerId).headers!.Authorization,
      `Bearer ${secretHeader}`,
    );
    await f.repository.update((current) => ({
      ...current,
      providers: current.providers.mapConfigs((config) =>
        config.overlay(
          new ProviderConfig({ access: new ApiKeyAccessConfig({ apiKey: secretKey }) }),
        ),
      ),
    }));
    const headersRemoved = await f.repository.update((current) => ({
      ...current,
      providers: current.providers.mapConfigs((config) =>
        config.overlay(new ProviderConfig({ api: new ProviderApiConfig({ headers: null }) })),
      ),
    }));
    const final = headersRemoved.providers.get(providerId)!;
    const payload = parseProviderCredentialPayload(
      values.get(final.access!.credentialRef!)!,
      providerId,
    );
    assert.equal(payload.apiKey, secretKey);
    assert.equal(payload.headers, undefined);
    assert.deepEqual(final.api!.headerNames, []);
  } finally {
    await f.dispose();
  }
});

test("a failed provider-file commit retains the previous reference and its credential", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0)
    return t.skip("Requires POSIX directory permissions for write failure injection");
  const { store, values } = fakeStore();
  const f = await fixture(store);
  try {
    const initial = await f.repository.update(() => update());
    const original = await readFile(f.filePath, "utf8");
    const ref = initial.providers.get(providerId)!.access!.credentialRef!;
    const save = store.save;
    store.save = async (key, value) => {
      await save(key, value);
      await chmod(f.directory, 0o500);
    };
    try {
      await assert.rejects(
        f.repository.update((current) => ({
          ...current,
          providers: current.providers.mapConfigs((config) =>
            config.overlay(
              new ProviderConfig({
                access: new ApiKeyAccessConfig({ apiKey: "replacement-synthetic-key" }),
              }),
            ),
          ),
        })),
      );
    } finally {
      await chmod(f.directory, 0o700);
    }
    assert.equal(await readFile(f.filePath, "utf8"), original);
    assert.equal(parseProviderCredentialPayload(values.get(ref)!, providerId).apiKey, secretKey);
  } finally {
    await f.dispose();
  }
});

test("two providers with identical values get independent provider-bound references", async () => {
  const { store, values } = fakeStore();
  const f = await fixture(store);
  try {
    const snapshot = await f.repository.update(() => ({
      ...update(),
      providers: update().providers.set("second-provider", providerConfig()),
    }));
    const first = snapshot.providers.get(providerId)!.access!.credentialRef!;
    const second = snapshot.providers.get("second-provider")!.access!.credentialRef!;
    assert.notEqual(first, second);
    assert.throws(
      () => parseProviderCredentialPayload(values.get(first)!, "second-provider"),
      ProviderCredentialStorageError,
    );
    assertSecretFree(await readFile(f.filePath, "utf8"));
  } finally {
    await f.dispose();
  }
});

test("a reference copied to another host supplies no secret and partial edits fail closed", async () => {
  const source = fakeStore();
  const f = await fixture(source.store);
  const remote = await fixture(fakeStore().store);
  try {
    await f.repository.update(() => update());
    const original = await readFile(f.filePath, "utf8");
    await writeFile(remote.filePath, original);
    const snapshot = await remote.repository.read();
    assertSecretFree(snapshot.providers.toJSON());
    await assert.rejects(
      remote.repository.update((current) => ({
        ...current,
        providers: current.providers.mapConfigs((config) =>
          config.overlay(
            new ProviderConfig({ access: new ApiKeyAccessConfig({ apiKey: "replacement" }) }),
          ),
        ),
      })),
      ProviderCredentialStorageError,
    );
    assert.equal(await readFile(remote.filePath, "utf8"), original);
  } finally {
    await f.dispose();
    await remote.dispose();
  }
});

test("unknown legacy fields are preserved instead of being normalized away during migration", async () => {
  const f = await fixture(fakeStore().store);
  try {
    const raw = encodeProviderConfigFile(update());
    const original = JSON.stringify({ ...raw, futureData: { keep: true } });
    await writeFile(f.filePath, original);
    await f.repository.read();
    assert.equal(await readFile(f.filePath, "utf8"), original);
    assert.equal(f.recoveries.length, 1);
  } finally {
    await f.dispose();
  }
});

test("retired access records cannot be silently erased during credential migration", async () => {
  const f = await fixture(fakeStore().store);
  try {
    const raw = encodeProviderConfigFile(update());
    const original = JSON.stringify({
      ...raw,
      config: {
        ...raw.config,
        providerConfigRules: {
          providerRules: [
            {
              providerId: "legacy",
              config: { access: { type: "zhipu-account", apiKey: secretKey } },
            },
          ],
        },
      },
    });
    await writeFile(f.filePath, original);
    await assert.rejects(f.repository.read(), ProviderCredentialStorageError);
    assert.equal(await readFile(f.filePath, "utf8"), original);
    assert.deepEqual(f.recoveries, []);
  } finally {
    await f.dispose();
  }
});

for (const endpoint of [
  `https://user:${secretKey}@provider.example/v1`,
  `https://user:${secretKey}@`,
  ...[
    "api-key",
    "api_key",
    "key",
    "token",
    "access_token",
    "auth",
    "authorization",
    "password",
    "secret",
    "sig",
    "signature",
    "API_KEY",
    "%61pi_key",
  ].map((name) => `https://provider.example/v1?${name}=${secretKey}`),
]) {
  test(`credential-bearing endpoint ${endpoint.includes("@") ? "userinfo" : endpoint.split("?")[1]!.split("=")[0]} is rejected without altering the legacy file`, async () => {
    const { store, values } = fakeStore();
    const f = await fixture(store);
    try {
      const original = JSON.stringify(
        encodeProviderConfigFile(
          update(
            providerConfig().overlay(
              new ProviderConfig({ api: new ProviderApiConfig({ baseUrl: endpoint }) }),
            ),
          ),
        ),
      );
      await writeFile(f.filePath, original);
      await assert.rejects(f.repository.read(), (error: unknown) => {
        assert.ok(error instanceof ProviderCredentialStorageError);
        assert.equal(String(error).includes(secretKey), false);
        assert.match(String(error), /API key or custom headers/);
        return true;
      });
      assert.equal(await readFile(f.filePath, "utf8"), original);
      assert.equal(values.size, 0);
      assert.deepEqual(f.recoveries, []);
    } finally {
      await f.dispose();
    }
  });
}

test("ordinary endpoint query parameters remain supported", async () => {
  const f = await fixture(fakeStore().store);
  try {
    const endpoint = "https://provider.example/v1?api-version=2026-01-01";
    const result = await f.repository.update(() =>
      update(
        providerConfig().overlay(
          new ProviderConfig({ api: new ProviderApiConfig({ baseUrl: endpoint }) }),
        ),
      ),
    );
    assert.equal(result.providers.get(providerId)!.api!.baseUrl, endpoint);
  } finally {
    await f.dispose();
  }
});

test("public provider projections redact even an unmigrated input object", () => {
  const config = providerConfig();
  const publicConfig = serializePublicProviderConfig(config);
  assertSecretFree(publicConfig);
  assert.equal(publicConfig.access!.hasApiKey, true);
  const result = createRegistryProviderConfig(config);
  assert.equal(result.ok, true);
  if (result.ok) assertSecretFree(serializeRegistryProviderConfig(result.config));
});

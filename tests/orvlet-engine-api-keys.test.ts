// Named API keys (specs/orvlet-engine-api-keys.md): Main's key store (hash only, mode 0600 in a 0700
// folder, the key returned once, scopes and expiry, revoke and port changes pushed to the engine,
// lastUsedAt throttled, a corrupt file refused and kept), the Host ↔ Main schemas and routing, and
// the supervisor never starting the engine for keys. No socket is opened.
// Run: pnpm exec tsx --test tests/orvlet-engine-api-keys.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  hostOrvletEngineRequestSchema,
  hostOrvletEngineResultSchema,
  orvletEngineOutputMessageSchema,
} from "../packages/shared/src/orvlet-engine.ts";
import { orvletEngineApiKeysStatusSchema, orvletEngineNamedKeySchema } from "../packages/shared/src/orvlet-engine-api-keys.ts";
import {
  createOrvletEngineApiKeys,
  generateNamedKey,
  sha256Hex,
} from "../packages/desktop/src/main/orvletEngineApiKeys.ts";
import { answerOrvletEngineRequest, createOrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";

const logger = { info() {}, warn() {} };

/** A running engine stand-in that records every `apiKeysSet`. */
function fakeEngine(running = true) {
  const sets: Record<string, unknown>[] = [];
  return {
    sets,
    running,
    async apiKeys(method: string, params?: Record<string, unknown>) {
      if (!this.running) return undefined;
      if (method === "apiKeysSet") sets.push(params ?? {});
      const table = (sets.at(-1)?.apiKeys ?? { keys: [] }) as { keys: unknown[]; port?: number };
      return {
        supported: true,
        gateway: table.keys.length > 0 ? { port: table.port ?? 50_123, requestedPort: table.port ?? null, fallback: false } : null,
        keys: 0,
        apiKeys: table.keys.length,
      };
    },
  };
}

async function store(now = () => 1_700_000_000_000, running = true) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-api-keys-"));
  const filePath = join(home, ".orvlet", "v2", "engine-api-keys.json");
  const engine = fakeEngine(running);
  const keys = createOrvletEngineApiKeys({ engine, filePath, now, logger });
  return { home, filePath, engine, keys, cleanup: () => rm(home, { recursive: true, force: true }) };
}

test("a created key is returned once and only its hash is stored, 0600 in a 0700 folder", async () => {
  const { filePath, engine, keys, cleanup } = await store();
  try {
    const { view, key } = await keys.create({ name: "Editor", scopes: ["inference", "models:read"], expiresInDays: 30 });
    assert.ok(orvletEngineNamedKeySchema.safeParse(key).success, key);
    const text = await readFile(filePath, "utf8");
    assert.ok(!text.includes(key), "the key text is never stored");
    assert.ok(text.includes(sha256Hex(key)));
    assert.equal((await stat(filePath)).mode & 0o777, 0o600);
    assert.equal((await stat(dirname(filePath))).mode & 0o777, 0o700);
    assert.equal(view.keys.length, 1);
    const [listed] = view.keys;
    assert.equal(listed?.name, "Editor");
    assert.equal(listed?.prefix, key.slice(0, 27));
    assert.equal(listed?.expiresAt, 1_700_000_000_000 + 30 * 86_400_000);
    assert.ok(!JSON.stringify(view).includes(key) && !JSON.stringify(view).includes(sha256Hex(key)), "the view has neither text nor hash");
    // The engine got the hash, the scopes and the expiry in seconds; nothing else.
    const sent = engine.sets.at(-1) as { apiKeys: { keys: Record<string, unknown>[] } };
    assert.deepEqual(sent.apiKeys.keys, [
      { id: listed!.id, sha256: sha256Hex(key), scopes: ["inference", "models:read"], expiresAt: 1_700_000_000 + 30 * 86_400 },
    ]);
    assert.ok(!JSON.stringify(engine.sets).includes(key));
    assert.equal(view.gateway?.port, 50_123);
  } finally {
    await cleanup();
  }
});

test("requests are validated; revoke and port changes push a new table", async () => {
  const { engine, keys, cleanup } = await store();
  try {
    for (const bad of [{ name: "", scopes: ["inference"] }, { name: "x", scopes: [] }, { name: "x", scopes: ["admin"] },
      { name: "x", scopes: ["inference"], expiresInDays: 0 }, { name: "x".repeat(65), scopes: ["inference"] }]) {
      await assert.rejects(keys.create(bad));
    }
    const first = await keys.create({ name: "A", scopes: ["inference"] });
    await keys.create({ name: "B", scopes: ["models:read"] });
    const id = first.view.keys[0]!.id;
    const revoked = await keys.revoke(id);
    assert.deepEqual(revoked.keys.map((key) => key.name), ["B"]);
    const last = engine.sets.at(-1) as { apiKeys: { keys: { id: string }[] } };
    assert.ok(!last.apiKeys.keys.some((key) => key.id === id), "the revoked id is gone from the engine's table");
    await assert.rejects(keys.revoke("nope"));
    await assert.rejects(keys.setPort({ fixed: true, port: 80 }));
    const fixed = await keys.setPort({ fixed: true, port: 47_900 });
    assert.deepEqual(fixed.port, { fixed: true, port: 47_900 });
    assert.equal((engine.sets.at(-1) as { apiKeys: { port?: number } }).apiKeys.port, 47_900);
    await keys.setPort({ fixed: false, port: 47_900 });
    assert.equal((engine.sets.at(-1) as { apiKeys: { port?: number } }).apiKeys.port, undefined, "no fixed port: the kernel picks");
  } finally {
    await cleanup();
  }
});

test("expired keys stay listed but leave the engine's table; lastUsedAt is written at most once a minute", async () => {
  let clock = 1_700_000_000_000;
  const { filePath, engine, keys, cleanup } = await store(() => clock);
  try {
    const { view } = await keys.create({ name: "Short", scopes: ["inference"], expiresInDays: 1 });
    const id = view.keys[0]!.id;
    await keys.markUsed(id);
    const used = JSON.parse(await readFile(filePath, "utf8")) as { keys: { lastUsedAt?: number }[] };
    assert.equal(used.keys[0]?.lastUsedAt, clock);
    clock += 30_000;
    await keys.markUsed(id);
    assert.equal((JSON.parse(await readFile(filePath, "utf8")) as { keys: { lastUsedAt?: number }[] }).keys[0]?.lastUsedAt, clock - 30_000);
    clock += 2 * 86_400_000;
    await keys.markUsed(id);
    assert.equal((JSON.parse(await readFile(filePath, "utf8")) as { keys: { lastUsedAt?: number }[] }).keys[0]?.lastUsedAt, clock);
    const later = await keys.view();
    assert.equal(later.keys[0]?.expired, true);
    await keys.push();
    assert.deepEqual((engine.sets.at(-1) as { apiKeys: { keys: unknown[] } }).apiKeys.keys, [], "an expired key is not sent");
    await keys.markUsed("uk_0000000000000000");
  } finally {
    await cleanup();
  }
});

test("a key the engine refuses is never saved", async () => {
  const { filePath, keys, engine, cleanup } = await store();
  try {
    await keys.create({ name: "First", scopes: ["inference"] });
    engine.apiKeys = async () => {
      throw new Error("Port 47900 is in use by another program.");
    };
    await assert.rejects(keys.create({ name: "Refused", scopes: ["inference"] }), /in use/u);
    const saved = JSON.parse(await readFile(filePath, "utf8")) as { keys: { name: string }[] };
    assert.deepEqual(saved.keys.map((key) => key.name), ["First"]);
  } finally {
    await cleanup();
  }
});

test("a file Orvlet cannot read is refused, never reset; no engine means no gateway", async () => {
  const { filePath, keys, cleanup } = await store(undefined, false);
  try {
    const created = await keys.create({ name: "Offline", scopes: ["inference"] });
    assert.equal(created.view.gateway, null, "keys are stored while the engine is stopped");
    await writeFile(filePath, "{ not json", { mode: 0o600 });
    await assert.rejects(keys.view(), /cannot be read/);
    assert.equal(await readFile(filePath, "utf8"), "{ not json");
  } finally {
    await cleanup();
  }
});

test("key format and the protocol shapes", () => {
  const { id, key } = generateNamedKey();
  assert.match(id, /^uk_[0-9a-f]{16}$/u);
  assert.equal(key.slice(11, 27), id.slice(3));
  assert.ok(orvletEngineNamedKeySchema.safeParse(key).success);
  assert.ok(!orvletEngineNamedKeySchema.safeParse("orvlet-lan-" + "a".repeat(64)).success);
  assert.ok(orvletEngineOutputMessageSchema.safeParse({ type: "event", event: "keyUsed", keyUsed: { id: "ak_0123456789abcdef" } }).success);
  assert.ok(!orvletEngineOutputMessageSchema.safeParse({ type: "event", event: "keyUsed", keyUsed: { id: key } }).success, "never a key");
  const requestId = "00000000-0000-4000-8000-000000000000";
  assert.ok(hostOrvletEngineRequestSchema.safeParse({ type: "orvlet-engine-request", requestId, operation: "apiKeysCreate",
    apiKeyCreate: { name: "x", scopes: ["inference"] } }).success);
  assert.ok(!hostOrvletEngineRequestSchema.safeParse({ type: "orvlet-engine-request", requestId, operation: "apiKeysRevoke", apiKeyId: "x" }).success);
  assert.ok(hostOrvletEngineResultSchema.safeParse({ type: "orvlet-engine-result", requestId, ok: true, createdApiKey: key }).success);
});

test("the Host request routes to the store and never starts the engine", async () => {
  let starts = 0;
  const supervisor = createOrvletEngineSupervisor({
    executablePath: null,
    env: {},
    logger,
    engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
    startProcess: async () => {
      starts += 1;
      throw new Error("no engine in this test");
    },
  });
  assert.equal(await supervisor.apiKeys("apiKeysStatus"), undefined);
  const { keys, cleanup } = await store(undefined, false);
  try {
    const created = await answerOrvletEngineRequest(supervisor, { type: "orvlet-engine-request", requestId: "00000000-0000-4000-8000-000000000001",
      operation: "apiKeysCreate", apiKeyCreate: { name: "Routed", scopes: ["inference"] } }, undefined, undefined, keys);
    assert.equal(created.ok, true);
    assert.ok(orvletEngineNamedKeySchema.safeParse(created.createdApiKey).success);
    const listed = await answerOrvletEngineRequest(supervisor, { type: "orvlet-engine-request", requestId: "00000000-0000-4000-8000-000000000002",
      operation: "apiKeys" }, undefined, undefined, keys);
    assert.equal(listed.apiKeys?.keys.length, 1);
    assert.equal(listed.createdApiKey, undefined, "only Create answers with the key");
    const missing = await answerOrvletEngineRequest(supervisor, { type: "orvlet-engine-request", requestId: "00000000-0000-4000-8000-000000000003",
      operation: "apiKeys" });
    assert.equal(missing.ok, false);
    assert.equal(starts, 0);
  } finally {
    await cleanup();
  }
});

test("an engine status without a gateway (no key set, gateway stopped) is read as gateway null", () => {
  // The engine's Codable status omits a nil gateway; this is what it sends after the last key goes.
  assert.equal(orvletEngineApiKeysStatusSchema.parse({ apiKeys: 0, keys: 0, supported: true }).gateway, null);
  assert.equal(orvletEngineApiKeysStatusSchema.parse({ apiKeys: 0, keys: 0, supported: true, gateway: null }).gateway, null);
  assert.deepEqual(
    orvletEngineApiKeysStatusSchema.parse({ apiKeys: 1, keys: 1, supported: true, gateway: { port: 47840, requestedPort: 47840, fallback: false } }).gateway,
    { port: 47840, requestedPort: 47840, fallback: false },
  );
});

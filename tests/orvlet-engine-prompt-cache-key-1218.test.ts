// Run with: pnpm exec tsx --test tests/orvlet-engine-prompt-cache-key-1218.test.ts
// Encrypted cold prompt-cache snapshots (specs/orvlet-engine-cache-and-reasoning.md, "Encrypted cold
// snapshots"): Main's key file and its handover to the engine, with a fake OS encryption port and a
// fake engine. The real safeStorage/Keychain is never used.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildOrvletEngineOptions } from "../packages/shared/src/orvlet-engine-options.ts";
import { ORVLET_PROMPT_CACHE_KEY_UNAVAILABLE } from "../packages/shared/src/orvlet-engine-prompt-cache-key.ts";
import { createOrvletEnginePromptCacheKey } from "../packages/desktop/src/main/orvletEnginePromptCacheKey.ts";

/** A reversible stand-in for safeStorage that marks its output, so tests can tell sealed from raw. */
function fakeEncryption(options: { failDecrypt?: () => boolean } = {}) {
  return {
    encrypt: async (plaintext: string) => Buffer.from(`sealed:${plaintext.split("").reverse().join("")}`).toString("base64"),
    decrypt: async (ciphertext: string) => {
      if (options.failDecrypt?.()) throw new Error("OS credential storage is unavailable.");
      const text = Buffer.from(ciphertext, "base64").toString("utf8");
      assert.ok(text.startsWith("sealed:"));
      return text.slice(7).split("").reverse().join("");
    },
  };
}

function fakeEngine() {
  const calls: Array<{ keyId: string; key: string } | null | "reconfigure"> = [];
  let running = true;
  return {
    calls,
    stop: () => (running = false),
    start: () => (running = true),
    engine: {
      setPromptCacheKey: async (key: { keyId: string; key: string } | null) => {
        calls.push(key ? { ...key } : null);
        return running ? { required: key !== null, keyId: key?.keyId ?? null } : undefined;
      },
      reconfigure: async () => {
        calls.push("reconfigure");
      },
    },
  };
}

async function folder(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-pc-key-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("turning encryption on creates one key, hands it over before the engine is reconfigured, and never writes it in the clear", async (t) => {
  const dir = await folder(t);
  const filePath = join(dir, "engine-prompt-cache-key.json");
  const logs: string[] = [];
  const fake = fakeEngine();
  const key = createOrvletEnginePromptCacheKey({
    filePath, encryption: fakeEncryption(), osEncryptionAvailable: () => true, engine: fake.engine,
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  });
  await key.setEnabled(true);
  const handed = fake.calls[0] as { keyId: string; key: string };
  assert.match(handed.keyId, /^[0-9a-f]{16}$/u);
  assert.equal(Buffer.from(handed.key, "base64").length, 32);
  assert.deepEqual(fake.calls.slice(1), ["reconfigure"], "the key is in the engine before it is told sealing is required");
  const file = await readFile(filePath, "utf8");
  assert.ok(!file.includes(handed.key), "the key file holds only the OS-encrypted key");
  assert.deepEqual(Object.keys(JSON.parse(file)).sort(), ["keyId", "schemaVersion", "sealedKey"]);
  assert.equal((await stat(filePath)).mode & 0o777, 0o600);
  assert.ok(logs.every((line) => !line.includes(handed.key)), "the key is never logged");
  const status = key.status();
  assert.deepEqual({ ...status }, { enabled: true, osEncryptionAvailable: true, keyAvailable: true, keyId: handed.keyId, engineKeyId: handed.keyId });
  assert.ok(!JSON.stringify(status).includes(handed.key), "the renderer's status never carries the key");

  // Every engine start (or reattach) gets the same key again: the engine keeps it in memory only.
  await key.onEngineRunning();
  assert.deepEqual(fake.calls.at(-1), handed);
  // A Main restart reads the same key back from the file.
  const restarted = fakeEngine();
  const again = createOrvletEnginePromptCacheKey({
    filePath, encryption: fakeEncryption(), osEncryptionAvailable: () => true, engine: restarted.engine, logger: { info() {}, warn() {} },
  });
  await again.setEnabled(true);
  assert.deepEqual(restarted.calls[0], handed);
});

test("without OS-backed encryption no key exists and the engine is told it has none", async (t) => {
  const dir = await folder(t);
  const filePath = join(dir, "engine-prompt-cache-key.json");
  const fake = fakeEngine();
  const key = createOrvletEnginePromptCacheKey({
    filePath, encryption: fakeEncryption(), osEncryptionAvailable: () => false, engine: fake.engine, logger: { info() {}, warn() {} },
  });
  await key.setEnabled(true);
  assert.equal(fake.calls[0], null, "the engine gets no key, so its cold tier stays inactive (never plaintext)");
  assert.equal(await stat(filePath).then(() => true, () => false), false);
  const status = key.status();
  assert.equal(status.keyAvailable, false);
  assert.match(status.error ?? "", /Keychain encryption is unavailable/u);
  await assert.rejects(key.rotate(), /unavailable/u);
});

test("an unreadable key file is never replaced silently; Replace key starts over", async (t) => {
  const dir = await folder(t);
  const filePath = join(dir, "engine-prompt-cache-key.json");
  let failing = false;
  const encryption = fakeEncryption({ failDecrypt: () => failing });
  const first = fakeEngine();
  const original = createOrvletEnginePromptCacheKey({
    filePath, encryption, osEncryptionAvailable: () => true, engine: first.engine, logger: { info() {}, warn() {} },
  });
  await original.setEnabled(true);
  const before = await readFile(filePath, "utf8");

  failing = true; // the Keychain item was reset
  const fake = fakeEngine();
  const key = createOrvletEnginePromptCacheKey({
    filePath, encryption, osEncryptionAvailable: () => true, engine: fake.engine, logger: { info() {}, warn() {} },
  });
  await key.setEnabled(true);
  assert.equal(fake.calls[0], null, "no key reaches the engine");
  assert.equal(await readFile(filePath, "utf8"), before, "the unreadable file is left alone");
  assert.match(key.status().error ?? "", /could not be read/u);

  failing = false;
  const rotated = await key.rotate();
  assert.equal(rotated.keyAvailable, true);
  assert.notEqual(rotated.keyId, JSON.parse(before).keyId);
  const handed = fake.calls.at(-1) as { keyId: string };
  assert.equal(handed.keyId, rotated.keyId, "the engine gets the new key and wipes the old key's snapshots");
});

test("Replace key hands the engine a new key; turning encryption off reconfigures, drops the key and erases the file", async (t) => {
  const dir = await folder(t);
  const filePath = join(dir, "engine-prompt-cache-key.json");
  const fake = fakeEngine();
  const key = createOrvletEnginePromptCacheKey({
    filePath, encryption: fakeEncryption(), osEncryptionAvailable: () => true, engine: fake.engine, logger: { info() {}, warn() {} },
  });
  await key.setEnabled(true);
  const first = (fake.calls[0] as { keyId: string }).keyId;
  const replaced = await key.rotate();
  assert.notEqual(replaced.keyId, first);
  assert.equal((fake.calls.at(-1) as { keyId: string }).keyId, replaced.keyId);

  fake.calls.length = 0;
  await key.setEnabled(false);
  assert.deepEqual(fake.calls, ["reconfigure", null], "the engine wipes its sealed snapshots, then loses the key");
  assert.equal(await stat(filePath).then(() => true, () => false), false, "the key file is erased");
  assert.deepEqual(
    { ...key.status() },
    { enabled: false, osEncryptionAvailable: true, keyAvailable: false, keyId: null, engineKeyId: null },
  );
  await assert.rejects(key.rotate(), /Turn on Encrypt saved prompt caches first/u);
  // Off at launch with a leftover file (an interrupted turn-off): the file is erased.
  await writeFile(filePath, "{}");
  const launched = createOrvletEnginePromptCacheKey({
    filePath, encryption: fakeEncryption(), osEncryptionAvailable: () => true, engine: fakeEngine().engine, logger: { info() {}, warn() {} },
  });
  await launched.setEnabled(false);
  assert.equal(await stat(filePath).then(() => true, () => false), false);
});

test("no engine running: the key waits for the next start, which gets it", async (t) => {
  const dir = await folder(t);
  const fake = fakeEngine();
  fake.stop();
  const key = createOrvletEnginePromptCacheKey({
    filePath: join(dir, "engine-prompt-cache-key.json"), encryption: fakeEncryption(), osEncryptionAvailable: () => true,
    engine: fake.engine, logger: { info() {}, warn() {} },
  });
  await key.setEnabled(true);
  assert.equal(key.status().engineKeyId, null);
  assert.equal(key.status().keyAvailable, true);
  fake.start();
  await key.onEngineRunning();
  assert.equal(key.status().engineKeyId, key.status().keyId);
});

test("engine options carry only the encryption flag, never a key", () => {
  const on = buildOrvletEngineOptions({ orvletAutomaticPromptCachePersistence: true, orvletPromptCacheEncryption: true }, "/data", "/home/u");
  assert.equal(on.automaticPromptCacheEncryption, true);
  assert.equal(on.automaticPromptCachePersistence, true);
  const off = buildOrvletEngineOptions({}, "/data", "/home/u");
  assert.equal(off.automaticPromptCacheEncryption, false);
  assert.ok(!JSON.stringify(on).toLowerCase().includes("sealedkey"));
  assert.match(ORVLET_PROMPT_CACHE_KEY_UNAVAILABLE, /kept in memory only/u);
});

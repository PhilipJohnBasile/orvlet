// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/keychain-cipher.test.ts
// The standalone CLI's OS-backed credential encryption (specs/mcp-oauth-storage.md), with a
// stand-in Keychain backend: the real Keychain is never touched by these tests.
import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, platform, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createFolderKeychainBackend,
  createKeychainCredentialCipher,
  resolveKeychainBackend,
  type KeychainBackend,
} from "../src/auth/keychain-cipher.ts";
import { createSharedOrvletCredentialStore } from "../src/auth/shared-credentials.ts";
import { createKeychainMcpOAuthCredentialStore } from "../src/mcp/oauth-host-store.ts";

function memoryBackend() {
  const items = new Map<string, string>();
  const calls: string[] = [];
  const backend: KeychainBackend = {
    async read(service, account) {
      calls.push(`read ${service}/${account}`);
      return items.get(`${service}/${account}`) ?? null;
    },
    async create(service, account, secret) {
      calls.push(`create ${service}/${account}`);
      if (!items.has(`${service}/${account}`)) items.set(`${service}/${account}`, secret);
    },
  };
  return { backend, items, calls };
}

test("the key is created once in the Keychain and records round-trip without plaintext", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-kc-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { backend, items, calls } = memoryBackend();
  const store = createSharedOrvletCredentialStore({
    filePath: join(dir, "credentials.json"),
    cipher: createKeychainCredentialCipher({ backend, env: {} }),
  });
  await store.save("mcp:oauth:abc:tokens", '{"access_token":"secret-token-1"}');
  await store.saveMany({ "mcp:oauth:abc:client_information": '{"client_id":"c1"}' });
  assert.equal(items.size, 1);
  assert.equal([...items.values()][0]!.length, 44, "a base64 256-bit key");
  assert.equal(calls.filter((call) => call.startsWith("create")).length, 1);
  const onDisk = await readFile(join(dir, "credentials.json"), "utf8");
  assert.doesNotMatch(onDisk, /secret-token-1|c1/u);
  assert.match(onDisk, /enc:kc:v1:/u);
  // A new process (new cipher) reads with the stored key.
  const reader = createSharedOrvletCredentialStore({
    filePath: join(dir, "credentials.json"),
    cipher: createKeychainCredentialCipher({ backend, env: {} }),
  });
  assert.equal(await reader.load("mcp:oauth:abc:tokens"), '{"access_token":"secret-token-1"}');
  assert.equal(await reader.deleteIfValue("mcp:oauth:abc:tokens", '{"access_token":"secret-token-1"}'), true);
  assert.equal(await reader.load("mcp:oauth:abc:tokens"), null);
});

test("two processes creating the key at once end with one key", async () => {
  const { backend, items } = memoryBackend();
  const first = createKeychainCredentialCipher({ backend, env: {} });
  const second = createKeychainCredentialCipher({ backend, env: {} });
  const [a, b] = await Promise.all([first.encrypt("one"), second.encrypt("two")]);
  assert.equal(items.size, 1);
  assert.equal(await second.decrypt(a), "one");
  assert.equal(await first.decrypt(b), "two");
});

test("without an OS store, writes fail closed and nothing is written", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-kc-none-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createSharedOrvletCredentialStore({
    filePath: join(dir, "credentials.json"),
    cipher: createKeychainCredentialCipher({ backend: undefined, env: {} }),
  });
  await assert.rejects(store.save("mcp:oauth:x:tokens", "value"), /OS credential storage is unavailable/u);
  await assert.rejects(readFile(join(dir, "credentials.json"), "utf8"), /ENOENT/u);
});

test("legacy enc:v1 records stay readable; another store's format reads as absent in the MCP store", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-kc-legacy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // A record the old CLI wrote with its machine-derived key (read-only compatibility).
  const machine = `${platform()}:${homedir()}:${userInfo().username}`;
  const key = createHash("sha256").update(`orvlet-credential-fallback:${machine}`).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update("legacy-value", "utf8"), cipher.final()]);
  const legacy = `enc:v1:${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${body.toString("base64url")}`;
  await writeFile(
    join(dir, "credentials.json"),
    JSON.stringify({ "mcp:oauth:l:tokens": legacy, "mcp:oauth:d:tokens": "enc:os:v1:AAAA" }),
  );
  const env = { ORVLET_ENV: "test", ORVLET_TEST_KEYCHAIN_DIR: join(dir, "keychain"), ORVLET_DATA_BASE_DIR: dir };
  // The shared file is `<base>/.orvlet/v2/credentials.json`; point the store at the fixture file.
  const store = createSharedOrvletCredentialStore({
    filePath: join(dir, "credentials.json"),
    cipher: createKeychainCredentialCipher({ backend: resolveKeychainBackend(env), env }),
    unreadableAsMissing: true,
  });
  assert.equal(await store.load("mcp:oauth:l:tokens"), "legacy-value");
  assert.equal(await store.load("mcp:oauth:d:tokens"), null);
  assert.equal(await store.deleteIfValue("mcp:oauth:d:tokens", "anything"), false);
  // The default MCP store under ORVLET_ENV=test uses the folder stand-in, never the Keychain.
  const mcpStore = createKeychainMcpOAuthCredentialStore({ env, platform: "darwin" });
  assert.equal(mcpStore.filePath, join(dir, ".orvlet", "v2", "credentials.json"));
  await mcpStore.save("mcp:oauth:n:tokens", "fresh");
  assert.equal(await mcpStore.load("mcp:oauth:n:tokens"), "fresh");
  assert.match(await readFile(mcpStore.filePath, "utf8"), /enc:kc:v1:/u);
});

test("tests never resolve the real Keychain; other platforms have none", () => {
  assert.equal(resolveKeychainBackend({ ORVLET_ENV: "test" }, "darwin"), undefined);
  assert.equal(resolveKeychainBackend({}, "linux"), undefined);
  assert.ok(resolveKeychainBackend({ ORVLET_ENV: "test", ORVLET_TEST_KEYCHAIN_DIR: "/tmp/x" }, "darwin"));
  // Outside tests on macOS the Keychain backend is chosen (constructed, not called here).
  assert.ok(resolveKeychainBackend({}, "darwin"));
});

test("the folder stand-in never replaces an existing key", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-kc-folder-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const backend = createFolderKeychainBackend(dir);
  await backend.create("s", "a", "Zmlyc3Q=");
  await backend.create("s", "a", "c2Vjb25k");
  assert.equal(await backend.read("s", "a"), "Zmlyc3Q=");
});

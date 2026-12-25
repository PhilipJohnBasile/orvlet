// Row 1748: credential store backend choice (keychain / encrypted-file / auto). Temporary folders and
// the folder Keychain stand-in only; the real Keychain is never reached.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDesktopCredentialEncryption } from "../packages/desktop/src/main/desktopCredentialEncryption.ts";
import {
  createKeychainCredentialCipher,
  createSharedOrvletCredentialStore,
  resolveCredentialKeyBackend,
} from "../apps/orvlet-cli/packages/adapters/src/auth/index.ts";
import {
  credentialKeyFilePath,
  resolveCredentialStoreBackend,
  writeCredentialStoreBackend,
} from "../packages/shared/src/node/credentialKeyFile.ts";

const SYNTHETIC_SECRET = "synthetic-test-token-not-a-real-secret";

async function fixture(t: test.TestContext, extra: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-cred-1748-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, env: { ORVLET_DATA_BASE_DIR: dir, ORVLET_ENV: "test", ...extra } as Record<string, string> };
}

const safeStorage = (available: boolean) => ({
  isEncryptionAvailable: () => available,
  encryptString: (v: string) => Buffer.from(`os:${v}`),
  decryptString: (b: Buffer) => b.toString().replace(/^os:/u, ""),
});

test("the backend setting comes from the env, then the config file, else auto", async (t) => {
  const { env } = await fixture(t);
  assert.equal(await resolveCredentialStoreBackend(env), "auto");
  await writeCredentialStoreBackend("encrypted-file", env);
  assert.equal(await resolveCredentialStoreBackend(env), "encrypted-file");
  assert.equal(await resolveCredentialStoreBackend({ ...env, ORVLET_CREDENTIAL_STORE: "keychain" }), "keychain");
  assert.equal(await resolveCredentialStoreBackend({ ...env, ORVLET_CREDENTIAL_STORE: "bogus" }), "auto");
});

test("desktop keychain mode rejects writes when the OS store is unavailable", async (t) => {
  const { env } = await fixture(t, { ORVLET_CREDENTIAL_STORE: "keychain", ORVLET_CREDENTIAL_PASSPHRASE: "p" });
  const enc = createDesktopCredentialEncryption({ whenReady: async () => {}, safeStorage: safeStorage(false), env });
  await assert.rejects(enc.encrypt(SYNTHETIC_SECRET), /OS credential storage is unavailable/u);
});

test("desktop auto uses the OS store when available and the encrypted file otherwise", async (t) => {
  const { env, dir } = await fixture(t, { ORVLET_CREDENTIAL_PASSPHRASE: "synthetic-passphrase" });
  const os = createDesktopCredentialEncryption({ whenReady: async () => {}, safeStorage: safeStorage(true), env });
  const osRecord = await os.encrypt(SYNTHETIC_SECRET);
  assert.ok(!osRecord.startsWith("ef1:"));
  const noOs = createDesktopCredentialEncryption({ whenReady: async () => {}, safeStorage: safeStorage(false), env });
  const fileRecord = await noOs.encrypt(SYNTHETIC_SECRET);
  assert.ok(fileRecord.startsWith("ef1:"));
  assert.ok(!fileRecord.includes(SYNTHETIC_SECRET));
  assert.equal(await noOs.decrypt(fileRecord), SYNTHETIC_SECRET);
  // The same instance with the OS store available reads the file record too.
  assert.equal(await os.decrypt(fileRecord), SYNTHETIC_SECRET);
  const keyFile = await readFile(credentialKeyFilePath({ ORVLET_DATA_BASE_DIR: dir }), "utf8");
  assert.ok(!keyFile.includes("synthetic-passphrase"));
});

test("desktop auto without a passphrase and without an OS store fails closed", async (t) => {
  const { env, dir } = await fixture(t);
  const enc = createDesktopCredentialEncryption({ whenReady: async () => {}, safeStorage: safeStorage(false), env });
  await assert.rejects(enc.encrypt(SYNTHETIC_SECRET), /unavailable/u);
  await assert.rejects(readFile(credentialKeyFilePath({ ORVLET_DATA_BASE_DIR: dir }), "utf8"), /ENOENT/u);
});

test("encrypted-file mode never uses the OS store, and a wrong passphrase cannot read", async (t) => {
  const { env } = await fixture(t, { ORVLET_CREDENTIAL_STORE: "encrypted-file", ORVLET_CREDENTIAL_PASSPHRASE: "right" });
  const enc = createDesktopCredentialEncryption({ whenReady: async () => {}, safeStorage: safeStorage(true), env });
  const record = await enc.encrypt(SYNTHETIC_SECRET);
  assert.ok(record.startsWith("ef1:"));
  const wrong = createDesktopCredentialEncryption({
    whenReady: async () => {}, safeStorage: safeStorage(true), env: { ...env, ORVLET_CREDENTIAL_PASSPHRASE: "wrong" },
  });
  await assert.rejects(wrong.decrypt(record), /encrypted credential file is unavailable/u);
});

test("CLI MCP OAuth store: encrypted-file backend keeps the secret out of the credentials file", async (t) => {
  const { env, dir } = await fixture(t, { ORVLET_CREDENTIAL_STORE: "encrypted-file", ORVLET_CREDENTIAL_PASSPHRASE_FILE: "" });
  const passFile = join(dir, "pass.txt");
  await writeFile(passFile, "synthetic-passphrase\n", { mode: 0o600 });
  const withPass = { ...env, ORVLET_CREDENTIAL_PASSPHRASE_FILE: passFile };
  const filePath = join(dir, "credentials.json");
  const store = createSharedOrvletCredentialStore({
    filePath,
    cipher: createKeychainCredentialCipher({ backend: resolveCredentialKeyBackend(withPass), env: withPass }),
  });
  await store.save("mcp:oauth:x:tokens", SYNTHETIC_SECRET);
  assert.ok(!(await readFile(filePath, "utf8")).includes(SYNTHETIC_SECRET));
  assert.equal(await store.load("mcp:oauth:x:tokens"), SYNTHETIC_SECRET);
  // Without the passphrase the same record cannot be read or written.
  const locked = createSharedOrvletCredentialStore({
    filePath,
    cipher: createKeychainCredentialCipher({ backend: resolveCredentialKeyBackend(env), env }),
  });
  await assert.rejects(locked.save("mcp:oauth:y:tokens", "v"), /unavailable/u);
  await assert.rejects(locked.load("mcp:oauth:x:tokens"));
});

test("CLI auto falls back to the file only when the (test) Keychain is missing", async (t) => {
  const { env, dir } = await fixture(t, { ORVLET_CREDENTIAL_PASSPHRASE: "synthetic-passphrase" });
  const filePath = join(dir, "credentials.json");
  const mk = (e: Record<string, string>) =>
    createSharedOrvletCredentialStore({
      filePath,
      cipher: createKeychainCredentialCipher({ backend: resolveCredentialKeyBackend(e), env: e }),
    });
  await mk(env).save("mcp:oauth:a:tokens", SYNTHETIC_SECRET); // no test keychain folder: file backend
  assert.equal(await mk(env).load("mcp:oauth:a:tokens"), SYNTHETIC_SECRET);
  await assert.rejects(readFile(join(dir, "keychain"), "utf8"));
  // keychain mode with no OS store: rejected, even with a passphrase.
  const strict = mk({ ...env, ORVLET_CREDENTIAL_STORE: "keychain" });
  await assert.rejects(strict.save("mcp:oauth:b:tokens", "v"), /OS credential storage is unavailable/u);
});

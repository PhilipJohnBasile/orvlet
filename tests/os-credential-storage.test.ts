import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, platform, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCredentialService, createRendererCredentialService } from "../packages/services/src/credential/credentialService.ts";
import { createCredentialCipherProvider } from "../packages/services/src/credential/providers/credentialCipherProvider.ts";
import {
  createDesktopCredentialEncryption,
  isOsBackedEncryptionAvailable,
} from "../packages/desktop/src/main/desktopCredentialEncryption.ts";
import { createCredentialMainBridge } from "../packages/desktop/src/host/credentialMainBridge.ts";
import { hostCredentialCipherRequestSchema, hostCredentialCipherResultSchema, type HostCredentialCipherRequest } from "../packages/shared/src/validation.ts";

// Test double for the OS API only. Actual Keychain acceptance is a separate Electron gate.
function nativeDouble(available = true) {
  const key = randomBytes(32);
  return {
    isEncryptionAvailable: () => available,
    // A keyring-backed Linux store (libsecret); ignored on macOS.
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString(value: string) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const bytes = Buffer.concat([cipher.update(value), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
    },
    decryptString(value: Buffer) {
      const cipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
      cipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]).toString();
    },
  };
}

function encryption() {
  return createDesktopCredentialEncryption({ whenReady: async () => {}, safeStorage: nativeDouble() });
}

test("native cipher waits for app readiness and round-trips an opaque value", async () => {
  let ready!: () => void;
  const readiness = new Promise<void>((resolve) => { ready = resolve; });
  const port = createDesktopCredentialEncryption({ whenReady: () => readiness, safeStorage: nativeDouble() });
  let settled = false;
  const pending = port.encrypt("synthetic-sentinel").then((value) => { settled = true; return value; });
  await Promise.resolve();
  assert.equal(settled, false);
  ready();
  const encoded = await pending;
  assert.equal(encoded.includes("synthetic-sentinel"), false);
  assert.equal(await port.decrypt(encoded), "synthetic-sentinel");
  await assert.rejects(port.decrypt("malformed ciphertext"));
});

test("native cipher rejects unavailable OS storage", async () => {
  const port = createDesktopCredentialEncryption({ whenReady: async () => {}, safeStorage: nativeDouble(false) });
  await assert.rejects(port.encrypt("synthetic-secret"), /unavailable/);
  await assert.rejects(port.decrypt("AAAA"), /unavailable/);
});

test("credential persistence encrypts new writes and retains unrelated records", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-cipher-"));
  const filePath = join(dir, "credentials.json");
  try {
    const service = createCredentialService({ filePath, encryption: encryption() });
    await service.save("provider:synthetic", "synthetic-private-value");
    await service.save("ssh:example", "synthetic-ssh-password");
    const raw = await readFile(filePath, "utf8");
    assert.equal(raw.includes("synthetic-private-value"), false);
    assert.equal(raw.includes("synthetic-ssh-password"), false);
    assert.ok(Object.values(JSON.parse(raw)).every((value) => String(value).startsWith("enc:os:v1:")));
    assert.equal(await service.load("provider:synthetic"), "synthetic-private-value");
    await service.delete("provider:synthetic");
    assert.equal(await service.load("ssh:example"), "synthetic-ssh-password");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("missing native encryption rejects writes and legacy migration without changing original bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-cipher-failure-"));
  const filePath = join(dir, "credentials.json");
  const original = '{"legacy":"synthetic-legacy-value","unrelated":"retained"}\n';
  try {
    await writeFile(filePath, original);
    const service = createCredentialService({ filePath });
    await assert.rejects(service.save("new", "synthetic-new-value"), /unavailable/);
    await assert.rejects(service.load("legacy"), /unavailable/);
    assert.equal(await readFile(filePath, "utf8"), original);
    const failedNative = createCredentialService({ filePath, encryption: {
      encrypt: async () => { throw new Error("locked"); }, decrypt: async () => { throw new Error("locked"); },
    } });
    await assert.rejects(failedNative.load("legacy"));
    assert.equal(await readFile(filePath, "utf8"), original);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("known legacy ciphertext is re-encrypted before load returns", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-legacy-cipher-"));
  const filePath = join(dir, "credentials.json");
  try {
    const secret = "synthetic-old-key-material";
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(secret).digest(), iv);
    const bytes = Buffer.concat([cipher.update("synthetic-legacy-secret"), cipher.final()]);
    const legacy = `enc:v1:${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${bytes.toString("base64url")}`;
    await writeFile(filePath, JSON.stringify({ legacy, unrelated: "retained" }));
    const service = createCredentialService({ filePath, cipherProvider: createCredentialCipherProvider({ env: { ORVLET_CREDENTIAL_SECRET: secret }, encryption: encryption() }) });
    assert.equal(await service.load("legacy"), "synthetic-legacy-secret");
    const saved = JSON.parse(await readFile(filePath, "utf8"));
    assert.match(saved.legacy, /^enc:os:v1:/);
    assert.equal(saved.unrelated, "retained");
    assert.equal(await service.load("legacy"), "synthetic-legacy-secret");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a record written with the pre-rename machine key is read and re-encrypted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-pre-rename-cipher-"));
  const filePath = join(dir, "credentials.json");
  try {
    let username = "unknown";
    try { username = userInfo().username; } catch { /* matches the historical fallback */ }
    const secret = `zcode-credential-fallback:${platform()}:${homedir()}:${username}`;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(secret).digest(), iv);
    const bytes = Buffer.concat([cipher.update("synthetic-pre-rename-secret"), cipher.final()]);
    const legacy = `enc:v1:${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${bytes.toString("base64url")}`;
    await writeFile(filePath, JSON.stringify({ legacy, unrelated: "retained" }));
    const service = createCredentialService({ filePath, cipherProvider: createCredentialCipherProvider({ env: {}, encryption: encryption() }) });
    assert.equal(await service.load("legacy"), "synthetic-pre-rename-secret");
    const saved = JSON.parse(await readFile(filePath, "utf8"));
    assert.match(saved.legacy, /^enc:os:v1:/);
    assert.equal(saved.unrelated, "retained");
    assert.equal(await service.load("legacy"), "synthetic-pre-rename-secret");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("renderer credential RPC cannot load or mutate the provider namespace", async () => {
  const calls: string[] = [];
  const service = createRendererCredentialService({
    load: async (key) => { calls.push(key); return "synthetic"; },
    save: async (key) => { calls.push(key); }, delete: async (key) => { calls.push(key); },
  });
  for (const key of ["provider:opaque", " provider:opaque", "\tprovider:opaque\n", "provider:opaque "]) {
    await assert.rejects(service.load(key), /private/);
    await assert.rejects(service.save(key, "value"), /private/);
    await assert.rejects(service.delete(key), /private/);
  }
  assert.deepEqual(calls, []);
  assert.equal(await service.load("ssh:allowed"), "synthetic");
});

test("private cipher bridge ignores stale replies and rejects pending work on disposal", async () => {
  const sent: HostCredentialCipherRequest[] = [];
  const bridge = createCredentialMainBridge({ postToMain: (message) => sent.push(message) });
  const first = bridge.encrypt("synthetic");
  assert.equal(hostCredentialCipherRequestSchema.safeParse(sent[0]).success, true);
  bridge.handleResult({ type: "credential-cipher-result", requestId: sent[0]!.requestId, ok: true, value: "cipher" });
  assert.equal(await first, "cipher");
  const second = bridge.decrypt("cipher");
  const rejected = assert.rejects(second, /unavailable/);
  bridge.dispose();
  await rejected;
  bridge.handleResult({ type: "credential-cipher-result", requestId: sent[1]!.requestId, ok: true, value: "ignored" });
  await assert.rejects(bridge.encrypt("later"), /unavailable/);
  assert.equal(hostCredentialCipherResultSchema.safeParse({ type: "credential-cipher-result", requestId: "untrusted", ok: true, value: "x" }).success, false);
});

test("cipher bridge times out without accepting a late secret result", async () => {
  let sent!: HostCredentialCipherRequest;
  const bridge = createCredentialMainBridge({ postToMain: (message) => { sent = message; }, timeoutMs: 5 });
  await assert.rejects(bridge.decrypt("cipher"), /unavailable/);
  bridge.handleResult({ type: "credential-cipher-result", requestId: sent.requestId, ok: true, value: "ignored" });
  bridge.dispose();
});

test("Linux without a keyring (basic_text) fails closed; a libsecret or KWallet keyring is OS-backed", async () => {
  const withBackend = (backend: string | undefined) => ({
    ...nativeDouble(),
    getSelectedStorageBackend: backend === undefined ? undefined : () => backend,
  });
  for (const backend of ["basic_text", "unknown", undefined]) {
    assert.equal(isOsBackedEncryptionAvailable(withBackend(backend), "linux"), false, String(backend));
    const port = createDesktopCredentialEncryption({ whenReady: async () => {}, safeStorage: withBackend(backend), platform: "linux" });
    await assert.rejects(port.encrypt("secret"), /OS credential storage is unavailable/u);
  }
  for (const backend of ["gnome_libsecret", "kwallet5", "kwallet6"]) {
    assert.equal(isOsBackedEncryptionAvailable(withBackend(backend), "linux"), true, backend);
  }
  // macOS has no backend selection; Keychain availability alone decides.
  assert.equal(isOsBackedEncryptionAvailable(withBackend(undefined), "darwin"), true);
});

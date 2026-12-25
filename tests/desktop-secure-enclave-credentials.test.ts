import assert from "node:assert/strict";
import test from "node:test";
import { createDesktopCredentialEncryption } from "../packages/desktop/src/main/desktopCredentialEncryption.ts";
import { SECURE_ENCLAVE_WRAP_ENV } from "../packages/desktop/src/main/desktopSecureEnclave.ts";

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(`legacy:${value}`),
  decryptString: (bytes: Buffer) => {
    const stored = bytes.toString();
    if (!stored.startsWith("legacy:")) throw new Error("Invalid fixture");
    return stored.slice("legacy:".length);
  },
};
const keychain = { ORVLET_CREDENTIAL_STORE: "keychain" };
const options = { safeStorage, whenReady: async () => {}, platform: "darwin" as const };

test("opt-in wraps new safeStorage ciphertext and can still read existing entries", async () => {
  const legacy = createDesktopCredentialEncryption({ ...options, env: keychain });
  const original = await legacy.encrypt("old");
  let wraps = 0;
  const hardware = {
    async wrap(input: Buffer) {
      wraps++;
      assert.equal(input.toString(), "legacy:new");
      return Buffer.from("envelope");
    },
    async unwrap(input: Buffer) {
      assert.equal(input.toString(), "envelope");
      return Buffer.from("legacy:new");
    },
  };
  const enabled = createDesktopCredentialEncryption({ ...options, hardware, env: { ...keychain, [SECURE_ENCLAVE_WRAP_ENV]: "1" } });
  assert.equal(await enabled.decrypt(original), "old");
  const encrypted = await enabled.encrypt("new");
  assert.match(encrypted, /^secure-enclave:v1:/u);
  assert.equal(wraps, 1);
  const disabled = createDesktopCredentialEncryption({ ...options, hardware, env: keychain });
  assert.equal(await disabled.decrypt(encrypted), "new");
  assert.equal(await disabled.encrypt("old"), original);
  await assert.rejects(legacy.decrypt(encrypted), /credential storage is unavailable/u);
});

test("hardware failures cannot emit a downgraded record or fall through to safeStorage", async () => {
  const hardware = {
    async wrap() { throw new Error("native fixture"); },
    async unwrap() { throw new Error("native fixture"); },
  };
  const encryption = createDesktopCredentialEncryption({
    ...options, hardware, env: { ...keychain, [SECURE_ENCLAVE_WRAP_ENV]: "1" },
  });
  await assert.rejects(encryption.encrypt("new"), /credential storage is unavailable/u);
  const encoded = Buffer.from("legacy:secret").toString("base64");
  await assert.rejects(encryption.decrypt(`secure-enclave:v1:${encoded}`), /credential storage is unavailable/u);
});

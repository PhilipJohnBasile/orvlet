import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, platform, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOrvletCredentialCipher } from "../apps/orvlet-cli/packages/adapters/src/auth/credential-cipher.ts";
import {
  createSharedOrvletCredentialStore,
  loadSharedOrvletCredentialSync,
} from "../apps/orvlet-cli/packages/adapters/src/auth/shared-credentials.ts";

const plaintext = "synthetic-legacy-credential";

function legacyCiphertext(secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(secret).digest(), iv);
  const bytes = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return `enc:v1:${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${bytes.toString("base64url")}`;
}

test("the compatibility cipher reads historical values without granting write capability", () => {
  const secret = "synthetic-legacy-key";
  const cipher = createOrvletCredentialCipher({ env: { ORVLET_CREDENTIAL_SECRET: secret } });
  assert.equal(cipher.decrypt(legacyCiphertext(secret)), plaintext);
  assert.equal(cipher.decrypt(plaintext), plaintext);
  assert.throws(() => cipher.encrypt("synthetic-new-value"), /OS-backed credential store/);
});

test("the historical fallback is retained for decryption only", () => {
  let username = "unknown";
  try {
    username = userInfo().username;
  } catch {
    /* Match the historical fallback. */
  }
  const legacySecret = `orvlet-credential-fallback:${platform()}:${homedir()}:${username}`;
  const cipher = createOrvletCredentialCipher({ env: {} });
  assert.equal(cipher.decrypt(legacyCiphertext(legacySecret)), plaintext);
  assert.throws(() => cipher.encrypt("synthetic-new-value"), /OS-backed credential store/);
});

test("records written with the pre-rename machine key stay readable", () => {
  let username = "unknown";
  try {
    username = userInfo().username;
  } catch {
    /* Match the historical fallback. */
  }
  const preRenameSecret = `zcode-credential-fallback:${platform()}:${homedir()}:${username}`;
  const cipher = createOrvletCredentialCipher({ env: {} });
  assert.equal(cipher.decrypt(legacyCiphertext(preRenameSecret)), plaintext);
  // A configured secret is tried first, the machine keys after it.
  const configured = createOrvletCredentialCipher({ env: { ORVLET_CREDENTIAL_SECRET: "synthetic-other-key" } });
  assert.equal(configured.decrypt(legacyCiphertext(preRenameSecret)), plaintext);
  assert.throws(() => cipher.decrypt(legacyCiphertext("synthetic-unrelated-key")), /key mismatch/);
});

for (const value of [
  "enc:os:v1:synthetic-ciphertext",
  "enc:v2:synthetic-ciphertext",
  "enc:unknown",
]) {
  test(`the compatibility cipher rejects unsupported envelope ${value.split(":", 3).join(":")}`, () => {
    const cipher = createOrvletCredentialCipher({ env: {} });
    assert.throws(
      () => cipher.decrypt(value),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /unsupported credential format/);
        assert.equal(error.message.includes(value), false);
        return true;
      },
    );
  });
}

test("failed single, bulk and replacement writes leave every original byte intact", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-cli-credential-write-"));
  const filePath = join(directory, "credentials.json");
  const original =
    '{\n  "mcp:existing": "synthetic-old-token",\n  "provider:existing": "enc:os:v1:synthetic-ciphertext"\n}\n';
  try {
    await writeFile(filePath, original);
    const store = createSharedOrvletCredentialStore({ filePath, env: {} });
    for (const operation of [
      () => store.save("mcp:new", "synthetic-new-token"),
      () =>
        store.saveMany({ "mcp:new": "synthetic-new-token", "mcp:other": "synthetic-other-token" }),
      () => store.saveReplacing("mcp:new", "synthetic-new-token", ["mcp:existing"]),
    ]) {
      await assert.rejects(operation(), /OS-backed credential store/);
      assert.equal(await readFile(filePath, "utf8"), original);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("unsupported ciphertext never leaves shared reads or guarded mutations as a token", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-cli-credential-read-"));
  const filePath = join(directory, "credentials.json");
  const original = '{ "mcp:token": "enc:os:v1:synthetic-ciphertext", "unrelated": "preserved" }\n';
  try {
    await writeFile(filePath, original);
    const store = createSharedOrvletCredentialStore({ filePath, env: {} });
    for (const operation of [
      () => store.load("mcp:token"),
      () => store.loadMany(["unrelated", "mcp:token"]),
      () => store.deleteIfValue("mcp:token", "enc:os:v1:synthetic-ciphertext"),
      () =>
        store.deleteIfValues({
          unrelated: "preserved",
          "mcp:token": "enc:os:v1:synthetic-ciphertext",
        }),
      () =>
        store.deleteManyIfValue("mcp:token", "enc:os:v1:synthetic-ciphertext", [
          "mcp:token",
          "unrelated",
        ]),
    ]) {
      await assert.rejects(operation(), /unsupported credential format/);
      assert.equal(await readFile(filePath, "utf8"), original);
    }
    assert.equal(loadSharedOrvletCredentialSync("mcp:token", { filePath, env: {} }), undefined);
    assert.equal(await readFile(filePath, "utf8"), original);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy shared reads retain their original records without automatic rewrites", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-cli-credential-legacy-"));
  const filePath = join(directory, "credentials.json");
  const secret = "synthetic-legacy-key";
  const original = JSON.stringify(
    { "mcp:token": legacyCiphertext(secret), unrelated: "preserved" },
    null,
    4,
  );
  try {
    await writeFile(filePath, original);
    const env = { ORVLET_CREDENTIAL_SECRET: secret };
    const store = createSharedOrvletCredentialStore({ filePath, env });
    assert.equal(await store.load("mcp:token"), plaintext);
    assert.deepEqual(await store.loadMany(["mcp:token", "missing"]), {
      "mcp:token": plaintext,
      missing: null,
    });
    assert.equal(loadSharedOrvletCredentialSync("mcp:token", { filePath, env }), plaintext);
    assert.equal(await readFile(filePath, "utf8"), original);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

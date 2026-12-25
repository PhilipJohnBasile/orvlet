// Rows 3128 and 3201: a credential-store value that is an `op://` reference is resolved by the Host through
// the user's own `op` CLI (a stand-in executable here, the external boundary); the Settings window reads
// the stored reference, never the secret; failures behave as unset; Refresh asks again.
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { createCredentialService, createRendererCredentialService } from "../src/credential/credentialService.ts";
import type { CredentialEncryptionPort } from "../src/credential/credentialEncryption.ts";

function aesPort(): CredentialEncryptionPort {
  const key = randomBytes(32);
  return {
    async encrypt(plaintext) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const bytes = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64");
    },
    async decrypt(ciphertext) {
      const value = Buffer.from(ciphertext, "base64");
      const decipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
      decipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString();
    },
  } as CredentialEncryptionPort;
}

test("the Host resolves op:// credentials; the renderer sees the reference; unresolvable is unset; Refresh asks again", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-secret-refs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  await import("node:fs/promises").then((fs) => fs.mkdir(bin));
  const counter = join(dir, "count.txt");
  const valueFile = join(dir, "value.txt");
  await writeFile(valueFile, "first-secret");
  await writeFile(join(bin, "op"), `#!/bin/sh\necho x >> "${counter}"\nfor last; do :; done\ncase "$last" in *missing) exit 1;; esac\nprintf '%s' "$(cat "${valueFile}")"\n`);
  await chmod(join(bin, "op"), 0o755);
  const saved = { path: process.env.PATH, home: process.env.ORVLET_DESKTOP_HOME_DIR };
  process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
  process.env.ORVLET_DESKTOP_HOME_DIR = dir;
  t.after(() => {
    process.env.PATH = saved.path;
    if (saved.home === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = saved.home;
  });

  const encryption = aesPort();
  const host = createCredentialService({ filePath: join(dir, "credentials.json"), encryption, resolveSecretReferences: true });
  const renderer = createRendererCredentialService(host);
  await host.save("my-key", "op://Private/OpenAI/credential");
  await host.save("plain-key", "literal-value");
  await host.save("gone-key", "op://Private/Gone/missing");

  assert.equal(await host.load("my-key"), "first-secret", "the Host reads the referenced secret");
  assert.equal(await host.load("plain-key"), "literal-value", "a literal passes through (control)");
  assert.equal(await renderer.load("my-key"), "op://Private/OpenAI/credential", "the window reads the reference, never the secret");
  assert.equal(await host.loadStored?.("my-key"), "op://Private/OpenAI/credential");
  assert.equal(await host.load("gone-key"), null, "a failing lookup behaves as unset");
  assert.doesNotMatch(await readFile(join(dir, "credentials.json"), "utf8"), /first-secret/u, "the secret is never written to the store");

  const lookups = async () => (await readFile(counter, "utf8")).trim().split("\n").length;
  const before = await lookups();
  assert.equal(await host.load("my-key"), "first-secret");
  assert.equal(await lookups(), before, "cached until Refresh");
  await writeFile(valueFile, "second-secret");
  assert.equal(await host.load("my-key"), "first-secret", "still the cached value");
  await host.refreshSecretReferences?.();
  assert.equal(await host.load("my-key"), "second-secret", "Refresh asks 1Password again");
  assert.equal(await host.testSecretReference?.("op://Private/OpenAI/credential"), true);
  assert.equal(await host.testSecretReference?.("op://Private/Gone/missing"), false);
  assert.equal(await host.testSecretReference?.("not-a-reference"), false);

  // Without the option (a service the window can reach) nothing is resolved.
  const plain = createCredentialService({ filePath: join(dir, "credentials.json"), encryption });
  assert.equal(await plain.load("my-key"), "op://Private/OpenAI/credential");

  // Wave 1E: live pre-save verification returns crisp pass/fail diagnostics with zero plaintext leakage.
  await writeFile(valueFile, "live-third-secret");
  const cachedCheck = await renderer.verifySecretReference?.("op://Private/OpenAI/credential", { fresh: false });
  assert.equal(cachedCheck?.ok, true);
  assert.equal(JSON.stringify(cachedCheck).includes("second-secret"), false, "never leaks cached plaintext");
  assert.equal(JSON.stringify(cachedCheck).includes("live-third-secret"), false, "never leaks live plaintext");

  const freshCheck = await renderer.verifySecretReference?.("op://Private/OpenAI/credential", { fresh: true });
  assert.equal(freshCheck?.ok, true);
  assert.equal(freshCheck?.kind, "onepassword");
  assert.match(freshCheck?.message ?? "", /Resolved\./u);
  assert.equal(JSON.stringify(freshCheck).includes("live-third-secret"), false, "never leaks live plaintext");
  assert.equal(await host.load("my-key"), "live-third-secret", "fresh verify updated the in-memory cache");

  await writeFile(valueFile, "   ");
  const emptyCheck = await renderer.verifySecretReference?.("op://Private/OpenAI/credential", { fresh: true });
  assert.equal(emptyCheck?.ok, false);
  assert.equal(emptyCheck && !emptyCheck.ok ? emptyCheck.code : undefined, "empty_value");

  const missingCheck = await renderer.verifySecretReference?.("op://Private/Gone/missing", { fresh: true });
  assert.equal(missingCheck?.ok, false);
  assert.equal(missingCheck && !missingCheck.ok ? missingCheck.code : undefined, "unresolved");

  const syntaxCheck = await renderer.verifySecretReference?.("op://bad");
  assert.equal(syntaxCheck?.ok, false);
  assert.equal(syntaxCheck && !syntaxCheck.ok ? syntaxCheck.code : undefined, "invalid_syntax");

  const nonRefCheck = await renderer.verifySecretReference?.("literal-token");
  assert.equal(nonRefCheck?.ok, false);
  assert.equal(nonRefCheck && !nonRefCheck.ok ? nonRefCheck.code : undefined, "invalid_syntax");

  // Missing `op` CLI reports provider_unavailable cleanly.
  process.env.PATH = join(dir, "empty-path");
  const unavailableCheck = await renderer.verifySecretReference?.("op://Private/OpenAI/credential", { fresh: true });
  assert.equal(unavailableCheck?.ok, false);
  assert.equal(unavailableCheck && !unavailableCheck.ok ? unavailableCheck.code : undefined, "provider_unavailable");
});

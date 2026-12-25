// Run with: pnpm exec tsx --test packages/services/test/commandSecretReferences.row3201.test.ts
// Row 3201 (specs/secret-providers.md): a command secret provider is resolved by the Host, the window
// keeps the reference, a failure is unset, and Refresh asks the provider again.
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("row 3201: a command provider resolves cmd:// references; the renderer sees the reference; Refresh asks again", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-command-refs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const command = join(dir, "vault");
  const valueFile = join(dir, "value.txt");
  await writeFile(valueFile, "first-command-secret");
  await writeFile(command, `#!/bin/sh\n[ "$1" = read ] || exit 2\ncase "$2" in *missing) exit 1;; esac\nprintf '%s' "$(cat "${valueFile}")"\n`);
  await chmod(command, 0o755);
  await mkdir(join(dir, ".orvlet", "v2"), { recursive: true });
  await writeFile(join(dir, ".orvlet", "v2", "setting.json"), JSON.stringify({
    secretProviders: [{ id: "vault", kind: "command", label: "My vault", command }],
  }));

  const saved = { home: process.env.ORVLET_DESKTOP_HOME_DIR };
  process.env.ORVLET_DESKTOP_HOME_DIR = dir;
  t.after(() => {
    if (saved.home === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = saved.home;
  });

  const encryption = aesPort();
  const host = createCredentialService({ filePath: join(dir, "credentials.json"), encryption, resolveSecretReferences: true });
  const renderer = createRendererCredentialService(host);
  await host.save("command-key", "cmd://vault/team/openai");
  await host.save("missing-key", "cmd://vault/team/missing");
  await host.save("unknown-key", "cmd://unknown/team/openai");

  assert.equal(await host.load("command-key"), "first-command-secret");
  assert.equal(await renderer.load("command-key"), "cmd://vault/team/openai", "the window reads the reference, never the secret");
  assert.equal(await host.load("missing-key"), null, "a failing command is unset");
  assert.equal(await host.load("unknown-key"), null, "an unknown provider is unset");
  assert.doesNotMatch(await readFile(join(dir, "credentials.json"), "utf8"), /first-command-secret/u, "the secret is never written to the store");

  await writeFile(valueFile, "second-command-secret");
  assert.equal(await host.load("command-key"), "first-command-secret", "cached until Refresh");
  await host.refreshSecretReferences?.();
  assert.equal(await host.load("command-key"), "second-command-secret", "Refresh asks the command again");
  assert.equal(await host.testSecretReference?.("cmd://vault/team/openai"), true);
  assert.equal(await host.testSecretReference?.("cmd://vault/team/missing"), false);
  assert.equal(await host.testSecretReference?.("cmd://unknown/team/openai"), false);

  // Wave 1E: verifySecretReference diagnostics for cmd:// providers without plaintext leakage.
  const okDiag = await renderer.verifySecretReference?.("cmd://vault/team/openai");
  assert.equal(okDiag?.ok, true);
  assert.equal(okDiag?.kind, "command");
  assert.equal(okDiag?.providerId, "vault");
  assert.equal(okDiag?.providerLabel, "My vault");
  assert.equal(JSON.stringify(okDiag).includes("second-command-secret"), false, "never leaks secret plaintext");

  const missingDiag = await renderer.verifySecretReference?.("cmd://vault/team/missing");
  assert.equal(missingDiag?.ok, false);
  assert.equal(missingDiag && !missingDiag.ok ? missingDiag.code : undefined, "unresolved");

  const unconfiguredDiag = await renderer.verifySecretReference?.("cmd://unknown/team/openai");
  assert.equal(unconfiguredDiag?.ok, false);
  assert.equal(unconfiguredDiag && !unconfiguredDiag.ok ? unconfiguredDiag.code : undefined, "provider_not_configured");

  const badSyntaxDiag = await renderer.verifySecretReference?.("cmd://vault/");
  assert.equal(badSyntaxDiag?.ok, false);
  assert.equal(badSyntaxDiag && !badSyntaxDiag.ok ? badSyntaxDiag.code : undefined, "invalid_syntax");

  await writeFile(valueFile, "\n");
  const emptyDiag = await renderer.verifySecretReference?.("cmd://vault/team/openai");
  assert.equal(emptyDiag?.ok, false);
  assert.equal(emptyDiag && !emptyDiag.ok ? emptyDiag.code : undefined, "empty_value");

  await writeFile(
    join(dir, ".orvlet", "v2", "setting.json"),
    JSON.stringify({
      secretProviders: [{ id: "broken", kind: "command", label: "Broken vault", command: join(dir, "missing-bin") }],
    }),
  );
  const unavailableDiag = await renderer.verifySecretReference?.("cmd://broken/team/openai");
  assert.equal(unavailableDiag?.ok, false);
  assert.equal(unavailableDiag && !unavailableDiag.ok ? unavailableDiag.code : undefined, "provider_unavailable");
});

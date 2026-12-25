// Run with: pnpm exec tsx --test tests/sandboxCertificateAuthority.row2710.test.ts
// Row 2710: the sandbox certificate authority can be created, installed into a keychain, rotated
// (new key and certificate) and have its trust removed, while the certificate and key stay on disk.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { X509Certificate } from "node:crypto";
import { createSandboxCertificateAuthorityAccess } from "../packages/services/src/system/sandboxCertificateAuthority.ts";

const run = promisify(execFile);

async function withKeychain(t: TestContext): Promise<{ directory: string; keychain: string; restore: () => Promise<void> }> {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-sandbox-ca-"));
  const keychain = join(directory, "fixture.keychain-db");
  await run("/usr/bin/security", ["create-keychain", "-p", "fixture-pass", keychain]);
  await run("/usr/bin/security", ["unlock-keychain", "-p", "fixture-pass", keychain]);
  t.after(async () => {
    await run("/usr/bin/security", ["delete-keychain", keychain]).catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  });
  return {
    directory: join(directory, "ca"),
    keychain,
    restore: async () => undefined,
  };
}

test("install, rotate, remove and fail-closed refusal for the sandbox CA using real openssl generation", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-sandbox-ca-unit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keychain = join(directory, "fixture.keychain-db");
  const trustedPems = new Set<string>();
  const recordedCommands: string[][] = [];
  let refuseInstall = false;

  const ca = createSandboxCertificateAuthorityAccess({
    directory: join(directory, "ca"),
    keychainPath: keychain,
    platform: "darwin",
    execSecurity: async (args) => {
      recordedCommands.push(args);
      const command = args[0];
      if (command === "add-trusted-cert") {
        if (refuseInstall) return { ok: false, stdout: "", stderr: "User canceled." };
        const pem = await readFile(args[args.length - 1]!, "utf8");
        trustedPems.add(pem);
        return { ok: true, stdout: "", stderr: "" };
      }
      if (command === "verify-cert") {
        const pem = await readFile(args[args.indexOf("-c") + 1]!, "utf8");
        return trustedPems.has(pem)
          ? { ok: true, stdout: "...certificate verification successful.", stderr: "" }
          : { ok: false, stdout: "", stderr: "CSSMERR_TP_NOT_TRUSTED" };
      }
      if (command === "find-certificate") {
        return { ok: true, stdout: [...trustedPems].join("\n"), stderr: "" };
      }
      if (command === "remove-trusted-cert") {
        const pem = await readFile(args[args.length - 1]!, "utf8");
        trustedPems.delete(pem);
        return { ok: true, stdout: "", stderr: "" };
      }
      return { ok: false, stdout: "", stderr: `unexpected command: ${command}` };
    },
  });

  assert.equal((await ca.getStatus()).state, "absent");

  const installed = await ca.install();
  assert.equal(installed.status.state, "trusted", installed.message);
  assert.equal(installed.changed, true);
  assert.match(installed.status.fingerprintSha256 ?? "", /^[0-9a-f]{64}$/u);
  const firstPem = await readFile(join(directory, "ca", "ca.pem"), "utf8");
  const first = new X509Certificate(firstPem);
  assert.equal(first.ca, true);
  assert.match(first.subject, /CN=Orvlet Sandbox CA/u);
  const keyMode = (await stat(join(directory, "ca", "ca.key"))).mode & 0o777;
  assert.equal(keyMode & 0o077, 0, "the private key is not group- or world-readable");

  const rotated = await ca.rotate();
  assert.equal(rotated.status.state, "trusted", rotated.message);
  const secondPem = await readFile(join(directory, "ca", "ca.pem"), "utf8");
  assert.notEqual(secondPem, firstPem);
  assert.notEqual(rotated.status.fingerprintSha256, installed.status.fingerprintSha256);

  const removed = await ca.remove();
  assert.equal(removed.status.trusted, false);
  assert.equal(removed.status.state, "present");
  assert.equal(removed.changed, true);
  const keyStillThere = await stat(join(directory, "ca", "ca.key"));
  assert.ok(keyStillThere.isFile(), "removing trust keeps the stored key and certificate");

  // Refused keychain trust never claims trusted state.
  refuseInstall = true;
  const refused = await ca.install();
  assert.equal(refused.status.state, "present");
  assert.equal(refused.status.trusted, false);
  assert.equal(refused.changed, false);
  assert.match(refused.message ?? "", /User canceled/u);

  // Installing again trusts the same stored certificate.
  refuseInstall = false;
  const again = await ca.install();
  assert.equal(again.status.state, "trusted", again.message);
  assert.equal(again.status.fingerprintSha256, rotated.status.fingerprintSha256);
  assert.ok(recordedCommands.some((args) => args[0] === "add-trusted-cert" && args.includes(keychain)));
});

test("live macOS keychain trust: install, rotate and remove trust for the sandbox CA", async (t) => {
  if (process.platform !== "darwin") return t.skip("macOS keychain trust");
  if (process.env.ORVLET_TEST_MACOS_KEYCHAIN_INTERACTIVE !== "1") {
    return t.skip("requires interactive macOS Keychain authorization prompt (set ORVLET_TEST_MACOS_KEYCHAIN_INTERACTIVE=1)");
  }
  const fixture = await withKeychain(t);
  const ca = createSandboxCertificateAuthorityAccess({
    directory: fixture.directory,
    keychainPath: fixture.keychain,
    platform: "darwin",
  });
  assert.equal((await ca.getStatus()).state, "absent");

  const installed = await ca.install();
  assert.equal(installed.status.state, "trusted", installed.message);
  assert.equal(installed.changed, true);
  assert.match(installed.status.fingerprintSha256 ?? "", /^[0-9a-f]{64}$/u);
  const firstPem = await readFile(join(fixture.directory, "ca.pem"), "utf8");
  const first = new X509Certificate(firstPem);
  assert.equal(first.ca, true);
  assert.match(first.subject, /CN=Orvlet Sandbox CA/u);
  const keyMode = (await stat(join(fixture.directory, "ca.key"))).mode & 0o777;
  assert.equal(keyMode & 0o077, 0, "the private key is not group- or world-readable");

  // Rotate: a new key and certificate, trust restored, and the old fingerprint is gone.
  const rotated = await ca.rotate();
  assert.equal(rotated.status.state, "trusted", rotated.message);
  const secondPem = await readFile(join(fixture.directory, "ca.pem"), "utf8");
  assert.notEqual(secondPem, firstPem);
  assert.notEqual(rotated.status.fingerprintSha256, installed.status.fingerprintSha256);

  const removed = await ca.remove();
  assert.equal(removed.status.trusted, false);
  assert.equal(removed.changed, true);
  const keyStillThere = await stat(join(fixture.directory, "ca.key"));
  assert.ok(keyStillThere.isFile(), "removing trust keeps the stored key and certificate");

  // Installing again trusts the same stored certificate.
  const again = await ca.install();
  assert.equal(again.status.state, "trusted", again.message);
  assert.equal(again.status.fingerprintSha256, rotated.status.fingerprintSha256);
});

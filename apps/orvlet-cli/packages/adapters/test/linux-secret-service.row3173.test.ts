import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createLinuxSecretServiceBackend, resolveServiceKeychainBackend } from "../src/auth/linux-secret-service.ts";
import { createKeychainCredentialCipher, resolveKeychainBackend, resolveCredentialKeyBackend } from "../src/auth/keychain-cipher.ts";
const service = "Orvlet CLI credentials";
const account = "credential-key-v1";
async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const home = await mkdtemp(join(tmpdir(), "row3173-secret-native-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const runtimeDirectory = join(home, "runtime"); const native = join(home, "secret-service-fixture");
  await mkdir(runtimeDirectory, { mode: 0o700 }); await mkdir(native);
  await writeFile(join(native, "mode"), "available");
  const env = { HOME: home, PATH: process.env.PATH, ORVLET_ENV: "test" };
  const options = { env, runtimeDirectory, python: resolve("tests/fixtures/linux-secret-service.row3173/python") };
  return { home, native, options, backend: createLinuxSecretServiceBackend(options) };
}
test("native API empty is distinct from missing, locked, missing collection and unreadable items", async t => {
  const f = await fixture(t);
  assert.equal(await f.backend.read(service, account), null);
  for (const mode of ["missing", "locked", "no-collection"]) {
    await writeFile(join(f.native, "mode"), mode);
    await assert.rejects(f.backend.read(service, account), /unavailable or locked/);
    await assert.rejects(f.backend.create(service, account, Buffer.alloc(32, 7).toString("base64")), /unavailable or locked/);
  }
  await assert.rejects(readFile(join(f.native, "items.json")));
});
test("cross-process native create races converge without overwriting; keys never enter argv", async t => {
  const f = await fixture(t);
  const ciphers = Array.from({ length: 8 }, () => createKeychainCredentialCipher({ backend: createLinuxSecretServiceBackend(f.options), env: f.options.env }));
  const outcomes = await Promise.allSettled(ciphers.map((cipher, i) => cipher.encrypt(`fixture-${i}`)));
  const values = outcomes.map(outcome => { assert.equal(outcome.status, "fulfilled"); return (outcome as PromiseFulfilledResult<string>).value; });
  const reader = createKeychainCredentialCipher({ backend: f.backend, env: f.options.env });
  for (let i = 0; i < values.length; i++) assert.equal(await reader.decrypt(values[i]!), `fixture-${i}`);
  assert.equal((await readFile(join(f.native, "creates"), "utf8")).trim().split("\n").length, 1);
  const before = await readFile(join(f.native, "items.json"), "utf8");
  const key = JSON.parse(before)[0].value as string;
  await f.backend.create(service, account, Buffer.alloc(32, 9).toString("base64"));
  assert.equal(await readFile(join(f.native, "items.json"), "utf8"), before);
  assert.ok(!(await readFile(join(f.native, "argv.json"), "utf8")).includes(key));
});
test("ambiguous and unreadable native records remain untouched", async t => {
  const f = await fixture(t);
  const attrs = { service, account };
  for (const rows of [[{ attrs, value: "" }], [{ attrs, value: "one" }, { attrs, value: "two" }]]) {
    const before = JSON.stringify(rows); await writeFile(join(f.native, "items.json"), before);
    await assert.rejects(f.backend.read(service, account), /unavailable or locked/);
    await assert.rejects(f.backend.create(service, account, Buffer.alloc(32, 3).toString("base64")), /unavailable or locked/);
    assert.equal(await readFile(join(f.native, "items.json"), "utf8"), before);
  }
});
test("native child timeout is bounded and does not return secret/error output", async t => {
  const f = await fixture(t); await writeFile(join(f.native, "mode"), "hang");
  const start = Date.now();
  await assert.rejects(createLinuxSecretServiceBackend({ ...f.options, timeoutMs: 2_000 }).read(service, account), /unavailable or locked/);
  assert.ok(Date.now() - start < 15_000);
  const pid = Number(await readFile(join(f.native, "hang-pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
});
test("unsafe lock inode cannot cause a replacement or write outside the runtime directory", async t => {
  const f = await fixture(t); const target = join(f.home, "keep"); await writeFile(target, "untouched");
  await symlink(target, join(f.options.runtimeDirectory, "orvlet-service-credential-key.lock"));
  await assert.rejects(f.backend.create(service, account, Buffer.alloc(32, 2).toString("base64")), /unavailable or locked/);
  assert.equal(await readFile(target, "utf8"), "untouched");
  await assert.rejects(readFile(join(f.native, "items.json")));
});
test("service native selection does not change ordinary CLI Linux auto/encrypted-file key selection", async t => {
  const f = await fixture(t);
  assert.equal(resolveKeychainBackend({ ORVLET_ENV: "production" }, "linux"), undefined);
  assert.ok(resolveServiceKeychainBackend({ ORVLET_ENV: "production" }, "linux"));
  const env = { ...f.options.env, ORVLET_DATA_BASE_DIR: f.home, ORVLET_CREDENTIAL_STORE: "encrypted-file", ORVLET_CREDENTIAL_PASSPHRASE: "fixture-only-passphrase" };
  const cipher = createKeychainCredentialCipher({ backend: resolveCredentialKeyBackend(env, "linux"), env });
  const sealed = await cipher.encrypt("existing-cli-fixture");
  // A service native key is independent of the existing CLI encrypted-file key.
  await f.backend.create(service, account, Buffer.alloc(32, 8).toString("base64"));
  const autoEnv = { ...env, ORVLET_CREDENTIAL_STORE: "auto" };
  const auto = createKeychainCredentialCipher({ backend: resolveCredentialKeyBackend(autoEnv, "linux"), env: autoEnv });
  assert.equal(await auto.decrypt(sealed), "existing-cli-fixture");
});

// The native helper adapter uses a minimal process environment and validates every returned key.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createSecureEnclaveNativeHelper } from "../packages/desktop/src/main/sshSecureEnclave/nativeHelper.ts";

test("native helper subprocess keeps the caller agent environment private and validates public results", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-se-helper-v153-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executablePath = join(directory, "fake-helper");
  const point = Buffer.alloc(65, 0x5a);
  point[0] = 4;
  const id = "app.orvlet.ssh.secureenclave.00000000-0000-0000-0000-000000000001";
  const identity = { id, publicKey: point.toString("base64"), comment: "orvlet-secure-enclave:fixture" };
  const signature = Buffer.from([0x30, 0x06, 0x02, 0x01, 1, 0x02, 0x01, 1]).toString("base64");
  const script = [
    "#!/bin/sh",
    "request=$(cat)",
    'if [ -n "$ROW_1155_HELPER_SENTINEL" ]; then exit 9; fi',
    'case "$request" in',
    `  *list*) printf '%s\\n' '${JSON.stringify({ ok: true, identities: [identity] })}' ;;`,
    `  *generate*) printf '%s\\n' '${JSON.stringify({ ok: true, identity })}' ;;`,
    `  *sign*) printf '%s\\n' '${JSON.stringify({ ok: true, signature })}' ;;`,
    "  *) exit 2 ;;",
    "esac",
    "",
  ].join("\n");
  await writeFile(executablePath, script, { mode: 0o700 });
  await chmod(executablePath, 0o700);

  const prior = process.env.ROW_1155_HELPER_SENTINEL;
  process.env.ROW_1155_HELPER_SENTINEL = "must-not-reach-helper";
  const helper = createSecureEnclaveNativeHelper({ executablePath, keyDirectory: join(directory, "keys"), timeoutMs: 2_000 });
  t.after(async () => {
    await helper.close();
    if (prior === undefined) delete process.env.ROW_1155_HELPER_SENTINEL;
    else process.env.ROW_1155_HELPER_SENTINEL = prior;
  });

  assert.deepEqual(await helper.list(), [{ id, publicKey: point, comment: identity.comment }]);
  assert.deepEqual(await helper.generate(), { id, publicKey: point, comment: identity.comment });
  assert.deepEqual(await helper.sign(id, Buffer.from("signed input")), Buffer.from([0x30, 0x06, 0x02, 0x01, 1, 0x02, 0x01, 1]));
});

test("native helper sends the key folder, maps failure codes to English and passes only the named extra variables", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-se-helper-codes-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executablePath = join(directory, "fake-helper");
  const seen = join(directory, "seen");
  await writeFile(
    executablePath,
    [
      "#!/bin/sh",
      `cat > '${seen}'`,
      `printf '%s' "$ORVLET_SSH_SECURE_ENCLAVE_TESTKIT_AUTH" > '${seen}.env'`,
      `case "$(cat '${seen}')" in`,
      `  *availability*) printf '%s\\n' '{"ok":true,"secureEnclave":true,"biometry":false}' ;;`,
      `  *sign*) printf '%s\\n' '{"ok":false,"code":"authentication_cancelled"}'; exit 1 ;;`,
      `  *) printf '%s\\n' '{"ok":false,"code":"something_new"}'; exit 1 ;;`,
      "esac",
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  const keyDirectory = join(directory, "keys");
  const helper = createSecureEnclaveNativeHelper({ executablePath, keyDirectory, timeoutMs: 2_000, extraEnv: () => ({ ORVLET_SSH_SECURE_ENCLAVE_TESTKIT_AUTH: "deny" }) });
  t.after(() => helper.close());
  assert.deepEqual(await helper.availability!(), { secureEnclave: true, biometry: false });
  const request = JSON.parse(await readFile(seen, "utf8"));
  assert.deepEqual(request, { op: "availability", keyDir: keyDirectory });
  assert.equal(await readFile(`${seen}.env`, "utf8"), "deny");
  await assert.rejects(helper.sign("app.orvlet.ssh.secureenclave.00000000-0000-0000-0000-000000000001", Buffer.from("x")), /Touch ID was cancelled; nothing was signed\./u);
  await assert.rejects(helper.list(), /^Error: The Secure Enclave helper failed\.$/u);
  assert.throws(() => createSecureEnclaveNativeHelper({ executablePath, keyDirectory: "relative/keys" }), /absolute/u);
});

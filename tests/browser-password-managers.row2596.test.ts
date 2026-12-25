// Run with: pnpm exec tsx --test tests/browser-password-managers.row2596.test.ts
// specs/browser-password-manager-signin.md (row 2596) with a fake `op` executable on disposable temp state.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createOnePasswordSource,
  createPasswordManagerRegistry,
  findOnePasswordCli,
  PasswordManagerChoice,
} from "../packages/desktop/src/main/browserView/browserPasswordManagers.ts";
import { passwordTargetOf } from "../packages/desktop/src/main/browserView/browserSavedPasswords.ts";

const ORIGIN = "https://bank.example";
const target = passwordTargetOf(ORIGIN)!;

async function fakeOp() {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-op-"));
  const log = join(dir, "log");
  const flag = join(dir, "approved");
  const exe = join(dir, "op");
  await writeFile(exe, `#!/bin/sh
echo "$* | env: $(env | grep '^OP_' | cut -d= -f1 | tr '\\n' ',')" >> "${log}"
if [ "$1 $2" = "item list" ]; then cat <<'JSON'
[{"id":"a","additional_information":"alice","urls":[{"href":"${ORIGIN}/login"}]},
 {"id":"b","additional_information":"bob","urls":[{"href":"https://bank.example:8443/"}]},
 {"id":"c","additional_information":"carol","urls":[{"href":"http://bank.example/"}]},
 {"id":"d","additional_information":"dave","urls":[{"href":"https://evil.example/"}]},
 {"id":"e","urls":[{"href":"${ORIGIN}/"}]}]
JSON
exit 0; fi
if [ "$1 $2" = "item get" ]; then [ -f "${flag}" ] || exit 1; printf 'p@ss word\\n'; exit 0; fi
exit 2
`);
  await chmod(exe, 0o755);
  return { dir, log, flag, exe, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test("lists only logins whose saved URL has exactly the page's origin", async () => {
  const op = await fakeOp();
  try {
    const source = createOnePasswordSource({ executable: op.exe, home: op.dir });
    assert.deepEqual(await source.accounts(target), ["alice"], "other port, scheme, host and nameless entries are not offered");
  } finally {
    await op.cleanup();
  }
});

test("the manager's approval gates the password; a refusal returns denied; no OP_* variable is forwarded", async () => {
  const op = await fakeOp();
  const previous = process.env.OP_SERVICE_ACCOUNT_TOKEN;
  process.env.OP_SERVICE_ACCOUNT_TOKEN = "must-not-forward";
  try {
    const source = createOnePasswordSource({ executable: op.exe, home: op.dir });
    assert.deepEqual(await source.password(target, "alice"), { ok: false, reason: "denied" });
    await writeFile(op.flag, "ok");
    assert.deepEqual(await source.password(target, "alice"), { ok: true, value: "p@ss word" });
    assert.deepEqual(await source.password(target, "mallory"), { ok: false, reason: "not_found" });
    const log = await readFile(op.log, "utf8");
    assert.ok(!log.includes("OP_SERVICE_ACCOUNT_TOKEN") && !log.includes("must-not-forward"));
    assert.ok(!log.includes("p@ss"), "the CLI log never holds the password");
  } finally {
    if (previous === undefined) delete process.env.OP_SERVICE_ACCOUNT_TOKEN;
    else process.env.OP_SERVICE_ACCOUNT_TOKEN = previous;
    await op.cleanup();
  }
});

test("a prompt nobody answers times out as unavailable and a missing CLI offers nothing", async () => {
  const op = await fakeOp();
  try {
    await writeFile(op.exe, "#!/bin/sh\nsleep 5\n");
    const slow = createOnePasswordSource({ executable: op.exe, home: op.dir, listTimeoutMs: 200, approvalTimeoutMs: 200 });
    assert.deepEqual(await slow.accounts(target), []);
    assert.deepEqual(await slow.password(target, "alice"), { ok: false, reason: "unavailable" });
    const missing = createOnePasswordSource({ executable: join(op.dir, "nope"), home: op.dir });
    assert.deepEqual(await missing.accounts(target), []);
  } finally {
    await op.cleanup();
  }
});

test("off by default; the registry composes the enabled manager with the base source and routes by account", async () => {
  const op = await fakeOp();
  try {
    const choice = new PasswordManagerChoice(join(op.dir, "choice.json"));
    const registry = createPasswordManagerRegistry({ choice, findOnePassword: async () => op.exe, home: op.dir });
    const base = { info: { kind: "keychain" as const, label: "Keychain" }, accounts: async () => ["kc-user"], password: async () => ({ ok: true as const, value: "from-keychain" }) };
    const composed = registry.compose(base)!;
    assert.deepEqual(await composed.accounts(target), ["kc-user"], "manager off: only the keychain account");
    assert.deepEqual((await registry.states())[0], { id: "1password", label: "1Password", available: true, enabled: false });
    assert.equal(await registry.setEnabled("1password", true), true);
    assert.equal(await registry.setEnabled("lastpass", true), false);
    assert.deepEqual(await composed.accounts(target), ["kc-user", "alice · 1Password"]);
    assert.deepEqual(await composed.password(target, "kc-user"), { ok: true, value: "from-keychain" });
    await writeFile(op.flag, "ok");
    assert.deepEqual(await composed.password(target, "alice · 1Password"), { ok: true, value: "p@ss word" });
    // The choice survives a restart; turning it off applies at the next call.
    const again = new PasswordManagerChoice(join(op.dir, "choice.json"));
    assert.equal(await again.isEnabled("1password"), true);
    await registry.setEnabled("1password", false);
    assert.deepEqual(await composed.accounts(target), ["kc-user"]);
    assert.deepEqual(await composed.password(target, "alice · 1Password"), { ok: false, reason: "unavailable" });
  } finally {
    await op.cleanup();
  }
});

test("the test CLI override is honored only by an unpackaged build", async () => {
  const op = await fakeOp();
  try {
    const env = { ORVLET_BROWSER_PASSWORD_MANAGER_OP: op.exe };
    assert.equal(await findOnePasswordCli({ isPackaged: false, env, platform: "linux" }), op.exe);
    assert.equal(await findOnePasswordCli({ isPackaged: true, env, platform: "linux" }), null);
  } finally {
    await op.cleanup();
  }
});

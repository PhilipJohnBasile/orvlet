// Row 1155 end to end without a prompt (specs/ssh-agent-secure-enclave-v153-row-1155.md): the real
// test-kit helper (real Secure Enclave keys that need no Touch ID, scripted authenticator) behind the
// real Main controller and agent socket, and OpenSSH logging in to an unprivileged scratch sshd on
// 127.0.0.1 with the generated public key. The user's ~/.ssh, SSH agent and Keychain are never used.
// Build the test kit first:
//   swift build --package-path packages/desktop/native/ssh-secure-enclave -c release --product orvlet-ssh-secure-enclave-testkit
// or name it in ORVLET_SSH_SECURE_ENCLAVE_TESTKIT. The production helper (pnpm -C packages/desktop
// prepare:ssh-secure-enclave), when built, is checked to refuse the test kit's keys before any prompt.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createSshSecureEnclaveAgentController } from "../packages/desktop/src/main/sshSecureEnclave/controller.ts";
import { createSecureEnclaveNativeHelper } from "../packages/desktop/src/main/sshSecureEnclave/nativeHelper.ts";
import { sshSecureEnclaveHelperEnv, sshSecureEnclaveHelperPath } from "../packages/desktop/src/main/sshSecureEnclave/paths.ts";
import { sshdAvailable, startTestSshd } from "./support/unprivilegedSshd.ts";

const exec = promisify(execFile);
const packageDir = resolve(import.meta.dirname, "../packages/desktop/native/ssh-secure-enclave");
const testkit = process.env.ORVLET_SSH_SECURE_ENCLAVE_TESTKIT?.trim() || join(packageDir, ".build/release/orvlet-ssh-secure-enclave-testkit");
const production = resolve(import.meta.dirname, "../packages/desktop/resources/ssh-secure-enclave/orvlet-ssh-secure-enclave");
const skip =
  process.platform !== "darwin" || process.arch !== "arm64"
    ? "macOS on Apple silicon only"
    : !existsSync(testkit)
      ? "build orvlet-ssh-secure-enclave-testkit first"
      : !sshdAvailable
        ? "no /usr/sbin/sshd"
        : false;

function ssh(configPath: string, scratch: string): Promise<{ status: number | null; stderr: string }> {
  return new Promise((done) => {
    const child = spawn("/usr/bin/ssh", ["-F", configPath, "row1155", "true"], {
      env: { PATH: "/usr/bin:/bin", HOME: scratch, SSH_AUTH_SOCK: join(scratch, "no-such-agent.sock") },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      done({ status, stderr: stderr.trim() });
    });
  });
}

test("test-kit Secure Enclave key: created through the controller, accepted by a real sshd, cancel and a changed key file fail closed", { skip, timeout: 120_000 }, async (t) => {
  const scratch = await mkdtemp("/tmp/se1155-");
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const keyDirectory = join(scratch, "keys");
  const socketPath = join(scratch, "run", "agent.sock");
  let auth = "allow";
  const controller = createSshSecureEnclaveAgentController({
    socketPath,
    helperPath: testkit,
    keyDirectory,
    supported: true,
    helperEnv: () => ({ ORVLET_SSH_SECURE_ENCLAVE_TESTKIT_AUTH: auth }),
  });
  t.after(() => controller.close());
  const sshd = await startTestSshd();
  t.after(() => sshd.stop());

  const empty = await controller.manage({ action: "list" });
  assert.equal(empty.ok, true, empty.ok ? undefined : empty.error);
  assert.deepEqual(empty.ok && empty.action === "list" ? empty.keys : null, []);
  assert.equal(empty.canCreate, true);
  assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
  assert.equal((await stat(join(scratch, "run"))).mode & 0o777, 0o700);

  const generated = await controller.manage({ action: "generate" });
  assert.equal(generated.ok, true, generated.ok ? undefined : generated.error);
  const key = generated.ok && generated.action === "generate" ? generated.key : assert.fail("no key");
  assert.match(key.publicKey, /^ecdsa-sha2-nistp256 [A-Za-z0-9+/=]+ orvlet-secure-enclave:[0-9a-f-]{36}$/u);
  const files = await readdir(keyDirectory);
  assert.equal(files.length, 1);
  assert.equal((await stat(keyDirectory)).mode & 0o777, 0o700);
  assert.equal((await stat(join(keyDirectory, files[0]!))).mode & 0o777, 0o600);
  const record = JSON.parse(await readFile(join(keyDirectory, files[0]!), "utf8"));
  assert.equal(record.keyProvider, "secure-enclave-testkit");
  assert.equal(record.id, key.id);

  // ssh-keygen agrees on the fingerprint of the public line Settings shows.
  const pubPath = join(scratch, "se.pub");
  await writeFile(pubPath, `${key.publicKey}\n`, { mode: 0o600 });
  const fingerprint = (await exec("/usr/bin/ssh-keygen", ["-l", "-E", "sha256", "-f", pubPath])).stdout.split(/\s+/u)[1];
  assert.equal(fingerprint, key.fingerprint);

  await writeFile(join(sshd.dir, "authorized_keys"), `${key.publicKey}\n`, { mode: 0o600 });
  const configPath = join(scratch, "ssh_config");
  await writeFile(
    configPath,
    [
      "Host row1155",
      "  HostName 127.0.0.1",
      `  Port ${sshd.port}`,
      `  UserKnownHostsFile ${join(scratch, "known_hosts")}`,
      "  GlobalKnownHostsFile /dev/null",
      "  StrictHostKeyChecking accept-new",
      `  IdentityAgent ${socketPath}`,
      `  IdentityFile ${pubPath}`,
      "  IdentitiesOnly yes",
      "  BatchMode yes",
      "  PasswordAuthentication no",
      "  KbdInteractiveAuthentication no",
      "  ControlMaster no",
      "  ControlPath none",
      "",
    ].join("\n"),
  );

  const approved = await ssh(configPath, scratch);
  assert.equal(approved.status, 0, `${approved.stderr}\n${sshd.log()}`);
  assert.match(sshd.log(), /Accepted publickey for \S+ from 127\.0\.0\.1 .* ECDSA SHA256:/u);

  auth = "deny";
  const declined = await ssh(configPath, scratch);
  assert.notEqual(declined.status, 0, "a cancelled Touch ID signs nothing");
  auth = "unavailable";
  const unavailable = await ssh(configPath, scratch);
  assert.notEqual(unavailable.status, 0, "unavailable Touch ID signs nothing");
  const blocked = await controller.manage({ action: "generate" });
  assert.equal(blocked.ok, false, "no key is created while Touch ID is unavailable");
  assert.equal(blocked.canCreate, false);
  auth = "allow";

  // A changed wrapped blob: the Secure Enclave refuses it, the agent answers FAILURE.
  const keyFile = join(keyDirectory, files[0]!);
  const original = await readFile(keyFile, "utf8");
  const blob = Buffer.from(record.keyData, "base64");
  blob[blob.length - 8] = blob[blob.length - 8]! ^ 0xff;
  await writeFile(keyFile, JSON.stringify({ ...record, keyData: blob.toString("base64") }), { mode: 0o600 });
  const changed = await ssh(configPath, scratch);
  assert.notEqual(changed.status, 0, "a changed key file signs nothing");
  await writeFile(keyFile, original, { mode: 0o600 });
  const restored = await ssh(configPath, scratch);
  assert.equal(restored.status, 0, restored.stderr);

  // The production helper (when built) neither lists nor signs with a test-kit key; it refuses
  // before asking for Touch ID, so no prompt can appear.
  if (existsSync(production)) {
    const strict = createSecureEnclaveNativeHelper({ executablePath: production, keyDirectory });
    t.after(() => strict.close());
    assert.deepEqual(await strict.list(), []);
    await assert.rejects(strict.sign(key.id, Buffer.from("x")), /not created by this helper on this Mac/u);
  }
});

test("helper path and environment: a packaged app ignores the override; only the test kit's controls pass", () => {
  const app = { isPackaged: false, getAppPath: () => "/src/packages/desktop" };
  assert.deepEqual(sshSecureEnclaveHelperPath(app, {}, "/r"), { path: "/src/packages/desktop/resources/ssh-secure-enclave/orvlet-ssh-secure-enclave", override: false });
  assert.deepEqual(sshSecureEnclaveHelperPath(app, { ORVLET_SSH_SECURE_ENCLAVE_HELPER: "/kit/testkit" }, "/r"), { path: "/kit/testkit", override: true });
  assert.deepEqual(sshSecureEnclaveHelperPath(app, { ORVLET_SSH_SECURE_ENCLAVE_HELPER: "relative" }, "/r").override, false);
  assert.deepEqual(
    sshSecureEnclaveHelperPath({ ...app, isPackaged: true }, { ORVLET_SSH_SECURE_ENCLAVE_HELPER: "/kit/testkit" }, "/App/Contents/Resources"),
    { path: "/App/Contents/Resources/ssh-secure-enclave/orvlet-ssh-secure-enclave", override: false },
  );
  const env = { ORVLET_SSH_SECURE_ENCLAVE_TESTKIT_AUTH: "deny", ORVLET_SSH_SECURE_ENCLAVE_TESTKIT_KEYS: "software", SECRET: "x" };
  assert.deepEqual(sshSecureEnclaveHelperEnv(false, env), {});
  assert.deepEqual(sshSecureEnclaveHelperEnv(true, env), { ORVLET_SSH_SECURE_ENCLAVE_TESTKIT_AUTH: "deny", ORVLET_SSH_SECURE_ENCLAVE_TESTKIT_KEYS: "software" });
  assert.deepEqual(sshSecureEnclaveHelperEnv(true, { ORVLET_SSH_SECURE_ENCLAVE_TESTKIT_AUTH: "allow; rm" }), {});
});

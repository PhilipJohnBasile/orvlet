// Native Secret Service API is a fixture; command, cipher, store, listener and Local Host are real.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { mkdir, readFile, writeFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createServer, connect } from "node:net";
import { get } from "node:https";
import test from "node:test";
import { createKeychainCredentialCipher, resolveCredentialKeyBackend } from "../../adapters/src/auth/keychain-cipher.ts";
import { createAcpHome } from "../../bootstrap/test/acp-harness.ts";
const exec = promisify(execFile);
const loader = resolve("node_modules/tsx/dist/loader.mjs");
const entry = resolve("tests/fixtures/service-linux.row3173.ts");
const prefix = ["--import", loader, entry];
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

test("generated Linux service run reaches the real listener with native API available; missing/locked preserve data", { timeout: 120_000 }, async t => {
  const f = await createAcpHome(9);
  const cleanupChildren: Array<() => Promise<void>> = [];
  t.after(async () => { for (const cleanup of cleanupChildren) await cleanup(); await f.cleanup(); });
  const checks: string[] = [];
  const runtimeDir = join(f.home, "runtime");
  const nativeDir = join(f.home, "secret-service-fixture");
  const bin = join(f.home, "bin");
  await mkdir(runtimeDir, { mode: 0o700 }); await mkdir(nativeDir); await mkdir(bin);
  await writeFile(join(nativeDir, "mode"), "available");
  for (const name of ["systemctl", "loginctl"]) await writeFile(join(bin, name), '#!/bin/sh\necho "Linger=yes"\nexit 0\n', { mode: 0o700 });
  const env = { ...f.env, HOME: f.home, PATH: `${bin}:${process.env.PATH}`, ORVLET_ENV: "test", ORVLET_TEST_KEYCHAIN_DIR: "",
    ORVLET_TEST_SECRET_SERVICE_PYTHON: resolve("tests/fixtures/linux-secret-service.row3173/python"),
    ORVLET_TEST_SECRET_SERVICE_RUNTIME_DIR: runtimeDir,
    ORVLET_CREDENTIAL_STORE: "auto", ORVLET_CREDENTIAL_PASSPHRASE: "fixture-only-linux-passphrase",
    ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE: "1", ORVLET_DISABLE_ORVLET_ENGINE: "1",
    ORVLET_AGENT_SERVER_COMMAND: process.execPath,
    ORVLET_AGENT_SERVER_ARGS_JSON: JSON.stringify(["--import", loader, resolve("apps/orvlet-cli/packages/cli/src/main.ts"), "app-server"]),
    ORVLET_SERVICE_LABEL: "com.orvlet.linux-fixture", ORVLET_SERVICE_UNIT_DIR: join(f.home, "units"),
    NODE_COMPILE_CACHE: join(f.home, "compile-cache") };
  const providerRecord = join(f.home, "provider-record.enc");
  const providerCipher = createKeychainCredentialCipher({ backend: resolveCredentialKeyBackend(env, "linux"), env });
  const originalProviderRecord = await providerCipher.encrypt("fixture-provider-record");
  await writeFile(providerRecord, originalProviderRecord);
  const compatibility = await exec(process.execPath, [...prefix, "check-provider-cipher", providerRecord], { env, cwd: f.workspace });
  assert.match(compatibility.stdout, /Existing provider record readable/);
  assert.equal(await readFile(providerRecord, "utf8"), originalProviderRecord);
  checks.push("Local Host provider port reads existing CLI auto/encrypted-file record without switching to native control key");
  const socket = createServer(); await new Promise<void>(r => socket.listen(0, "127.0.0.1", r));
  const address = socket.address(); assert.ok(address && typeof address !== "string"); const port = address.port;
  await new Promise<void>(r => socket.close(() => r()));
  const settings = 'HOME=/must-not-use\nPATH=/must-not-use\nROW3173_ENV_LOADED=yes\n';
  await writeFile(join(f.home, ".orvlet/service.env"), settings);
  await exec(process.execPath, [...prefix, "service", "install", "--workspace", ".", "--port", String(port)], { env, cwd: f.workspace });
  const unit = await readFile(join(env.ORVLET_SERVICE_UNIT_DIR, "orvlet-linux-fixture.service"), "utf8");
  const line = unit.split("\n").find(l => l.startsWith("ExecStart="))!;
  const argv = [...line.slice(10).matchAll(/"(?:[^"\\]|\\.)*"/g)].map(m => (JSON.parse(m[0]) as string).replaceAll("%%", "%").replaceAll("$$", "$"));
  assert.deepEqual(argv, [process.execPath, ...prefix, "service", "run", "--workspace", await realpath(f.workspace), "--port", String(port)]);
  const assertClosed = () => new Promise<void>((done, reject) => {
    const probe = connect({ host: "127.0.0.1", port });
    probe.setTimeout(1000, () => { probe.destroy(); reject(new Error("Listener probe timed out")); });
    probe.once("connect", () => { probe.destroy(); reject(new Error("Listener remained open")); });
    probe.once("error", error => { if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED") done(); else reject(error); });
  });
  const launch = () => {
    const child = spawn(argv[0]!, argv.slice(1), { env, cwd: f.home, stdio: ["ignore", "pipe", "pipe"] });
    let output = ""; child.stdout.on("data", b => { output += b; }); child.stderr.on("data", b => { output += b; });
    const ended = new Promise<number | null>(r => child.once("exit", r));
    cleanupChildren.push(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await ended; } });
    return { child, ended, output: () => output };
  };
  const first = launch();
  for (let i = 0; i < 300 && !first.output().includes("Pairing code:") && first.child.exitCode === null; i++) await pause(100);
  assert.match(first.output(), /Pairing code:/, `Linux service must start with native API available: ${first.output()}`);
  assert.match(first.output(), /service.env: ignored HOME/); assert.match(first.output(), /service.env: ignored PATH/);
  const page = await new Promise<string>((resolve, reject) => {
    get({ hostname: "127.0.0.1", port, rejectUnauthorized: false, path: "/" }, res => { let text = ""; res.on("data", b => { text += b; }); res.on("end", () => resolve(text)); }).on("error", reject);
  });
  assert.match(page, /<title>Orvlet remote control<\/title>/); assert.match(page, /src="\/app.js"/);
  checks.push("generated systemd ExecStart starts real Local Host HTTPS listener with native API available");
  first.child.kill("SIGTERM"); assert.equal(await first.ended, 0); await assertClosed();
  const protectedPath = join(f.home, ".orvlet/v2/remote-control.json");
  const protectedData = await readFile(protectedPath);
  const nativeData = await readFile(join(nativeDir, "items.json"));
  assert.equal((await readFile(join(nativeDir, "creates"), "utf8")).trim().split("\n").length, 1);
  for (const mode of ["missing", "locked", "item-locked"]) {
    await writeFile(join(nativeDir, "mode"), mode);
    const failed = launch(); assert.equal(await failed.ended, 1, failed.output());
    assert.doesNotMatch(failed.output(), /Phone page:/); assert.match(failed.output(), /libsecret Secret-1 binding/); await assertClosed();
    assert.deepEqual(await readFile(protectedPath), protectedData);
    assert.deepEqual(await readFile(join(nativeDir, "items.json")), nativeData);
    checks.push(`${mode}: exit 1 without listener, existing ciphertext and native item unchanged`);
  }
  await writeFile(join(nativeDir, "mode"), "available");
  // Existing unreadable sealed data must not be reset, even with a healthy native backend.
  const envelope = JSON.parse(protectedData.toString()); envelope.sealed = "enc:kc:v1:invalid";
  const unreadable = JSON.stringify(envelope); await writeFile(protectedPath, unreadable);
  const refused = launch(); assert.equal(await refused.ended, 1, refused.output()); await assertClosed();
  assert.equal(await readFile(protectedPath, "utf8"), unreadable);
  assert.deepEqual(await readFile(join(nativeDir, "items.json")), nativeData);
  await exec(process.execPath, [...prefix, "service", "uninstall"], { env, cwd: f.workspace });
  assert.equal(await readFile(join(f.home, ".orvlet/service.env"), "utf8"), settings);
  assert.equal(await readFile(protectedPath, "utf8"), unreadable);
  checks.push("healthy backend refuses unreadable protected data without reset; uninstall preserves data and service.env");
  console.log(JSON.stringify({ qualification: "Linux source path on macOS with explicit native API and manager fixtures", humanAttended: false, unitEntry: argv, checks, protectedDataSha256: createHash("sha256").update(protectedData).digest("hex"), nativeItemCreates: 1 }));
});

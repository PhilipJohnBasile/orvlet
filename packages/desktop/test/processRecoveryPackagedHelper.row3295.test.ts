// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3295: the packaged macOS audit-token helper and Main's resolution order
// (specs/process-lifecycle.md, "Helper resolution (macOS)"). Runs in its own process, so the
// provider cache in macProcessAuditToken.ts starts empty.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { assertPackagedProcessAuditTokenHelper } from "../scripts/build-process-audit-token-helper.mjs";
import {
  auditTokenPid,
  createBackendRecoveryLease,
  isProcessAuditToken,
  loadMacProcessAuditToken,
  PACKAGED_PROCESS_AUDIT_TOKEN_HELPER,
  resolvePackagedMacProcessAuditTokenHelper,
  type ProcessIdentityProvider,
} from "../src/main/processRecovery/index.js";

const execFileAsync = promisify(execFile);
const desktopDir = resolve(import.meta.dirname, "..");

async function scratch(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-audit-resources-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("row3295: the packaged helper is used only when it exists and is executable", async (t) => {
  const resources = await scratch(t);
  assert.equal(await resolvePackagedMacProcessAuditTokenHelper(undefined), undefined);
  assert.equal(await resolvePackagedMacProcessAuditTokenHelper(resources), undefined);

  const helper = join(resources, PACKAGED_PROCESS_AUDIT_TOKEN_HELPER);
  await mkdir(join(resources, "process-audit-token"), { recursive: true });
  await writeFile(helper, "#!/bin/sh\nexit 1\n", { mode: 0o644 });
  assert.equal(await resolvePackagedMacProcessAuditTokenHelper(resources), undefined);

  await chmod(helper, 0o755);
  assert.equal(await resolvePackagedMacProcessAuditTokenHelper(resources), helper);
  await rm(helper);
  await symlink(process.execPath, helper);
  assert.equal(await resolvePackagedMacProcessAuditTokenHelper(resources), undefined);
  await rm(helper);
  await mkdir(helper);
  assert.equal(await resolvePackagedMacProcessAuditTokenHelper(resources), undefined);
});

test("row3295: the packaging config ships the helper and runtime assets build it", async () => {
  const result = await execFileAsync(process.execPath, ["--input-type=module", "-e", `
    import config from "./electron-builder.config.js";
    console.log(JSON.stringify(config.extraResources));
  `], { cwd: desktopDir, encoding: "utf8" });
  const resources = JSON.parse(result.stdout.trim().split("\n").at(-1)!) as { from: string; to: string; filter?: string[] }[];
  const entry = resources.find((resource) => resource.to === "process-audit-token");
  assert.deepEqual(entry, {
    from: "resources/process-audit-token",
    to: "process-audit-token",
    filter: ["orvlet-process-audit-token"],
  });
  const manifest = JSON.parse(await readFile(join(desktopDir, "package.json"), "utf8")) as { scripts: Record<string, string> };
  assert.equal(manifest.scripts["prepare:process-audit-token"], "node scripts/build-process-audit-token-helper.mjs");
  const runtimeAssets = await readFile(join(desktopDir, "scripts", "prepare-runtime-assets.mjs"), "utf8");
  assert.match(runtimeAssets, /"prepare:process-audit-token"/u);
});

test("row3295: afterPack refuses a missing, non-executable, substituted or linked helper", async (t) => {
  const resources = await scratch(t);
  const staged = join(resources, "staged");
  const helper = join(resources, PACKAGED_PROCESS_AUDIT_TOKEN_HELPER);
  const verify = () => assertPackagedProcessAuditTokenHelper(resources, staged);
  await mkdir(join(resources, "process-audit-token"));
  await writeFile(staged, "expected", { mode: 0o755 });
  await assert.rejects(verify, { code: "ENOENT" });
  await writeFile(helper, "expected", { mode: 0o644 });
  await assert.rejects(verify, { code: "EACCES" });
  await chmod(helper, 0o755);
  await verify();
  await writeFile(helper, "substituted");
  await assert.rejects(verify, /differs/);
  await rm(helper);
  await symlink(staged, helper);
  await assert.rejects(verify, /regular file/);
});

async function exerciseOrphanRecovery(root: string, identity: ProcessIdentityProvider) {
  // Only this disposable launcher and its bounded sleep child participate in the crash test.
  const launcher = spawn(process.execPath, ["-e", `
    const child = require("node:child_process").spawn("/bin/sleep", ["45"], { stdio: "ignore", detached: true });
    child.on("spawn", () => process.send(child.pid));
  `], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(launcher, "exit");
  let token: string | undefined;
  try {
    const [pid] = await once(launcher, "message", { signal: AbortSignal.timeout(5_000) });
    assert.ok(Number.isInteger(pid) && pid > 1 && launcher.pid);
    assert.equal(await identity.parent(pid), launcher.pid);
    token = await identity.read(pid);
    assert.ok(token && auditTokenPid(token) === pid);
    const options = { appDataDirectory: root, stateDir: root };
    const original = createBackendRecoveryLease({ ...options, launcherPid: launcher.pid });
    const lease = await original.track(pid, { expectedExecutable: "/bin/sleep" });
    assert.ok(lease, "the actual parent and child produced a scoped lease");
    const recovered: number[] = [];
    const restarted = createBackendRecoveryLease({ ...options, onRecovery: (p) => recovered.push(p) });
    assert.equal(await restarted.recover(), 0, "do not disturb a living launcher's child");
    assert.equal(await identity.read(pid), token);
    launcher.kill("SIGKILL");
    assert.equal((await exited)[1], "SIGKILL");
    assert.equal(await identity.read(pid), token, "the original backend survived its owner");
    assert.equal(await restarted.recover(), 1, "recover the verified orphan");
    assert.deepEqual(recovered, [pid]);
    assert.notEqual(await identity.read(pid), token);
    assert.deepEqual(await readdir(restarted.directory), []);
    assert.equal(await restarted.recover(), 0, "recovery is idempotent");
  } finally {
    if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill("SIGKILL");
    await exited;
    if (token && await identity.read(auditTokenPid(token)) === token) await identity.signal(token, "SIGKILL");
  }
}

test("row3295: the packaged helper signals by kernel token and recovers only after launcher death", { skip: process.platform !== "darwin", timeout: 45_000 }, async (t) => {
  const resources = await scratch(t);
  const helper = join(resources, PACKAGED_PROCESS_AUDIT_TOKEN_HELPER);
  await mkdir(join(resources, "process-audit-token"), { recursive: true });
  await execFileAsync("/usr/bin/xcrun", [
    "--sdk", "macosx", "clang", "-O2", "-Wall", "-Wextra", "-Werror",
    join(desktopDir, "native", "process-audit-token", "main.c"), "-o", helper,
  ]);

  const processWithResources = process as NodeJS.Process & { resourcesPath?: string };
  const previousResources = processWithResources.resourcesPath;
  const previousEnv = process.env.ORVLET_PROCESS_AUDIT_TOKEN_BIN;
  t.after(() => {
    processWithResources.resourcesPath = previousResources;
    if (previousEnv === undefined) delete process.env.ORVLET_PROCESS_AUDIT_TOKEN_BIN;
    else process.env.ORVLET_PROCESS_AUDIT_TOKEN_BIN = previousEnv;
  });
  processWithResources.resourcesPath = resources;

  const child = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
  t.after(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  });
  assert.ok(child.pid && child.pid > 1);

  // The environment variable wins over the packaged helper: a missing binary reads nothing.
  process.env.ORVLET_PROCESS_AUDIT_TOKEN_BIN = join(resources, "absent-helper");
  const fromEnv = await loadMacProcessAuditToken();
  assert.equal(await fromEnv.read(child.pid), undefined);

  // Without it, the packaged helper is used. Its methods are asynchronous (execFile), unlike koffi's.
  delete process.env.ORVLET_PROCESS_AUDIT_TOKEN_BIN;
  const packaged = await loadMacProcessAuditToken();
  const pending = packaged.read(child.pid);
  assert.ok(pending instanceof Promise, "the packaged helper provider was not selected");
  const token = await pending;
  assert.ok(token && isProcessAuditToken(token));
  assert.equal(auditTokenPid(token), child.pid);
  assert.equal(await packaged.parent(child.pid), process.pid);
  assert.ok((await packaged.executable(child.pid))?.endsWith("/sleep"));
  assert.equal(await loadMacProcessAuditToken(), packaged, "the packaged provider is resolved once per process");

  const exited = new Promise<NodeJS.Signals | number | null>((done) => {
    child.once("exit", (code, sig) => done(sig ?? code));
  });
  await packaged.signal(token, "SIGTERM");
  assert.equal(await exited, "SIGTERM");
  await assert.doesNotReject(() => Promise.resolve(packaged.signal(token, "SIGTERM")));
  await exerciseOrphanRecovery(resources, packaged);
});

// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/storageCommand.wave5b.test.ts
// Offline light CLI tests for `orvlet storage guard` (specs/external-volume-storage-guard.md).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { REQUIRED_EXTERNAL_ENV_VARS, buildExternalVolumeEnv } from "@orvlet/shared/external-volume-guard";
import { formatCliHelp } from "../src/help.ts";
import { runLightCommand } from "../src/light-commands.ts";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.ts";
import { runStorageCommand } from "../src/storage-command.ts";

function capture() {
  const stream = new PassThrough();
  let text = "";
  stream.on("data", (chunk) => {
    text += chunk.toString();
  });
  return { stream, text: () => text };
}

async function tempDir(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-storage-guard-cli-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const mainEntry = fileURLToPath(new URL("../src/main.ts", import.meta.url));

function spawnCli(
  args: string[],
  cwd: string,
  extraEnv: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), mainEntry, ...args],
      {
        cwd,
        env: { PATH: process.env.PATH, HOME: cwd, ...extraEnv },
        timeout: 60_000,
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stdout, stderr }),
    );
  });
}

test("storage guard is registered as a light command and appears in help text", () => {
  assert.equal(isLightCommandInvocation(["storage", "guard", "--volume", "/Volumes/Test"]), true);
  assert.match(formatCliHelp("1.0.0"), /storage guard/u);
});

test("orvlet storage guard emits POSIX exports and validates pinned env + target paths", async (t) => {
  const root = await tempDir(t);
  const volDir = join(root, "External Drive+");
  const outsideDir = join(root, "External Drive+2");
  await mkdir(volDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  // --emit-env prints all 15 POSIX-quoted exports and exits 0.
  const emitOut = capture();
  const emitCode = await runLightCommand({
    argv: ["storage", "guard", "--volume", volDir, "--emit-env"],
    stdin: new PassThrough(),
    stdout: emitOut.stream,
    stderr: capture().stream,
    env: {},
    cwd: () => root,
    version: "test",
  });
  assert.equal(emitCode, 0);
  for (const name of REQUIRED_EXTERNAL_ENV_VARS) {
    assert.match(emitOut.text(), new RegExp(`^export ${name}='`, "mu"));
  }

  // --emit-env on missing volume fails with exit 1.
  const missingEmitErr = capture();
  const missingEmitCode = await runStorageCommand({
    argv: ["guard", "--volume", join(root, "unmounted"), "--emit-env"],
    stdout: capture().stream,
    stderr: missingEmitErr.stream,
    env: {},
    cwd: root,
  });
  assert.equal(missingEmitCode, 1);
  assert.match(missingEmitErr.text(), /not mounted/u);

  // Full pinned env + contained target + 0 GiB floor passes with exit 0.
  const pinnedEnv = buildExternalVolumeEnv(volDir);
  const okOut = capture();
  const okCode = await runStorageCommand({
    argv: [
      "guard",
      "--volume",
      volDir,
      "--target",
      join(volDir, "checkpoints/stage2"),
      "--min-root-free-gib",
      "0",
      "--json",
    ],
    stdout: okOut.stream,
    stderr: capture().stream,
    env: pinnedEnv,
    cwd: root,
  });
  assert.equal(okCode, 0);
  const okReport = JSON.parse(okOut.text());
  assert.equal(okReport.ok, true);
  assert.equal(okReport.envChecks.length, 15);
  assert.equal(okReport.targetChecks.length, 1);

  // Escaped target + unset env fails with exit 1 and machine-readable JSON.
  const failOut = capture();
  const failCode = await runStorageCommand({
    argv: ["guard", "--volume", volDir, "--target", join(outsideDir, "leak"), "--min-root-free-gib", "0", "--json"],
    stdout: failOut.stream,
    stderr: capture().stream,
    env: {},
    cwd: root,
  });
  assert.equal(failCode, 1);
  const failReport = JSON.parse(failOut.text());
  assert.equal(failReport.ok, false);
  assert.ok(failReport.violations.some((v: { code: string }) => v.code === "target_path_outside_volume"));
  assert.ok(failReport.violations.some((v: { code: string }) => v.code === "missing_env_var"));

  // Impossibly high root-free floor fails closed with root_disk_low_space.
  const floorOut = capture();
  const floorCode = await runStorageCommand({
    argv: ["guard", "--volume", volDir, "--min-root-free-gib", "999999999", "--json"],
    stdout: floorOut.stream,
    stderr: capture().stream,
    env: pinnedEnv,
    cwd: root,
  });
  assert.equal(floorCode, 1);
  assert.ok(JSON.parse(floorOut.text()).violations.some((v: { code: string }) => v.code === "root_disk_low_space"));

  // --help returns 0; bad args return 1.
  const helpOut = capture();
  assert.equal(await runStorageCommand({ argv: ["--help"], stdout: helpOut.stream, stderr: capture().stream, env: {}, cwd: root }), 0);
  assert.match(helpOut.text(), /orvlet storage guard/u);
  assert.equal(await runStorageCommand({ argv: ["guard"], stdout: capture().stream, stderr: capture().stream, env: {}, cwd: root }), 1);
});

test("real spawned CLI executes storage guard --emit-env and JSON validation", async (t) => {
  const root = await tempDir(t);
  const volDir = join(root, "Bolt Vol");
  await mkdir(volDir, { recursive: true });
  const pinnedEnv = buildExternalVolumeEnv(volDir);

  const emitted = await spawnCli(["storage", "guard", "--volume", volDir, "--emit-env"], root, {});
  assert.equal(emitted.code, 0, emitted.stderr);
  assert.match(emitted.stdout, /export HF_HOME='/u);

  const guarded = await spawnCli(
    ["storage", "guard", "--volume", volDir, "--min-root-free-gib", "0", "--json"],
    root,
    pinnedEnv,
  );
  assert.equal(guarded.code, 0, guarded.stderr);
  assert.equal(JSON.parse(guarded.stdout).ok, true);

  const violated = await spawnCli(
    ["storage", "guard", "--volume", volDir, "--min-root-free-gib", "0", "--json"],
    root,
    {},
  );
  assert.equal(violated.code, 1);
  assert.equal(JSON.parse(violated.stdout).ok, false);
});

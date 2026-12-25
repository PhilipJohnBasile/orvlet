// Run with: pnpm exec tsx --test tests/login-shell-env-snapshot.test.ts
// Shell snapshot (reusing the login-shell environment): the Host captures the environment of the
// user's real login shell (zsh and bash, with a temporary HOME whose profile files add a tool
// folder to PATH and export version-manager variables), keeps only the allowed keys, and commands
// the agent starts with that environment find the tool. A profile that hangs is cut off at the
// deadline. Only environment variables are captured, not aliases or functions.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import {
  buildRuntimeProcessEnvPatch,
  captureLoginShellEnvSnapshot,
} from "../packages/services/src/runtime-tools/runtimeCommandEnv.ts";

const exec = promisify(execFile);

async function home(profile: string, files: string[]): Promise<{ home: string; bin: string }> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-login-shell-")));
  const bin = join(dir, "tools", "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "fixture-tool"), "#!/bin/sh\necho fixture-tool-ran\n");
  await chmod(join(bin, "fixture-tool"), 0o755);
  for (const file of files) await writeFile(join(dir, file), profile.replaceAll("$BIN", bin));
  return { home: dir, bin };
}

const PROFILE = [
  'export PATH="$BIN:$PATH"',
  'export NVM_DIR="$HOME/.nvm-fixture"',
  "export AWS_PROFILE=fixture-profile",
  "export ORVLET_UNLISTED_SECRET=do-not-copy",
  "alias fixture-alias='echo alias'",
  "",
].join("\n");

for (const shell of ["/bin/zsh", "/bin/bash"]) {
  test(`${shell}: the login environment is captured, filtered and reused by commands`, { skip: !existsSync(shell) }, async () => {
    const { home: dir, bin } = await home(PROFILE, [".zprofile", ".zshrc", ".bash_profile", ".bashrc"]);
    try {
      const baseEnv = { HOME: dir, ZDOTDIR: dir, SHELL: shell, PATH: "/usr/bin:/bin", USER: "fixture" };
      const snapshot = await captureLoginShellEnvSnapshot({ baseEnv, shellPath: shell, timeoutMs: 10_000 });
      assert.ok(snapshot, "the login shell ran");
      assert.ok(snapshot.PATH?.split(":").includes(bin), snapshot.PATH);
      assert.equal(snapshot.NVM_DIR, join(dir, ".nvm-fixture"));
      assert.equal(snapshot.AWS_PROFILE, "fixture-profile");

      const patch = buildRuntimeProcessEnvPatch(baseEnv, snapshot);
      assert.ok(patch.PATH?.split(":").includes(bin), "the profile's PATH is used");
      assert.equal(patch.NVM_DIR, join(dir, ".nvm-fixture"));
      assert.equal(patch.AWS_PROFILE, "fixture-profile");
      assert.equal(patch.ORVLET_UNLISTED_SECRET, undefined, "only allowed keys are copied");
      assert.equal(patch.PYTHONUTF8, "1");

      // A command started with the runtime environment finds the profile's tool.
      const { stdout } = await exec("/bin/sh", ["-c", "fixture-tool; printf '%s' \"$NVM_DIR\""], {
        env: { ...baseEnv, ...patch },
      });
      assert.equal(stdout, `fixture-tool-ran\n${join(dir, ".nvm-fixture")}`);
      // Aliases are not part of the snapshot.
      await assert.rejects(exec("/bin/sh", ["-c", "fixture-alias"], { env: { ...baseEnv, ...patch } }));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("a hanging profile is cut off at the deadline and the Host falls back to the bootstrap PATH", async () => {
  const { home: dir } = await home("sleep 37.25\n", [".zprofile", ".zshrc"]);
  try {
    const baseEnv = { HOME: dir, ZDOTDIR: dir, SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" };
    const started = Date.now();
    const snapshot = await captureLoginShellEnvSnapshot({ baseEnv, shellPath: "/bin/zsh", timeoutMs: 500 });
    assert.equal(snapshot, null);
    assert.ok(Date.now() - started < 5_000, "no wait for the profile to finish");
    const patch = buildRuntimeProcessEnvPatch(baseEnv, null);
    assert.ok(patch.PATH?.split(":").includes("/opt/homebrew/bin") || patch.PATH?.split(":").includes("/usr/local/bin"), patch.PATH);
    const { stdout } = await exec("/bin/ps", ["-Ao", "command"]);
    const sleeping = stdout.split("\n").filter((line) => line.trim() === "sleep 37.25");
    assert.deepEqual(sleeping, [], "the profile's children were stopped");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

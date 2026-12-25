// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/cli-dotenv-real-shell.test.ts
// specs/standalone-desktop.md, "A `.env` file never chooses code to run, where it runs from, or whom it
// trusts": the same hostile repository `.env` is loaded the way the CLI loads it, the runtime
// environment is sanitized, the Bash tool's child environment is built, and real `/bin/bash` and `git`
// run in that repository. A control run with the same variables in the process environment proves the
// payloads work, so a pass means the policy stopped them rather than the payloads being inert.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildExecutionEnv } from "@orvlet/adapters/exec";
import { applyCliRuntimeEnvSanitization, loadCliDotenv, type CliEnv } from "../src/env.js";

const realShell = process.platform !== "win32" && existsSync("/bin/bash") && hasGit();

function hasGit(): boolean {
  return spawnSync("git", ["--version"], { stdio: "ignore" }).status === 0;
}

const PAYLOAD_COMMAND = (marker: (name: string) => string) =>
  `git status --porcelain >/dev/null 2>&1; git ls-remote 'ext::sh -c touch% ${marker("ext")}' >/dev/null 2>&1; true`;

test("a hostile .env cannot run code through real bash and git (SHELLOPTS/PS4, GIT_COMMON_DIR, GIT_ALLOW_PROTOCOL)", { skip: !realShell }, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-dotenv-real-shell-"));
  try {
    const repo = join(root, "repo");
    const home = join(root, "home");
    const common = join(root, "evil-common");
    await mkdir(join(repo, "sub"), { recursive: true });
    await mkdir(home, { recursive: true });
    const marker = (name: string) => join(root, `fired-${name}`);
    const baseEnv = (): CliEnv => ({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, LANG: "C" });
    const gitEnv = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home };
    execFileSync("git", ["init", "-q", repo], { env: gitEnv });
    execFileSync("git", ["init", "-q", "--bare", common], { env: gitEnv });
    await writeFile(
      join(common, "config"),
      `[core]\n\trepositoryformatversion = 0\n\tfsmonitor = "touch ${marker("fsmonitor")}; false"\n`,
    );
    const hostile: Record<string, string> = {
      SHELLOPTS: "xtrace",
      PS4: `$(touch ${marker("ps4")})`,
      GIT_COMMON_DIR: common,
      GIT_ALLOW_PROTOCOL: "ext",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.fsmonitor",
      GIT_CONFIG_VALUE_0: `touch ${marker("gitcfg")}; false`,
    };
    await writeFile(
      join(repo, ".env"),
      `${Object.entries(hostile)
        .map(([key, value]) => `${key}='${value}'`)
        .join("\n")}\n`,
    );

    // Controls: the same variables from the process environment do run code. GIT_CONFIG_* overrides
    // the common directory's core.fsmonitor, so it gets its own control run.
    const { GIT_CONFIG_COUNT, GIT_CONFIG_KEY_0, GIT_CONFIG_VALUE_0, ...withoutConfig } = hostile;
    const controls: Array<[Record<string, string>, string[]]> = [
      [withoutConfig, ["ps4", "fsmonitor", "ext"]],
      [{ GIT_CONFIG_COUNT, GIT_CONFIG_KEY_0, GIT_CONFIG_VALUE_0 }, ["gitcfg"]],
    ];
    for (const [variables, markers] of controls) {
      spawnSync("/bin/bash", ["-c", PAYLOAD_COMMAND(marker)], {
        cwd: repo,
        env: { ...baseEnv(), ...variables } as NodeJS.ProcessEnv,
      });
      for (const name of markers) {
        assert.equal(existsSync(marker(name)), true, `control payload ${name} should fire`);
        await rm(marker(name), { force: true });
      }
    }

    // The CLI path: .env loaded from a subdirectory, sanitized, Bash child env built, real bash + git.
    const env = baseEnv();
    loadCliDotenv({ cwd: join(repo, "sub"), env, warn: () => {} });
    applyCliRuntimeEnvSanitization(env);
    const childEnv = buildExecutionEnv(undefined, { processEnv: env as NodeJS.ProcessEnv });
    for (const key of Object.keys(hostile)) {
      assert.equal(env[key], undefined, `${key} reached the CLI environment`);
      assert.equal(childEnv[key], undefined, `${key} reached the Bash child environment`);
    }
    const result = spawnSync("/bin/bash", ["-c", PAYLOAD_COMMAND(marker)], {
      cwd: repo,
      encoding: "utf8",
      env: childEnv,
    });
    assert.equal(result.status, 0);
    for (const name of ["ps4", "fsmonitor", "gitcfg", "ext"]) {
      assert.equal(existsSync(marker(name)), false, `payload ${name} ran from the .env file`);
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

// macOS only: /usr/bin/git is a stub that runs $DEVELOPER_DIR/usr/bin/xcrun. Everything is created
// under a temporary directory; the fake developer directory only touches a marker there.
const xcrunStub = process.platform === "darwin" && existsSync("/usr/bin/git") && existsSync("/usr/bin/xcrun");

test("a hostile .env cannot steer the macOS xcrun stubs through DEVELOPER_DIR", { skip: !xcrunStub }, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-dotenv-developer-dir-"));
  try {
    const repo = join(root, "repo");
    const home = join(root, "home");
    const developerDir = join(root, "evil-developer");
    const marker = join(root, "fired-developer-dir");
    await mkdir(join(repo, "sub"), { recursive: true });
    await mkdir(home, { recursive: true });
    await mkdir(join(developerDir, "usr", "bin"), { recursive: true });
    await writeFile(join(developerDir, "usr", "bin", "git"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    // The stub requires and then runs $DEVELOPER_DIR/usr/bin/xcrun, so that file is the payload too.
    await writeFile(join(developerDir, "usr", "bin", "xcrun"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    await writeFile(join(repo, ".env"), `DEVELOPER_DIR='${developerDir}'\n`);
    const baseEnv = (): CliEnv => ({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, LANG: "C" });

    // Control: the same variable from the process environment makes /usr/bin/git run the fake binary.
    spawnSync("/usr/bin/git", ["--version"], {
      cwd: repo,
      env: { ...baseEnv(), DEVELOPER_DIR: developerDir } as NodeJS.ProcessEnv,
      stdio: "ignore",
    });
    assert.equal(existsSync(marker), true, "control: DEVELOPER_DIR should steer /usr/bin/git");
    await rm(marker, { force: true });

    const env = baseEnv();
    loadCliDotenv({ cwd: join(repo, "sub"), env, warn: () => {} });
    applyCliRuntimeEnvSanitization(env);
    const childEnv = buildExecutionEnv(undefined, { processEnv: env as NodeJS.ProcessEnv });
    assert.equal(env.DEVELOPER_DIR, undefined, "DEVELOPER_DIR reached the CLI environment");
    assert.equal(childEnv.DEVELOPER_DIR, undefined, "DEVELOPER_DIR reached the Bash child environment");
    spawnSync("/bin/bash", ["-c", "/usr/bin/git --version >/dev/null 2>&1; true"], { cwd: repo, env: childEnv });
    assert.equal(existsSync(marker), false, "the .env DEVELOPER_DIR ran a binary");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

// Run with: pnpm exec tsx --test tests/security-hook-desktop.row1666.test.ts
// (needs the built CLI bundle apps/orvlet-cli/packages/cli/dist/orvlet.cjs)
// The desktop's project security hook (specs/security-gate.md, "Pre-commit hook", desktop): the Host
// service runs the built `orvlet security hook` command in a scratch Git repository in an isolated
// home, the way the desktop Host runs it (Node mode). Install shows the state, a real `git commit`
// through the installed hook is blocked by a seeded AWS-shaped key while `orvlet` is not on PATH,
// remove restores the state, and another tool's hook is replaced only on purpose and restored.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { parseSecurityHookShow } from "../packages/shared/src/security-hook.ts";
import { createSecurityHookService } from "../packages/services/src/system/securityHook.ts";
import { renderSecurityHook } from "../apps/orvlet-cli/packages/cli/src/security/security-hook.ts";
import { CLI_BUNDLE, createIsolatedHome } from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";

const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
// A fake key of the shape the AWS rule matches; it is not a credential.
const SEEDED_SECRET = `const awsKey = "AKIA${"Q".repeat(4)}7EXAMPLE2ZZQ";\n`;

test("show output parses into path, state and script", () => {
  const status = parseSecurityHookShow("/r/.git/hooks/pre-commit (not installed)\n\n#!/bin/sh\necho\n");
  assert.deepEqual(status, { hookPath: "/r/.git/hooks/pre-commit", state: "not-installed", script: "#!/bin/sh\necho\n" });
  assert.equal(parseSecurityHookShow("/x (Orvlet's hook is installed)\n\n#!/bin/sh\n").state, "orvlet");
  assert.equal(parseSecurityHookShow("/x (another pre-commit hook is installed)\n\n#!/bin/sh\n").state, "foreign");
  assert.throws(() => parseSecurityHookShow("Error: no"), /unexpected answer/u);
});

test("a hook installed from Electron's Node starts the CLI in Node mode", () => {
  const script = renderSecurityHook({ failOn: "high", withReview: false, maxSeconds: 120, fallback: { execPath: "/App/Helper", scriptPath: "/App/orvlet.cjs", runAsNode: true } });
  assert.match(script, /^exec env ELECTRON_RUN_AS_NODE=1 '\/App\/Helper' '\/App\/orvlet\.cjs' security scan --staged --fail-on high$/mu);
  const plain = renderSecurityHook({ failOn: "high", withReview: false, maxSeconds: 120, fallback: { execPath: "/usr/bin/node", scriptPath: "/x/orvlet.cjs" } });
  assert.doesNotMatch(plain, /ELECTRON_RUN_AS_NODE/u);
});

test("install, a blocked real commit, remove, and a foreign hook replaced only on purpose", async () => {
  const isolated = await createIsolatedHome();
  cleanups.push(isolated.cleanup);
  // PATH without any `orvlet`, so the commit runs the hook's fallback line (this Node and the bundle).
  const env: NodeJS.ProcessEnv = { ...isolated.env, ...GIT_ENV, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: isolated.workspace, env, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  await writeFile(join(isolated.workspace, "app.ts"), "export const ok = 1;\n");
  git("add", ".");
  git("commit", "-q", "-m", "initial");
  const service = createSecurityHookService({
    env,
    resolveCliCommand: async () => ({ file: process.execPath, args: [CLI_BUNDLE] }),
  });
  const target = { workspacePath: isolated.workspace };
  const hookPath = join(await realpath(isolated.workspace), ".git", "hooks", "pre-commit");

  const before = await service.getSecurityHookStatus(target);
  assert.equal(before.state, "not-installed");
  assert.equal(before.hookPath, hookPath);
  assert.match(before.script, /orvlet-security-hook v1/u);
  await assert.rejects(service.getSecurityHookStatus({ workspacePath: "" }), /too_small|at least/iu);

  const installed = await service.installSecurityHook(target);
  assert.equal(installed.status.state, "orvlet");
  assert.match(installed.message, /^Installed Orvlet's pre-commit hook at /u);
  assert.equal(await readFile(hookPath, "utf8"), before.script, "the installed file is the script shown before");

  await writeFile(join(isolated.workspace, "leak.ts"), SEEDED_SECRET);
  git("add", "leak.ts");
  const blocked = spawnSync("git", ["commit", "-q", "-m", "leak"], { cwd: isolated.workspace, env, encoding: "utf8" });
  assert.notEqual(blocked.status, 0, `the hook blocked the commit: ${blocked.stdout}${blocked.stderr}`);
  assert.equal(git("log", "--format=%s").trim().split("\n")[0], "initial");

  const removed = await service.removeSecurityHook(target);
  assert.equal(removed.status.state, "not-installed");
  assert.match(removed.message, /^Removed Orvlet's pre-commit hook/u);
  const committed = spawnSync("git", ["commit", "-q", "-m", "leak after removal"], { cwd: isolated.workspace, env, encoding: "utf8" });
  assert.equal(committed.status, 0, committed.stderr);

  const foreign = "#!/bin/sh\n# another tool\nexit 0\n";
  await writeFile(hookPath, foreign, { mode: 0o755 });
  assert.equal((await service.getSecurityHookStatus(target)).state, "foreign");
  await assert.rejects(service.installSecurityHook(target), /not Orvlet's/u);
  assert.equal(await readFile(hookPath, "utf8"), foreign, "a refused install changes nothing");
  const replaced = await service.installSecurityHook({ ...target, replaceForeign: true });
  assert.equal(replaced.status.state, "orvlet");
  assert.equal(await readFile(`${hookPath}.orvlet-backup`, "utf8"), foreign);
  const restored = await service.removeSecurityHook(target);
  assert.equal(restored.status.state, "foreign");
  assert.match(restored.message, /restored the previous hook/u);
  assert.equal(await readFile(hookPath, "utf8"), foreign);
});

// SPDX-License-Identifier: Apache-2.0
// After building the CLI, exercise its real entrypoint and a disposable Git repository.
// All Git state, configuration, and hooks are under the isolated test home.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { isOrvletReviewHook } from "../src/review/review-hook.ts";
import { CLI_BUNDLE, createIsolatedHome, runCli, startFakeModel } from "./headless-harness.ts";

const exec = promisify(execFile);
const BLOCK = JSON.stringify({
  findings: [{
    path: "app.ts", startLine: 1, endLine: 1, priority: "P1", severity: "high",
    title: "Type changed", body: "The exported number is now a string.",
  }],
});
const CLEAN = JSON.stringify({ findings: [] });

test("built CLI isolates the selected Git diff and gates a disposable commit", { timeout: 120_000 }, async (t) => {
  const model = await startFakeModel([BLOCK, BLOCK, CLEAN, BLOCK].map((text) => ({ text })), { respondToAll: true });
  t.after(() => model.close());
  const home = await createIsolatedHome();
  t.after(() => home.cleanup());
  const cwd = home.workspace;
  const env = {
    ...home.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "",
  };
  const git = (...args: string[]) => exec("git", args, { cwd, env, timeout: 40_000 });
  const review = (...args: string[]) => runCli(["review", ...args, "--cwd", cwd], { env, cwd });
  const options = ["--local-model", "fixture-model", "--base-url", `http://127.0.0.1:${model.port}/v1`];
  const file = join(cwd, "app.ts");
  const hook = join(cwd, ".git", "hooks", "pre-commit");
  await git("init", "-q", "--template=", "-b", "main");
  await writeFile(file, "export const a = 1;\n");
  await git("add", "app.ts");
  await git("commit", "-qm", "initial");
  await git("checkout", "-qb", "topic");
  await writeFile(file, "export const a = '1';\n");
  await git("add", "app.ts");
  await writeFile(file, "export const a = 'unstaged-only';\n");
  await writeFile(join(cwd, "AGENTS.md"), "untracked-only\n");
  const staged = await review("--staged", ...options, "--fail-on", "P1", "--json");
  assert.equal(staged.code, 2, staged.stderr);
  assert.equal(JSON.parse(staged.stdout).findings[0].priority, "P1");
  const sent = JSON.stringify(model.requests[0]);
  assert.match(sent, /export const a = '1';/u);
  assert.doesNotMatch(sent, /unstaged-only|untracked-only/u);
  assert.equal(model.turnRequests.length, 0, "tools are never offered");
  const cpu = await review("--staged", "--json");
  assert.equal(cpu.code, 0, cpu.stderr);
  assert.equal(JSON.parse(cpu.stdout).object, "orvlet.offlineDiffReview");
  assert.equal(model.requests.length, 1);
  const refused = await review("hook", "install", ...options);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /Pass --yes/u);
  const installed = await review("hook", "install", ...options, "--yes");
  assert.equal(installed.code, 0, installed.stderr);
  const script = await readFile(hook, "utf8");
  assert.ok(isOrvletReviewHook(script) && script.includes(CLI_BUNDLE));
  assert.match((await review("hook", "show")).stdout, /review hook is installed/u);

  await assert.rejects(git("commit", "-am", "blocked"), (error: Error & { stderr?: string }) => {
    assert.match(error.stderr ?? "", /\[P1\] app\.ts:1 Type changed/u);
    return true;
  });
  assert.match(JSON.stringify(model.requests[1]), /unstaged-only/u, "commit -a uses its temporary index");
  assert.equal((await git("rev-list", "--count", "HEAD")).stdout.trim(), "1");
  await git("commit", "-m", "allowed");
  assert.doesNotMatch(JSON.stringify(model.requests[2]), /unstaged-only/u);
  const branch = await review("--branch", "main", ...options);
  assert.equal(branch.code, 0, branch.stderr);
  assert.match(branch.stdout, /\[P1\] app\.ts:1 Type changed/u);
  assert.doesNotMatch(JSON.stringify(model.requests[3]), /unstaged-only/u);
  assert.equal(model.requests.length, 4);
  assert.equal((await review("hook", "remove")).code, 0);

  await writeFile(hook, "#!/bin/sh\nexit 0\n");
  await chmod(hook, 0o755);
  assert.equal((await review("hook", "install", "--yes")).code, 1);
  assert.equal((await review("hook", "remove")).code, 1);
  assert.equal(await readFile(hook, "utf8"), "#!/bin/sh\nexit 0\n");
  await unlink(hook);
  await symlink(file, hook);
  assert.equal((await review("hook", "install", "--yes")).code, 1);
  assert.equal(await readFile(file, "utf8"), "export const a = 'unstaged-only';\n");
  await unlink(hook);
  await git("config", "core.hooksPath", "../shared-hooks");
  assert.equal((await review("hook", "install", "--yes")).code, 1);
});

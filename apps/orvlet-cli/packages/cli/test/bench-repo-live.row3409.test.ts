// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runBenchRepoCli } from "../src/bench-repo-command.js";
import { buildLiveExecutor, summarizeExecEvents } from "../src/bench-repo-live.js";

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@localhost", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@localhost" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();

test("live executor materializes the task base as a fresh single-commit workspace and removes it", async (t) => {
  const repo = await mkdtemp(join(tmpdir(), "orvlet-bench-live-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  git(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "a.py"), "x = 1\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  await writeFile(join(repo, "a.py"), "x = 2\n");
  await writeFile(join(repo, "later.py"), "secret = 1\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "fix");
  git(repo, "remote", "add", "origin", "https://example.invalid/repo.git");

  const executor = buildLiveExecutor({ repoRoot: repo, baseRef: "HEAD", cliArgv: [process.execPath, "unused"], env: process.env });
  const task = { id: "t", title: "T", baseCommit: base, prompt: "p", verifyCommand: "true", assertionPatterns: [], timeoutMs: 1000, weight: 1 };
  const wt = await executor.prepareWorktree(task, { modelId: "m/x" });
  assert.equal(await readFile(join(wt.worktreePath, "a.py"), "utf8"), "x = 1\n");
  await assert.rejects(access(join(wt.worktreePath, "later.py")));
  assert.equal(git(wt.worktreePath, "rev-list", "--count", "HEAD"), "1");
  assert.equal(git(wt.worktreePath, "remote"), "");
  assert.equal(await executor.runSetupCheck!(wt, "test -f a.py", 5000), true);
  assert.equal(await executor.runSetupCheck!(wt, "test -f later.py", 5000), false);
  await executor.cleanupWorktree(wt);
  await assert.rejects(access(wt.worktreePath));
});

test("exec JSON events give turns, tokens and failed tool calls", () => {
  const lines = [
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({ type: "model_step", usage: { input_tokens: 120, output_tokens: 30 } }),
    JSON.stringify({ type: "tool.completed", payload: { toolName: "bash", isError: true } }),
    JSON.stringify({ type: "model_step", usage: { input_tokens: 260, output_tokens: 75 } }),
    "not json",
  ].join("\n");
  assert.deepEqual(summarizeExecEvents(lines), { turns: 2, inputTokens: 260, outputTokens: 75, toolFailures: 1 });
});

test("--live refuses replay and sealing flags, and --repo needs --live", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "orvlet-bench-live-cli-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "m.json"), JSON.stringify({ version: 1, repoName: "demo", tasks: [{ id: "t", title: "T", prompt: "p", verifyCommand: "true" }] }));
  await writeFile(join(cwd, "a.jsonl"), "");
  const run = async (...argv: string[]) => {
    const out: Buffer[] = [];
    const stdout = new PassThrough();
    stdout.on("data", (c: Buffer) => out.push(c));
    const code = await runBenchRepoCli({ cwd, argv: ["--manifest", "m.json", "--json", ...argv], stdout, stderr: new PassThrough() });
    return { code, text: Buffer.concat(out).toString("utf8") };
  };
  for (const extra of [["--dry-run"], ["--attempts-file", "a.jsonl"]]) {
    const result = await run("--live", ...extra);
    assert.notEqual(result.code, 0);
  }
  const repoOnly = await run("--repo", ".");
  assert.equal(repoOnly.code, 1);
  assert.match(repoOnly.text, /--repo and --base-ref require --live/u);
});

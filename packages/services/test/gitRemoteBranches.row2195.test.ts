// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fetchRemoteBranches, groupRemoteBranches, listRemoteBranches } from "../src/git/gitRemoteBranches.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";

const run = promisify(execFile);

test("refs group under the longest matching remote, including remotes with a slash; HEAD is skipped", () => {
  const groups = groupRemoteBranches(["origin", "team/fork", "team"], [
    { refname: "refs/remotes/origin/main", commitHash: "a", commitTimestampMs: 1 },
    { refname: "refs/remotes/origin/HEAD", commitHash: "a", commitTimestampMs: 1 },
    { refname: "refs/remotes/origin/feature/x", commitHash: "b", commitTimestampMs: 2 },
    { refname: "refs/remotes/team/fork/dev", commitHash: "c", commitTimestampMs: 3 },
    { refname: "refs/remotes/team/other", commitHash: "d", commitTimestampMs: 4 },
    { refname: "refs/remotes/unknown/zzz", commitHash: "e", commitTimestampMs: 5 },
  ]);
  assert.deepEqual(groups.map((g) => [g.remote, g.branches.map((b) => b.ref)]), [
    ["origin", ["origin/feature/x", "origin/main"]],
    ["team", ["team/other"]],
    ["team/fork", ["team/fork/dev"]],
  ]);
});

test("real repository: listing reads local refs; a failed fetch reports Git's message and leaves the cached list", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-remotes-")));
  try {
    const git = (cwd: string, ...args: string[]) => run("git", args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" } });
    const upstream = join(base, "upstream.git");
    const repo = join(base, "repo");
    await mkdir(repo);
    await git(base, "init", "-q", "--bare", "-b", "main", upstream);
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, "a.txt"), "a\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "base");
    await git(repo, "remote", "add", "origin", upstream);
    await git(repo, "remote", "add", "team/fork", upstream);
    await git(repo, "push", "-q", "origin", "main", "main:feature/x");
    await git(repo, "fetch", "-q", "--all");
    const real = createGitCommandProvider();
    // The product's Git provider forbids the local `file` transport (a security rule); this test's remotes are local bare repositories.
    const provider = { ...real, run: (command: Parameters<typeof real.run>[0]) => real.run({ ...command, args: command.args[0] === "fetch" ? ["-c", "protocol.file.allow=always", ...command.args] : command.args }) } as typeof real;

    const listed = await listRemoteBranches(provider, repo);
    assert.deepEqual(listed.remotes.map((g) => g.remote), ["origin", "team/fork"]);
    assert.deepEqual(listed.remotes[0]!.branches.map((b) => b.ref), ["origin/feature/x", "origin/main"]);
    assert.deepEqual(listed.remotes[1]!.branches.map((b) => b.ref), ["team/fork/feature/x", "team/fork/main"]);

    const ok = await fetchRemoteBranches(provider, repo);
    assert.equal(ok.status, "fetched", ok.message);

    // Break the remote: the fetch fails with a message, the cached list is unchanged.
    await git(repo, "remote", "set-url", "origin", join(base, "gone.git"));
    const failed = await fetchRemoteBranches(provider, repo);
    assert.equal(failed.status, "failed");
    assert.match(failed.message, /origin:/u);
    const again = await listRemoteBranches(provider, repo);
    assert.deepEqual(again.remotes[0]!.branches.map((b) => b.ref), ["origin/feature/x", "origin/main"], "cached list still usable");

    await git(repo, "remote", "remove", "origin");
    await git(repo, "remote", "remove", "team/fork");
    assert.deepEqual((await fetchRemoteBranches(provider, repo)).status, "skipped");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

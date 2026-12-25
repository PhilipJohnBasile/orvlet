import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, cp, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { gitReflogRecoveryRequestSchema, GIT_REFLOG_MAX_ENTRIES } from "@orvlet/shared";
import { createGitCliRepo } from "../src/git/repo/gitCliRepo.js";
import {
  createGitCommandProvider,
  type GitCommandProvider,
} from "../src/git/providers/gitCommandProvider.js";
import { createGitReflogService, parseGitReflog } from "../src/git/reflogService.js";

const exec = promisify(execFile);
async function git(cwd: string, ...args: string[]) {
  return (
    await exec("git", args, {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Reflog Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Reflog Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    })
  ).stdout.trim();
}
async function fixture(run: (cwd: string, lost: string) => Promise<void>) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "orvlet-reflog-test-")));
  try {
    await git(cwd, "init", "-q", "-b", "main");
    await git(cwd, "config", "commit.gpgsign", "false");
    await writeFile(join(cwd, "tracked.txt"), "initial\n");
    await git(cwd, "add", ".");
    await git(cwd, "commit", "-qm", "Initial fixture");
    await git(cwd, "commit", "--allow-empty", "-qm", "Lost fixture commit");
    const lost = await git(cwd, "rev-parse", "HEAD");
    await git(cwd, "reset", "--hard", "HEAD~1");
    await run(cwd, lost);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
const make = (commands?: GitCommandProvider) =>
  createGitReflogService({ repo: createGitCliRepo(), commandProvider: commands });
async function checkout(cwd: string) {
  return {
    head: await git(cwd, "rev-parse", "HEAD"),
    branch: await git(cwd, "symbolic-ref", "HEAD"),
    index: await readFile(join(cwd, ".git/index")),
    status: await git(cwd, "status", "--porcelain=v1"),
    staged: await git(cwd, "diff", "--cached"),
    unstaged: await git(cwd, "diff"),
    untracked: await readFile(join(cwd, "untracked.txt"), "utf8"),
  };
}

test("real reflog recovers a lost commit into a new branch without changing dirty checkout", async () => {
  await fixture(async (cwd, lost) => {
    await writeFile(join(cwd, "tracked.txt"), "staged\n");
    await git(cwd, "add", "tracked.txt");
    await writeFile(join(cwd, "tracked.txt"), "unstaged\n");
    await writeFile(join(cwd, "untracked.txt"), "keep me\n");
    const service = make();
    const result = await service.getReflog({ workspacePath: cwd });
    assert.ok(
      result.entries.some(
        (entry) => entry.commitId === lost && entry.message.includes("Lost fixture"),
      ),
    );
    assert.ok(result.entries.some((entry) => entry.selector.startsWith("HEAD@{")));
    assert.ok(result.entries.some((entry) => entry.selector.startsWith("refs/heads/main@{")));
    assert.equal(result.truncated, false);
    const before = await checkout(cwd);
    const recovered = await service.recoverReflogCommit({
      workspacePath: cwd,
      repoRoot: result.repoRoot,
      gitDirectory: result.gitDirectory,
      repositoryId: result.repositoryId,
      commitId: lost,
      branchName: "recovered/lost",
    });
    assert.equal(recovered.commitId, lost);
    assert.equal(await git(cwd, "rev-parse", "refs/heads/recovered/lost"), lost);
    assert.deepEqual(await checkout(cwd), before);
  });
});

test("recovery refuses collisions, symbolic refs, invalid names, missing objects and stale repository", async () => {
  await fixture(async (cwd, lost) => {
    const service = make();
    const { repoRoot, gitDirectory, repositoryId } = await service.getReflog({
      workspacePath: cwd,
    });
    const request = {
      workspacePath: cwd,
      repoRoot,
      gitDirectory,
      repositoryId,
      commitId: lost,
      branchName: "main",
    };
    const original = await git(cwd, "rev-parse", "main");
    await assert.rejects(service.recoverReflogCommit(request), /must not already exist/u);
    await git(cwd, "symbolic-ref", "refs/heads/alias", "refs/heads/main");
    await assert.rejects(
      service.recoverReflogCommit({ ...request, branchName: "alias" }),
      /must not already exist/u,
    );
    await git(cwd, "symbolic-ref", "refs/heads/dangling", "refs/heads/missing");
    await assert.rejects(
      service.recoverReflogCommit({ ...request, branchName: "dangling" }),
      /must not already exist/u,
    );
    for (const name of [
      "../bad",
      "bad..name",
      "x@{1}",
      "trailing/",
      "--force",
      "HEAD",
      "refs/tags/a",
      "space name",
    ]) {
      await assert.rejects(service.recoverReflogCommit({ ...request, branchName: name }));
    }
    await assert.rejects(
      service.recoverReflogCommit({
        ...request,
        branchName: "missing-object",
        commitId: "1".repeat(40),
      }),
      /unavailable or has been pruned/u,
    );
    await assert.rejects(
      service.recoverReflogCommit({
        ...request,
        branchName: "stale",
        gitDirectory: `${gitDirectory}-other`,
      }),
      /repository changed/u,
    );
    assert.equal(await git(cwd, "rev-parse", "main"), original);
    assert.equal(await git(cwd, "symbolic-ref", "refs/heads/alias"), "refs/heads/main");
    assert.equal(await git(cwd, "symbolic-ref", "refs/heads/dangling"), "refs/heads/missing");
  });
});

test("atomic concurrent recovery has one winner and suppresses reference hooks", async () => {
  await fixture(async (cwd, lost) => {
    const service = make();
    const { repoRoot, gitDirectory, repositoryId } = await service.getReflog({
      workspacePath: cwd,
    });
    const hook = join(gitDirectory, "hooks/reference-transaction");
    await writeFile(hook, `#!/bin/sh\nexit 1\n`);
    await chmod(hook, 0o700);
    const request = {
      workspacePath: cwd,
      repoRoot,
      gitDirectory,
      repositoryId,
      commitId: lost,
      branchName: "race",
    };
    const results = await Promise.allSettled([
      service.recoverReflogCommit(request),
      service.recoverReflogCommit(request),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(await git(cwd, "rev-parse", "race"), lost);
  });
});

test("deleted branches can be recreated from surviving HEAD history; expired entries may still have objects", async () => {
  await fixture(async (cwd, lost) => {
    await git(cwd, "branch", "abandoned", lost);
    await git(cwd, "branch", "-D", "abandoned");
    const service = make();
    const snapshot = await service.getReflog({ workspacePath: cwd });
    assert.ok(snapshot.entries.some((entry) => entry.commitId === lost));
    assert.ok(
      !snapshot.entries.some((entry) => entry.selector.startsWith("refs/heads/abandoned@{")),
    );
    await git(cwd, "reflog", "expire", "--expire=all", "--all");
    await service.recoverReflogCommit({
      workspacePath: cwd,
      repoRoot: snapshot.repoRoot,
      gitDirectory: snapshot.gitDirectory,
      repositoryId: snapshot.repositoryId,
      commitId: lost,
      branchName: "abandoned",
    });
    assert.equal(await git(cwd, "rev-parse", "abandoned"), lost);
    assert.equal(await git(cwd, "symbolic-ref", "HEAD"), "refs/heads/main");
  });
});

test("same-path Git directory replacement invalidates recovery even with identical commit objects", async () => {
  await fixture(async (cwd, lost) => {
    const service = make();
    const { repoRoot, gitDirectory, repositoryId } = await service.getReflog({
      workspacePath: cwd,
    });
    await rename(gitDirectory, join(cwd, "prior.git"));
    await cp(join(cwd, "prior.git"), gitDirectory, { recursive: true });
    assert.equal(await git(cwd, "cat-file", "-t", lost), "commit");
    await assert.rejects(
      service.recoverReflogCommit({
        workspacePath: cwd,
        repoRoot,
        gitDirectory,
        repositoryId,
        commitId: lost,
        branchName: "stale-repository",
      }),
      /repository changed/u,
    );
    const refreshed = await service.getReflog({ workspacePath: cwd });
    assert.notEqual(refreshed.repositoryId, repositoryId);
    await service.recoverReflogCommit({
      workspacePath: cwd,
      repoRoot,
      gitDirectory,
      repositoryId: refreshed.repositoryId,
      commitId: lost,
      branchName: "refreshed-recovery",
    });
    assert.equal(await git(cwd, "rev-parse", "refreshed-recovery"), lost);
  });
});

test("--all max-count is a total bound; empty reflog is distinct", async () => {
  await fixture(async (cwd, lost) => {
    for (let i = 0; i < GIT_REFLOG_MAX_ENTRIES; i++)
      await git(
        cwd,
        "update-ref",
        "--create-reflog",
        "-m",
        `entry ${i}`,
        `refs/heads/fixture-${i}`,
        lost,
      );
    const service = make();
    const result = await service.getReflog({ workspacePath: cwd });
    assert.equal(result.entries.length, GIT_REFLOG_MAX_ENTRIES);
    assert.equal(result.truncated, true);
    await git(cwd, "reflog", "expire", "--expire=all", "--all");
    assert.deepEqual((await service.getReflog({ workspacePath: cwd })).entries, []);
  });
});

test("malformed output and payloads fail closed; text fields are bounded and controls removed", () => {
  const sha = "a".repeat(40);
  assert.deepEqual(parseGitReflog(""), []);
  assert.equal(parseGitReflog(`${sha}\0HEAD@{date}\0message\0`).length, 1);
  for (const output of [
    `${sha}\0`,
    `${sha}\0HEAD\0message`,
    `${sha}\0HEAD\0message\0extra`,
    "bad\0HEAD\0message\0",
  ])
    assert.throws(() => parseGitReflog(output), /invalid|incomplete/u);
  assert.equal(parseGitReflog(`${sha}\0HEAD\0${"x".repeat(3000)}\0`)[0]!.message.length, 2048);
  assert.equal(parseGitReflog(`${sha}\0HEAD\0hello\x1b[31m\0`)[0]!.message.includes("\x1b"), false);
  assert.equal(
    gitReflogRecoveryRequestSchema.safeParse({
      workspacePath: "/repo",
      repoRoot: "/repo",
      gitDirectory: "/repo/.git",
      repositoryId: "f".repeat(64),
      commitId: "b".repeat(64),
      branchName: "valid/name",
    }).success,
    true,
  );
});

test("real oversized reflog output is refused before parsing", async () => {
  await fixture(async (cwd) => {
    const messageFile = join(cwd, "large-message.txt");
    await writeFile(messageFile, "x".repeat(1100 * 1024));
    await git(cwd, "commit", "--allow-empty", "-q", "-F", messageFile);
    await assert.rejects(make().getReflog({ workspacePath: cwd }), /output exceeded the limit/u);
  });
});

test("timeouts and output limits are errors, never empty or silently partial history", async () => {
  await fixture(async (cwd) => {
    const real = createGitCommandProvider();
    for (const failure of [{ timedOut: true }, { outputTruncated: true }]) {
      const commands: GitCommandProvider = {
        ...real,
        async run(command) {
          const result = await real.run(command);
          return command.args.includes("reflog") || command.args.includes("check-ref-format")
            ? { ...result, ...failure }
            : result;
        },
      };
      const service = make(commands);
      await assert.rejects(service.getReflog({ workspacePath: cwd }), /timed out|exceeded/u);
      const { repoRoot, gitDirectory, repositoryId, entries } = await make().getReflog({
        workspacePath: cwd,
      });
      await assert.rejects(
        service.recoverReflogCommit({
          workspacePath: cwd,
          repoRoot,
          gitDirectory,
          repositoryId,
          commitId: entries[0]!.commitId,
          branchName: "never-created",
        }),
        /timed out|exceeded/u,
      );
    }
  });
});

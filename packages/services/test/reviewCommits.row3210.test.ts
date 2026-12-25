// Row 3210 (specs/review-and-diff.md, "Scopes"): the One commit picker reads the newest 100
// commits of the branch comparison, a merge commit is read against its first parent, a host commit
// link resolves on any branch, and the read-only Git settings keep sparse checkouts, submodules,
// nested repositories, diff.relative and untracked-file overflow working.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { readReviewBranchCommits, readReviewCommit } from "../src/git/reviewCommits.js";
import { readRevisionReviewDiff } from "../src/git/revisionReview.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import {
  commitFiles,
  git,
  initRepo,
  makeTempDir,
  useFixtureGitEnvironment,
} from "./fixtures/gitRepoFixture.js";

const provider = createGitCommandProvider();

async function withRepo(run: (repo: string) => Promise<void>): Promise<void> {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-review-commits-");
  try {
    await run(join(temp.path, "repo"));
  } finally {
    await temp.cleanup();
    restore();
  }
}

test("row 3210: branch commits come from merge-base(base, HEAD)..HEAD, newest first", async () => {
  await withRepo(async (repo) => {
    await initRepo(repo);
    await commitFiles(repo, "initial", { "base.txt": "base\n" });
    const fork = await git(repo, "rev-parse", "HEAD");
    await git(repo, "switch", "-q", "-c", "feature");
    await commitFiles(repo, "first feature", { "feature.txt": "one\n" });
    await commitFiles(repo, "second feature", { "feature.txt": "two\n" });
    await git(repo, "switch", "-q", "main");
    await commitFiles(repo, "base move", { "base.txt": "base moved\n" });
    await git(repo, "switch", "-q", "feature");

    const result = await readReviewBranchCommits(provider, { workspacePath: repo, baseRef: "main" });
    assert.deepEqual(result.commits.map((commit) => commit.subject), ["second feature", "first feature"]);
    assert.equal(result.baseRef, "main");
    assert.equal(result.baseCommit, fork);
    assert.equal(result.truncated, false);
    assert.match(result.commits[0]!.sha, /^[0-9a-f]{40}$/u);
    assert.match(result.commits[0]!.committedAt, /^\d{4}-\d{2}-\d{2}T/u);
  });
});

test("row 3210: the commit picker keeps the newest 100 and reports truncation", async () => {
  await withRepo(async (repo) => {
    await initRepo(repo);
    await commitFiles(repo, "initial", { "base.txt": "base\n" });
    await git(repo, "switch", "-q", "-c", "feature");
    for (let index = 0; index < 105; index += 1) {
      await git(repo, "commit", "-q", "--allow-empty", "-m", `commit ${index}`);
    }
    const result = await readReviewBranchCommits(provider, { workspacePath: repo, baseRef: "main" });
    assert.equal(result.commits.length, 100);
    assert.equal(result.truncated, true);
    assert.equal(result.commits[0]!.subject, "commit 104");
    assert.equal(result.commits.at(-1)!.subject, "commit 5");
  });
});

test("row 3210: a merge commit is read against its first parent", async () => {
  await withRepo(async (repo) => {
    await initRepo(repo);
    await commitFiles(repo, "initial", { "base.txt": "base\n" });
    await git(repo, "switch", "-q", "-c", "side");
    await commitFiles(repo, "side change", { "side.txt": "side\n" });
    await git(repo, "switch", "-q", "main");
    await commitFiles(repo, "main change", { "main.txt": "main\n" });
    await git(repo, "merge", "-q", "--no-ff", "side", "-m", "merge side");
    const merge = await git(repo, "rev-parse", "HEAD");
    const firstParent = await git(repo, "rev-parse", "HEAD^1");

    const diff = await readRevisionReviewDiff(provider, { workspacePath: repo, target: merge });
    assert.equal(diff.baseCommit, firstParent);
    assert.deepEqual(diff.files.map((file) => file.path), ["side.txt"]);
    assert.ok(!diff.files.some((file) => file.path === "main.txt"));
    const resolved = await readReviewCommit(provider, { workspacePath: repo, commit: merge });
    assert.equal(resolved.parent, firstParent);
  });
});

test("row 3210: a host commit resolves on any branch, with its first parent or none", async () => {
  await withRepo(async (repo) => {
    await initRepo(repo);
    const root = await commitFiles(repo, "initial", { "base.txt": "base\n" });
    await git(repo, "switch", "-q", "-c", "side");
    const side = await commitFiles(repo, "side only", { "side.txt": "side\n" });
    await git(repo, "switch", "-q", "main");

    const resolved = await readReviewCommit(provider, { workspacePath: repo, commit: side.toUpperCase() });
    assert.deepEqual(resolved, { local: true, commit: side, parent: root });
    const rootResult = await readReviewCommit(provider, { workspacePath: repo, commit: root });
    assert.deepEqual(rootResult, { local: true, commit: root, parent: null });
    const missing = await readReviewCommit(provider, { workspacePath: repo, commit: "f".repeat(40) });
    assert.deepEqual(missing, { local: false, commit: null, parent: null });
    await assert.rejects(readReviewCommit(provider, { workspacePath: repo, commit: "abc" }), /full commit id/u);
  });
});

test("row 3210: diff.relative, sparse checkout and submodules keep working", async () => {
  await withRepo(async (repo) => {
    await initRepo(repo);
    await mkdir(join(repo, "app"), { recursive: true });
    await mkdir(join(repo, "docs"), { recursive: true });
    await commitFiles(repo, "initial", { "app/a.txt": "a\n", "docs/guide.md": "guide\n" });
    await git(repo, "config", "diff.relative", "true");
    await writeFile(join(repo, "app", "a.txt"), "a changed\n");
    await writeFile(join(repo, "docs", "guide.md"), "guide changed\n");
    await commitFiles(repo, "both folders", {});
    const head = await git(repo, "rev-parse", "HEAD");

    const full = await readRevisionReviewDiff(provider, { workspacePath: repo, target: head });
    assert.deepEqual(full.files.map((file) => file.path).sort(), ["app/a.txt", "docs/guide.md"]);
    const subfolder = await readRevisionReviewDiff(provider, { workspacePath: join(repo, "app"), target: head });
    assert.deepEqual(subfolder.files.map((file) => file.path), ["a.txt"]);

    // A sparse check-out still has the commit objects, so committed paths outside the cone appear.
    await git(repo, "sparse-checkout", "init", "--cone");
    await git(repo, "sparse-checkout", "set", "app");
    const sparse = await readRevisionReviewDiff(provider, { workspacePath: repo, target: head });
    assert.deepEqual(sparse.files.map((file) => file.path).sort(), ["app/a.txt", "docs/guide.md"]);
  });

  const temp = await makeTempDir("orvlet-review-submodule-");
  try {
    await initRepo(temp.path);
    await commitFiles(temp.path, "sub initial", { "sub.txt": "one\n" });
    const subSource = temp.path;
    const repo = join(temp.path, "parent");
    await mkdir(repo, { recursive: true });
    await initRepo(repo);
    await commitFiles(repo, "parent initial", { "readme.md": "readme\n" });
    await git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", subSource, "vendor/sub");
    await git(repo, "commit", "-qam", "add submodule");
    await writeFile(join(repo, "vendor", "sub", "sub.txt"), "two\n");
    await git(join(repo, "vendor", "sub"), "commit", "-qam", "sub bump");
    await git(repo, "add", "vendor/sub");
    await git(repo, "commit", "-qm", "bump submodule");
    const bump = await git(repo, "rev-parse", "HEAD");

    const diff = await readRevisionReviewDiff(provider, { workspacePath: repo, target: bump });
    const entry = diff.files.find((file) => file.path === "vendor/sub");
    assert.ok(entry, "the submodule pointer is listed");
    assert.match(entry.patch ?? "", /Subproject commit/u);
  } finally {
    await temp.cleanup();
  }
});

test("row 3210: a nested repository and many untracked files do not overflow the commit list", async () => {
  await withRepo(async (repo) => {
    await initRepo(repo);
    await commitFiles(repo, "initial", { "base.txt": "base\n" });
    await git(repo, "switch", "-q", "-c", "feature");
    await commitFiles(repo, "feature", { "feature.txt": "one\n" });

    const nested = join(repo, "nested-repo");
    await mkdir(nested, { recursive: true });
    await initRepo(nested);
    await commitFiles(nested, "nested initial", { "inside.txt": "inside\n" });
    await mkdir(join(repo, "loose"), { recursive: true });
    await Promise.all(
      Array.from({ length: 5_005 }, (_, index) =>
        writeFile(join(repo, "loose", `file-${index}.txt`), "untracked\n"),
      ),
    );

    const result = await readReviewBranchCommits(provider, { workspacePath: repo, baseRef: "main" });
    assert.deepEqual(result.commits.map((commit) => commit.subject), ["feature"]);
    assert.equal(result.truncated, false);
    const diff = await readRevisionReviewDiff(provider, { workspacePath: repo, target: result.commits[0]!.sha });
    assert.deepEqual(diff.files.map((file) => file.path), ["feature.txt"]);
  });
});

test("row 3210: main and detached HEAD preserve labeled history; unborn stays empty", async () => {
  await withRepo(async (repo) => {
    await initRepo(repo);
    assert.equal((await readReviewBranchCommits(provider, { workspacePath: repo })).commits.length, 0);
    const root = await commitFiles(repo, "root", { "a.txt": "a\n" });
    const main = await readReviewBranchCommits(provider, { workspacePath: repo });
    assert.equal(main.historyFallback, true);
    assert.equal(main.commits[0]?.sha, root);
    await git(repo, "switch", "--detach", "-q");
    const detached = await readReviewBranchCommits(provider, { workspacePath: repo });
    assert.equal(detached.historyFallback, true);
    assert.equal(detached.commits[0]?.sha, root);
  });
});

test("row 3210: huge subjects and bodies do not break bounded commit metadata or parent resolution", async () => {
  await withRepo(async (repo) => {
    await initRepo(repo);
    const root = await commitFiles(repo, "root", { "a.txt": "a\n" });
    const message = join(repo, "message");
    await writeFile(message, `${"subject".repeat(30_000)}\n\n${"body".repeat(200_000)}`);
    await git(repo, "commit", "-q", "--allow-empty", "-F", message);
    const head = await git(repo, "rev-parse", "HEAD");
    const result = await readReviewBranchCommits(provider, { workspacePath: repo });
    assert.equal(result.commits[0]?.sha, head);
    assert.ok(result.commits[0]!.subject.length <= 300);
    assert.equal((await readReviewCommit(provider, { workspacePath: repo, commit: head })).parent, root);
  });
});

test("row 3210: complete byte-capped records survive nonzero termination; incomplete first record is explicit", async () => {
  await withRepo(async (repo) => {
    await initRepo(repo);
    const sha = await commitFiles(repo, "root", { "a.txt": "a\n" });
    for (const complete of [true, false]) {
      const capped = { run: async (request: Parameters<typeof provider.run>[0]) => request.args.includes("--max-count=101")
        ? { stdout: complete ? `${sha}\0subject\0date\0partial` : `${sha}\0partial`, stderr: "", exitCode: 1, outputTruncated: true, timedOut: false }
        : provider.run(request) };
      if (complete) {
        const result = await readReviewBranchCommits(capped, { workspacePath: repo });
        assert.equal(result.commits.length, 1);
        assert.equal(result.truncated, true);
      } else await assert.rejects(readReviewBranchCommits(capped, { workspacePath: repo }), /response limit/u);
    }
  });
});

test("row 3210: SHA-256 root diff uses the matching empty tree and real resolved parent label", async () => {
  await withRepo(async (repo) => {
    await mkdir(repo, { recursive: true });
    await git(repo, "init", "-q", "-b", "main", "--object-format=sha256");
    const root = await commitFiles(repo, "root", { "root.txt": "root\n" });
    const first = await readRevisionReviewDiff(provider, { workspacePath: repo, target: root });
    assert.equal(first.baseCommit.length, 64);
    assert.deepEqual(first.files.map((file) => file.path), ["root.txt"]);
    const child = await commitFiles(repo, "child", { "root.txt": "child\n" });
    const next = await readRevisionReviewDiff(provider, { workspacePath: repo, target: child });
    assert.equal(next.baseRef, root.slice(0, 12));
  });
});

test("row 3210: hostile diff configuration cannot execute drivers or hide recorded pointer changes", async () => {
  await withRepo(async (repo) => {
    await initRepo(repo);
    await commitFiles(repo, "root", { "a.txt": "old\n", ".gitattributes": "*.txt diff=hostile\n" });
    const marker = join(repo, "must-not-execute");
    const helper = join(repo, "hostile-helper");
    await writeFile(helper, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o700 });
    const head = await commitFiles(repo, "change", { "a.txt": "new\n" });
    for (const [key, value] of [
      ["diff.external", helper], ["diff.hostile.textconv", helper], ["diff.relative", "true"],
      ["diff.noprefix", "true"], ["diff.mnemonicPrefix", "true"], ["diff.submodule", "log"],
      ["diff.suppressBlankEmpty", "true"], ["log.showSignature", "true"],
    ]) await git(repo, "config", key!, value!);
    const result = await readRevisionReviewDiff(provider, { workspacePath: repo, target: head });
    assert.match(result.files.find((file) => file.path === "a.txt")?.patch ?? "", /diff --git a\/a.txt b\/a.txt/u);
    await assert.rejects(readFile(marker));
    assert.equal((await readReviewBranchCommits(provider, { workspacePath: repo })).commits[0]?.sha, head);
  });
});

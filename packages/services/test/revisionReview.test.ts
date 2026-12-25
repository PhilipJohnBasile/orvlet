// Run with: pnpm exec tsx --test packages/services/test/revisionReview.test.ts
// specs/multi-agent-commands.md "/review": target resolution (current branch with and without an
// upstream, a branch, a commit, a root commit, ranges), invalid and option-like revisions, empty
// ranges, per-file patches and skipped binary files, and the workspace subfolder scope.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { parseRevisionTarget } from "@orvlet/shared";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import { readRevisionReviewDiff, splitDiffByFile } from "../src/git/revisionReview.js";

const execFileAsync = promisify(execFile);
const provider = createGitCommandProvider();

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" },
  });
  return stdout.trim();
}

async function withRepo(run: (repo: string) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-revision-review-")));
  const repo = join(base, "repo");
  try {
    await mkdir(join(repo, "app"), { recursive: true });
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, "app", "math.js"), "export const add = (a, b) => a + b;\n");
    await writeFile(join(repo, "README.md"), "# Demo\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "initial");
    await git(repo, "switch", "-q", "-c", "feature/sub");
    await writeFile(join(repo, "app", "math.js"), "export const add = (a, b) => a - b;\nexport const sub = (a, b) => a - b;\n");
    await writeFile(join(repo, "app", "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1, 2, 3]));
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "Add sub");
    await run(repo);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("parses targets without running Git", () => {
  assert.deepEqual(parseRevisionTarget(""), { ok: true, target: { kind: "current" } });
  assert.deepEqual(parseRevisionTarget("main...feature/x"), { ok: true, target: { kind: "range", left: "main", right: "feature/x", mergeBase: true } });
  assert.deepEqual(parseRevisionTarget("HEAD~3.."), { ok: true, target: { kind: "range", left: "HEAD~3", right: "HEAD", mergeBase: false } });
  assert.deepEqual(parseRevisionTarget("abc123"), { ok: true, target: { kind: "single", rev: "abc123" } });
  assert.equal(parseRevisionTarget("--output=/tmp/x").ok, false);
  assert.equal(parseRevisionTarget("main feature").ok, false);
  assert.equal(parseRevisionTarget("a....b").ok, false);
  assert.equal(parseRevisionTarget("$(rm)").ok, false);
  assert.equal(parseRevisionTarget("x".repeat(201)).ok, false);
});

test("splits a diff per file", () => {
  const patches = splitDiffByFile(
    "diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/old.js b/new.js\nsimilarity index 90%\nrename from old.js\nrename to new.js\n--- a/old.js\n+++ b/new.js\n@@ -1 +1 @@\n-c\n+d\n",
  );
  assert.deepEqual([...patches.keys()], ["a.js", "new.js"]);
  assert.match(patches.get("a.js")!, /^diff --git a\/a.js b\/a.js[\s\S]*\+b$/u);
});

test("a branch is compared with the default branch; binary files carry no patch", async () => {
  await withRepo(async (repo) => {
    await git(repo, "switch", "-q", "main");
    const diff = await readRevisionReviewDiff(provider, { workspacePath: repo, target: "feature/sub" });
    assert.equal(diff.label, "changes on feature/sub since main");
    assert.equal(diff.baseCommit, await git(repo, "rev-parse", "main"));
    assert.equal(diff.headCommit, await git(repo, "rev-parse", "feature/sub"));
    const math = diff.files.find((file) => file.path === "app/math.js")!;
    assert.equal(math.kind, "modified");
    assert.deepEqual([math.added, math.removed], [2, 1]);
    assert.match(math.patch!, /\+export const sub/u);
    const logo = diff.files.find((file) => file.path === "app/logo.png")!;
    assert.equal(logo.binary, true);
    assert.equal(logo.kind, "added");
    assert.equal(logo.patch, undefined);
    assert.equal(diff.truncated, false);
  });
});

test("the current branch without an upstream is compared with main; main itself is refused", async () => {
  await withRepo(async (repo) => {
    const diff = await readRevisionReviewDiff(provider, { workspacePath: repo });
    assert.equal(diff.label, "changes on feature/sub since main");
    await git(repo, "switch", "-q", "main");
    await assert.rejects(readRevisionReviewDiff(provider, { workspacePath: repo }), /Nothing to compare the current branch with/u);
    await assert.rejects(readRevisionReviewDiff(provider, { workspacePath: repo, target: "main" }), /is the default branch/u);
  });
});

test("the current branch with an upstream is compared with it", async () => {
  await withRepo(async (repo) => {
    await git(repo, "branch", "-q", "--set-upstream-to=main");
    await writeFile(join(repo, "README.md"), "# Demo\n\nMore.\n");
    await git(repo, "commit", "-qam", "Docs");
    const diff = await readRevisionReviewDiff(provider, { workspacePath: repo });
    assert.equal(diff.label, "changes on feature/sub since main");
    assert.deepEqual(diff.files.map((file) => file.path).sort(), ["README.md", "app/logo.png", "app/math.js"]);
  });
});

test("a commit is compared with its parent; a root commit with the empty tree", async () => {
  await withRepo(async (repo) => {
    const head = await git(repo, "rev-parse", "HEAD");
    const diff = await readRevisionReviewDiff(provider, { workspacePath: repo, target: head.slice(0, 10) });
    assert.equal(diff.label, `commit ${head.slice(0, 7)} (Add sub)`);
    assert.equal(diff.baseCommit, await git(repo, "rev-parse", "HEAD^"));
    const root = await git(repo, "rev-list", "--max-parents=0", "HEAD");
    const rootDiff = await readRevisionReviewDiff(provider, { workspacePath: repo, target: root });
    assert.equal(rootDiff.baseRef, "(empty tree)");
    assert.deepEqual(rootDiff.files.map((file) => [file.path, file.kind]).sort(), [["README.md", "added"], ["app/math.js", "added"]]);
  });
});

test("ranges, unknown revisions and empty ranges", async () => {
  await withRepo(async (repo) => {
    const range = await readRevisionReviewDiff(provider, { workspacePath: repo, target: "main..feature/sub" });
    assert.equal(range.label, "changes in main..feature/sub");
    assert.equal(range.files.length, 2);
    await assert.rejects(readRevisionReviewDiff(provider, { workspacePath: repo, target: "nope" }), /"nope" is not a branch or commit/u);
    await assert.rejects(readRevisionReviewDiff(provider, { workspacePath: repo, target: "--help" }), /not a valid branch or commit name/u);
    await assert.rejects(readRevisionReviewDiff(provider, { workspacePath: repo, target: "HEAD..HEAD" }), /Nothing to review/u);
  });
});

test("a workspace in a subfolder sees only its own files, with workspace-relative paths", async () => {
  await withRepo(async (repo) => {
    await writeFile(join(repo, "README.md"), "# Changed\n");
    await git(repo, "commit", "-qam", "Docs");
    const diff = await readRevisionReviewDiff(provider, { workspacePath: join(repo, "app"), target: "main...feature/sub" });
    assert.deepEqual(diff.files.map((file) => file.path).sort(), ["logo.png", "math.js"]);
    const docsOnly = readRevisionReviewDiff(provider, { workspacePath: join(repo, "app"), target: "HEAD" });
    await assert.rejects(docsOnly, /changes no files here/u);
  });
});

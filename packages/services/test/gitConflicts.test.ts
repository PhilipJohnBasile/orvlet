// Run with: pnpm exec tsx --test packages/services/test/gitConflicts.test.ts
// Merge-conflict parsing (packages/shared/src/git-conflicts.ts) and the Host conflict service on
// real repositories (specs/merge-conflicts.md).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  applyConflictChoices,
  attachConflictBases,
  hasConflictMarkers,
  parseConflictMarkers,
} from "@orvlet/shared";
import { createGitConflictService } from "../src/git/conflictService.js";
import { createGitCliRepo } from "../src/git/repo/gitCliRepo.js";

const execFileAsync = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test Author",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test Author",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, env: GIT_ENV });
  return stdout;
}

async function gitMayFail(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd, env: GIT_ENV }).catch(() => undefined);
}

const GAP = "three\nfour\nsix\nseven\neight\nnine\n";

const TWO_WAY = [
  "top",
  "<<<<<<< HEAD",
  "ours 1",
  "ours 2",
  "=======",
  "theirs 1",
  ">>>>>>> feature",
  "middle",
  "<<<<<<< HEAD",
  "a",
  "=======",
  "b",
  ">>>>>>> feature",
  "end",
  "",
].join("\n");

test("parses two-way conflicts with labels and line numbers", () => {
  const parsed = parseConflictMarkers(TWO_WAY);
  assert.equal(parsed.malformed, false);
  assert.equal(parsed.hunks.length, 2);
  assert.deepEqual(parsed.hunks[0], {
    index: 0,
    startLine: 2,
    endLine: 7,
    oursLabel: "HEAD",
    theirsLabel: "feature",
    baseLabel: null,
    ours: ["ours 1", "ours 2"],
    theirs: ["theirs 1"],
    base: null,
  });
  assert.equal(parsed.hunks[1]!.startLine, 9);
  assert.equal(hasConflictMarkers(TWO_WAY), true);
  assert.equal(hasConflictMarkers("a\n<<<<<<<< eight is not a marker\n"), false);
});

test("parses diff3 conflicts with a base section and keeps CRLF", () => {
  const text = ["<<<<<<< ours", "x", "||||||| base", "o", "=======", "y", ">>>>>>> theirs", ""].join("\r\n");
  const parsed = parseConflictMarkers(text);
  assert.equal(parsed.lineEnding, "\r\n");
  assert.deepEqual(parsed.hunks[0]!.base, ["o"]);
  assert.equal(parsed.hunks[0]!.baseLabel, "base");
  const resolved = applyConflictChoices(text, [{ index: 0, choice: "both" }]);
  assert.deepEqual(resolved, { ok: true, content: "x\r\ny\r\n" });
});

test("reports malformed marker orders", () => {
  for (const text of [
    "<<<<<<< a\nx\n>>>>>>> b\n",
    "<<<<<<< a\nx\n=======\ny\n",
    ">>>>>>> b\n",
    "<<<<<<< a\n<<<<<<< b\n=======\n>>>>>>> c\n",
    "<<<<<<< a\n=======\n||||||| b\n>>>>>>> c\n",
  ]) {
    const parsed = parseConflictMarkers(text);
    assert.equal(parsed.malformed, true, text);
    assert.ok(parsed.malformedReason);
    assert.equal(applyConflictChoices(text, [{ index: 0, choice: "ours" }]).ok, false);
  }
});

test("applies ours, theirs and both, leaving unchosen hunks", () => {
  const ours = applyConflictChoices(TWO_WAY, [{ index: 0, choice: "ours" }]);
  assert.ok(ours.ok);
  assert.ok(ours.content.startsWith("top\nours 1\nours 2\nmiddle\n<<<<<<< HEAD\n"));
  const all = applyConflictChoices(TWO_WAY, [
    { index: 0, choice: "theirs" },
    { index: 1, choice: "both" },
  ]);
  assert.deepEqual(all, { ok: true, content: "top\ntheirs 1\nmiddle\na\nb\nend\n" });
  const unknown = applyConflictChoices(TWO_WAY, [{ index: 5, choice: "ours" }]);
  assert.equal(unknown.ok, false);
});

test("attaches bases from a diff3 merge by ours and theirs text", () => {
  const diff3 = ["top", "<<<<<<< o", "ours 1", "ours 2", "||||||| b", "base 1", "=======", "theirs 1", ">>>>>>> t", "middle", "<<<<<<< o", "a", "||||||| b", "=======", "b", ">>>>>>> t", ""].join("\n");
  const hunks = attachConflictBases(parseConflictMarkers(TWO_WAY).hunks, diff3);
  assert.deepEqual(hunks[0]!.base, ["base 1"]);
  assert.deepEqual(hunks[1]!.base, []);
  assert.equal(attachConflictBases(parseConflictMarkers(TWO_WAY).hunks, null)[0]!.base, null);
});

async function withConflictedRepo(run: (repo: string) => Promise<void>, mode: "merge" | "rebase" = "merge"): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-conflict-test-")));
  const repo = join(base, "repo");
  try {
    await mkdir(repo, { recursive: true });
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, "app.txt"), `one\ntwo\n${GAP}five\n`);
    await writeFile(join(repo, "clean.txt"), "clean\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "base");
    await git(repo, "checkout", "-q", "-b", "feature");
    await writeFile(join(repo, "app.txt"), `one\nTWO from feature\n${GAP}five feature\n`);
    await git(repo, "commit", "-q", "-am", "feature");
    await git(repo, "checkout", "-q", "main");
    await writeFile(join(repo, "app.txt"), `one\ntwo from main\n${GAP}five main\n`);
    await git(repo, "commit", "-q", "-am", "main");
    if (mode === "merge") await gitMayFail(repo, "merge", "feature");
    else {
      await git(repo, "checkout", "-q", "feature");
      await gitMayFail(repo, "rebase", "main");
    }
    await run(repo);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("a merge conflict: state, hunks with bases from the index, resolve and mark resolved", async () => {
  await withConflictedRepo(async (repo) => {
    const service = createGitConflictService({ repo: createGitCliRepo() });
    const headBefore = (await git(repo, "rev-parse", "HEAD")).trim();
    const state = await service.getConflictState({ workspacePath: repo });
    assert.equal(state.operation, "merge");
    assert.deepEqual(state.files.map((file) => file.workspaceRelativePath), ["app.txt"]);

    const file = await service.getConflictFile({ workspacePath: repo, path: "app.txt" });
    assert.equal(file.kind, "text");
    assert.equal(file.hunks.length, 2);
    assert.deepEqual(file.hunks[0]!.ours, ["two from main"]);
    assert.deepEqual(file.hunks[0]!.theirs, ["TWO from feature"]);
    assert.deepEqual(file.hunks[0]!.base, ["two"], "base from the index stages");
    assert.equal(file.hunks[0]!.baseLabel, "common ancestor");
    assert.deepEqual(file.hunks[1]!.base, ["five"]);

    const stale = await service.resolveConflictHunks({
      workspacePath: repo,
      path: "app.txt",
      expectedFingerprint: "0".repeat(64),
      choices: [{ index: 0, choice: "ours" }],
    });
    assert.equal(stale.status, "stale");

    const first = await service.resolveConflictHunks({
      workspacePath: repo,
      path: "app.txt",
      expectedFingerprint: file.fingerprint!,
      choices: [{ index: 0, choice: "theirs" }],
    });
    assert.equal(first.status, "ok");
    const partly = await readFile(join(repo, "app.txt"), "utf8");
    assert.ok(partly.startsWith(`one\nTWO from feature\n${GAP}<<<<<<< HEAD\n`));

    const refused = await service.markConflictResolved({ workspacePath: repo, path: "app.txt", confirmed: undefined as unknown as true });
    assert.equal(refused.status, "refused");
    const withMarkers = await service.markConflictResolved({ workspacePath: repo, path: "app.txt", confirmed: true });
    assert.equal(withMarkers.status, "markers-present");

    const reread = await service.getConflictFile({ workspacePath: repo, path: "app.txt" });
    const saved = await service.saveConflictFile({
      workspacePath: repo,
      path: "app.txt",
      expectedFingerprint: reread.fingerprint!,
      content: `one\nTWO from feature\n${GAP}five both\n`,
    });
    assert.equal(saved.status, "ok");
    const marked = await service.markConflictResolved({ workspacePath: repo, path: "app.txt", confirmed: true });
    assert.equal(marked.status, "ok");
    assert.deepEqual((await service.getConflictState({ workspacePath: repo })).files, []);
    // Nothing was committed and the merge is still in progress for the user to continue.
    assert.equal((await git(repo, "rev-parse", "HEAD")).trim(), headBefore);
    assert.equal((await service.getConflictState({ workspacePath: repo })).operation, "merge");
    assert.match(await git(repo, "status", "--porcelain"), /^M {2}app\.txt$/mu);

    const notConflicted = await service.resolveConflictHunks({
      workspacePath: repo,
      path: "clean.txt",
      expectedFingerprint: "x",
      choices: [{ index: 0, choice: "ours" }],
    });
    assert.equal(notConflicted.status, "not-conflicted");
    const outside = await service.saveConflictFile({ workspacePath: repo, path: "../escape.txt", expectedFingerprint: "x", content: "" });
    assert.equal(outside.status, "refused");
  });
});

test("a rebase conflict is reported as a rebase", async () => {
  await withConflictedRepo(async (repo) => {
    const service = createGitConflictService({ repo: createGitCliRepo() });
    const state = await service.getConflictState({ workspacePath: repo });
    assert.equal(state.operation, "rebase");
    assert.equal(state.files.length, 1);
    const file = await service.getConflictFile({ workspacePath: repo, path: join(repo, "app.txt") });
    assert.equal(file.operation, "rebase");
    assert.equal(file.hunks.length, 2);
  }, "rebase");
});

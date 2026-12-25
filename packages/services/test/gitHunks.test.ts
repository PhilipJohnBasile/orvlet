import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  buildGitApplyCommand,
  parseGitFilePatch,
  unquoteGitPath,
  type GitDiffFilePatch,
  type GitHunkSelection,
} from "@orvlet/shared";
import { parseGitBlamePorcelain } from "../src/git/blame.js";
import { buildHunkPatch, quoteGitPath } from "../src/git/hunkPatch.js";
import { createGitHunkService } from "../src/git/hunkService.js";
import { createGitCliRepo } from "../src/git/repo/gitCliRepo.js";

const execFileAsync = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test Author",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test Author",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, env: GIT_ENV });
  return stdout;
}

async function withRepo(run: (repo: string) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-hunk-test-")));
  const repo = join(base, "repo");
  try {
    await mkdir(repo, { recursive: true });
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.name", "Test Author");
    await git(repo, "config", "user.email", "test@example.invalid");
    await git(repo, "config", "commit.gpgsign", "false");
    await run(repo);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

const TWENTY = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);

function lines(values: readonly string[]): string {
  return `${values.join("\n")}\n`;
}

async function commitFile(repo: string, name: string, content: string): Promise<void> {
  await writeFile(join(repo, name), content);
  await git(repo, "add", "--", name);
  await git(repo, "commit", "-q", "-m", `add ${name}`);
}

function parse(patch: string): GitDiffFilePatch {
  const file = parseGitFilePatch(patch);
  assert.ok(file, "patch parses");
  return file;
}

function select(file: GitDiffFilePatch, hunkIndexes: number[], lineIndices?: number[]): GitHunkSelection[] {
  return hunkIndexes.map((index) => {
    const hunk = file.hunks[index]!;
    return {
      oldStart: hunk.oldStart,
      oldLines: hunk.oldLines,
      newStart: hunk.newStart,
      newLines: hunk.newLines,
      fingerprint: hunk.fingerprint,
      ...(lineIndices ? { lineIndices } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// Pure patch construction
// ---------------------------------------------------------------------------

const MIXED_PATCH = [
  "diff --git a/f.txt b/f.txt",
  "index 1111111..2222222 100644",
  "--- a/f.txt",
  "+++ b/f.txt",
  "@@ -1,4 +1,4 @@ intro",
  " a",
  "-b",
  "+B",
  " c",
  " d",
  "@@ -10,3 +10,4 @@",
  " j",
  " k",
  "+k2",
  " l",
  "",
].join("\n");

test("parses hunks, sections and stable fingerprints", () => {
  const file = parse(MIXED_PATCH);
  assert.equal(file.hunks.length, 2);
  assert.equal(file.hunks[0]!.section, "intro");
  assert.deepEqual(
    file.hunks[0]!.lines.map((line) => line.kind),
    ["context", "remove", "add", "context", "context"],
  );
  assert.equal(file.hunks[0]!.fingerprint, parse(MIXED_PATCH).hunks[0]!.fingerprint);
  assert.notEqual(file.hunks[0]!.fingerprint, file.hunks[1]!.fingerprint);
});

test("builds a patch for one hunk and shifts later hunk positions", () => {
  const file = parse(MIXED_PATCH);
  const onlySecond = buildHunkPatch({
    file,
    selections: [{ hunk: file.hunks[1]!, lineIndices: null }],
    reverse: false,
  });
  assert.ok(onlySecond.ok);
  assert.match(onlySecond.patch, /^@@ -10,3 \+10,4 @@$/m);
  assert.doesNotMatch(onlySecond.patch, /^index /m);

  const addOnly = parse(MIXED_PATCH.replace("-b\n+B\n", "+b2\n").replace("@@ -1,4 +1,4 @@", "@@ -1,3 +1,4 @@"));
  const both = buildHunkPatch({
    file: addOnly,
    selections: addOnly.hunks.map((hunk) => ({ hunk, lineIndices: null })),
    reverse: false,
  });
  assert.ok(both.ok);
  // The first hunk adds a line, so the second hunk's new side starts one line later.
  assert.match(both.patch, /^@@ -10,3 \+11,4 @@$/m);
});

test("partial selection: forward turns unselected removals into context and drops unselected additions", () => {
  const file = parse(MIXED_PATCH);
  const removalOnly = buildHunkPatch({
    file,
    selections: [{ hunk: file.hunks[0]!, lineIndices: new Set([1]) }],
    reverse: false,
  });
  assert.ok(removalOnly.ok);
  assert.equal(removalOnly.changedLineCount, 1);
  assert.ok(removalOnly.patch.includes("@@ -1,4 +1,3 @@ intro\n a\n-b\n c\n d\n"));

  const additionOnly = buildHunkPatch({
    file,
    selections: [{ hunk: file.hunks[0]!, lineIndices: new Set([2]) }],
    reverse: false,
  });
  assert.ok(additionOnly.ok);
  assert.ok(additionOnly.patch.includes("@@ -1,4 +1,5 @@ intro\n a\n b\n+B\n c\n d\n"));
});

test("partial selection: reverse turns unselected additions into context and drops unselected removals", () => {
  const file = parse(MIXED_PATCH);
  const additionOnly = buildHunkPatch({
    file,
    selections: [{ hunk: file.hunks[0]!, lineIndices: new Set([2]) }],
    reverse: true,
  });
  assert.ok(additionOnly.ok);
  assert.ok(additionOnly.patch.includes("@@ -1,3 +1,4 @@ intro\n a\n+B\n c\n d\n"));
});

test("keeps no-newline-at-end markers with their line", () => {
  const patch = [
    "diff --git a/n.txt b/n.txt",
    "--- a/n.txt",
    "+++ b/n.txt",
    "@@ -1,2 +1,3 @@",
    " a",
    " b",
    "+c",
    "\\ No newline at end of file",
    "",
  ].join("\n");
  const file = parse(patch);
  assert.equal(file.hunks[0]!.lines[2]!.noNewlineAtEnd, true);
  const built = buildHunkPatch({ file, selections: [{ hunk: file.hunks[0]!, lineIndices: null }], reverse: false });
  assert.ok(built.ok);
  assert.ok(built.patch.endsWith("+c\n\\ No newline at end of file\n"));
});

test("new files: whole selection keeps creation headers, partial becomes a modification", () => {
  const patch = [
    "diff --git a/new.txt b/new.txt",
    "new file mode 100644",
    "index 0000000..3333333",
    "--- /dev/null",
    "+++ b/new.txt",
    "@@ -0,0 +1,3 @@",
    "+x",
    "+y",
    "+z",
    "",
  ].join("\n");
  const file = parse(patch);
  assert.equal(file.isNewFile, true);
  const whole = buildHunkPatch({ file, selections: [{ hunk: file.hunks[0]!, lineIndices: null }], reverse: true });
  assert.ok(whole.ok);
  assert.match(whole.patch, /^new file mode 100644$/m);
  assert.match(whole.patch, /^--- \/dev\/null$/m);

  const partial = buildHunkPatch({
    file,
    selections: [{ hunk: file.hunks[0]!, lineIndices: new Set([1]) }],
    reverse: true,
  });
  assert.ok(partial.ok);
  assert.doesNotMatch(partial.patch, /new file mode/);
  assert.ok(partial.patch.includes("--- a/new.txt\n+++ b/new.txt\n@@ -1,2 +1,3 @@\n x\n+y\n z\n"));
});

test("deleted files refuse a partial selection", () => {
  const patch = [
    "diff --git a/gone.txt b/gone.txt",
    "deleted file mode 100644",
    "--- a/gone.txt",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-p",
    "-q",
    "",
  ].join("\n");
  const file = parse(patch);
  const partial = buildHunkPatch({
    file,
    selections: [{ hunk: file.hunks[0]!, lineIndices: new Set([0]) }],
    reverse: true,
  });
  assert.equal(partial.ok, false);
  const whole = buildHunkPatch({ file, selections: [{ hunk: file.hunks[0]!, lineIndices: null }], reverse: true });
  assert.ok(whole.ok);
  assert.match(whole.patch, /^deleted file mode 100644$/m);
});

test("renamed files are patched as a modification of the new path", () => {
  const patch = [
    "diff --git a/old name.txt b/new name.txt",
    "similarity index 90%",
    "rename from old name.txt",
    "rename to new name.txt",
    "index 1111111..2222222 100644",
    "--- a/old name.txt",
    "+++ b/new name.txt",
    "@@ -1,2 +1,2 @@",
    " keep",
    "-old",
    "+new",
    "",
  ].join("\n");
  const file = parse(patch);
  assert.equal(file.isRename, true);
  assert.equal(file.oldPath, "old name.txt");
  assert.equal(file.newPath, "new name.txt");
  const built = buildHunkPatch({ file, selections: [{ hunk: file.hunks[0]!, lineIndices: null }], reverse: true });
  assert.ok(built.ok);
  assert.ok(built.patch.startsWith("diff --git a/new name.txt b/new name.txt\n--- a/new name.txt\n+++ b/new name.txt\n"));
  assert.doesNotMatch(built.patch, /rename/);
});

test("quotes and unquotes non-ASCII paths the way Git does", () => {
  const quoted = quoteGitPath('café "x".txt');
  assert.equal(quoted, '"caf\\303\\251 \\"x\\".txt"');
  assert.equal(unquoteGitPath(quoted), 'café "x".txt');
  assert.equal(quoteGitPath("plain/path.ts"), "plain/path.ts");
});

test("git apply command uses a quoted heredoc with a delimiter absent from the patch", () => {
  assert.equal(buildGitApplyCommand("+a\n"), "git apply <<'ORVLET_PATCH'\n+a\nORVLET_PATCH\n");
  const tricky = buildGitApplyCommand("ORVLET_PATCH\n");
  assert.ok(tricky.startsWith("git apply <<'ORVLET_PATCH_END'\n"));
  assert.ok(tricky.endsWith("\nORVLET_PATCH_END\n"));
});

test("parses git blame porcelain including repeated commits and uncommitted lines", () => {
  const sha = "a".repeat(40);
  const zero = "0".repeat(40);
  const porcelain = [
    `${sha} 1 1 2`,
    "author Ada",
    "author-mail <ada@example.invalid>",
    "author-time 1700000000",
    "author-tz +0000",
    "summary First commit",
    "filename f.txt",
    "\tone",
    `${sha} 2 2`,
    "\ttwo",
    `${zero} 3 3 1`,
    "author Not Committed Yet",
    "author-time 1800000000",
    "summary Version of f.txt from f.txt",
    "filename f.txt",
    "\tthree",
    "",
  ].join("\n");
  const parsed = parseGitBlamePorcelain(porcelain);
  assert.deepEqual(
    parsed.map((line) => [line.line, line.author, line.summary, line.isUncommitted]),
    [
      [1, "Ada", "First commit", false],
      [2, "Ada", "First commit", false],
      [3, "", "", true],
    ],
  );
  assert.equal(parsed[0]!.authorTime, 1700000000);
});

// ---------------------------------------------------------------------------
// Real repositories
// ---------------------------------------------------------------------------

async function diffOf(repo: string, cached: boolean, ...paths: string[]): Promise<GitDiffFilePatch> {
  const patch = await git(repo, "diff", ...(cached ? ["--cached"] : []), "--find-renames", "--", ...paths);
  return parse(patch);
}

test("stages, unstages and reverts single hunks and selected lines on a real repository", async () => {
  await withRepo(async (repo) => {
    await commitFile(repo, "f.txt", lines(TWENTY));
    const changed = [...TWENTY];
    changed[1] = "line 2 changed";
    changed[17] = "line 18 changed";
    await writeFile(join(repo, "f.txt"), lines(changed));
    const service = createGitHunkService({ repo: createGitCliRepo() });

    const unstaged = await diffOf(repo, false, "f.txt");
    assert.equal(unstaged.hunks.length, 2);
    const staged = await service.applyHunks({
      workspacePath: repo,
      path: "f.txt",
      source: "unstaged",
      action: "stage",
      hunks: select(unstaged, [1]),
    });
    assert.equal(staged.status, "applied");
    const cachedAfterStage = await git(repo, "diff", "--cached");
    assert.match(cachedAfterStage, /\+line 18 changed/);
    assert.doesNotMatch(cachedAfterStage, /line 2 changed/);

    // Unstage it again.
    const stagedDiff = await diffOf(repo, true, "f.txt");
    const unstagedResult = await service.applyHunks({
      workspacePath: repo,
      path: "f.txt",
      source: "staged",
      action: "unstage",
      hunks: select(stagedDiff, [0]),
    });
    assert.equal(unstagedResult.status, "applied");
    assert.equal(await git(repo, "diff", "--cached"), "");

    // Stage only the added line of the first hunk (a replacement is a removal and an addition).
    const fresh = await diffOf(repo, false, "f.txt");
    const firstHunk = fresh.hunks[0]!;
    const addIndex = firstHunk.lines.findIndex((line) => line.kind === "add");
    const partial = await service.applyHunks({
      workspacePath: repo,
      path: "f.txt",
      source: "unstaged",
      action: "stage",
      hunks: select(fresh, [0], [addIndex]),
    });
    assert.equal(partial.status, "applied");
    const indexContent = await git(repo, "show", ":f.txt");
    assert.ok(indexContent.includes("line 2\nline 2 changed\nline 3\n"));

    // Revert the second hunk in the working tree, then undo the revert.
    const beforeRevert = await readFile(join(repo, "f.txt"), "utf8");
    const current = await diffOf(repo, false, "f.txt");
    const secondIndex = current.hunks.findIndex((hunk) => hunk.lines.some((line) => line.text === "line 18 changed"));
    const reverted = await service.applyHunks({
      workspacePath: repo,
      path: "f.txt",
      source: "unstaged",
      action: "revert",
      hunks: select(current, [secondIndex]),
    });
    assert.equal(reverted.status, "applied");
    assert.ok(reverted.status === "applied" && reverted.undoToken);
    const afterRevert = await readFile(join(repo, "f.txt"), "utf8");
    assert.ok(afterRevert.includes("line 18\n"));
    assert.ok(!afterRevert.includes("line 18 changed"));
    const undone = await service.undoHunkRevert({ workspacePath: repo, undoToken: reverted.undoToken! });
    assert.equal(undone.status, "applied");
    assert.equal(await readFile(join(repo, "f.txt"), "utf8"), beforeRevert);
    const again = await service.undoHunkRevert({ workspacePath: repo, undoToken: reverted.undoToken! });
    assert.equal(again.status, "expired");
  });
});

test("refuses stale hunks and reverts of staged content without writing", async () => {
  await withRepo(async (repo) => {
    await commitFile(repo, "f.txt", lines(TWENTY));
    const changed = [...TWENTY];
    changed[4] = "five";
    await writeFile(join(repo, "f.txt"), lines(changed));
    const service = createGitHunkService({ repo: createGitCliRepo() });
    const diff = await diffOf(repo, false, "f.txt");
    changed[4] = "FIVE";
    await writeFile(join(repo, "f.txt"), lines(changed));
    const stale = await service.applyHunks({
      workspacePath: repo,
      path: "f.txt",
      source: "unstaged",
      action: "stage",
      hunks: select(diff, [0]),
    });
    assert.equal(stale.status, "stale");
    assert.equal(await git(repo, "diff", "--cached"), "");
    const refused = await service.applyHunks({
      workspacePath: repo,
      path: "f.txt",
      source: "staged",
      action: "revert",
      hunks: select(diff, [0]),
    });
    assert.equal(refused.status, "refused");
  });
});

test("handles no-newline-at-EOF and staged renames on a real repository", async () => {
  await withRepo(async (repo) => {
    await commitFile(repo, "eof.txt", "a\nb\n");
    await writeFile(join(repo, "eof.txt"), "a\nb\nc");
    const service = createGitHunkService({ repo: createGitCliRepo() });
    const eof = await diffOf(repo, false, "eof.txt");
    const stagedEof = await service.applyHunks({
      workspacePath: repo,
      path: "eof.txt",
      source: "unstaged",
      action: "stage",
      hunks: select(eof, [0]),
    });
    assert.equal(stagedEof.status, "applied");
    assert.equal(await git(repo, "show", ":eof.txt"), "a\nb\nc");

    await commitFile(repo, "old.txt", lines(TWENTY));
    await git(repo, "mv", "old.txt", "renamed.txt");
    const renamedContent = [...TWENTY];
    renamedContent[9] = "line ten";
    await writeFile(join(repo, "renamed.txt"), lines(renamedContent));
    await git(repo, "add", "renamed.txt");
    // The Host resolves the original path itself, so the UI sees the rename-aware hunks.
    const hunks = await service.getDiffHunks({ workspacePath: repo, path: "renamed.txt", source: "staged" });
    assert.equal(hunks.status, "ok");
    const renameDiff = hunks.status === "ok" && hunks.file ? hunks.file : parse("");
    assert.equal(renameDiff.isRename, true);
    const unstaged = await service.applyHunks({
      workspacePath: repo,
      path: "renamed.txt",
      source: "staged",
      action: "unstage",
      hunks: select(renameDiff, [0]),
    });
    assert.equal(unstaged.status, "applied");
    // The rename stays staged; only the content change left the index.
    const status = await git(repo, "status", "--porcelain");
    assert.match(status, /^R. old\.txt -> renamed\.txt$/m);
    assert.equal(await git(repo, "show", ":renamed.txt"), lines(TWENTY));
  });
});

test("blames a visible range on a real repository", async () => {
  await withRepo(async (repo) => {
    await commitFile(repo, "b.txt", lines(TWENTY));
    await writeFile(join(repo, "b.txt"), lines([...TWENTY.slice(0, 19), "changed"]));
    const service = createGitHunkService({ repo: createGitCliRepo() });
    // Git clamps an end past the last line, so a visible range near the end still works.
    const ok = await service.getBlame({ workspacePath: repo, path: "b.txt", startLine: 18, endLine: 25 });
    assert.equal(ok.status, "ok");
    assert.ok(ok.status === "ok");
    assert.deepEqual(
      ok.lines.map((line) => [line.line, line.author, line.isUncommitted]),
      [
        [18, "Test Author", false],
        [19, "Test Author", false],
        [20, "", true],
      ],
    );
    await writeFile(join(repo, "untracked.txt"), "x\n");
    const untrackedHunks = await service.getDiffHunks({ workspacePath: repo, path: "untracked.txt", source: "unstaged" });
    assert.equal(untrackedHunks.status, "unavailable");
    const untracked = await service.getBlame({ workspacePath: repo, path: "untracked.txt", startLine: 1, endLine: 1 });
    assert.equal(untracked.status, "unavailable");
    const pastEnd = await service.getBlame({ workspacePath: repo, path: "b.txt", startLine: 40, endLine: 50 });
    assert.equal(pastEnd.status, "unavailable");
  });
});

test("diff --git headers give the paths of binary and quoted file patches", async () => {
  const { parseGitDiffHeaderPaths, parseGitFilePatch } = await import("@orvlet/shared");
  assert.deepEqual(parseGitDiffHeaderPaths("diff --git a/img/a b.png b/img/a b.png"), { oldPath: "img/a b.png", newPath: "img/a b.png" });
  assert.deepEqual(parseGitDiffHeaderPaths('diff --git "a/caf\\303\\251.bin" "b/caf\\303\\251.bin"'), { oldPath: "café.bin", newPath: "café.bin" });
  assert.deepEqual(parseGitDiffHeaderPaths("diff --git a/old.txt b/new.txt"), { oldPath: "old.txt", newPath: "new.txt" });
  const binary = parseGitFilePatch("diff --git a/x.bin b/x.bin\nindex 1111111..2222222 100644\nBinary files a/x.bin and b/x.bin differ\n");
  assert.equal(binary?.newPath, "x.bin");
  assert.equal(binary?.isBinary, true);
  const created = parseGitFilePatch("diff --git a/n.bin b/n.bin\nnew file mode 100644\nindex 0000000..2222222\nBinary files /dev/null and b/n.bin differ\n");
  assert.equal(created?.oldPath, null);
  assert.equal(created?.newPath, "n.bin");
});

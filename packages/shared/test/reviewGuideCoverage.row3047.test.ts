// Run with: pnpm exec tsx --test packages/shared/test/reviewGuideCoverage.row3047.test.ts
// Row 3047 (specs/review-guide.md): "every changed file covered" rests on parseDiffFiles reading Git's real output.
// Every diff here is produced by Git in a disposable repository; only the malformed-header cases then corrupt one line.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { parseDiffFiles } from "../src/review-guide.js";

const root = mkdtempSync(join(tmpdir(), "orvlet-review-guide-coverage-"));
after(() => rmSync(root, { recursive: true, force: true }));

// The person's own Git configuration must not change the diff under test.
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "core.quotePath=true", "-c", "core.hooksPath=/dev/null", ...args], { cwd, env: GIT_ENV, encoding: "utf8" });

const put = (repo: string, path: string, body: string | Buffer): void => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), body);
};
const move = (repo: string, from: string, to: string): void => {
  mkdirSync(dirname(join(repo, to)), { recursive: true });
  renameSync(join(repo, from), join(repo, to));
};

/** Git's own diff between a commit of `before` and the commit `change` makes on top of it. */
function realDiff(name: string, before: Record<string, string | Buffer>, change: (repo: string) => void): string {
  const repo = join(root, name);
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  for (const [path, body] of Object.entries(before)) put(repo, path, body);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  change(repo);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "change");
  return git(repo, "diff", "-M", "HEAD~1", "HEAD");
}

const numbered = (count: number, prefix: string): string => Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}`).join("\n") + "\n";
const withLine = (text: string, line: number, replacement: string): string => text.split("\n").map((value, index) => (index === line - 1 ? replacement : value)).join("\n");
const hasLine = (diff: string, line: string): boolean => diff.split("\n").includes(line);
const sortedPaths = (diff: string): string[] => parseDiffFiles(diff).map((entry) => entry.path).sort();

function entryFor(diff: string, path: string): { path: string; lines: Set<number> } {
  const entry = parseDiffFiles(diff).find((candidate) => candidate.path === path);
  assert.ok(entry, `${JSON.stringify(path)} is missing from ${JSON.stringify(parseDiffFiles(diff).map((file) => file.path))}`);
  return entry;
}
function assertLines(entry: { path: string; lines: Set<number> }, expected: { has: number[]; lacks?: number[] }): void {
  for (const line of expected.has) assert.ok(entry.lines.has(line), `${entry.path} should hold line ${line}; it holds ${[...entry.lines].join(",")}`);
  for (const line of expected.lacks ?? []) assert.ok(!entry.lines.has(line), `${entry.path} must not hold line ${line}, which belongs to another file`);
}

test("an ordinary file keeps its plain path and changed lines", () => {
  const body = numbered(30, "plain");
  const diff = realDiff("ordinary", { "src/app.ts": body, "docs/has space.md": numbered(12, "spaced") }, (repo) => {
    put(repo, "src/app.ts", withLine(body, 10, "changed"));
    put(repo, "docs/has space.md", withLine(numbered(12, "spaced"), 4, "changed"));
  });
  assert.ok(hasLine(diff, "diff --git a/src/app.ts b/src/app.ts"));
  assert.ok(hasLine(diff, "diff --git a/docs/has space.md b/docs/has space.md"));
  assert.deepEqual(sortedPaths(diff), ["docs/has space.md", "src/app.ts"]);
  assertLines(entryFor(diff, "src/app.ts"), { has: [10] });
  assertLines(entryFor(diff, "docs/has space.md"), { has: [4] });
});

const QUOTED = [
  { name: "an escaped double quote", path: 'say "hi".md', header: String.raw`diff --git "a/say \"hi\".md" "b/say \"hi\".md"` },
  { name: "an escaped backslash", path: "back\\slash.md", header: String.raw`diff --git "a/back\\slash.md" "b/back\\slash.md"` },
  { name: "an escaped tab", path: "tab\tname.md", header: String.raw`diff --git "a/tab\tname.md" "b/tab\tname.md"` },
  { name: "octal-escaped UTF-8", path: "café.md", header: String.raw`diff --git "a/caf\303\251.md" "b/caf\303\251.md"` },
  { name: "octal-escaped UTF-8 in a folder ending in ' b'", path: "café b/notes.md", header: String.raw`diff --git "a/caf\303\251 b/notes.md" "b/caf\303\251 b/notes.md"` },
];
QUOTED.forEach(({ name, path, header }, index) => {
  test(`a Git-quoted path with ${name} is covered under its real name`, () => {
    const body = numbered(12, "quoted");
    const diff = realDiff(`quoted-${index}`, { [path]: body }, (repo) => put(repo, path, withLine(body, 7, "changed")));
    assert.ok(hasLine(diff, header), `the fixture must exercise Git's quoted form; got:\n${diff}`);
    assert.deepEqual(sortedPaths(diff), [path]);
    assertLines(entryFor(diff, path), { has: [7] });
  });
});

test("an unquoted path containing ' b/' is covered under its real name", () => {
  const body = numbered(12, "plan");
  const diff = realDiff("unquoted-b", { "Plan b/notes.md": body }, (repo) => put(repo, "Plan b/notes.md", withLine(body, 7, "changed")));
  assert.ok(hasLine(diff, "diff --git a/Plan b/notes.md b/Plan b/notes.md"));
  assert.deepEqual(sortedPaths(diff), ["Plan b/notes.md"]);
  assertLines(entryFor(diff, "Plan b/notes.md"), { has: [7] });
});

test("a trailing-space filename stays distinct from the otherwise identical filename", () => {
  const body = numbered(12, "space");
  const diff = realDiff("trailing-space", { "foo": body, "foo ": body }, (repo) => {
    put(repo, "foo", withLine(body, 4, "plain changed"));
    put(repo, "foo ", withLine(body, 8, "trailing space changed"));
  });
  assert.deepEqual(sortedPaths(diff), ["foo", "foo "]);
  assertLines(entryFor(diff, "foo"), { has: [4], lacks: [8] });
  assertLines(entryFor(diff, "foo "), { has: [8], lacks: [4] });
});

test("rename metadata preserves leading and trailing filename spaces", () => {
  const first = numbered(20, "first");
  const second = numbered(20, "second");
  const diff = realDiff("renamed-spaces", { "first.txt": first, "second.txt": second }, (repo) => {
    move(repo, "first.txt", " leading.txt");
    move(repo, "second.txt", "trailing.txt ");
  });
  assert.deepEqual(sortedPaths(diff), [" leading.txt", "trailing.txt "]);
});

test("successive files and hunks keep separate line numbers, in diff order, around a quoted file", () => {
  const first = numbered(30, "first");
  const quoted = numbered(30, "quoted");
  const last = numbered(60, "last");
  const quotedPath = 'say "hi".md';
  const diff = realDiff("successive", { "a.txt": first, [quotedPath]: quoted, "z.txt": last }, (repo) => {
    put(repo, "a.txt", withLine(withLine(first, 3, "first changed"), 25, "first changed again"));
    put(repo, quotedPath, withLine(quoted, 15, "quoted changed"));
    // One line inserted after line 8, so the original line 40 is new-side line 41.
    put(repo, "z.txt", withLine(withLine(last, 40, "last changed"), 8, "last 8\ninserted"));
  });
  assert.deepEqual(parseDiffFiles(diff).map((entry) => entry.path), ["a.txt", quotedPath, "z.txt"]);
  // Each file's changed lines sit outside every other file's hunks, so a leak between files cannot pass as context.
  assertLines(entryFor(diff, "a.txt"), { has: [3, 25], lacks: [9, 15, 41] });
  assertLines(entryFor(diff, quotedPath), { has: [15], lacks: [3, 9, 25, 41] });
  assertLines(entryFor(diff, "z.txt"), { has: [9, 41], lacks: [3, 15, 25] });
});

test("changes without new-side lines stay covered: new, deleted, mode-only, binary and exact rename", () => {
  const diff = realDiff(
    "no-hunks",
    { "gone.txt": numbered(8, "gone"), "run.sh": "#!/bin/sh\n", "image.bin": Buffer.from([0, 1, 2, 3]), "moved.txt": numbered(20, "moved") },
    (repo) => {
      unlinkSync(join(repo, "gone.txt"));
      put(repo, "empty.txt", "");
      chmodSync(join(repo, "run.sh"), 0o755);
      put(repo, "image.bin", Buffer.from([0, 9, 8, 7]));
      move(repo, "moved.txt", "arrived.txt");
    },
  );
  for (const line of ["deleted file mode 100644", "new file mode 100644", "old mode 100644", "new mode 100755", "Binary files a/image.bin and b/image.bin differ", "rename to arrived.txt"]) {
    assert.ok(hasLine(diff, line), `the fixture must contain ${JSON.stringify(line)}; got:\n${diff}`);
  }
  assert.deepEqual(sortedPaths(diff), ["arrived.txt", "empty.txt", "gone.txt", "image.bin", "run.sh"]);
  for (const entry of parseDiffFiles(diff)) assert.equal(entry.lines.size, 0, `${entry.path} adds no lines`);
});

test("a quoted binary file is covered and the next file's hunks stay its own", () => {
  const path = "café.bin";
  const body = numbered(12, "after");
  const diff = realDiff("quoted-binary", { [path]: Buffer.from([0, 1, 2, 3]), "z.txt": body }, (repo) => {
    put(repo, path, Buffer.from([0, 9, 8, 7]));
    put(repo, "z.txt", withLine(body, 6, "changed"));
  });
  assert.ok(hasLine(diff, String.raw`Binary files "a/caf\303\251.bin" and "b/caf\303\251.bin" differ`));
  assert.deepEqual(sortedPaths(diff), [path, "z.txt"].sort());
  assert.equal(entryFor(diff, path).lines.size, 0);
  assertLines(entryFor(diff, "z.txt"), { has: [6] });
});

// A rename's header holds two different names, so ' b/' in either cannot be split from the header alone: Git's
// `rename to` line is the unambiguous name of the changed file.
test("a rename involving ' b/' is covered under the new name Git reports", () => {
  const edited = numbered(30, "edited");
  const diff = realDiff(
    "rename-b",
    { "old one.txt": numbered(20, "one"), "src b/two.txt": numbered(20, "two"), "old b/three.txt": numbered(20, "three"), "draft.txt": edited },
    (repo) => {
      move(repo, "old one.txt", "new b/one.md");
      move(repo, "src b/two.txt", "two.md");
      move(repo, "old b/three.txt", "new b/three.md");
      move(repo, "draft.txt", "final b/edited.txt");
      put(repo, "final b/edited.txt", withLine(edited, 15, "edited changed"));
    },
  );
  for (const line of ["rename to new b/one.md", "rename to two.md", "rename to new b/three.md", "rename to final b/edited.txt"]) {
    assert.ok(hasLine(diff, line), `the fixture must contain ${JSON.stringify(line)}; got:\n${diff}`);
  }
  assert.deepEqual(sortedPaths(diff), ["final b/edited.txt", "new b/one.md", "new b/three.md", "two.md"]);
  assertLines(entryFor(diff, "final b/edited.txt"), { has: [15] });
});

// Git quotes each side of the header on its own, so one side can be quoted while the other holds a space.
test("a rename quoted on one side only is covered, not refused", () => {
  const toQuoted = "café renamed.txt";
  const fromQuoted = "café source.txt";
  const diff = realDiff("rename-mixed", { "plain name.txt": numbered(20, "plain"), [fromQuoted]: numbered(20, "quoted") }, (repo) => {
    move(repo, "plain name.txt", toQuoted);
    move(repo, fromQuoted, "plain target.txt");
  });
  assert.ok(hasLine(diff, String.raw`diff --git a/plain name.txt "b/caf\303\251 renamed.txt"`), `got:\n${diff}`);
  assert.ok(hasLine(diff, String.raw`diff --git "a/caf\303\251 source.txt" b/plain target.txt`), `got:\n${diff}`);
  assert.deepEqual(sortedPaths(diff), [toQuoted, "plain target.txt"].sort());
});

test("an added line that reads like a file header is a changed line, not a header", () => {
  const body = numbered(20, "plus");
  const diff = realDiff("plus-body", { "plus.txt": body }, (repo) => {
    put(repo, "plus.txt", withLine(withLine(body, 5, "++ b/spoof.txt"), 7, "changed"));
  });
  assert.ok(hasLine(diff, "+++ b/spoof.txt"));
  assert.deepEqual(sortedPaths(diff), ["plus.txt"]);
  assertLines(entryFor(diff, "plus.txt"), { has: [5, 7] });
});

const MALFORMED = ["diff --git not-a-header", "diff --git a/only-one-path", 'diff --git "a/unterminated b/unterminated', "diff --git ", "diff --git"];

test("a malformed diff --git header refuses instead of giving its hunks to the previous file", () => {
  const first = numbered(30, "first");
  const second = numbered(30, "second");
  const diff = realDiff("malformed-later", { "first.txt": first, "second.txt": second }, (repo) => {
    put(repo, "first.txt", withLine(first, 4, "changed"));
    put(repo, "second.txt", withLine(second, 20, "changed"));
  });
  const valid = "diff --git a/second.txt b/second.txt";
  assert.ok(hasLine(diff, valid));
  assert.deepEqual(sortedPaths(diff), ["first.txt", "second.txt"]);
  for (const malformed of MALFORMED) {
    assert.throws(() => parseDiffFiles(diff.replace(valid, () => malformed)), Error, `${JSON.stringify(malformed)} must refuse`);
  }
});

test("a malformed first header refuses instead of silently dropping the file", () => {
  const body = numbered(12, "only");
  const diff = realDiff("malformed-first", { "only.txt": body }, (repo) => put(repo, "only.txt", withLine(body, 6, "changed")));
  const valid = "diff --git a/only.txt b/only.txt";
  assert.ok(hasLine(diff, valid));
  assert.deepEqual(sortedPaths(diff), ["only.txt"]);
  for (const malformed of MALFORMED) {
    assert.throws(() => parseDiffFiles(diff.replace(valid, () => malformed)), Error, `${JSON.stringify(malformed)} must refuse`);
  }
});

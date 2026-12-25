import assert from "node:assert/strict";
import test from "node:test";
import { buildGitApplyCommand, type GitBlameLine, type GitDiffResult } from "@orvlet/shared";
import {
  REVIEW_VIEWED_MAX_ENTRIES,
  getReviewDiffFingerprint,
  getReviewTaskKey,
  getReviewViewedKey,
  hasGeneratedMarker,
  isGeneratedFilePath,
  readHideGeneratedPreference,
  readReviewViewedMap,
  relativePathInside,
  resolveReviewViewedState,
  writeHideGeneratedPreference,
  writeReviewViewedMap,
  type StorageLike,
} from "@/GitPane/reviewState.js";
import {
  buildBlameGutterCss,
  formatBlameDetail,
  formatBlameGutterLabel,
  nextBlameRange,
  toCssStringLiteral,
} from "@/lib/codeViewerBlame.js";
import {
  findCodeViewerShortcutConflicts,
  isCodeViewerGoToLineShortcut,
  parseGoToLineInput,
} from "@/lib/codeViewerShortcuts.js";

function memoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function diff(patch: string): GitDiffResult {
  return { path: "/w/a.ts", availability: "patch", patch, beforeContent: null, afterContent: null, summary: null };
}

test("viewed marks match the diff fingerprint and reset when the file changes", () => {
  const first = getReviewDiffFingerprint({ added: 1, removed: 0, diff: diff("@@ -1 +1,2 @@\n a\n+b\n") });
  const same = getReviewDiffFingerprint({ added: 1, removed: 0, diff: diff("@@ -1 +1,2 @@\n a\n+b\n") });
  const changed = getReviewDiffFingerprint({ added: 1, removed: 0, diff: diff("@@ -1 +1,2 @@\n a\n+c\n") });
  assert.equal(first, same);
  assert.notEqual(first, changed, "same counts, different content");
  const entry = { fingerprint: first, markedAt: 1 };
  assert.equal(resolveReviewViewedState({ entry, added: 1, removed: 0, currentFingerprint: same }), "viewed");
  assert.equal(resolveReviewViewedState({ entry, added: 1, removed: 0, currentFingerprint: changed }), "changed");
  // Before the diff loads, matching counts are provisionally viewed and different counts are changed.
  assert.equal(resolveReviewViewedState({ entry, added: 1, removed: 0, currentFingerprint: null }), "pending");
  assert.equal(resolveReviewViewedState({ entry, added: 2, removed: 0, currentFingerprint: null }), "changed");
  assert.equal(resolveReviewViewedState({ entry: undefined, added: 1, removed: 0, currentFingerprint: same }), "unviewed");
});

test("viewed marks are stored per task, validated on read and bounded", () => {
  const storage = memoryStorage();
  const taskKey = getReviewTaskKey({ taskId: "task-1", workspacePath: "/w" });
  assert.equal(taskKey, "task:task-1");
  assert.equal(getReviewTaskKey({ taskId: null, workspacePath: "/w", workspaceIdentity: " remote:x " }), "workspace:remote:x");
  const key = getReviewViewedKey("unstaged", "/w/a.ts");
  writeReviewViewedMap(storage, taskKey, { [key]: { fingerprint: "f", markedAt: 5 } });
  assert.deepEqual(readReviewViewedMap(storage, taskKey), { [key]: { fingerprint: "f", markedAt: 5 } });
  assert.deepEqual(readReviewViewedMap(storage, "task:other"), {});
  storage.setItem("orvlet-review-viewed:task:bad", "{not json");
  assert.deepEqual(readReviewViewedMap(storage, "task:bad"), {});
  storage.setItem("orvlet-review-viewed:task:mixed", JSON.stringify({ a: { fingerprint: 1 }, b: { fingerprint: "x", markedAt: 2 } }));
  assert.deepEqual(Object.keys(readReviewViewedMap(storage, "task:mixed")), ["b"]);

  const many = Object.fromEntries(
    Array.from({ length: REVIEW_VIEWED_MAX_ENTRIES + 10 }, (_, index) => [`k${index}`, { fingerprint: "f", markedAt: index }]),
  );
  const trimmed = writeReviewViewedMap(storage, taskKey, many);
  assert.equal(Object.keys(trimmed).length, REVIEW_VIEWED_MAX_ENTRIES);
  assert.ok(!("k0" in trimmed), "oldest marks are dropped first");
});

test("hide-generated preference defaults to on and survives unavailable storage", () => {
  const storage = memoryStorage();
  assert.equal(readHideGeneratedPreference(storage), true);
  writeHideGeneratedPreference(storage, false);
  assert.equal(readHideGeneratedPreference(storage), false);
  assert.equal(readHideGeneratedPreference(null), true);
  const throwing: StorageLike = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("denied");
    },
  };
  assert.equal(readHideGeneratedPreference(throwing), true);
  assert.doesNotThrow(() => writeHideGeneratedPreference(throwing, false));
});

test("generated-file filter covers lock files, build output, minified and marked files", () => {
  for (const path of [
    "package-lock.json",
    "apps/web/pnpm-lock.yaml",
    "Cargo.lock",
    "go.sum",
    "dist/index.js",
    "packages/ui/build/out.css",
    "vendor/lib/a.go",
    "static/app.min.js",
    "styles/site.min.css",
    "src/api.generated.ts",
    "proto/x.pb.go",
    "lib/model.g.dart",
    "bundle.js.map",
  ]) {
    assert.equal(isGeneratedFilePath(path), true, path);
  }
  for (const path of ["src/index.ts", "distribution/readme.md", "docs/build.md", "minimal.js", "lockfile.ts"]) {
    assert.equal(isGeneratedFilePath(path), false, path);
  }
  assert.equal(hasGeneratedMarker(diff("+// @generated by protoc\n+x\n")), true);
  assert.equal(hasGeneratedMarker(diff("+// Code generated by tool. DO NOT EDIT.\n")), true);
  assert.equal(hasGeneratedMarker(diff("--- a/x\n+++ b/x\n+regular\n")), false);
  const late = `${Array.from({ length: 25 }, (_, index) => `+line ${index}`).join("\n")}\n+@generated`;
  assert.equal(hasGeneratedMarker(diff(late)), false, "only the first 20 changed lines are checked");
});

test("path variants are computed relative to repository and project roots", () => {
  assert.equal(relativePathInside("/repo", "/repo/packages/ui/a.ts"), "packages/ui/a.ts");
  assert.equal(relativePathInside("/repo/packages/ui", "/repo/packages/ui/a.ts"), "a.ts");
  assert.equal(relativePathInside("/repo/", "/repo/a.ts"), "a.ts");
  assert.equal(relativePathInside("/repo", "/repository/a.ts"), null);
  assert.equal(relativePathInside("C:\\Repo", "c:\\repo\\src\\a.ts"), "src/a.ts");
  assert.equal(relativePathInside(null, "/repo/a.ts"), null);
});

test("git apply command is a quoted heredoc", () => {
  const command = buildGitApplyCommand("diff --git a/a b/a\n+$(rm -rf ~)\n");
  assert.ok(command.startsWith("git apply <<'ORVLET_PATCH'\n"));
  assert.ok(command.includes("+$(rm -rf ~)\n"), "quoted delimiter prevents expansion; content is verbatim");
  assert.ok(command.endsWith("ORVLET_PATCH\n"));
});

test("go to line parses line and line:column within the file", () => {
  assert.deepEqual(parseGoToLineInput("12", 40), { line: 12, column: null });
  assert.deepEqual(parseGoToLineInput(" 7:3 ", 40), { line: 7, column: 3 });
  assert.equal(parseGoToLineInput("0", 40), null);
  assert.equal(parseGoToLineInput("41", 40), null);
  assert.equal(parseGoToLineInput("abc", 40), null);
  assert.equal(parseGoToLineInput("", 40), null);
});

test("go to line uses ⌘L on macOS and Ctrl+G elsewhere without shadowing global shortcuts", () => {
  assert.deepEqual(findCodeViewerShortcutConflicts(), []);
  const mac = { platform: "MacIntel" };
  const windows = { platform: "Win32", userAgent: "Windows" };
  const key = (overrides: Partial<{ key: string; metaKey: boolean; ctrlKey: boolean }>) => ({
    key: "l",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...overrides,
  });
  assert.equal(isCodeViewerGoToLineShortcut(key({ key: "l", metaKey: true }), mac), true);
  assert.equal(isCodeViewerGoToLineShortcut(key({ key: "g", ctrlKey: true }), mac), false);
  assert.equal(isCodeViewerGoToLineShortcut(key({ key: "g", ctrlKey: true }), windows), true);
  assert.equal(isCodeViewerGoToLineShortcut(key({ key: "l", ctrlKey: true }), windows), false);
});

test("blame gutter labels, CSS escaping and lazy range selection", () => {
  const labels = { notCommitted: "Not committed" };
  const committed: GitBlameLine = {
    line: 3,
    commit: "0123456789abcdef0123456789abcdef01234567",
    author: 'Ada "The Countess" Lovelace',
    authorTime: 1_700_000_000,
    summary: "Add engine",
    isUncommitted: false,
  };
  const uncommitted: GitBlameLine = { ...committed, line: 4, isUncommitted: true, author: "", summary: "" };
  assert.equal(formatBlameGutterLabel(committed, labels), '0123456 Ada "The Co…');
  assert.equal(formatBlameGutterLabel(uncommitted, labels), "Not committed");
  assert.equal(toCssStringLiteral('a"b\\c\nd'), '"a\\"b\\\\c d"');
  const css = buildBlameGutterCss([committed, uncommitted], labels);
  assert.match(css, /\[data-column-number="3"\]::before\{content:"0123456 Ada \\"The Co…";\}/);
  assert.match(css, /\[data-column-number="4"\]::before\{content:"Not committed";\}/);
  assert.equal(formatBlameDetail(committed, labels), '0123456789 · Ada "The Countess" Lovelace · 2023-11-14 · Add engine');

  assert.deepEqual(nextBlameRange({ startLine: 50, endLine: 80 }, new Set(), new Set()), { startLine: 19, endLine: 111 });
  const loaded = new Set(Array.from({ length: 31 }, (_, index) => 50 + index));
  assert.equal(nextBlameRange({ startLine: 50, endLine: 80 }, loaded, new Set()), null);
  assert.deepEqual(nextBlameRange({ startLine: 1, endLine: 10 }, new Set(), new Set()), { startLine: 1, endLine: 20 });
});

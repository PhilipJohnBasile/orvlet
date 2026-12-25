// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { filePathRuleSubjects, pathRuleMatches } from "../src/permission/path-rule-matching.ts";
import {
  PROTECTED_REVIEWER_FILE_REASON,
  protectedReviewerFileReason,
  shellPathsReachOrvletFolder,
} from "../src/tool/executor/protected-reviewer-files.ts";
import {
  hasOverlongWindowsPathSegment,
  resolvePrivateStateTargets,
} from "../src/tool/executor/private-state-permission.ts";
import { externalDirectoryExemptions } from "../src/tool/executor/external-directory-permission.ts";
import { isInside } from "../src/tool/multi-file-change.ts";

test("Edit/Write deny rules cannot be bypassed by Windows backslashes or casing", () => {
  const relSubjects = filePathRuleSubjects("src\\x.ts", "C:\\repo");
  assert.equal(pathRuleMatches(relSubjects, "src/*", "deny", undefined), true);

  const absSubjects = filePathRuleSubjects("C:\\repo\\src\\x.ts", "C:\\repo");
  assert.equal(pathRuleMatches(absSubjects, "src/*", "deny", undefined), true);
  assert.equal(pathRuleMatches(absSubjects, "C:/repo/src/*", "deny", undefined), true);

  const upperSubjects = filePathRuleSubjects("C:\\REPO\\SRC\\X.TS", "C:\\repo");
  assert.equal(pathRuleMatches(upperSubjects, "src/*", "deny", undefined), true);
  assert.equal(pathRuleMatches(upperSubjects, "C:/repo/src/*", "deny", undefined), true);

  // Traversal segments never widen an allow rule, and `sub\..\a.txt` cannot bypass a deny rule for `a.txt`.
  const traversalSubjects = filePathRuleSubjects("src\\..\\secret.ts", "/repo");
  assert.equal(pathRuleMatches(traversalSubjects, "src/*", "allow", undefined), false);

  const winTraversalSubjects = filePathRuleSubjects("sub\\..\\a.txt", "C:\\repo");
  assert.equal(pathRuleMatches(winTraversalSubjects, "a.txt", "deny", undefined), true);
  assert.equal(pathRuleMatches(winTraversalSubjects, "C:/repo/a.txt", "deny", undefined), true);
  assert.equal(winTraversalSubjects.at(-1), "C:\\repo\\a.txt");
});

test("protectedReviewerFileReason protects arbitrary files inside ~/.orvlet/cli across POSIX and backslash paths", async (t) => {
  const fakeHome = await mkdtemp(join(tmpdir(), "orvlet-win-reviewer-"));
  t.after(() => rm(fakeHome, { recursive: true, force: true }));
  await mkdir(join(fakeHome, ".orvlet", "cli"), { recursive: true });

  const posixOther = await protectedReviewerFileReason(
    "Write",
    { file_path: "~/.orvlet/cli/other.json" },
    fakeHome,
    fakeHome,
  );
  assert.equal(posixOther, PROTECTED_REVIEWER_FILE_REASON);

  const backslashHome = await protectedReviewerFileReason(
    "Edit",
    { file_path: "~\\.orvlet\\cli\\other.json" },
    fakeHome,
    fakeHome,
  );
  assert.equal(backslashHome, PROTECTED_REVIEWER_FILE_REASON);

  const directUnderCli = await protectedReviewerFileReason(
    "Write",
    { file_path: join(fakeHome, ".orvlet", "cli", "custom-policy.json") },
    fakeHome,
    fakeHome,
  );
  assert.equal(directUnderCli, PROTECTED_REVIEWER_FILE_REASON);

  const outsideCli = await protectedReviewerFileReason(
    "Write",
    { file_path: join(fakeHome, "notes.txt") },
    fakeHome,
    fakeHome,
  );
  assert.equal(outsideCli, undefined);
});

test("shellPathsReachOrvletFolder preserves Windows drive backslashes and case-insensitivity", async () => {
  assert.equal(
    await shellPathsReachOrvletFolder(
      "type C:\\Users\\Alice\\.ORVLET\\cli\\other.json",
      "C:\\repo",
      "C:\\Users\\alice",
    ),
    true,
  );
  assert.equal(
    await shellPathsReachOrvletFolder("type C:\\repo\\README.md", "C:\\repo", "C:\\Users\\alice"),
    false,
  );
});

test("a tree walk rooted at / asks for a Windows home: / is a drive root that may hold C:\\Users\\<name>\\.orvlet", async () => {
  for (const command of ["find / -type f -newer x", "du -sh /", "rg token /"]) {
    assert.equal(await shellPathsReachOrvletFolder(command, "C:\\repo", "C:\\Users\\alice"), true, command);
  }
  assert.equal(await shellPathsReachOrvletFolder("find C:\\repo -type f", "C:\\repo", "C:\\Users\\alice"), false);
  assert.equal(await shellPathsReachOrvletFolder("find . -name x", "C:\\repo", "C:\\Users\\alice"), false);
});

test("private-state and external-directory honor USERPROFILE, backslash MCP paths, and overlong Windows segments", async () => {
  const exemptions = externalDirectoryExemptions({ USERPROFILE: "/tmp/win-home" });
  // Native separators: `/` on POSIX, `\` on Windows.
  assert.ok(exemptions.readOnly.some((entry) => /[\\/]\.orvlet$/u.test(entry)), exemptions.readOnly.join(", "));

  const seenStats: string[] = [];
  const targets = await resolvePrivateStateTargets(
    {
      getWorkingDirectory: () => "/tmp/work",
      fileSystemPort: {
        stat: async ({ path }) => {
          seenStats.push(path);
          if (path.includes("link-to-secret")) {
            return { kind: "file", size: 1, mtimeMs: 0, realPath: "/tmp/win-home/.orvlet/v2/credentials.json" };
          }
          return { kind: "directory", size: 0, mtimeMs: 0, realPath: path };
        },
      } as never,
    },
    "mcp__fs__read",
    { path: "sub\\link-to-secret" },
    { USERPROFILE: "/tmp/win-home" },
  );
  assert.ok(seenStats.some((p) => p.includes("link-to-secret")));
  assert.ok(targets.some((t) => t.includes("credentials.json")));

  assert.equal(hasOverlongWindowsPathSegment(`C:\\repo\\${"a".repeat(256)}\\x.txt`, "win32"), true);
  assert.equal(hasOverlongWindowsPathSegment(`C:\\repo\\${"a".repeat(255)}\\x.txt`, "win32"), false);
  assert.equal(hasOverlongWindowsPathSegment(`/repo/${"a".repeat(256)}/x.txt`, "darwin"), false);
});

test("multi-file-change isInside accepts trailing-slash equivalent root paths", () => {
  assert.equal(isInside("/tmp/repo", "/tmp/repo/"), true);
  assert.equal(isInside("/tmp/repo", "/tmp/repo/src/a.ts"), true);
  assert.equal(isInside("/tmp/repo", "/tmp/other/a.ts"), false);
});

// Run with: pnpm exec tsx --test packages/services/test/gitKeepBoth.row2425.test.ts
// specs/review-and-diff.md "Keep both": real git repository; the working file keeps the proposed lines and gets the original back.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { parseGitFilePatch, type GitHunkSelection } from "@orvlet/shared";
import { buildKeepBothPatch } from "../src/git/hunkKeepBoth.js";
import { createGitHunkService } from "../src/git/hunkService.js";
import { createGitCliRepo } from "../src/git/repo/gitCliRepo.js";

const run = promisify(execFile);
const ENV = { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, env: ENV })).stdout;
const TWENTY = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
const text = (values: readonly string[]) => `${values.join("\n")}\n`;

async function withRepo(body: (repo: string) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-keepboth-")));
  const repo = join(base, "repo");
  try {
    await mkdir(repo, { recursive: true });
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, "f.txt"), text(TWENTY));
    await git(repo, "add", "--", "f.txt");
    await git(repo, "commit", "-q", "-m", "add");
    await body(repo);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

const hunksOf = async (repo: string) => {
  const file = parseGitFilePatch(await git(repo, "diff", "--", "f.txt"));
  assert.ok(file);
  return file;
};
const select = (file: NonNullable<ReturnType<typeof parseGitFilePatch>>, indexes: number[]): GitHunkSelection[] =>
  indexes.map((index) => {
    const h = file.hunks[index]!;
    return { oldStart: h.oldStart, oldLines: h.oldLines, newStart: h.newStart, newLines: h.newLines, fingerprint: h.fingerprint };
  });

test("Keep both on one change puts the original line back above the proposed one; two changes in one call both work", async () => {
  await withRepo(async (repo) => {
    const changed = [...TWENTY];
    changed[1] = "line 2 PROPOSED";
    changed[17] = "line 18 PROPOSED";
    await writeFile(join(repo, "f.txt"), text(changed));
    const service = createGitHunkService({ repo: createGitCliRepo() });
    const file = await hunksOf(repo);
    assert.equal(file.hunks.length, 2);
    const first = await service.applyHunks({ workspacePath: repo, path: "f.txt", source: "unstaged", action: "keepBoth", hunks: select(file, [0]) });
    assert.equal(first.status, "applied", JSON.stringify(first));
    let now = (await readFile(join(repo, "f.txt"), "utf8")).split("\n");
    assert.deepEqual(now.slice(0, 4), ["line 1", "line 2", "line 2 PROPOSED", "line 3"]);
    assert.equal(now[18], "line 18 PROPOSED", "the other change is untouched");
    const second = await hunksOf(repo);
    const both = await service.applyHunks({ workspacePath: repo, path: "f.txt", source: "unstaged", action: "keepBoth", hunks: select(second, [second.hunks.length - 1]) });
    assert.equal(both.status, "applied", JSON.stringify(both));
    now = (await readFile(join(repo, "f.txt"), "utf8")).split("\n");
    assert.ok(now.indexOf("line 18") >= 0 && now.indexOf("line 18") < now.indexOf("line 18 PROPOSED"));
  });
});

test("a pure addition has nothing to keep; a staged hunk and a stale hunk are refused or reported", async () => {
  await withRepo(async (repo) => {
    const added = [...TWENTY, "extra"];
    await writeFile(join(repo, "f.txt"), text(added));
    const service = createGitHunkService({ repo: createGitCliRepo() });
    const file = await hunksOf(repo);
    const none = await service.applyHunks({ workspacePath: repo, path: "f.txt", source: "unstaged", action: "keepBoth", hunks: select(file, [0]) });
    assert.equal(none.status, "refused");
    const changed = [...TWENTY];
    changed[4] = "five";
    await writeFile(join(repo, "f.txt"), text(changed));
    const diff = await hunksOf(repo);
    const staged = await service.applyHunks({ workspacePath: repo, path: "f.txt", source: "staged", action: "keepBoth", hunks: select(diff, [0]) });
    assert.equal(staged.status, "refused");
    changed[4] = "FIVE";
    await writeFile(join(repo, "f.txt"), text(changed));
    const stale = await service.applyHunks({ workspacePath: repo, path: "f.txt", source: "unstaged", action: "keepBoth", hunks: select(diff, [0]) });
    assert.equal(stale.status, "stale");
  });
});

test("the patch is null when no hunk removes a line", () => {
  assert.equal(buildKeepBothPatch("f.txt", [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, section: "", fingerprint: "x", lines: [{ kind: "context", text: "a", noNewlineAtEnd: false }, { kind: "add", text: "b", noNewlineAtEnd: false }] }]), null);
});

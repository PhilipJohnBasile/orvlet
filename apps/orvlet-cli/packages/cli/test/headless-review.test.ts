// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/headless-review.test.ts
// `orvlet review` (specs/headless-cli.md): diff collection on scratch Git repositories, and the
// built CLI end to end against a scripted reviewer on 127.0.0.1 in an isolated home.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { CHANGE_REVIEW_MAX_FILE_PATCH_CHARS } from "@orvlet/shared/change-review";
import {
  checkRef,
  collectReviewDiff,
  limitReviewPatches,
  parseRange,
  splitGitDiff,
} from "../src/review/git-diff.ts";
import { resolveReviewSource } from "../src/review/review-command.ts";
import { createIsolatedHome, runCli, startFakeModel } from "./headless-harness.ts";

const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
});

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
}

async function scratchRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-review-repo-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  git(dir, "init", "-q", "-b", "main");
  return dir;
}

test("refs that could be options or contain odd characters are refused", () => {
  assert.equal(checkRef("main"), "main");
  assert.equal(checkRef("origin/feature-1"), "origin/feature-1");
  assert.equal(checkRef("HEAD~2"), "HEAD~2");
  assert.throws(() => checkRef("--output=/tmp/x"), /Not a usable Git ref/u);
  assert.throws(() => checkRef("-p"), /Not a usable Git ref/u);
  assert.throws(() => checkRef("a b"), /Not a usable Git ref/u);
  assert.throws(() => checkRef("$(rm -rf /)"), /Not a usable Git ref/u);
  assert.deepEqual(parseRange("main..HEAD"), { kind: "range", from: "main", to: "HEAD", symmetric: false });
  assert.deepEqual(parseRange("main...topic"), { kind: "range", from: "main", to: "topic", symmetric: true });
  assert.equal(parseRange("main"), undefined);
});

test("one source at a time", () => {
  const base = { positionals: [], uncommitted: false, staged: false, workingDirectory: "/x" };
  assert.deepEqual(resolveReviewSource(base), { kind: "uncommitted" });
  assert.deepEqual(resolveReviewSource({ ...base, staged: true }), { kind: "staged" });
  assert.deepEqual(resolveReviewSource({ ...base, base: "main" }), { kind: "base", ref: "main" });
  assert.throws(() => resolveReviewSource({ ...base, staged: true, base: "main" }), /Choose one/u);
  assert.throws(() => resolveReviewSource({ ...base, positionals: ["main"] }), /Not a range/u);
});

test("splitting marks deleted, binary and header-only files", () => {
  const output = [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1..2 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    "diff --git a/gone.txt b/gone.txt",
    "deleted file mode 100644",
    "--- a/gone.txt",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-bye",
    "diff --git a/logo.png b/logo.png",
    "Binary files a/logo.png and b/logo.png differ",
    "diff --git a/old name.txt b/new name.txt",
    "similarity index 100%",
    "rename from old name.txt",
    "rename to new name.txt",
    "",
  ].join("\n");
  const patches = splitGitDiff(output);
  assert.deepEqual(
    patches.map((patch) => [patch.path, patch.reason ?? "ok"]),
    [
      ["src/a.ts", "ok"],
      ["gone.txt", "deleted"],
      ["logo.png", "binary"],
      ["new name.txt", "no diff"],
    ],
  );
  const limited = limitReviewPatches([
    ...patches,
    { path: "big.ts", patch: `@@ -0,0 +1 @@\n+${"x".repeat(CHANGE_REVIEW_MAX_FILE_PATCH_CHARS + 10)}` },
  ]);
  assert.deepEqual(limited.files.map((file) => file.path), ["src/a.ts", "big.ts"]);
  assert.match(limited.files[1]?.patch ?? "", /the rest of this file's diff was cut/u);
  assert.deepEqual(limited.skipped.map((entry) => entry.reason), ["deleted", "binary", "no diff"]);
});

test("collects uncommitted (with untracked), staged, base, commit and range sources", async () => {
  const repo = await scratchRepo();
  await writeFile(join(repo, "app.ts"), "export const a = 1;\n");
  git(repo, "add", "app.ts");
  git(repo, "commit", "-q", "-m", "first");
  git(repo, "checkout", "-q", "-b", "topic");
  await writeFile(join(repo, "app.ts"), "export const a = 2;\n");
  git(repo, "commit", "-q", "-am", "second");
  await writeFile(join(repo, "app.ts"), "export const a = 3;\n");
  await writeFile(join(repo, "notes.md"), "# New\nline\n");
  await writeFile(join(repo, "blob.bin"), Buffer.from([0, 1, 2, 3]));
  await writeFile(join(repo, ".gitignore"), "ignored.log\n");
  await writeFile(join(repo, "ignored.log"), "never\n");

  const uncommitted = await collectReviewDiff({ cwd: repo, source: { kind: "uncommitted" } });
  assert.equal(uncommitted.label, "uncommitted changes");
  const paths = uncommitted.files.map((file) => file.path).sort();
  assert.deepEqual(paths, [".gitignore", "app.ts", "notes.md"]);
  assert.match(uncommitted.files.find((file) => file.path === "app.ts")?.patch ?? "", /\+export const a = 3;/u);
  assert.match(uncommitted.files.find((file) => file.path === "notes.md")?.patch ?? "", /\+# New/u);
  assert.deepEqual(uncommitted.skipped, [{ path: "blob.bin", reason: "binary" }]);

  git(repo, "add", "notes.md");
  const staged = await collectReviewDiff({ cwd: repo, source: { kind: "staged" } });
  assert.deepEqual(staged.files.map((file) => file.path), ["notes.md"]);

  const base = await collectReviewDiff({ cwd: repo, source: { kind: "base", ref: "main" } });
  assert.deepEqual(base.files.map((file) => file.path), ["app.ts"]);
  assert.match(base.files[0]?.patch ?? "", /\+export const a = 2;/u);

  const commit = await collectReviewDiff({ cwd: repo, source: { kind: "commit", ref: "main" } });
  assert.match(commit.files[0]?.patch ?? "", /\+export const a = 1;/u);

  const range = await collectReviewDiff({ cwd: repo, source: { kind: "range", from: "main", to: "topic", symmetric: false } });
  assert.deepEqual(range.files.map((file) => file.path), ["app.ts"]);
});

test("a repository without commits is compared with the empty tree; a non-repository is refused", async () => {
  const repo = await scratchRepo();
  await writeFile(join(repo, "first.txt"), "hello\n");
  const diff = await collectReviewDiff({ cwd: repo, source: { kind: "uncommitted" } });
  assert.deepEqual(diff.files.map((file) => file.path), ["first.txt"]);
  await assert.rejects(
    collectReviewDiff({ cwd: repo, source: { kind: "base", ref: "main" } }),
    /no commits yet/u,
  );
  const plain = await mkdtemp(join(tmpdir(), "orvlet-review-plain-"));
  cleanups.push(() => rm(plain, { recursive: true, force: true }));
  await assert.rejects(collectReviewDiff({ cwd: plain, source: { kind: "uncommitted" } }), /Not a Git working tree/u);
});

test("orvlet review prints ranked findings from the scripted reviewer (text and --json)", async () => {
  const answer = JSON.stringify({
    findings: [
      { path: "app.ts", startLine: 1, endLine: 1, severity: "low", title: "Minor naming", body: "Consider a clearer name." },
      { path: "app.ts", startLine: 1, endLine: 1, severity: "high", priority: "P0", title: "Breaks the build", body: "The export changed type." },
    ],
    summary: "One blocking issue.",
  });
  const model = await startFakeModel([{ text: answer }, { text: answer }]);
  const home = await createIsolatedHome(model.port);
  cleanups.push(async () => {
    await model.close();
    await home.cleanup();
  });
  const repo = home.workspace;
  git(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "app.ts"), "export const a = 1;\n");
  git(repo, "add", "app.ts");
  git(repo, "commit", "-q", "-m", "first");
  await writeFile(join(repo, "app.ts"), "export const a = '1';\n");

  const text = await runCli(["review", "--cwd", repo], { env: { ...home.env, ...pickGitEnv() }, cwd: repo });
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /^Review of uncommitted changes: Blocking issues — 1 P0, 1 P3/u);
  assert.ok(text.stdout.indexOf("[P0] app.ts:1 Breaks the build") < text.stdout.indexOf("[P3] app.ts:1 Minor naming"));
  assert.match(text.stdout, /One blocking issue\./u);
  const sent = JSON.stringify(model.turnRequests[0] ?? {});
  assert.match(sent, /export const a = '1';/u);
  // The reviewer is offered read-only tools only.
  const tools = ((model.turnRequests[0]?.tools as Array<{ function?: { name?: string } }>) ?? []).map((tool) => tool.function?.name);
  assert.ok(tools.length > 0);
  for (const name of tools) assert.ok(!["Write", "Edit", "Bash", "MultiEdit"].includes(name ?? ""), `unexpected tool ${name}`);

  const json = await runCli(["review", "--cwd", repo, "--json"], { env: { ...home.env, ...pickGitEnv() }, cwd: repo });
  assert.equal(json.code, 0, json.stderr);
  const parsed = JSON.parse(json.stdout) as { verdict: { verdict: string }; findings: Array<{ priority: string }> };
  assert.equal(parsed.verdict.verdict, "blocking");
  assert.deepEqual(parsed.findings.map((finding) => finding.priority), ["P0", "P3"]);
});

test("orvlet review with nothing to review makes no model request", async () => {
  const model = await startFakeModel([]);
  const home = await createIsolatedHome(model.port);
  cleanups.push(async () => {
    await model.close();
    await home.cleanup();
  });
  git(home.workspace, "init", "-q", "-b", "main");
  const result = await runCli(["review", "--cwd", home.workspace], { env: { ...home.env, ...pickGitEnv() }, cwd: home.workspace });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "No changes to review.\n");
  assert.equal(model.turnRequests.length, 0);
  const unsafe = await runCli(["review", "--cwd", home.workspace, "--base", "--output=x"], { env: home.env, cwd: home.workspace });
  assert.equal(unsafe.code, 1);
});

function pickGitEnv(): Record<string, string> {
  return { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
}

// Run with: pnpm exec tsx --test tests/shipping-a-pr-sync-row2230.test.ts
// specs/shipping-a-pr-skill.md (row 2230): sync a behind or conflicted PR against a local bare remote.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { SKILL_DIR, git, makeRepoWithBareRemote } from "./shipping-a-pr-fixtures.ts";

const exec = promisify(execFile);
const SCRIPT = join(SKILL_DIR, "scripts", "pr-sync.mjs");

function write(repo: string, file: string, text: string) {
  mkdirSync(join(repo, file, ".."), { recursive: true });
  writeFileSync(join(repo, file), text);
}

function commit(repo: string, file: string, text: string, message: string) {
  write(repo, file, text);
  git(repo, "add", file);
  git(repo, "commit", "-m", message);
}

async function sync(cwd: string, ...args: string[]) {
  try {
    const { stdout } = await exec("node", [SCRIPT, ...args], { cwd });
    return { code: 0, out: JSON.parse(stdout) };
  } catch (error) {
    const failure = error as { code: number; stdout: string };
    return { code: failure.code, out: JSON.parse(failure.stdout) };
  }
}

function scenario() {
  const repo = makeRepoWithBareRemote();
  commit(repo.work, "src/a.ts", "export const a = 1;\n", "main: add a");
  git(repo.work, "push", "origin", "main");
  git(repo.work, "checkout", "-b", "feature");
  commit(repo.work, "src/a.ts", "export const a = 2;\n", "feature: change a");
  commit(repo.work, "notes/f.md", "feature\n", "feature: notes");
  git(repo.work, "push", "-u", "origin", "feature");
  const other = join(repo.root, "other");
  git(repo.root, "clone", repo.remote, other);
  return { ...repo, other };
}

function evidenceFile(root: string) {
  const path = join(root, "evidence.json");
  writeFileSync(path, JSON.stringify([
    { command: "unit src", inputs: ["src/"] },
    { command: "docs lint", inputs: ["docs/"] },
    { command: "notes check", inputs: ["notes/f.md"] },
    { command: "mystery", inputs: [] },
  ]));
  return path;
}

test("row 2230: behind branch rebases, scopes invalidated evidence and pushes with a lease", async () => {
  const s = scenario();
  commit(s.other, "docs/x.md", "docs\n", "main: docs");
  git(s.other, "push", "origin", "main");
  const mainSha = git(s.other, "rev-parse", "HEAD");
  const before = git(s.work, "rev-parse", "HEAD");

  const { code, out } = await sync(s.work, "--base", "origin/main", "--evidence", evidenceFile(s.root), "--push");
  assert.equal(code, 0);
  assert.equal(out.status, "synced");
  assert.equal(out.mode, "rebase");
  assert.deepEqual(out.changedSincePrior, ["docs/x.md"]);
  const verdicts = Object.fromEntries(out.evidence.map((e: { command: string; verdict: string }) => [e.command, e.verdict]));
  assert.deepEqual(verdicts, { "unit src": "still-valid", "docs lint": "invalidated", "notes check": "still-valid", mystery: "invalidated" });
  assert.equal(out.pushed, true);
  assert.match(out.push, new RegExp(`--force-with-lease=refs/heads/feature:${before}`, "u"));
  const after = git(s.work, "rev-parse", "HEAD");
  assert.notEqual(after, before);
  assert.equal(git(s.remote, "rev-parse", "refs/heads/feature"), after);
  assert.equal(git(s.remote, "rev-parse", "refs/heads/main"), mainSha, "main is never pushed");
  assert.equal(git(s.work, "merge-base", "HEAD", "origin/main"), mainSha);
});

test("row 2230: work pushed by someone else after the last fetch is not overwritten", async () => {
  const s = scenario();
  commit(s.other, "docs/x.md", "docs\n", "main: docs");
  git(s.other, "push", "origin", "main");
  git(s.other, "checkout", "feature");
  commit(s.other, "teammate.md", "theirs\n", "teammate: push to the PR branch");
  git(s.other, "push", "origin", "feature");
  const teammate = git(s.other, "rev-parse", "HEAD");

  const { out } = await sync(s.work, "--push");
  assert.equal(out.pushed, false);
  assert.match(out.push, /^rejected/u);
  assert.equal(git(s.remote, "rev-parse", "refs/heads/feature"), teammate);
});

test("row 2230: dirty tree refuses to sync and a dirty tree after finish refuses to push", async () => {
  const s = scenario();
  commit(s.other, "docs/x.md", "docs\n", "main: docs");
  git(s.other, "push", "origin", "main");
  write(s.work, "scratch.txt", "x\n");
  const first = await sync(s.work);
  assert.equal(first.code, 2);
  assert.equal(first.out.status, "refused");
  git(s.work, "stash", "-u");
  const ok = await sync(s.work);
  assert.equal(ok.out.status, "synced");
  write(s.work, "scratch.txt", "x\n");
  const finish = await sync(s.work, "--finish", "--push");
  assert.equal(finish.out.pushed, false);
  assert.match(finish.out.push, /not clean/u);
});

test("row 2230: conflict lists both sides, pushes nothing, and --finish reassesses after resolution", async () => {
  const s = scenario();
  commit(s.other, "src/a.ts", "export const a = 3;\n", "main: change a differently");
  git(s.other, "push", "origin", "main");
  const remoteBefore = git(s.remote, "rev-parse", "refs/heads/feature");

  const stopped = await sync(s.work, "--push");
  assert.equal(stopped.code, 2);
  assert.equal(stopped.out.status, "conflict");
  assert.equal(stopped.out.pushed, false);
  const [conflict] = stopped.out.conflicts;
  assert.equal(conflict.file, "src/a.ts");
  assert.ok(conflict.base && conflict.ours && conflict.theirs);
  assert.equal(git(s.work, "show", ":2:src/a.ts"), "export const a = 3;", "ours during a rebase is the new base");
  assert.equal(git(s.work, "show", ":3:src/a.ts"), "export const a = 2;", "theirs is the PR commit");
  assert.equal(git(s.remote, "rev-parse", "refs/heads/feature"), remoteBefore);

  const refused = await sync(s.work, "--finish", "--push");
  assert.equal(refused.out.status, "refused");

  write(s.work, "src/a.ts", "export const a = 4;\n");
  git(s.work, "add", "src/a.ts");
  execFileSyncEditor(s.work);
  const done = await sync(s.work, "--finish", "--evidence", evidenceFile(s.root), "--push");
  assert.equal(done.out.status, "synced");
  const verdicts = Object.fromEntries(done.out.evidence.map((e: { command: string; verdict: string }) => [e.command, e.verdict]));
  assert.equal(verdicts["unit src"], "invalidated");
  assert.equal(verdicts["docs lint"], "still-valid");
  assert.equal(verdicts["notes check"], "still-valid");
  assert.equal(done.out.pushed, true);
  assert.equal(git(s.remote, "rev-parse", "refs/heads/feature"), git(s.work, "rev-parse", "HEAD"));
  assert.equal(readFileSync(join(s.work, "src/a.ts"), "utf8"), "export const a = 4;\n");
});

function execFileSyncEditor(cwd: string) {
  git(cwd, "-c", "core.editor=true", "rebase", "--continue");
}

test("row 2230: a branch whose history has merge commits is merged and pushed without force", async () => {
  const s = scenario();
  git(s.work, "checkout", "-b", "side", "main");
  commit(s.work, "side.md", "side\n", "side work");
  git(s.work, "checkout", "feature");
  git(s.work, "merge", "--no-ff", "-m", "merge side", "side");
  git(s.work, "push", "origin", "feature");
  commit(s.other, "docs/x.md", "docs\n", "main: docs");
  git(s.other, "push", "origin", "main");

  const { out } = await sync(s.work, "--push");
  assert.equal(out.mode, "merge");
  assert.equal(out.status, "synced");
  assert.equal(out.pushed, true);
  assert.doesNotMatch(out.push, /force/u);
  assert.equal(git(s.remote, "rev-parse", "refs/heads/feature"), git(s.work, "rev-parse", "HEAD"));
  assert.equal(git(s.work, "rev-list", "--merges", "--count", "origin/main..HEAD") !== "0", true);
});

test("row 2230: a branch that is already current reports current and pushes nothing", async () => {
  const s = scenario();
  const { out } = await sync(s.work, "--push");
  assert.equal(out.status, "current");
  assert.equal(out.pushed, false);
  assert.match(out.push, /nothing to push/u);
});

test("row 2230: syncing.md carries the procedure", () => {
  const doc = readFileSync(join(SKILL_DIR, "syncing.md"), "utf8");
  for (const phrase of ["both sides", "invalidated", "force-with-lease", "clean tree", "do not rerun everything"]) assert.ok(doc.toLowerCase().includes(phrase.toLowerCase()), phrase);
  assert.match(readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8"), /syncing\.md/u);
});

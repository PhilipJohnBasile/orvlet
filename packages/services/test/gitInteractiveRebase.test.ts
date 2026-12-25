// Visual interactive rebase and hunk picking against real temporary repositories
// (specs/visual-interactive-rebase.md). No Git command is simulated.
import assert from "node:assert/strict";
import { readFile, readdir, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { RebasePlan, RebaseTodoItem } from "@orvlet/shared";
import { createGitService } from "../src/git/gitService.js";
import { createGitCommandProvider, writeGitPatch } from "../src/git/providers/gitCommandProvider.js";
import {
  commitFiles,
  git,
  initRepo,
  log,
  makeTempDir,
  useFixtureGitEnvironment,
  writeRepoFile,
} from "./fixtures/gitRepoFixture.js";

const restoreEnv = useFixtureGitEnvironment();
test.after(restoreEnv);

async function fixture() {
  const dir = await makeTempDir("orvlet-rebase-");
  const repo = await initRepo(join(dir.path, "repo"));
  const base = await commitFiles(repo, "base", { "a.txt": "one\ntwo\nthree\n", "b.txt": "b\n" });
  await commitFiles(repo, "first", { "c.txt": "c1\n" });
  await commitFiles(repo, "second", { "d.txt": "d1\n" });
  await commitFiles(repo, "third", { "e.txt": "e1\n" });
  await commitFiles(repo, "fourth", { "f.txt": "f1\n" });
  return { dir, repo, base, service: createGitService() };
}

function withActions(plan: RebasePlan, actions: Record<string, Partial<RebaseTodoItem>>, order?: string[]): RebasePlan {
  let todos = plan.todos.map((todo) => ({ ...todo, ...actions[todo.subject] }));
  if (order) todos = order.map((subject) => todos.find((todo) => todo.subject === subject)!);
  return { ...plan, todos };
}

test("reorder, squash, drop and reword produce the planned history and keep a backup ref", async () => {
  const { dir, repo, base, service } = await fixture();
  try {
    const originalHead = await git(repo, "rev-parse", "HEAD");
    const plan = await service.planInteractiveRebase({ workspacePath: repo, baseCommit: base });
    assert.deepEqual(plan.todos.map((todo) => todo.subject), ["first", "second", "third", "fourth"]);
    assert.equal(plan.branch, "main");
    const edited = withActions(
      plan,
      {
        second: { action: "squash" },
        third: { action: "drop" },
        fourth: { action: "reword", message: "fourth, reworded" },
      },
      ["fourth", "first", "second", "third"],
    );
    const state = await service.startInteractiveRebase({ workspacePath: repo, plan: edited, confirmed: true });
    assert.equal(state.status, "completed", state.message);
    assert.deepEqual(await log(repo, `${base}..HEAD`), ["first", "fourth, reworded"]);
    const squashed = await git(repo, "log", "-1", "--format=%B", "HEAD");
    assert.match(squashed, /^first\n\nsecond/u, "the squash keeps both messages without comment lines");
    assert.doesNotMatch(squashed, /#/u);
    assert.equal(await git(repo, "ls-tree", "--name-only", "HEAD", "e.txt"), "", "third was dropped");
    const backups = await git(repo, "for-each-ref", "--format=%(objectname)", "refs/orvlet/backups/");
    assert.equal(backups, originalHead);
    assert.match(state.message, /refs\/orvlet\/backups\/rebase-/u);
    assert.equal((await service.getInteractiveRebaseState({ workspacePath: repo })).status, "idle");
  } finally {
    await dir.cleanup();
  }
});

test("stale plans, dirty trees, foreign commit lists and invalid structures are refused without changes", async () => {
  const { dir, repo, base, service } = await fixture();
  try {
    const plan = await service.planInteractiveRebase({ workspacePath: repo, baseCommit: base });
    const head = await git(repo, "rev-parse", "HEAD");
    await writeRepoFile(repo, "a.txt", "dirty\n");
    await assert.rejects(service.startInteractiveRebase({ workspacePath: repo, plan, confirmed: true }), /Commit or stash/u);
    await git(repo, "checkout", "--", "a.txt");
    const foreign = { ...plan, todos: plan.todos.slice(1) };
    await assert.rejects(service.startInteractiveRebase({ workspacePath: repo, plan: foreign, confirmed: true }), /exactly the commits/u);
    const allDropped = withActions(plan, Object.fromEntries(plan.todos.map((todo) => [todo.subject, { action: "drop" as const }])));
    await assert.rejects(service.startInteractiveRebase({ workspacePath: repo, plan: allDropped, confirmed: true }), /Every commit is dropped/u);
    const firstSquash = withActions(plan, { first: { action: "squash" } });
    await assert.rejects(service.startInteractiveRebase({ workspacePath: repo, plan: firstSquash, confirmed: true }), /first kept commit/u);
    await assert.rejects(
      service.startInteractiveRebase({ workspacePath: repo, plan, confirmed: false as unknown as true }),
      /confirmed|Invalid/u,
    );
    await commitFiles(repo, "moved on", { "g.txt": "g\n" });
    await assert.rejects(service.startInteractiveRebase({ workspacePath: repo, plan, confirmed: true }), /moved since this plan/u);
    assert.equal(await git(repo, "rev-parse", "HEAD~1"), head);
    assert.equal(await git(repo, "for-each-ref", "refs/orvlet/backups/"), "");
    const mergeBase = await git(repo, "rev-parse", "HEAD~2");
    await git(repo, "checkout", "-q", "-b", "side", mergeBase);
    await commitFiles(repo, "side", { "s.txt": "s\n" });
    await git(repo, "checkout", "-q", "main");
    await git(repo, "merge", "-q", "--no-ff", "-m", "merge side", "side");
    await assert.rejects(service.planInteractiveRebase({ workspacePath: repo, baseCommit: base }), /merge commits/u);
  } finally {
    await dir.cleanup();
  }
});

test("a conflicting reorder stops, is resolved and continued; a second conflict is aborted", async () => {
  const dir = await makeTempDir("orvlet-rebase-conflict-");
  const repo = await initRepo(join(dir.path, "repo"));
  const service = createGitService();
  try {
    const base = await commitFiles(repo, "base", { "a.txt": "line\n" });
    await commitFiles(repo, "one", { "a.txt": "line\none\n" });
    await commitFiles(repo, "two", { "a.txt": "line\none\ntwo\n" });
    const original = await git(repo, "rev-parse", "HEAD");
    const plan = await service.planInteractiveRebase({ workspacePath: repo, baseCommit: base });
    const reordered = withActions(plan, {}, ["two", "one"]);
    const stopped = await service.startInteractiveRebase({ workspacePath: repo, plan: reordered, confirmed: true });
    assert.equal(stopped.status, "conflicts", stopped.message);
    assert.deepEqual(stopped.conflictedPaths, ["a.txt"]);
    assert.ok(stopped.backupRef?.startsWith("refs/orvlet/backups/rebase-"));
    assert.equal(stopped.originalHeadCommitId, original);
    await assert.rejects(
      service.controlGitOperation({ workspacePath: repo, operation: "rebase", action: "continue", confirmed: true }),
      /Resolve and mark/u,
    );
    await writeRepoFile(repo, "a.txt", "line\ntwo\n");
    await git(repo, "add", "a.txt");
    const next = await service.controlGitOperation({ workspacePath: repo, operation: "rebase", action: "continue", confirmed: true });
    assert.equal(next.status, "conflicts", next.message);
    await assert.rejects(
      service.controlGitOperation({ workspacePath: repo, operation: "cherry-pick", action: "abort", confirmed: true }),
      /rebase is in progress/u,
    );
    const aborted = await service.controlGitOperation({ workspacePath: repo, operation: "rebase", action: "abort", confirmed: true });
    assert.equal(aborted.status, "aborted");
    assert.equal(await git(repo, "rev-parse", "HEAD"), original);
    assert.equal(await readFile(join(repo, "a.txt"), "utf8"), "line\none\ntwo\n");
    assert.equal((await service.getInteractiveRebaseState({ workspacePath: repo })).status, "idle");
  } finally {
    await dir.cleanup();
  }
});

test("edit stops at the commit and continue finishes the rebase", async () => {
  const { dir, repo, base, service } = await fixture();
  try {
    const plan = await service.planInteractiveRebase({ workspacePath: repo, baseCommit: base });
    const state = await service.startInteractiveRebase({
      workspacePath: repo,
      plan: withActions(plan, { second: { action: "edit" } }),
      confirmed: true,
    });
    assert.equal(state.status, "stopped", state.message);
    assert.match(state.message, /for editing/u);
    assert.equal(state.doneCount, 2);
    assert.equal(state.remainingCount, 2);
    await writeRepoFile(repo, "d.txt", "d1 amended\n");
    await git(repo, "commit", "-q", "-a", "--amend", "--no-edit");
    const finished = await service.controlGitOperation({ workspacePath: repo, operation: "rebase", action: "continue", confirmed: true });
    assert.equal(finished.status, "completed", finished.message);
    assert.deepEqual(await log(repo, `${base}..HEAD`), ["fourth", "third", "second", "first"]);
    assert.equal(await git(repo, "show", "HEAD~2:d.txt"), "d1 amended");
  } finally {
    await dir.cleanup();
  }
});

test("hunk picking commits only the selected hunk and refuses stale selections and a staged index", async () => {
  const dir = await makeTempDir("orvlet-hunk-pick-");
  const repo = await initRepo(join(dir.path, "repo"));
  const service = createGitService();
  try {
    const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
    await commitFiles(repo, "base", { "a.txt": `${lines.join("\n")}\n` });
    await git(repo, "checkout", "-q", "-b", "feature");
    const changed = [...lines];
    changed[1] = "line 2 changed";
    changed[27] = "line 28 changed";
    const source = await commitFiles(repo, "two changes", { "a.txt": `${changed.join("\n")}\n`, "new.txt": "new\n" });
    await git(repo, "checkout", "-q", "main");
    const hunks = await service.getCommitHunks({ workspacePath: repo, commitId: source });
    const file = hunks.files.find((entry) => entry.path === "a.txt")!;
    assert.equal(file.hunks.length, 2);
    const second = file.hunks[1]!;
    const selection = { path: "a.txt", oldStart: second.oldStart, oldLines: second.oldLines, newStart: second.newStart, newLines: second.newLines, fingerprint: second.fingerprint };
    await assert.rejects(
      service.pickCommitHunks({ workspacePath: repo, commitId: source, hunks: [{ ...selection, fingerprint: "stale" }], message: "pick", confirmed: true }),
      /no longer matches/u,
    );
    await writeRepoFile(repo, "other.txt", "staged\n");
    await git(repo, "add", "other.txt");
    await assert.rejects(
      service.pickCommitHunks({ workspacePath: repo, commitId: source, hunks: [selection], message: "pick", confirmed: true }),
      /Unstage/u,
    );
    await git(repo, "reset", "-q", "other.txt");
    const result = await service.pickCommitHunks({ workspacePath: repo, commitId: source, hunks: [selection], message: "Pick line 28", confirmed: true });
    assert.equal(result.pickedHunks, 1);
    assert.equal(await git(repo, "log", "-1", "--format=%s"), "Pick line 28");
    const content = await git(repo, "show", "HEAD:a.txt");
    assert.match(content, /line 28 changed/u);
    assert.doesNotMatch(content, /line 2 changed/u);
    assert.equal(await git(repo, "diff", "--name-only", "HEAD~1", "HEAD"), "a.txt");
    await assert.rejects(service.getCommitHunks({ workspacePath: repo, commitId: await git(repo, "rev-list", "--max-parents=0", "HEAD") }), /first commit/u);
  } finally {
    await dir.cleanup();
  }
});

test("hunks of a file that is not UTF-8 are not offered, so nothing is picked from a lossy decoding", async () => {
  const restore = useFixtureGitEnvironment();
  const dir = await makeTempDir("orvlet-hunk-bytes-");
  try {
    const repo = await initRepo(join(dir.path, "repo"));
    await commitFiles(repo, "base", { "latin1.txt": "start\n", "plain.txt": "one\n" });
    await writeFile(join(repo, "latin1.txt"), Buffer.from("start\ncafé\n", "latin1"));
    await writeFile(join(repo, "plain.txt"), "one\ntwo\n");
    await git(repo, "commit", "-qam", "both");
    const commit = await git(repo, "rev-parse", "HEAD");
    const hunks = await createGitService().getCommitHunks({ workspacePath: repo, commitId: commit });
    const latin1 = hunks.files.find((file) => file.path === "latin1.txt");
    const plain = hunks.files.find((file) => file.path === "plain.txt");
    assert.equal(latin1?.isBinary, true);
    assert.deepEqual(latin1?.hunks, []);
    assert.equal(plain?.hunks.length, 1);
  } finally {
    restore();
    await dir.cleanup();
  }
});

test("a commit that modifies a binary file offers it without hunks instead of failing", async () => {
  const restore = useFixtureGitEnvironment();
  const dir = await makeTempDir("orvlet-hunk-binary-");
  try {
    const repo = await initRepo(join(dir.path, "repo"));
    await commitFiles(repo, "base", { "text.txt": "one\n" });
    await writeFile(join(repo, "image name.bin"), Buffer.from([0, 1, 2, 3, 255, 0]));
    await git(repo, "add", "-A");
    await git(repo, "commit", "-qm", "add binary");
    await writeFile(join(repo, "image name.bin"), Buffer.from([0, 9, 9, 9, 255, 0]));
    await writeFile(join(repo, "text.txt"), "one\ntwo\n");
    await git(repo, "commit", "-qam", "change both");
    const hunks = await createGitService().getCommitHunks({ workspacePath: repo, commitId: await git(repo, "rev-parse", "HEAD") });
    const binary = hunks.files.find((file) => file.path === "image name.bin");
    assert.ok(binary, JSON.stringify(hunks.files.map((file) => file.path)));
    assert.equal(binary.isBinary, true);
    assert.deepEqual(binary.hunks, []);
    assert.equal(hunks.files.find((file) => file.path === "text.txt")?.hunks.length, 1);
  } finally {
    restore();
    await dir.cleanup();
  }
});

test("hunk reads refuse a patch larger than 4 MiB and remove their scratch files", async () => {
  const { dir, repo, service } = await fixture();
  try {
    const commitId = await commitFiles(repo, "large text", { "big.txt": "row\n".repeat(1 << 20) });
    await assert.rejects(service.getCommitHunks({ workspacePath: repo, commitId }), /too large to pick hunks/u);
    const scratch = (await readdir(join(repo, ".git"))).filter((name) => name.startsWith("orvlet-hunks-"));
    assert.deepEqual(scratch, []);
  } finally {
    await dir.cleanup();
  }
});

test("raw patch capture never replaces a file or permits Git output arguments, and closes on refusal", async () => {
  const { dir, repo } = await fixture();
  try {
    const existing = join(dir.path, "existing.patch");
    await writeFile(existing, "keep these bytes");
    await assert.rejects(writeGitPatch(existing, async () => assert.fail("a file was replaced")), { code: "EEXIST" });
    const provider = createGitCommandProvider();
    for (const cmd of ["diff", "show"]) {
      const opened: FileHandle[] = [];
      await assert.rejects(writeGitPatch(join(dir.path, cmd + ".patch"), (stdoutFile) => {
        opened.push(stdoutFile);
        return provider.run({ cwd: repo, args: [cmd, `--output=${existing}`, "HEAD"], stdoutFile });
      }), { code: "GIT_HARDENING_REFUSED" });
      assert.equal(opened.length, 1);
      assert.equal(opened[0]!.fd, -1);
      assert.equal(await readFile(existing, "utf8"), "keep these bytes");
    }
  } finally {
    await dir.cleanup();
  }
});

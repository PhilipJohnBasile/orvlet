// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// specs/auto-commit.md, "Plan steps": one commit per finished plan step on real temporary Git
// repositories. Run with:
// pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/planStepCommit.row2026.test.ts
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createAutoCommitEngine, createAutoCommitStore } from "../src/git/autoCommitService.js";
import { createPlanStepCommitEngine, stepCommitSubject, type PlanStepInput } from "../src/git/planStepCommitService.js";
import { testCheckSandbox } from "./fixtures/checkSandbox.js";
import { commitFiles, git, initRepo, log, makeTempDir, useFixtureGitEnvironment, writeRepoFile } from "./fixtures/gitRepoFixture.js";

async function setup(options: { conventional?: boolean; verifyCommand?: string } = {}) {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-plan-step-");
  const repo = await initRepo(join(temp.path, "repo"));
  const subjects = options.conventional === false
    ? ["Add the parser", "Fix the lexer", "Initial commit"]
    : ["feat(parser): add the parser", "fix(lexer): handle tabs", "chore: initial commit"];
  let first = true;
  for (const subject of subjects.reverse()) {
    await commitFiles(repo, subject, first ? { "src/a.ts": "a1\n", "notes.md": "notes\n", "src/b.ts": "b1\n" } : { [`log/${subject.length}.txt`]: `${subject}\n` });
    first = false;
  }
  const store = createAutoCommitStore(join(temp.path, "data", "auto-commit.json"));
  const workspace = { workspacePath: repo };
  await store.setSettings(workspace, { enabled: false, commitPlanSteps: true, ...(options.verifyCommand ? { verifyCommand: options.verifyCommand } : {}) });
  const engine = createPlanStepCommitEngine({ store, sandbox: testCheckSandbox() });
  const target = { ...workspace, sessionId: "task-1" };
  const plan = async (steps: PlanStepInput[], who = target) => {
    engine.planUpdated(who, steps);
    await engine.idle(who);
  };
  const recent = async () => (await store.get(workspace)).recent;
  return { temp, repo, store, engine, target, workspace, plan, recent, done: async () => { restore(); await temp.cleanup(); } };
}
const step = (title: string, status: PlanStepInput["status"]): PlanStepInput => ({ title, status });

test("a finished step commits only the paths changed in its window, in the repository's Conventional style", async () => {
  const t = await setup();
  try {
    // A user change before the step starts: staged in one file, unstaged in another.
    await writeFile(join(t.repo, "notes.md"), "staged notes\n");
    await git(t.repo, "add", "notes.md");
    await writeFile(join(t.repo, "src/b.ts"), "b2 user\n");
    const headBefore = await git(t.repo, "rev-parse", "HEAD");

    await t.plan([step("Add the second module.", "in_progress"), step("Later", "pending")]);
    await writeRepoFile(t.repo, "src/a.ts", "a2\n");
    await writeRepoFile(t.repo, "src/new.ts", "n\n");
    await t.plan([step("Add the second module.", "completed"), step("Later", "pending")]);

    const [outcome] = await t.recent();
    assert.equal(outcome?.status, "committed", outcome?.message);
    assert.equal(outcome?.message, "feat: add the second module");
    assert.equal(outcome?.step, "Add the second module.");
    assert.deepEqual(outcome?.files.sort(), ["src/a.ts", "src/new.ts"]);
    assert.equal(await git(t.repo, "rev-parse", "HEAD~1"), headBefore);
    assert.deepEqual((await git(t.repo, "show", "--name-only", "--format=", "HEAD")).split("\n").sort(), ["src/a.ts", "src/new.ts"]);
    // The earlier staged and unstaged changes are untouched: still staged / still dirty, same content.
    assert.equal(await git(t.repo, "diff", "--cached", "--name-only"), "notes.md");
    assert.equal(await git(t.repo, "diff", "--name-only"), "src/b.ts");
    assert.equal(await readFile(join(t.repo, "src/b.ts"), "utf8"), "b2 user\n");
    assert.equal(await git(t.repo, "status", "--porcelain=v1", "--", "src/a.ts", "src/new.ts"), "");
    assert.equal(await git(t.repo, "show", ":notes.md"), "staged notes");
  } finally {
    await t.done();
  }
});

test("a repository with plain subjects gets a plain sentence subject", async () => {
  const t = await setup({ conventional: false });
  try {
    await t.plan([step("rename the helper", "in_progress")]);
    await writeRepoFile(t.repo, "src/a.ts", "renamed\n");
    await t.plan([step("rename the helper", "completed")]);
    assert.equal((await log(t.repo))[0], "Rename the helper");
    assert.equal(stepCommitSubject("Fix flaky test:", ["feat: x", "fix: y"]), "fix: fix flaky test");
    assert.equal(stepCommitSubject("a".repeat(200), []).length, 72);
  } finally {
    await t.done();
  }
});

test("a commit made during the window is adopted; the remaining changes are committed after it", async () => {
  const t = await setup();
  try {
    await t.plan([step("Rework parser", "in_progress")]);
    await writeRepoFile(t.repo, "src/a.ts", "committed by the agent\n");
    await git(t.repo, "add", "src/a.ts");
    await git(t.repo, "commit", "-q", "-m", "feat(parser): agent's own commit");
    const agentCommit = await git(t.repo, "rev-parse", "HEAD");
    await writeRepoFile(t.repo, "src/b.ts", "b after\n");
    await t.plan([step("Rework parser", "completed")]);
    const [outcome] = await t.recent();
    assert.equal(outcome?.status, "committed", outcome?.message);
    assert.match(outcome?.message ?? "", /also adopted 1 commit/u);
    assert.deepEqual(outcome?.files, ["src/b.ts"]);
    assert.equal(await git(t.repo, "rev-parse", "HEAD~1"), agentCommit, "the step's commit sits on top of the adopted one");

    // Only an adopted commit and nothing else changed: recorded as adopted.
    await t.plan([step("Second", "in_progress")]);
    await writeRepoFile(t.repo, "src/c.ts", "c\n");
    await git(t.repo, "add", "src/c.ts");
    await git(t.repo, "commit", "-q", "-m", "feat: c");
    const before = (await log(t.repo)).length;
    await t.plan([step("Second", "completed")]);
    const [adopted] = await t.recent();
    assert.equal(adopted?.status, "committed");
    assert.match(adopted?.message ?? "", /^Adopted 1 commit made during the step: feat: c/u);
    assert.equal(adopted?.commitId, await git(t.repo, "rev-parse", "HEAD"));
    assert.equal((await log(t.repo)).length, before, "no extra commit");
  } finally {
    await t.done();
  }
});

test("skip: the step was never seen in progress (no baseline); the path list is kept", async () => {
  const t = await setup();
  try {
    await t.plan([step("Quick step", "pending")]);
    await writeRepoFile(t.repo, "src/a.ts", "x\n");
    const head = await git(t.repo, "rev-parse", "HEAD");
    await t.plan([step("Quick step", "completed")]);
    const [outcome] = await t.recent();
    assert.equal(outcome?.status, "skipped");
    assert.match(outcome?.message ?? "", /not seen starting/u);
    assert.deepEqual(outcome?.files, ["src/a.ts"]);
    assert.equal(await git(t.repo, "rev-parse", "HEAD"), head);
  } finally {
    await t.done();
  }
});

test("skip: an earlier uncommitted path changed again inside the window", async () => {
  const t = await setup();
  try {
    await writeRepoFile(t.repo, "src/b.ts", "user wip\n");
    await t.plan([step("Touch things", "in_progress")]);
    await writeRepoFile(t.repo, "src/b.ts", "user wip plus agent\n");
    await writeRepoFile(t.repo, "src/a.ts", "agent\n");
    const head = await git(t.repo, "rev-parse", "HEAD");
    await t.plan([step("Touch things", "completed")]);
    const [outcome] = await t.recent();
    assert.equal(outcome?.status, "skipped");
    assert.match(outcome?.message ?? "", /changed again/u);
    assert.deepEqual(outcome?.files, ["src/a.ts", "src/b.ts"]);
    assert.equal(await git(t.repo, "rev-parse", "HEAD"), head);
  } finally {
    await t.done();
  }
});

test("skip: another task's window overlapped in the same workspace", async () => {
  const t = await setup();
  try {
    const other = { ...t.workspace, sessionId: "task-2" };
    await t.plan([step("Mine", "in_progress")]);
    await t.plan([step("Theirs", "in_progress")], other);
    await writeRepoFile(t.repo, "src/a.ts", "mixed\n");
    const head = await git(t.repo, "rev-parse", "HEAD");
    await t.plan([step("Mine", "completed")]);
    const [outcome] = await t.recent();
    assert.equal(outcome?.status, "skipped");
    assert.match(outcome?.message ?? "", /Another task was working/u);
    assert.deepEqual(outcome?.files, ["src/a.ts"]);
    // The other window was open while this one closed, so it is shared too and skips as well.
    await t.plan([step("Theirs", "completed")], other);
    assert.match((await t.recent())[0]?.message ?? "", /Another task was working/u);
    assert.equal(await git(t.repo, "rev-parse", "HEAD"), head);
    // A later, exclusive step commits again.
    await t.plan([step("Later", "in_progress")]);
    await writeRepoFile(t.repo, "src/b.ts", "later\n");
    await t.plan([step("Later", "completed")]);
    assert.equal((await t.recent())[0]?.status, "committed");
  } finally {
    await t.done();
  }
});

test("skip: the step changed nothing", async () => {
  const t = await setup();
  try {
    const head = await git(t.repo, "rev-parse", "HEAD");
    await t.plan([step("Read the code", "in_progress")]);
    await t.plan([step("Read the code", "completed")]);
    const [outcome] = await t.recent();
    assert.equal(outcome?.status, "skipped");
    assert.match(outcome?.message ?? "", /changed nothing/u);
    assert.deepEqual(outcome?.files, []);
    assert.equal(await git(t.repo, "rev-parse", "HEAD"), head);
  } finally {
    await t.done();
  }
});

test("off by default, remote workspaces are ignored, and a failing check commits nothing", async () => {
  const t = await setup({ verifyCommand: "false" });
  try {
    await t.plan([step("Checked", "in_progress")]);
    await writeRepoFile(t.repo, "src/a.ts", "x\n");
    const head = await git(t.repo, "rev-parse", "HEAD");
    await t.plan([step("Checked", "completed")]);
    const [failed] = await t.recent();
    assert.equal(failed?.status, "verification-failed");
    assert.equal(await git(t.repo, "rev-parse", "HEAD"), head);

    await t.store.setSettings(t.workspace, { enabled: false });
    const count = (await t.recent()).length;
    await t.plan([step("Off", "in_progress")]);
    await writeRepoFile(t.repo, "src/b.ts", "y\n");
    await t.plan([step("Off", "completed")]);
    assert.equal((await t.recent()).length, count, "nothing recorded while off");

    const remote = { workspacePath: t.repo, workspaceIdentity: "ssh://host/repo", sessionId: "remote" };
    await t.plan([step("R", "in_progress")], remote);
    await t.plan([step("R", "completed")], remote);
    assert.equal((await t.recent()).length, count);
  } finally {
    await t.done();
  }
});

test("the turn commit leaves out paths a step commit already took", async () => {
  const t = await setup();
  try {
    const turns = createAutoCommitEngine({
      store: t.store,
      sandbox: testCheckSandbox(),
      stepCommittedPaths: (target) => t.engine.drainCommittedPaths(target),
    });
    await t.store.setSettings(t.workspace, { enabled: true, commitPlanSteps: true });
    turns.turnStarted(t.target);
    await turns.turnStartRecorded(t.target);
    await t.plan([step("Step one", "in_progress")]);
    await writeRepoFile(t.repo, "src/a.ts", "step\n");
    await t.plan([step("Step one", "completed")]);
    await writeRepoFile(t.repo, "src/b.ts", "after the step\n");
    const outcome = await turns.turnEnded(t.target, true);
    assert.equal(outcome?.status, "committed", outcome?.message);
    assert.deepEqual(outcome?.files, ["src/b.ts"]);
    assert.equal((await log(t.repo)).filter((subject) => /step one/iu.test(subject)).length, 1);
    assert.equal(await git(t.repo, "status", "--porcelain=v1"), "");
  } finally {
    await t.done();
  }
});

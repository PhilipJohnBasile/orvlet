// Run with: pnpm exec tsx --test packages/services/test/attemptJudge.row2703.test.ts
// Row 2703 (specs/compare-judge-scorecards.md): a chosen judge model scores every finished attempt
// against a rubric through the Host's reviewer port, the set keeps per-attempt scorecards with ranks
// and a judged-by-itself flag, the judge can merge two attempts into one proposed diff, and applying
// that proposal refuses a stale hash and writes the project only on Apply.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Emitter } from "@orvlet/rpc";
import type { AttemptSetSnapshot, TaskWalkthrough } from "@orvlet/shared";
import { createAttemptGit } from "../src/attempts/attemptGit.js";
import { createAttemptService, type AttemptTaskPort } from "../src/attempts/attemptService.js";
import { createAttemptStore } from "../src/attempts/attemptStore.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import { createGitWorktreeService } from "../src/git/worktreeService.js";
import type { OrvletTaskTerminalOutcome } from "../src/session/orvletTaskService.js";

const run = promisify(execFile);
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, env: GIT_ENV })).stdout;
const ANSI = /\u001B\[[0-9;]*m/gu;

const WALKTHROUGH: TaskWalkthrough = {
  version: 1, taskId: "x", scope: "task", inProgress: false, generatedAt: 0, turnCount: 1, changes: null,
  commands: [], checks: [], claims: [], screenshots: [], toolCallCount: 0, failedToolCallCount: 0,
};

async function waitFor(check: () => boolean | Promise<boolean>, label: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

/** Two attempts whose worktrees gain a different change and whose tasks answer differently. */
function fakeTasks(variants: Array<{ content: string; answer: string }>) {
  const outcomes = new Map<string, Emitter<OrvletTaskTerminalOutcome>>();
  const taskVariant = new Map<string, number>();
  let next = 0;
  const port: AttemptTaskPort = {
    async createTask(params) {
      const index = next;
      next += 1;
      const variant = variants[index % variants.length]!;
      taskVariant.set(`task-${index + 1}`, index % variants.length);
      await writeFile(join(params.workspacePath, "math.js"), variant.content);
      return { taskId: `task-${index + 1}`, workspacePath: params.workspacePath } as never;
    },
    async sendPrompt() {},
    async stopGeneration() {},
    async archiveTask() {
      return {} as never;
    },
    async closeTask() {},
    async getTaskSnapshot(params) {
      const variant = variants[taskVariant.get(params.taskId) ?? 0]!;
      return {
        taskId: params.taskId,
        messages: [{ role: "assistant", content: variant.answer }],
      } as never;
    },
    async getTaskTokenUsage() {
      return { sessionId: "s", totalTokens: 10, inputTokens: 8, outputTokens: 2, reasoningTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, modelRequestCount: 1, modelErrorCount: 0, inputBaselineBySource: {} };
    },
    onDynamicTaskTerminalOutcome(taskId) {
      let emitter = outcomes.get(taskId);
      if (!emitter) outcomes.set(taskId, (emitter = new Emitter<OrvletTaskTerminalOutcome>()));
      return emitter.event;
    },
  };
  return { port, finish: (taskId: string) => outcomes.get(taskId)?.fire({ taskId, outcome: "succeeded" } as never) };
}

test("row 2703: a judge scores both attempts, ranks them, merges them and applies only on Apply", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-2703-")));
  const repo = join(base, "repo");
  const dataRoot = join(base, "data");
  await mkdir(repo, { recursive: true });
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "config", "commit.gpgsign", "false");
  await writeFile(join(repo, "math.js"), "export const add = (a, b) => a - b;\n");
  await writeFile(join(repo, "package.json"), JSON.stringify({ type: "module" }));
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "initial");

  const tasks = fakeTasks([
    { content: "export const add = (a, b) => a + b; // alpha\n", answer: "Alpha answer: added the operands." },
    { content: "export const add = (a, b) => b + a; // beta\n", answer: "Beta answer: reordered the operands." },
  ]);
  const calls: Array<{ system: string; prompt: string; selection?: { providerId: string; modelId: string } }> = [];
  let judgeReply = '{"scores":[{"attempt":"A","criterion":"correctness","score":9,"reason":"Adds correctly."},{"attempt":"A","criterion":"completeness","score":8,"reason":"Answers fully."},{"attempt":"A","criterion":"minimal-diff","score":8,"reason":"One line."},{"attempt":"A","criterion":"clarity","score":8,"reason":"Clear."},{"attempt":"B","criterion":"correctness","score":6,"reason":"Also adds correctly."},{"attempt":"B","criterion":"completeness","score":6,"reason":"Sparse answer."},{"attempt":"B","criterion":"minimal-diff","score":7,"reason":"One line."},{"attempt":"B","criterion":"clarity","score":5,"reason":"Confusing comment."}]}';
  const service = createAttemptService({
    store: createAttemptStore({ rootDir: () => join(dataRoot, "attempts") }),
    git: createAttemptGit(createGitCommandProvider()),
    worktrees: createGitWorktreeService({ managedRoot: () => join(dataRoot, "worktrees") }),
    tasks: tasks.port,
    walkthroughs: { getWalkthrough: async (request) => ({ ...WALKTHROUGH, taskId: request.taskId }) },
    describeModel: async () => ({ local: false, modelKey: "default" }),
    boostReviewer: {
      generate: async (params) => {
        calls.push({ system: params.system, prompt: params.prompt, ...(params.selection ? { selection: params.selection } : {}) });
        if (params.prompt.includes("Merge the best ideas")) {
          return { text: "Sure:\n```json\n" + JSON.stringify({ diff: "diff --git a/math.js b/math.js\n--- a/math.js\n+++ b/math.js\n@@ -1 +1 @@\n-export const add = (a, b) => a - b;\n+export const add = (a, b) => a + b; // merged\n", note: "Alpha's body, beta's naming." }) + "\n```", model: { providerId: "p", modelId: "judge" } };
        }
        return { text: judgeReply, model: { providerId: "p", modelId: "judge" }, usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 } };
      },
    },
  });

  try {
    const created = await service.createAttemptSet({ workspacePath: repo, prompt: "Fix add so the test passes.", attempts: [{ modelSelection: { providerId: "p", modelId: "alpha-model" } }, { modelSelection: { providerId: "p", modelId: "beta-model" } }] });
    const finished = await (async () => {
      let set: AttemptSetSnapshot | null = null;
      await waitFor(async () => {
        set = await service.getAttemptSet({ setId: created.setId });
        return (set?.attempts ?? []).length === 2 && set!.attempts.every((attempt) => attempt.status === "running" && attempt.taskId);
      }, "both attempts running");
      for (const attempt of set!.attempts) tasks.finish(attempt.taskId!);
      await waitFor(async () => {
        set = await service.getAttemptSet({ setId: created.setId });
        return set!.attempts.every((attempt) => attempt.status === "completed");
      }, "both attempts completed");
      return set!;
    })();
    assert.equal(finished.attempts.length, 2);

    // The judge sees anonymous letters, a shuffled order and both answers and patches.
    const judged = await service.judgeAttemptSet({ setId: created.setId, rubricId: "balanced", judgeModel: { providerId: "p", modelId: "judge" } });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.selection?.modelId, "judge");
    assert.match(calls[0]!.prompt.replace(ANSI, ""), /## Attempt [A-Z][\s\S]*Alpha answer/u);
    assert.match(calls[0]!.prompt, /## Attempt [A-Z][\s\S]*Beta answer/u);
    assert.match(calls[0]!.prompt, /minimal-diff: Minimal, focused diff \(weight 2\)/u);
    assert.equal(judged.judge?.status, "done");
    const cards = judged.judge?.scorecards ?? [];
    assert.equal(cards.length, 2);
    assert.deepEqual(cards.map((card) => card.rank).sort(), [1, 2]);
    const top = cards.find((card) => card.rank === 1)!;
    const second = cards.find((card) => card.rank === 2)!;
    assert.ok(top.weightedMean > second.weightedMean);
    assert.equal(top.judgedBySelf, false);
    assert.deepEqual(Object.keys(top.byCriterion).sort(), ["clarity", "completeness", "correctness", "minimal-diff"]);
    assert.match(top.byCriterion.correctness!.reason, /Adds correctly/u);
    assert.equal(judged.judge?.usage?.totalTokens, 140);

    // Merge the top two: the proposal is stored, nothing is written yet.
    const merged = await service.synthesizeAttemptSet({ setId: created.setId });
    const proposal = merged.judge?.synthesis;
    assert.equal(proposal?.status, "proposed");
    assert.match(proposal?.diff ?? "", /\/\/ merged/u);
    assert.deepEqual([...(proposal?.fromAttempts ?? [])].sort(), [top.attemptId, second.attemptId].sort());
    assert.equal(await git(repo, "diff", "--name-only"), "");

    // A stale hash refuses without writing; the real hash stages the change.
    const stale = await service.applyJudgeSynthesis({ setId: created.setId, expectedPatchHash: "0".repeat(64) });
    assert.equal(stale.status, "stale");
    assert.equal(await git(repo, "diff", "--name-only"), "");
    const applied = await service.applyJudgeSynthesis({ setId: created.setId, expectedPatchHash: proposal!.patchHash });
    assert.equal(applied.status, "applied", applied.message);
    assert.match(await git(repo, "diff", "--cached", "--name-only"), /math\.js/u);
    assert.equal((await service.getAttemptSet({ setId: created.setId }))?.judge?.synthesis?.status, "applied");
  } finally {
    service.disposeAll();
    await service.whenIdle();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("row 2703: an answer that is not scores JSON fails the run with a plain sentence", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-2703-bad-")));
  const repo = join(base, "repo");
  const dataRoot = join(base, "data");
  await mkdir(repo, { recursive: true });
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "config", "commit.gpgsign", "false");
  await writeFile(join(repo, "math.js"), "export const add = (a, b) => a - b;\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "initial");
  const tasks = fakeTasks([
    { content: "export const add = (a, b) => a + b;\n", answer: "Fixed it." },
    { content: "export const add = (a, b) => Number(a) + Number(b);\n", answer: "Fixed it with Number." },
  ]);
  const service = createAttemptService({
    store: createAttemptStore({ rootDir: () => join(dataRoot, "attempts") }),
    git: createAttemptGit(createGitCommandProvider()),
    worktrees: createGitWorktreeService({ managedRoot: () => join(dataRoot, "worktrees") }),
    tasks: tasks.port,
    walkthroughs: { getWalkthrough: async (request) => ({ ...WALKTHROUGH, taskId: request.taskId }) },
    describeModel: async () => ({ local: false, modelKey: "default" }),
    boostReviewer: { generate: async () => ({ text: "I liked both.", model: { providerId: "p", modelId: "judge" } }) },
  });
  try {
    const created = await service.createAttemptSet({ workspacePath: repo, prompt: "Fix add.", attempts: [{}, {}] });
    let set: AttemptSetSnapshot | null = null;
    await waitFor(async () => {
      set = await service.getAttemptSet({ setId: created.setId });
      return (set?.attempts ?? []).length === 2 && set!.attempts.every((attempt) => attempt.status === "running");
    }, "attempts running");
    for (const attempt of set!.attempts) tasks.finish(attempt.taskId!);
    await waitFor(async () => {
      set = await service.getAttemptSet({ setId: created.setId });
      return set!.attempts.every((attempt) => attempt.status === "completed");
    }, "attempts completed");
    const judged = await service.judgeAttemptSet({ setId: created.setId });
    assert.equal(judged.judge?.status, "failed");
    assert.match(judged.judge?.error ?? "", /not the expected scores JSON/u);
    assert.equal(judged.judge?.scorecards, undefined);
    await assert.rejects(service.synthesizeAttemptSet({ setId: created.setId }), /Score the attempts before merging/u);
  } finally {
    service.disposeAll();
    await service.whenIdle();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

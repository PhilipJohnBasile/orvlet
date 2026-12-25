// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2028 (specs/plan-step-review.md): independent review of each finished plan step with a bounded
// fix loop, driven through the real plan observer (the plan-step commit engine's planUpdated) on real
// temporary Git repositories, with a scripted reviewer. Run with:
// pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/planStepReview.row2028.test.ts
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import type { ChangeReviewResult } from "@orvlet/shared/change-review";
import type { PlanStepReviewRecord, PlanStepReviewVerdict } from "@orvlet/shared/plan-step-review";
import { createAutoCommitStore } from "../src/git/autoCommitService.js";
import { createPlanStepCommitEngine, type PlanStepInput } from "../src/git/planStepCommitService.js";
import { createPlanStepDiffCollector, createPlanStepReviewEngine } from "../src/plan-step-review/planStepReviewEngine.js";
import { createPlanStepReviewService } from "../src/plan-step-review/planStepReviewService.js";
import { commitFiles, git, initRepo, makeTempDir, useFixtureGitEnvironment, writeRepoFile } from "./fixtures/gitRepoFixture.js";

const approve: PlanStepReviewVerdict = { verdict: "approve", summary: "Sound.", findings: [] };
const changes: PlanStepReviewVerdict = {
  verdict: "request_changes",
  summary: "One bug.",
  findings: [{ path: "src/a.ts", line: 1, severity: "major", body: "Off by one." }],
};

type ReviewCall = { step: string; files: Array<{ path: string; patch: string }>; modelSelection?: { providerId: string; modelId: string }; operationId: string };

async function setup(options: { review?: boolean; commit?: boolean; fixRounds?: number; reviewModel?: { providerId: string; modelId: string }; verdicts: Array<PlanStepReviewVerdict | Error | "invalid" | "missing">; sameModel?: boolean; accept?: boolean }) {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-plan-review-");
  const repo = await initRepo(join(temp.path, "repo"));
  await commitFiles(repo, "chore: initial", { "src/a.ts": "a1\n", "README.md": "readme\n" });
  const store = createAutoCommitStore(join(temp.path, "data", "auto-commit.json"));
  const workspace = { workspacePath: repo };
  await store.setSettings(workspace, {
    enabled: false,
    ...(options.commit ? { commitPlanSteps: true } : {}),
    ...(options.review === false ? {} : { reviewPlanSteps: true }),
    ...(options.fixRounds === undefined ? {} : { planReviewFixRounds: options.fixRounds }),
  });
  const reviews = createPlanStepReviewService();
  const records: PlanStepReviewRecord[] = [];
  const calls: ReviewCall[] = [];
  const fixes: string[] = [];
  const queue = [...options.verdicts];
  const reviewEngine = createPlanStepReviewEngine({
    settings: async (ws) => {
      const { settings } = await store.get(ws);
      return { enabled: settings.reviewPlanSteps === true, fixRounds: settings.planReviewFixRounds ?? 2 };
    },
    reviewModel: async () => options.reviewModel,
    collectDiff: createPlanStepDiffCollector(),
    review: async (input) => {
      calls.push({ step: input.step, files: input.files, operationId: input.operationId, ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}) });
      const next = queue.shift();
      if (next instanceof Error) throw next;
      const result = {
        findings: [],
        droppedCount: 0,
        model: input.modelSelection ?? { providerId: "worker", modelId: "worker-model" },
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        requestCount: 1,
        toolCallCount: 0,
        sameModelAsWorker: options.sameModel ?? !input.modelSelection,
        ...(next === "missing" ? {} : { planStepVerdict: next === "invalid" ? ({ verdict: "approve" } as never) : next }),
      } satisfies ChangeReviewResult;
      return result;
    },
    sendFix: async (_target, text) => {
      fixes.push(text);
      return options.accept ?? true;
    },
    publish: (record) => {
      records.push(record);
      reviews.publish(record);
    },
  });
  const commitEngine = createPlanStepCommitEngine({ store, onStepFinished: (step) => void reviewEngine.stepFinished(step) });
  const target = { ...workspace, sessionId: "task-1" };
  const plan = async (steps: PlanStepInput[]) => {
    commitEngine.planUpdated(target, steps);
    await commitEngine.idle(target);
    await reviewEngine.idle(target);
  };
  const finalOf = () => records.filter((record) => record.status !== "reviewing");
  return { repo, store, workspace, target, plan, reviewEngine, commitEngine, records, calls, fixes, reviews, finalOf, done: async () => { restore(); await temp.cleanup(); } };
}
const step = (title: string, status: PlanStepInput["status"]): PlanStepInput => ({ title, status });

async function finishStep(t: Awaited<ReturnType<typeof setup>>, title = "Rewrite the parser") {
  await t.plan([step(title, "in_progress")]);
  await writeRepoFile(t.repo, "src/a.ts", "a2\n");
  await writeRepoFile(t.repo, "src/new.ts", "n\n");
  await t.plan([step(title, "completed")]);
}

test("the plan observer reaches the reviewer with the step's own patches; approve sends no fix request", async () => {
  const t = await setup({ verdicts: [approve] });
  try {
    await finishStep(t);
    assert.equal(t.calls.length, 1);
    assert.equal(t.calls[0]!.step, "Rewrite the parser");
    assert.deepEqual(t.calls[0]!.files.map((file) => file.path).sort(), ["src/a.ts", "src/new.ts"]);
    assert.match(t.calls[0]!.files.find((file) => file.path === "src/a.ts")!.patch, /-a1\n\+a2/u);
    assert.match(t.calls[0]!.files.find((file) => file.path === "src/new.ts")!.patch, /\+n/u, "a new file is shown as added");
    assert.equal(t.fixes.length, 0);
    const [last] = t.finalOf();
    assert.equal(last?.status, "approved");
    assert.equal(last?.step, "Rewrite the parser");
    assert.deepEqual(t.records.map((record) => record.status), ["reviewing", "approved"]);
    // The Review pane's list holds the same record, replaced in place.
    assert.deepEqual((await t.reviews.service.list({ workspace: t.workspace })).map((record) => record.status), ["approved"]);
    assert.equal(await git(t.repo, "log", "-1", "--format=%s"), "chore: initial", "reviewing alone commits nothing");
  } finally {
    await t.done();
  }
});

test("request_changes sends a fix request, the next turn end re-reviews the same scope, then it can approve", async () => {
  const t = await setup({ verdicts: [changes, approve] });
  try {
    await finishStep(t);
    assert.equal(t.fixes.length, 1);
    assert.match(t.fixes[0]!, /fix round 1 of 2/u);
    assert.match(t.fixes[0]!, /1\. \[major\] src\/a\.ts:1 - Off by one\./u);
    assert.equal(t.finalOf().at(-1)?.status, "changes-requested");
    assert.equal(t.calls.length, 1, "no re-review before the fix turn ends");

    // The worker fixes the file; the turn ends.
    await writeRepoFile(t.repo, "src/a.ts", "a3\n");
    await t.reviewEngine.turnEnded(t.target, true);
    assert.equal(t.calls.length, 2);
    assert.deepEqual(t.calls[1]!.files.map((file) => file.path).sort(), ["src/a.ts", "src/new.ts"], "the same scope");
    assert.match(t.calls[1]!.files.find((file) => file.path === "src/a.ts")!.patch, /\+a3/u, "the fix is in the diff");
    assert.equal(t.finalOf().at(-1)?.status, "approved");
    assert.equal(t.finalOf().at(-1)?.round, 1);
    assert.equal(t.fixes.length, 1);
    // A later turn end has nothing to review.
    await t.reviewEngine.turnEnded(t.target, true);
    assert.equal(t.calls.length, 2);
  } finally {
    await t.done();
  }
});

test("the fix cap is respected: exactly fixRounds fix requests, then Fix rounds exhausted", async () => {
  const t = await setup({ fixRounds: 2, verdicts: [changes, changes, changes, approve] });
  try {
    await finishStep(t);
    await t.reviewEngine.turnEnded(t.target, true);
    await t.reviewEngine.turnEnded(t.target, true);
    assert.equal(t.calls.length, 3, "initial review plus one re-review per fix");
    assert.equal(t.fixes.length, 2);
    const last = t.finalOf().at(-1)!;
    assert.equal(last.status, "fix-rounds-exhausted");
    assert.match(last.message, /Fix rounds exhausted/u);
    await t.reviewEngine.turnEnded(t.target, true);
    assert.equal(t.calls.length, 3, "nothing reviews after the cap");
    assert.equal(t.fixes.length, 2);
  } finally {
    await t.done();
  }
});

test("zero fix rounds files the findings without asking for fixes", async () => {
  const t = await setup({ fixRounds: 0, verdicts: [changes] });
  try {
    await finishStep(t);
    assert.equal(t.fixes.length, 0);
    assert.equal(t.finalOf().at(-1)?.status, "fix-rounds-exhausted");
    assert.equal(t.finalOf().at(-1)?.verdict?.findings.length, 1, "the findings are still filed");
  } finally {
    await t.done();
  }
});

test("a review that does not validate or throws is Review failed, never an approval, and starts no fix", async () => {
  for (const bad of ["invalid", "missing", new Error("The reviewer's answer was not valid: The answer is not valid JSON.")] as const) {
    const t = await setup({ verdicts: [bad] });
    try {
      await finishStep(t);
      const last = t.finalOf().at(-1)!;
      assert.equal(last.status, "failed", String(bad));
      assert.match(last.message, /^Review failed/u);
      assert.ok(!t.records.some((record) => record.status === "approved"));
      assert.equal(t.fixes.length, 0);
      // And no re-review is pending.
      await t.reviewEngine.turnEnded(t.target, true);
      assert.equal(t.calls.length, 1);
    } finally {
      await t.done();
    }
  }
});

test("the default review model is passed to the reviewer; the same model is recorded, not hidden", async () => {
  const t = await setup({ reviewModel: { providerId: "other", modelId: "judge" }, verdicts: [approve] });
  try {
    await finishStep(t);
    assert.deepEqual(t.calls[0]!.modelSelection, { providerId: "other", modelId: "judge" });
    assert.deepEqual(t.finalOf().at(-1)?.model, { providerId: "other", modelId: "judge" });
    assert.equal(t.finalOf().at(-1)?.sameModelAsWorker, false);
  } finally {
    await t.done();
  }
  const same = await setup({ verdicts: [approve] });
  try {
    await finishStep(same);
    assert.equal(same.calls[0]!.modelSelection, undefined, "no review model configured: the reviewer's own default");
    assert.equal(same.finalOf().at(-1)?.sameModelAsWorker, true);
    assert.match(same.finalOf().at(-1)!.message, /Same model as the worker/u);
  } finally {
    await same.done();
  }
});

test("a fix request the task refuses is reported and does not re-review", async () => {
  const t = await setup({ verdicts: [changes, approve], accept: false });
  try {
    await finishStep(t);
    assert.equal(t.fixes.length, 1);
    assert.match(t.finalOf().at(-1)!.message, /did not accept the fix request/u);
    await t.reviewEngine.turnEnded(t.target, true);
    assert.equal(t.calls.length, 1);
  } finally {
    await t.done();
  }
});

test("a failed fix turn is not reviewed again", async () => {
  const t = await setup({ verdicts: [changes, approve] });
  try {
    await finishStep(t);
    await t.reviewEngine.turnEnded(t.target, false);
    assert.equal(t.calls.length, 1);
    assert.equal(t.finalOf().at(-1)?.status, "skipped");
  } finally {
    await t.done();
  }
});

test("the setting is opt-in, and reviewing works without plan-step commits and alongside them", async () => {
  const off = await setup({ review: false, verdicts: [approve] });
  try {
    await finishStep(off);
    assert.equal(off.calls.length, 0, "off by default");
    assert.equal(off.records.length, 0);
  } finally {
    await off.done();
  }
  const both = await setup({ commit: true, verdicts: [approve] });
  try {
    await finishStep(both);
    assert.equal(both.calls.length, 1);
    assert.equal(await git(both.repo, "log", "-1", "--format=%s"), "chore: rewrite the parser", "the step was committed too");
    assert.deepEqual(both.calls[0]!.files.map((file) => file.path).sort(), ["src/a.ts", "src/new.ts"], "committed paths are still reviewed");
    assert.equal(both.finalOf().at(-1)?.status, "approved");
  } finally {
    await both.done();
  }
});

test("steps that cannot be attributed or changed nothing are recorded as not reviewed with a reason", async () => {
  const unseen = await setup({ verdicts: [approve] });
  try {
    // pending -> completed without ever being seen in progress.
    await unseen.plan([step("Quick", "pending")]);
    await unseen.plan([step("Quick", "completed")]);
    assert.equal(unseen.calls.length, 0);
    assert.equal(unseen.finalOf().at(-1)?.status, "skipped");
    assert.match(unseen.finalOf().at(-1)!.message, /not seen starting/u);
  } finally {
    await unseen.done();
  }
  const empty = await setup({ verdicts: [approve] });
  try {
    await empty.plan([step("Think", "in_progress")]);
    await empty.plan([step("Think", "completed")]);
    assert.equal(empty.calls.length, 0);
    assert.match(empty.finalOf().at(-1)!.message, /changed nothing/u);
  } finally {
    await empty.done();
  }
  const binary = await setup({ verdicts: [approve] });
  try {
    await binary.plan([step("Add an image", "in_progress")]);
    await writeRepoFile(binary.repo, "logo.bin", "\u0000\u0001\u0002");
    await binary.plan([step("Add an image", "completed")]);
    assert.equal(binary.calls.length, 0);
    assert.match(binary.finalOf().at(-1)!.message, /Nothing the reviewer can read/u);
  } finally {
    await binary.done();
  }
});

test("a step another task overlapped is not reviewed", async () => {
  const t = await setup({ verdicts: [approve] });
  try {
    const other = { ...t.target, sessionId: "task-2" };
    t.commitEngine.planUpdated(t.target, [step("One", "in_progress")]);
    t.commitEngine.planUpdated(other, [step("Two", "in_progress")]);
    await t.commitEngine.idle(t.target);
    await writeRepoFile(t.repo, "src/a.ts", "a9\n");
    t.commitEngine.planUpdated(t.target, [step("One", "completed")]);
    await t.commitEngine.idle(t.target);
    await t.reviewEngine.idle(t.target);
    assert.equal(t.calls.length, 0);
    assert.match(t.finalOf().at(-1)!.message, /Another task was working/u);
  } finally {
    await t.done();
  }
});

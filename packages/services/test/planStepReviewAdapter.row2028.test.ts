// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2028 (specs/plan-step-review.md): the Host's single plan observer (planStepBinding, shared with
// plan-step commits) turns the agent's TodoWrite results into plan observations with no task view
// attached; those open and settle step windows and reach the step reviewer and its fix loop. Run with:
// pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/planStepReviewAdapter.row2028.test.ts
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import type { PlanStepReviewVerdict } from "@orvlet/shared/plan-step-review";
import { createAutoCommitStore } from "../src/git/autoCommitService.js";
import { createPlanStepCommitEngine } from "../src/git/planStepCommitService.js";
import { bindPlanStepsToTaskIndex } from "../src/git/planStepBinding.js";
import { createPlanStepDiffCollector, createPlanStepReviewEngine } from "../src/plan-step-review/planStepReviewEngine.js";
import { createPlanStepReviewService } from "../src/plan-step-review/planStepReviewService.js";
import { commitFiles, initRepo, makeTempDir, useFixtureGitEnvironment, writeRepoFile } from "./fixtures/gitRepoFixture.js";

type Syncer = Parameters<typeof bindPlanStepsToTaskIndex>[0];
type Agent = Parameters<typeof bindPlanStepsToTaskIndex>[1];

test("TodoWrite results seen by the Host plan observer drive a step review and its fix loop", async () => {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-plan-review-adapter-");
  try {
    const repo = await initRepo(join(temp.path, "repo"));
    await commitFiles(repo, "feat: initial", { "a.ts": "1\n" });
    const store = createAutoCommitStore(join(temp.path, "auto-commit.json"));
    const workspace = { workspacePath: repo };
    await store.setSettings(workspace, { enabled: false, reviewPlanSteps: true, planReviewFixRounds: 1 });
    const service = createPlanStepReviewService();
    const verdicts: PlanStepReviewVerdict[] = [
      { verdict: "request_changes", summary: "Bug.", findings: [{ path: "b.ts", line: 1, severity: "blocker", body: "Wrong constant." }] },
      { verdict: "approve", summary: "Fixed.", findings: [] },
    ];
    const reviewed: string[][] = [];
    const fixes: string[] = [];
    const reviewEngine = createPlanStepReviewEngine({
      settings: async (ws) => {
        const { settings } = await store.get(ws);
        return { enabled: settings.reviewPlanSteps === true, fixRounds: settings.planReviewFixRounds ?? 2 };
      },
      reviewModel: async () => ({ providerId: "judge", modelId: "judge-1" }),
      collectDiff: createPlanStepDiffCollector(),
      review: async (input) => {
        reviewed.push(input.files.map((file) => file.path));
        return {
          findings: [],
          droppedCount: 0,
          model: input.modelSelection!,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          requestCount: 1,
          toolCallCount: 0,
          planStepVerdict: verdicts.shift()!,
          sameModelAsWorker: false,
        };
      },
      sendFix: async (_target, text) => {
        fixes.push(text);
        return true;
      },
      publish: service.publish,
    });
    const commitEngine = createPlanStepCommitEngine({ store, onStepFinished: (step) => void reviewEngine.stepFinished(step) });
    const started = new Emitter<{ target: { workspacePath: string; sessionId: string } }>();
    const terminal = new Emitter<{ target: { workspacePath: string; sessionId: string }; kind: string }>();
    const sessionEvents = new Emitter<unknown>();
    bindPlanStepsToTaskIndex(
      { onSessionTurnStarted: started.event, onSessionTerminalEvent: terminal.event } as unknown as Syncer,
      { onDynamicSessionEvent: () => sessionEvents.event } as unknown as Agent,
      commitEngine,
      {
        enabled: async (w) => {
          const { settings } = await store.get(w);
          return settings.commitPlanSteps === true || settings.reviewPlanSteps === true;
        },
      },
    );
    started.fire({ target: { ...workspace, sessionId: "task-1" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    let previous: Array<{ content: string; status: string; priority: string }> = [];
    const todoWrite = (callId: string, todos: Array<{ content: string; status: string }>) => {
      const rows = todos.map((todo) => ({ ...todo, priority: "medium" }));
      sessionEvents.fire({
        type: "session.event",
        event: {
          type: "tool.updated",
          eventId: callId,
          sessionId: "task-1",
          timestamp: Date.now(),
          payload: { toolCallId: callId, kind: "result", result: { success: true, content: JSON.stringify({ oldTodos: previous, todos: rows }) } },
        },
      });
      previous = rows;
    };
    const target = { ...workspace, sessionId: "task-1" };

    todoWrite("c1", [{ content: "Add the feature", status: "in_progress" }]);
    await commitEngine.idle(target);
    await writeRepoFile(repo, "b.ts", "const x = 1;\n");
    todoWrite("c2", [{ content: "Add the feature", status: "completed" }]);
    await commitEngine.idle(target);
    await reviewEngine.idle(target);

    assert.deepEqual(reviewed, [["b.ts"]], "the real tool event reached the reviewer with the step's paths");
    assert.equal(fixes.length, 1);
    assert.match(fixes[0]!, /Add the feature/u);
    assert.equal((await service.service.list({ workspace }))[0]?.status, "changes-requested");

    await writeRepoFile(repo, "b.ts", "const x = 2;\n");
    await reviewEngine.turnEnded(target, true);
    assert.deepEqual(reviewed, [["b.ts"], ["b.ts"]]);
    const records = await service.service.list({ workspace });
    assert.deepEqual(records.map((record) => `${record.round}:${record.status}`), ["0:changes-requested", "1:approved"]);
    terminal.fire({ target, kind: "turn.completed" });
  } finally {
    restore();
    await temp.cleanup();
  }
});

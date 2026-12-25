// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/learnCommand.test.ts
// specs/skill-suggestions.md "/learn": the composer asks the Host for a learn review of this task
// (mode "learn") and reports the outcome; nothing is sent to the task.
import assert from "node:assert/strict";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import type { ISkillSuggestionService } from "@orvlet/services";
import type { RequestSkillReviewRequest, SkillSuggestionState } from "@orvlet/shared";
import { describeLearnOutcome, requestLearnReview } from "../src/project-authoring/useLearnCommand.js";

test("/learn requests a learn review of the task", async () => {
  const requests: RequestSkillReviewRequest[] = [];
  const emitter = new Emitter<SkillSuggestionState>();
  const service = {
    requestReview: async (request: RequestSkillReviewRequest) => {
      requests.push(request);
      return { accepted: true as const };
    },
    onDidChangeState: emitter.event,
  } as unknown as ISkillSuggestionService;
  const messages: string[] = [];
  await requestLearnReview(service, { taskId: "t1", workspacePath: "/p" }, (message) => messages.push(message));
  assert.deepEqual(requests, [{ taskId: "t1", workspacePath: "/p", mode: "learn" }]);
  emitter.fire({ suggestions: [], reviews: [], lastRequestedReview: { taskId: "t1", workspaceKey: "/p", outcome: "none", at: Date.now() + 1 } });
  assert.deepEqual(messages, ["Looking for corrections to learn from…", "No correction worth keeping was found."]);
});

test("outcome messages", () => {
  const at = { taskId: "t", workspaceKey: "/p", at: 1 };
  assert.match(describeLearnOutcome({ ...at, outcome: "suggested" }), /ready above the composer/);
  assert.equal(describeLearnOutcome({ ...at, outcome: "none" }), "No correction worth keeping was found.");
  assert.match(describeLearnOutcome({ ...at, outcome: "no-model" }), /needs a model/);
});

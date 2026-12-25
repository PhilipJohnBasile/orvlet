// The one way the runtime builds a tool executor (specs/approval-reviewer.md, "Shell policy"): every
// executor of the agent process (the task, subagents and workflow actors, rooms, change reviews and
// the project memory agent) gets the user's shell policy review. A test fails when another file
// constructs an executor directly.

import { randomUUID } from "node:crypto";
import { createToolExecutor } from "../deps.js";
import type { ModelSelection } from "../deps.js";
import type { ToolExecutor, ToolExecutorOptions } from "../../tool/executor/types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { ModelsClassifyPort } from "../../tool/context-support-types.js";
import { createRuntimeShellPolicyReview } from "../shell-policy-review.js";
import { decide } from "../methods/decision.js";

export type PolicyToolExecutorOptions = Omit<ToolExecutorOptions, "shellPolicyReview">;

/**
 * Session classify backend for `models.classify()` in RunCode programs (row 3401): one runtime
 * `decide` request without tools, with the request labels as the enum options and the text as
 * context. Scores are honest single-label values — the chosen label scores 1, every other label
 * scores 0. `model` comes from the actual decision; `responseId` is minted for this response
 * (a decision carries none). A `model` of the form `providerId/modelId` selects that model; any
 * other value leaves the session model in charge. A failed decision rejects the classify call.
 */
export function createRuntimeModelsClassifyBackend(runtime: AgentRuntimeInternal): ModelsClassifyPort {
  return {
    async classify(request, signal) {
      let selection: ModelSelection | undefined;
      if (request.model) {
        const slash = request.model.indexOf("/");
        if (slash > 0 && slash < request.model.length - 1) {
          selection = { providerId: request.model.slice(0, slash), modelId: request.model.slice(slash + 1) };
        }
      }
      const result = await decide.call(
        runtime,
        {
          question: "Classify the text into exactly one of the given labels. Return only the chosen label.",
          options: { type: "enum", values: [...request.labels] },
          context: request.text,
        },
        { ...(selection ? { selection } : {}), ...(signal ? { abortSignal: signal } : {}) },
      );
      if (result.status !== "decided") {
        throw new Error(`models.classify() failed: ${result.message}`);
      }
      const scores: Record<string, number> = {};
      for (const label of request.labels) scores[label] = label === result.choice ? 1 : 0;
      return {
        responseId: `classify_${randomUUID()}`,
        model: `${result.model.providerId}/${result.model.modelId}`,
        scores,
      };
    },
  };
}

export function createPolicyToolExecutor(
  runtime: AgentRuntimeInternal,
  options: PolicyToolExecutorOptions,
): ToolExecutor {
  return createToolExecutor({
    ...options,
    shellPolicyReview: createRuntimeShellPolicyReview(runtime),
    ...(options.modelsClassifyBackend
      ? {}
      : { modelsClassifyBackend: createRuntimeModelsClassifyBackend(runtime) }),
  });
}

// Runtime side of Review changes (specs/change-review.md). The runtime owns the model registry, the
// role defaults and the tool registry, so the reviewer loop runs here: the Subagent role model (else
// the Approval reviewer role, else the session model), only the read-only review tools, a tool
// executor in build mode whose broker denies every prompt, and at most 12 model requests.
// With 2–3 reviewers (specs/multi-agent-commands.md, "Parallel reviewers and consensus") every
// reviewer runs its own loop concurrently; the findings are merged and each reviewer's vote and the
// consensus are computed from the findings.

import type { ModelSelection } from "@orvlet/contracts";
import {
  CHANGE_REVIEW_FOCUS_INSTRUCTIONS,
  changeReviewConsensus,
  changeReviewVote,
  knownChangeReviewRuleIds,
  mergeChangeReviewFindings,
  parseChangeReviewAnswer,
  type ChangeReviewFinding,
  type ChangeReviewResult,
  type ChangeReviewReviewer,
  type ChangeReviewRules,
} from "@orvlet/shared/change-review";
import type { AgentRuntimeInternal } from "./internal.js";
import { buildChangeReviewMessages } from "../review/change-review-loop.js";
import {
  modelOf,
  resolveReviewModel,
  resolveReviewerModels,
  runReviewerLoop,
  type ChangeReviewOptions,
  type ResolvedReviewModel,
} from "./change-reviewer-loop.js";
import { simplifyChanges } from "./change-simplify.js";
import { reviewPlanStep } from "./plan-step-review.js";
import type { ChangeReviewRequest } from "./runtime-method-types.js";
export type { ChangeReviewRequest } from "./runtime-method-types.js";

export type { ChangeReviewOptions } from "./change-reviewer-loop.js";

export class ChangeReviewAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChangeReviewAnswerError";
  }
}

interface SingleReview {
  findings: ChangeReviewFinding[];
  summary?: string;
  readingOrder?: ChangeReviewResult["readingOrder"];
  droppedCount: number;
  usage: ChangeReviewResult["usage"];
  costUsd?: number;
  requestCount: number;
  toolCallCount: number;
}

/** One reviewer's full loop. Throws ChangeReviewAnswerError for an invalid answer. */
async function runSingleReview(
  runtime: AgentRuntimeInternal,
  request: ChangeReviewRequest,
  options: ChangeReviewOptions,
  resolved: ResolvedReviewModel,
  focus?: ChangeReviewReviewer["focus"],
): Promise<SingleReview> {
  const rules = request.reviewRules?.status === "applied" ? request.reviewRules.rules : [];
  const messages = buildChangeReviewMessages({
    sourceLabel: request.sourceLabel,
    workspaceRoot: runtime.workspaceRoot,
    files: request.files,
    rules,
  });
  if (focus && focus !== "general") {
    messages[0] = { ...messages[0]!, content: `${String(messages[0]!.content)}\n\n${CHANGE_REVIEW_FOCUS_INSTRUCTIONS[focus]}` };
  }
  const loop = await runReviewerLoop(runtime, options, resolved, messages);
  const parsed = parseChangeReviewAnswer(loop.text);
  if (!parsed.ok) {
    runtime.logger?.warn("Change review answer was invalid", {
      event: "change_review.invalid_answer",
      reason: parsed.error,
      requestCount: loop.requestCount,
    });
    throw new ChangeReviewAnswerError(`The reviewer's answer was not valid: ${parsed.error}`);
  }
  const costUsd = loop.costUsd;
  // A cited rule id that is not one of this review's rules is removed; the finding stays.
  const findings = parsed.findings.map(({ ruleIds, ...finding }) => {
    const known = knownChangeReviewRuleIds(ruleIds, rules);
    return known.length > 0 ? { ...finding, ruleIds: known } : finding;
  });
  return {
    findings,
    ...(parsed.summary ? { summary: parsed.summary } : {}),
    ...(parsed.readingOrder ? { readingOrder: parsed.readingOrder } : {}),
    droppedCount: parsed.droppedCount,
    usage: loop.usage,
    ...(costUsd === undefined ? {} : { costUsd }),
    requestCount: loop.requestCount,
    toolCallCount: loop.toolCallCount,
  };
}

function rulesCount(rules: ChangeReviewRules | undefined): number {
  return rules?.status === "applied" ? rules.rules.length : 0;
}

export async function reviewChanges(
  this: AgentRuntimeInternal,
  request: ChangeReviewRequest,
  options: ChangeReviewOptions,
): Promise<ChangeReviewResult> {
  const normalize = options.normalizeSelection ?? ((selection: ModelSelection) => selection);
  if (request.mode === "simplify") return await simplifyChanges(this, request, options, normalize);
  if (request.mode === "plan-step") return await reviewPlanStep(this, request, options, normalize);
  const reviewers = request.reviewers ?? [];
  if (reviewers.length === 0) {
    const resolved = request.modelSelection
      ? resolveReviewerModels(this, [{ focus: request.focus ?? "general", modelSelection: request.modelSelection }], normalize)[0]
      : resolveReviewModel(this, normalize);
    if (!resolved) throw new Error("No model is available to review changes. Choose a model first.");
    const single = await runSingleReview(this, request, options, resolved, request.focus);
    this.logger?.info("Change review finished", {
      event: "change_review.completed",
      reviewRulesStatus: request.reviewRules?.status ?? "not_loaded",
      reviewRuleCount: rulesCount(request.reviewRules),
      findingCount: single.findings.length,
      droppedCount: single.droppedCount,
      requestCount: single.requestCount,
      toolCallCount: single.toolCallCount,
    });
    return {
      ...single,
      model: modelOf(resolved.selection),
      ...(request.reviewRules ? { reviewRules: request.reviewRules } : {}),
    };
  }
  const parallel = await reviewChangesInParallel(this, request, options, reviewers, normalize);
  return request.reviewRules ? { ...parallel, reviewRules: request.reviewRules } : parallel;
}

async function reviewChangesInParallel(
  runtime: AgentRuntimeInternal,
  request: ChangeReviewRequest,
  options: ChangeReviewOptions,
  reviewers: readonly ChangeReviewReviewer[],
  normalize: (selection: ModelSelection) => ModelSelection,
): Promise<ChangeReviewResult> {
  const models = resolveReviewerModels(runtime, reviewers, normalize);
  const settled = await Promise.allSettled(
    reviewers.map((reviewer, index) =>
      runSingleReview(
        runtime,
        request,
        {
          ...options,
          ...(options.onProgress
            ? {
                onProgress: (progress) =>
                  options.onProgress!({
                    phase: progress.phase,
                    detail: `Reviewer ${index + 1}${progress.detail ? `: ${progress.detail}` : ""}`,
                  }),
              }
            : {}),
        },
        models[index]!,
        reviewer.focus,
      ),
    ),
  );
  options.signal.throwIfAborted();
  const done = settled.flatMap((outcome) => (outcome.status === "fulfilled" ? [outcome.value] : []));
  if (done.length === 0) {
    const first = settled[0];
    throw first?.status === "rejected" ? first.reason : new Error("Every reviewer failed.");
  }
  const merged = mergeChangeReviewFindings(
    settled.map((outcome) => (outcome.status === "fulfilled" ? outcome.value.findings : undefined)),
  );
  const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  let costUsd: number | undefined;
  let requestCount = 0;
  let toolCallCount = 0;
  let droppedCount = merged.droppedCount;
  for (const review of done) {
    usage.inputTokens += review.usage.inputTokens;
    usage.outputTokens += review.usage.outputTokens;
    usage.totalTokens += review.usage.totalTokens;
    if (review.costUsd !== undefined) costUsd = (costUsd ?? 0) + review.costUsd;
    requestCount += review.requestCount;
    toolCallCount += review.toolCallCount;
    droppedCount += review.droppedCount;
  }
  const reviewerResults = settled.map((outcome, index) => {
    const base = { focus: reviewers[index]!.focus, model: modelOf(models[index]!.selection) };
    if (outcome.status === "rejected") {
      const reason = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
      return { ...base, status: "failed" as const, error: reason.slice(0, 1_000) };
    }
    return {
      ...base,
      status: "done" as const,
      vote: changeReviewVote(outcome.value.findings),
      findingCount: outcome.value.findings.length,
      usage: outcome.value.usage,
      ...(outcome.value.costUsd === undefined ? {} : { costUsd: outcome.value.costUsd }),
    };
  });
  const consensus = changeReviewConsensus(reviewerResults.flatMap((reviewer) => (reviewer.status === "done" ? [reviewer.vote] : [])));
  const summaries = settled.flatMap((outcome, index) =>
    outcome.status === "fulfilled" && outcome.value.summary ? [`Reviewer ${index + 1}: ${outcome.value.summary}`] : [],
  );
  const summary = summaries.join(" ").slice(0, 1_000);
  // Parallel reviewers: the first reviewer's reading order that gave one (one coherent path through the files).
  const readingOrder = done.find((review) => review.readingOrder && review.readingOrder.length > 0)?.readingOrder;
  runtime.logger?.info("Parallel change review finished", {
    event: "change_review.parallel_completed",
    reviewerCount: reviewers.length,
    failedCount: reviewers.length - done.length,
    findingCount: merged.findings.length,
    consensus: consensus?.vote,
  });
  return {
    findings: merged.findings,
    ...(summary ? { summary } : {}),
    ...(readingOrder ? { readingOrder } : {}),
    droppedCount,
    model: modelOf(models[0]!.selection),
    usage,
    ...(costUsd === undefined ? {} : { costUsd }),
    requestCount,
    toolCallCount,
    reviewers: reviewerResults,
    ...(consensus ? { consensus } : {}),
  };
}

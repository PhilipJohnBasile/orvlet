// The read-only reviewer loop shared by Review changes (specs/change-review.md) and Simplify changes
// (specs/simplify-changes.md): model resolution (the Subagent role, else the Approval reviewer role,
// else the session model, or the requested models of parallel reviewers), only the review tools, a
// tool executor in build mode whose broker denies every prompt, and at most 12 model requests.

import { realpath } from "node:fs/promises";
import type { Model, ModelInputMessage, ModelSelection } from "@orvlet/contracts";
import {
  CHANGE_REVIEW_MAX_MODEL_REQUESTS,
  CHANGE_REVIEW_QUERY_SOURCE,
  type ChangeReviewResult,
  type ChangeReviewReviewer,
} from "@orvlet/shared/change-review";
import {
  PermissionService,
  createDenyPermissionBroker,
  defaultPermissionConfig,
} from "./deps.js";
import { resolveAdvisorRunSelection } from "./advisor.js";
import { tryCreateRoleRuntimeModel } from "./helpers/model-role.js";
import { createPolicyToolExecutor } from "./helpers/policy-tool-executor.js";
import { modelRequestCostUsd } from "./helpers/model-request-cost.js";
import { createRuntimeModel } from "./methods/runtime-model.js";
import { getSessionShellSelectionFromConfig } from "./methods/session-shell-environment.js";
import { generateWorkspaceText } from "./methods/workspace-generate-text.js";
import type { AgentRuntimeInternal } from "./internal.js";
import { PLAN_STEP_REVIEW_TOOL_NAMES } from "@orvlet/shared/plan-step-review";
import { runChangeReviewLoop, type ChangeReviewToolDecision } from "../review/change-review-loop.js";
import { isRuntimeReadOnlyBashCommand } from "../tool/handlers/bash-semantics.js";
import type { ChangeReviewOptions } from "./runtime-method-types.js";
export type { ChangeReviewOptions } from "./runtime-method-types.js";

const CHANGE_REVIEW_MAX_OUTPUT_TOKENS = 8_192;

export type ResolvedReviewModel = { model: Model; selection: ModelSelection };

/** The review's priced cost reached `maxCostUsd`; the review stopped after that request. */
export class ChangeReviewCostCapError extends Error {
  constructor(readonly costUsd: number, readonly maxCostUsd: number) {
    super(`The review stopped: it cost $${costUsd.toFixed(4)}, which reaches the cap of $${maxCostUsd.toFixed(4)}.`);
    this.name = "ChangeReviewCostCapError";
  }
}

/** Subagent role model, else Approval reviewer role model, else the session model. */
export function resolveReviewModel(
  runtime: AgentRuntimeInternal,
  normalize: (selection: ModelSelection) => ModelSelection,
): { model: Model; selection: ModelSelection } | undefined {
  const role =
    tryCreateRoleRuntimeModel(runtime, "subagent") ??
    tryCreateRoleRuntimeModel(runtime, "approvalReviewer");
  const raw = role?.selection ?? runtime.getSessionModelSelection();
  if (!raw) return undefined;
  const selection = normalize(raw);
  return { model: createRuntimeModel(runtime, { selection }), selection };
}

/** Resolves every reviewer's model before anything runs: a model that is not usable refuses the review. */
export function resolveReviewerModels(
  runtime: AgentRuntimeInternal,
  reviewers: readonly ChangeReviewReviewer[],
  normalize: (selection: ModelSelection) => ModelSelection,
): Array<{ model: Model; selection: ModelSelection }> {
  const fallback = resolveReviewModel(runtime, normalize);
  return reviewers.map((reviewer) => {
    if (!reviewer.modelSelection) {
      if (!fallback) throw new Error("No model is available to review changes. Choose a model first.");
      return fallback;
    }
    const requested = { providerId: reviewer.modelSelection.providerId, modelId: reviewer.modelSelection.modelId } as ModelSelection;
    const usable = resolveAdvisorRunSelection(runtime, requested);
    if (!usable) {
      throw new Error(`${reviewer.modelSelection.providerId}/${reviewer.modelSelection.modelId} is not a configured, enabled model.`);
    }
    const selection = normalize(usable);
    return { model: createRuntimeModel(runtime, { selection }), selection };
  });
}

export function modelOf(selection: ModelSelection): { providerId: string; modelId: string } {
  return { providerId: String(selection.providerId), modelId: String(selection.modelId) };
}

export interface ReviewerLoopOutcome {
  text: string;
  usage: ChangeReviewResult["usage"];
  costUsd?: number;
  requestCount: number;
  toolCallCount: number;
}

/**
 * The read-only reviewer loop shared by Review changes and Simplify changes: only the review tools,
 * a build-mode executor whose broker denies every prompt, at most 12 model requests.
 */
export async function runReviewerLoop(
  runtime: AgentRuntimeInternal,
  options: ChangeReviewOptions,
  resolved: { model: Model; selection: ModelSelection },
  messages: ModelInputMessage[],
  profile?: "plan-step",
): Promise<ReviewerLoopOutcome> {
  const { model, selection } = resolved;
  const traceContext = options.traceContext ?? runtime.rootTraceContext;
  // A workspace request carries its own output budget (the session's turn budget does not apply).
  const maxOutputTokens =
    model.options.maxOutputTokens ?? Math.min(CHANGE_REVIEW_MAX_OUTPUT_TOKENS, model.optionSpecs.maxOutputTokens.max);
  const workspaceRoot = runtime.workspaceRoot;
  const executor = createPolicyToolExecutor(runtime, {
    artifactStore: runtime.artifactStore,
    emitEvent: async () => {},
    executionPort: runtime.executionPort,
    fileSystemPort: runtime.fileSystemPort,
    getBashShellSelection: () => getSessionShellSelectionFromConfig(runtime.config),
    // Build mode allows read-only tools without a prompt; the deny broker refuses anything that would ask.
    getMode: () => "build",
    getWorkingDirectory: () => workspaceRoot,
    getWorkspaceRoot: () => workspaceRoot,
    imageProcessorPort: runtime.imageProcessorPort,
    pdfDocumentPort: runtime.pdfDocumentPort,
    maxConcurrency: 1,
    model,
    permissionBroker: createDenyPermissionBroker(),
    permissionService: new PermissionService(defaultPermissionConfig),
    readFileState: new Map(),
    registry: runtime.registry,
    runtimeScope: "main",
    sessionId: runtime.sessionId,
    sessionStore: runtime.sessionStore,
    skillPort: runtime.skillPort,
    traceContext,
  });
  let spentUsd = 0;
  const loop = await runChangeReviewLoop({
    generate: async ({ messages: requestMessages, tools, abortSignal }) => {
      const result = await generateWorkspaceText.call(
        runtime,
        { selection, messages: requestMessages, tools, querySource: CHANGE_REVIEW_QUERY_SOURCE, maxOutputTokens },
        { abortSignal, traceContext },
      );
      const requestCost = result.usage ? modelRequestCostUsd(model, result.usage) : undefined;
      if (requestCost !== undefined) spentUsd += requestCost;
      if (options.maxCostUsd !== undefined && requestCost !== undefined && spentUsd >= options.maxCostUsd) {
        throw new ChangeReviewCostCapError(spentUsd, options.maxCostUsd);
      }
      return {
        text: result.text,
        toolCalls: result.toolCalls ?? [],
        ...(result.usage ? { usage: result.usage } : {}),
      };
    },
    executeTool: (call, { abortSignal }) =>
      executor.execute(call, { signal: abortSignal, traceContext }),
    tools: runtime.getTools(model),
    workspaceRoot,
    realpath: (path) => realpath(path),
    messages,
    maxRequests: CHANGE_REVIEW_MAX_MODEL_REQUESTS,
    abortSignal: options.signal,
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    ...(profile === "plan-step"
      ? {
          // Plan-step reviews (specs/plan-step-review.md) also read the specs and may run read-only shell commands.
          allowedToolNames: PLAN_STEP_REVIEW_TOOL_NAMES,
          extraToolGate: (call): ChangeReviewToolDecision => {
            if (call.name !== "Bash") return { allowed: true };
            const command =
              call.input && typeof call.input === "object" && !Array.isArray(call.input)
                ? (call.input as Record<string, unknown>).command
                : undefined;
            return typeof command === "string" &&
              command.trim() &&
              isRuntimeReadOnlyBashCommand(command, { workingDirectory: workspaceRoot, workspaceRoot })
              ? { allowed: true }
              : {
                  allowed: false,
                  reason: "<tool_use_error>Error: only read-only shell commands can be run during a step review.</tool_use_error>",
                };
          },
        }
      : {}),
  });
  let costUsd: number | undefined;
  for (const usage of loop.requestUsages) {
    const cost = modelRequestCostUsd(model, usage);
    if (cost !== undefined) costUsd = (costUsd ?? 0) + cost;
  }
  return {
    text: loop.text,
    usage: loop.usage,
    ...(costUsd === undefined ? {} : { costUsd }),
    requestCount: loop.requestCount,
    toolCallCount: loop.toolCallCount,
  };
}


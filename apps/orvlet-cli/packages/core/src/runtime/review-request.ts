// Shared parts of the review loops (specs/model-routing-and-review-loops.md): one bounded review
// request without tools (never retried, recorded with its own query source), and the redacted diffs
// of the turn's changed files.

import { createTwoFilesPatch } from "diff";
import {
  ModelRetryBudget,
  getCurrentModelInvocationContext,
  runWithModelInvocationContext,
  type Model,
  type ModelInputMessage,
  type ModelSelection,
  type TraceContext,
} from "@orvlet/contracts";
import { redactReviewerText } from "../permission/reviewer/redaction.js";
import { shellCommandMessageForModel } from "../permission/reviewer/shell-redaction-guard.js";
import { modelRequestCostUsd } from "./helpers/model-request-cost.js";
import type { AgentRuntimeInternal } from "./internal.js";
import { createRuntimeModel } from "./methods/runtime-model.js";
import { generateWorkspaceText } from "./methods/workspace-generate-text.js";

/**
 * Text sent to a review model: the approval reviewer's redaction and then the shared secret detector
 * (key = value, "key": "value" and key: value secrets, token shapes, credentials in URLs), so a diff
 * or answer never carries a credential to the reviewer's provider.
 */
export function redactForReview(text: string): string {
  return redactReviewerText(text);
}

/**
 * A user's text for a review model: a `!` shell command whole or replaced whole (never redacted in
 * part or cut), anything else redacted and then clipped.
 */
export function userTextForReview(text: string, max: number): string {
  return shellCommandMessageForModel(text, max) ?? clip(redactForReview(text), max);
}

export function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}… [shortened]`;
}

export function selectionOf(model: Model): ModelSelection {
  return {
    providerId: model.providerId,
    modelId: model.modelId,
    ...(model.options.reasoningLevel ? { options: { reasoningLevel: model.options.reasoningLevel } } : {}),
  } as ModelSelection;
}

/** Unified diffs of the turn's changed files, redacted before they are shortened. */
export function buildTurnDiffs(runtime: Pick<AgentRuntimeInternal, "currentTurnFileChanges" | "workspaceRoot">, maxChars: number): string {
  const root = runtime.workspaceRoot;
  const parts: string[] = [];
  let total = 0;
  const entries = [...runtime.currentTurnFileChanges.values()].sort((a, b) => a.path.localeCompare(b.path));
  for (const entry of entries) {
    const display = root && entry.path.startsWith(`${root}/`) ? entry.path.slice(root.length + 1) : entry.path;
    const patch =
      entry.afterContent === undefined
        ? `--- ${display}\n+++ ${display}\n(content not captured: +${entry.fallbackAdditions} −${entry.fallbackDeletions})\n`
        : createTwoFilesPatch(display, display, entry.beforeContent ?? "", entry.afterContent, undefined, undefined, {
            context: 3,
          });
    const redacted = redactForReview(patch);
    if (total + redacted.length > maxChars) {
      parts.push(`${redacted.slice(0, Math.max(0, maxChars - total))}\n… [diffs shortened]`);
      break;
    }
    parts.push(redacted);
    total += redacted.length;
  }
  return parts.join("\n");
}

export async function readGoal(runtime: AgentRuntimeInternal): Promise<string | undefined> {
  try {
    const target = await runtime.sessionStore?.readTarget?.({ sessionID: runtime.sessionId });
    return target?.objective?.trim() || undefined;
  } catch {
    return undefined;
  }
}

export interface ReviewRequestOutcome {
  text?: string;
  error?: string;
  usage?: { inputTokens: number; outputTokens: number };
  costUsd?: number;
}

export async function runReviewRequest(
  runtime: AgentRuntimeInternal,
  input: {
    selection: ModelSelection;
    messages: ModelInputMessage[];
    querySource: string;
    maxOutputTokens: number;
    timeoutMs: number;
    abortSignal: AbortSignal;
    traceContext: TraceContext;
  },
): Promise<ReviewRequestOutcome> {
  const signal = AbortSignal.any([input.abortSignal, AbortSignal.timeout(input.timeoutMs)]);
  try {
    const model = createRuntimeModel(runtime, { selection: input.selection });
    // One attempt: a review is never retried, not even by the transport (a failure is reported).
    const result = await runWithModelInvocationContext(
      { ...getCurrentModelInvocationContext(), modelRetryBudget: ModelRetryBudget.Single },
      () =>
        generateWorkspaceText.call(
          runtime,
          {
            selection: input.selection,
            messages: input.messages,
            tools: [],
            querySource: input.querySource,
            maxOutputTokens: input.maxOutputTokens,
            modelRetryBudget: ModelRetryBudget.Single,
          },
          { abortSignal: signal, traceContext: input.traceContext },
        ),
    );
    const costUsd = modelRequestCostUsd(model, result.usage);
    return {
      text: result.text,
      ...(result.usage
        ? {
            usage: {
              inputTokens: Math.max(0, Math.floor(result.usage.inputTokens ?? 0)),
              outputTokens: Math.max(0, Math.floor(result.usage.outputTokens ?? 0)),
            },
          }
        : {}),
      ...(costUsd === undefined ? {} : { costUsd }),
    };
  } catch (error) {
    if (input.abortSignal.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return {
      error: signal.aborted
        ? `no answer within ${Math.round(input.timeoutMs / 1_000)} seconds`
        : `the request failed: ${message.slice(0, 300)}`,
    };
  }
}

export function modelRef(selection: ModelSelection): { providerId: string; modelId: string } {
  return { providerId: String(selection.providerId), modelId: String(selection.modelId) };
}

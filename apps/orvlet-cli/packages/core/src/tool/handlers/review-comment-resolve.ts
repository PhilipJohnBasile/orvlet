// ============================================================
// ReviewCommentResolve Tool Handler (specs/review-feedback.md)
// ============================================================
// A review chat's agent marks resolved the review comments that were delivered to this chat. The Host
// decides: it resolves a comment only when that comment was delivered to the asking session.

import {
  REVIEW_COMMENT_RESOLVE_TOOL_NAME,
  ReviewCommentResolveInputJsonSchema,
  ReviewCommentResolveInputSchema,
  ReviewCommentResolveOutputJsonSchema,
  ReviewCommentResolveOutputSchema,
  ReviewCommentResolveUnavailableError,
  type ModelMessageContent,
  type ReviewCommentResolveOutput,
} from "@orvlet/contracts";
import type { ToolEntry, ToolHandler } from "../types.js";

const REVIEW_COMMENT_RESOLVE_TIMEOUT_MS = 30_000;
const REVIEW_COMMENT_RESOLVE_MODEL_BYTES = 8_000;

const REVIEW_COMMENT_RESOLVE_DESCRIPTION = [
  "Marks review comments as resolved once you have addressed them.",
  "",
  "- Use it only for comments listed in a review message delivered to this chat; pass the review task id from that message and the comment ids.",
  "- The user's own comments in other chats cannot be resolved from here; the Host refuses them.",
  "- Resolve a comment only after you have actually made the change it asks for.",
].join("\n");

const reviewCommentResolveHandler: ToolHandler = async (input, context) => {
  const parsed = ReviewCommentResolveInputSchema.parse(input);
  const port = context.reviewCommentResolvePort;
  if (!port) {
    return {
      status: "unavailable",
      resolved: [],
      refused: [],
      error: "Review comments are not available in this session.",
    } satisfies ReviewCommentResolveOutput;
  }
  const ids = parsed.ids ?? [];
  if (ids.length === 0 && (parsed.replies?.length ?? 0) === 0) {
    return { status: "failed", resolved: [], refused: [], error: "Name at least one comment id or reply." } satisfies ReviewCommentResolveOutput;
  }
  try {
    const response = await port.resolve({
      sessionId: String(context.sessionId),
      reviewTaskId: parsed.reviewTaskId,
      ids,
      ...(parsed.replies?.length ? { replies: parsed.replies } : {}),
      abortSignal: context.abortSignal,
    });
    return {
      status: "success",
      resolved: response.resolved,
      ...(response.replied?.length ? { replied: response.replied } : {}),
      refused: response.refused,
    } satisfies ReviewCommentResolveOutput;
  } catch (error) {
    if (context.abortSignal.aborted) throw error;
    if (error instanceof ReviewCommentResolveUnavailableError) {
      return { status: "unavailable", resolved: [], refused: [], error: error.message } satisfies ReviewCommentResolveOutput;
    }
    return {
      status: "failed",
      resolved: [],
      refused: [],
      error: error instanceof Error ? error.message : String(error),
    } satisfies ReviewCommentResolveOutput;
  }
};

export function formatReviewCommentResolveModelContent(output: unknown): ModelMessageContent {
  const parsed = ReviewCommentResolveOutputSchema.safeParse(output);
  if (!parsed.success) return "ReviewCommentResolve returned an invalid result.";
  const data = parsed.data;
  if (data.status !== "success") {
    return `ReviewCommentResolve ${data.status === "unavailable" ? "is unavailable" : "failed"}: ${data.error ?? "unknown error"}`;
  }
  const lines = [`Resolved ${data.resolved.length} review comment(s)${data.resolved.length ? `: ${data.resolved.join(", ")}` : ""}.`];
  if (data.replied?.length) lines.push(`Replied to ${data.replied.length} review comment(s): ${data.replied.join(", ")}.`);
  for (const item of data.refused) lines.push(`Not resolved ${item.id}: ${item.reason}`);
  return lines.join("\n");
}

export const reviewCommentResolveToolEntry: ToolEntry = {
  capability: "Mark review comments delivered to this chat as resolved",
  metadata: {
    name: REVIEW_COMMENT_RESOLVE_TOOL_NAME,
    description: REVIEW_COMMENT_RESOLVE_DESCRIPTION,
    modelInstructions: [
      "When a message delivers review comments, address each one, then call ReviewCommentResolve with the review task id and the ids you addressed.",
      "If you cannot finish a comment without the user's answer, call ReviewCommentResolve with a reply for it (askedQuestion true) and leave it out of ids.",
    ],
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: REVIEW_COMMENT_RESOLVE_TIMEOUT_MS,
    maxOutputBytes: REVIEW_COMMENT_RESOLVE_MODEL_BYTES,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: reviewCommentResolveHandler,
  formatModelContent: formatReviewCommentResolveModelContent,
  inputSchema: ReviewCommentResolveInputJsonSchema,
  outputSchema: ReviewCommentResolveOutputJsonSchema,
  runtimeInputSchema: ReviewCommentResolveInputSchema,
  runtimeOutputSchema: ReviewCommentResolveOutputSchema,
  permission: {
    permission: "review.resolve",
    reason: "ReviewCommentResolve only marks review comments delivered to this chat as resolved",
    riskLevel: "low",
    sideEffectScope: "session",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: REVIEW_COMMENT_RESOLVE_MODEL_BYTES,
    maxModelBytes: REVIEW_COMMENT_RESOLVE_MODEL_BYTES,
    strategy: "truncate",
    preview: { maxBytes: REVIEW_COMMENT_RESOLVE_MODEL_BYTES, direction: "head" },
  },
  timeout: {
    kind: "timed",
    defaultMs: REVIEW_COMMENT_RESOLVE_TIMEOUT_MS,
    maxMs: REVIEW_COMMENT_RESOLVE_TIMEOUT_MS,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "ReviewCommentResolve was cancelled before the Host answered",
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { z } from "zod";
import { reviewCommentAgentReplySchema } from "./review-feedback.js";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";

// ReviewCommentResolve (specs/review-feedback.md, "Review conversations"): agent -> owning Host reverse
// request. A review chat's agent marks resolved the review comments that were delivered to that chat,
// and only those: the Host compares each comment's `deliveredTo` with the asking session.

export const REVIEW_COMMENT_RESOLVE_MAX_IDS = 50;

export const orvletReviewCommentReplySchema = z
  .object({ id: z.string().trim().min(1).max(64), ...reviewCommentAgentReplySchema.pick({ text: true, askedQuestion: true }).shape })
  .strict();
export type OrvletReviewCommentReply = z.infer<typeof orvletReviewCommentReplySchema>;

export const orvletReviewCommentResolveRequestParamsSchema = z
  .object({
    requestId: z.string().trim().min(1).max(256),
    /** The asking session (the review chat); only comments delivered to it can be resolved. */
    sessionId: z.string().trim().min(1).max(256),
    /** Must equal the runtime's own workspace; the Host refuses any other. */
    workspace: orvletWorkspaceRefSchema,
    /** The task that keeps the comments (named in the delivered message). */
    reviewTaskId: z.string().trim().min(1).max(256),
    ids: z.array(z.string().trim().min(1).max(64)).max(REVIEW_COMMENT_RESOLVE_MAX_IDS),
    /** Replies to delivered comments; a reply does not resolve its comment (row 2889c). */
    replies: z.array(orvletReviewCommentReplySchema).max(REVIEW_COMMENT_RESOLVE_MAX_IDS).optional(),
  })
  .strict()
  .refine((value) => value.ids.length > 0 || (value.replies?.length ?? 0) > 0, { message: "Name at least one comment id or reply." });
export type OrvletReviewCommentResolveRequestParams = z.infer<typeof orvletReviewCommentResolveRequestParamsSchema>;

export const orvletReviewCommentResolveResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      resolved: z.array(z.string()),
      replied: z.array(z.string()).optional(),
      refused: z.array(z.object({ id: z.string(), reason: z.string() }).strict()),
    })
    .strict(),
  z.object({ ok: z.literal(false), errorMessage: z.string() }).strict(),
]);
export type OrvletReviewCommentResolveResponse = z.infer<typeof orvletReviewCommentResolveResponseSchema>;

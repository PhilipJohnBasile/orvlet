import { z } from "zod";
import { lazyToolJsonSchema } from "./json-schema.js";

// ReviewCommentResolve (specs/review-feedback.md, "Review conversations"): marks resolved the review
// comments that were delivered to this chat. The Host refuses any other comment.

export const REVIEW_COMMENT_RESOLVE_TOOL_NAME = "ReviewCommentResolve";

export const ReviewCommentResolveInputSchema = z
  .object({
    reviewTaskId: z.string().trim().min(1).max(256).describe("The review task named in the delivered message."),
    ids: z
      .array(z.string().trim().min(1).max(64))
      .max(50)
      .optional()
      .describe("Ids of the review comments you have addressed, as listed in the delivered message."),
    replies: z
      .array(
        z
          .object({
            id: z.string().trim().min(1).max(64),
            text: z.string().trim().min(1).max(2_000),
            askedQuestion: z.boolean().describe("True when your reply asks the user a question and you need their answer before you can finish."),
          })
          .strict(),
      )
      .max(50)
      .optional()
      .describe("Short replies to delivered comments. A reply does not resolve its comment; do not list that id in ids."),
  })
  .strict();

export type ReviewCommentResolveInput = z.infer<typeof ReviewCommentResolveInputSchema>;

export const ReviewCommentResolveInputJsonSchema = lazyToolJsonSchema(ReviewCommentResolveInputSchema);

export const ReviewCommentResolveOutputSchema = z
  .object({
    status: z.enum(["success", "unavailable", "failed"]),
    resolved: z.array(z.string()),
    replied: z.array(z.string()).optional(),
    refused: z.array(z.object({ id: z.string(), reason: z.string() }).strict()),
    error: z.string().optional(),
  })
  .strict();

export type ReviewCommentResolveOutput = z.infer<typeof ReviewCommentResolveOutputSchema>;

export const ReviewCommentResolveOutputJsonSchema = lazyToolJsonSchema(ReviewCommentResolveOutputSchema);

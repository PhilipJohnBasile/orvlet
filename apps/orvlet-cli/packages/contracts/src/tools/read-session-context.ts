import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const READ_SESSION_CONTEXT_TOOL_NAME = "ReadSessionContext";
export const READ_SESSION_CONTEXT_DEFAULT_MAX_TOKENS = 6000;
export const READ_SESSION_CONTEXT_MAX_TOKENS = 12000;

const SESSION_ID_PATTERN = /^sess_[A-Za-z0-9._-]+$/;

export const ReadSessionContextStrategySchema = z.enum(["relevant", "handoff"]);

export const ReadSessionContextInputSchema = z
  .object({
    sessionId: z
      .string()
      .regex(SESSION_ID_PATTERN, "Session id must use the sess_* format.")
      .describe("Target Orvlet session id to read from persisted session history."),
    query: z
      .string()
      .min(1)
      .max(4000)
      .describe(
        "Focused natural-language description of the context needed from the target session.",
      ),
    strategy: ReadSessionContextStrategySchema.optional()
      .default("relevant")
      .describe(
        "Use relevant for focused retrieval, or handoff for a bounded continuation summary.",
      ),
    mode: z
      .literal("raw-history")
      .optional()
      .describe("Literal text excerpts across compaction, current session only; no summarizer."),
    cursor: z
      .string()
      .min(1)
      .max(2048)
      .optional()
      .describe("Continuation cursor from the same raw-history query."),
    maxTokens: contractInteger()
      .positive()
      .max(READ_SESSION_CONTEXT_MAX_TOKENS)
      .optional()
      .describe("Approximate maximum tokens to return to the model."),
  })
  .strict();

export type ReadSessionContextInput = z.infer<typeof ReadSessionContextInputSchema>;

export const ReadSessionContextInputJsonSchema = lazyToolJsonSchema(ReadSessionContextInputSchema);

export const ReadSessionContextReferenceSchema = z
  .object({
    messageId: z.string(),
    partId: z.string().optional(),
    index: contractInteger().nonnegative().optional(),
    role: z.enum(["user", "assistant"]).optional(),
    reason: z.string().optional(),
  })
  .strict();

export type ReadSessionContextReference = z.infer<typeof ReadSessionContextReferenceSchema>;

export const ReadSessionContextOutputSchema = z
  .object({
    status: z.enum(["success", "not_found", "failed"]),
    sessionId: z.string(),
    title: z.string().optional(),
    directory: z.string().optional(),
    path: z.string().optional(),
    strategy: ReadSessionContextStrategySchema,
    query: z.string(),
    source: z.enum(["lite", "local", "fallback", "none"]),
    content: z.string(),
    messageCount: contractInteger().nonnegative(),
    selectedMessageCount: contractInteger().nonnegative().optional(),
    truncated: z.boolean(),
    error: z.string().optional(),
    references: z.array(ReadSessionContextReferenceSchema).optional(),
    mode: z.literal("raw-history").optional(),
    nextCursor: z.string().max(2048).optional(),
    excerpts: z
      .array(
        z
          .object({
            messageId: z.string(),
            partId: z.string(),
            role: z.enum(["user", "assistant"]),
            text: z.string(),
            startChar: contractInteger().nonnegative(),
            endChar: contractInteger().nonnegative(),
            beforeLatestCompaction: z.boolean(),
          })
          .strict(),
      )
      .max(20)
      .optional(),
  })
  .strict();

export type ReadSessionContextOutput = z.infer<typeof ReadSessionContextOutputSchema>;

export const ReadSessionContextOutputJsonSchema = lazyToolJsonSchema(ReadSessionContextOutputSchema);

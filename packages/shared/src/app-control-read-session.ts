import { z } from "zod";

export const appControlReadSessionInputSchema = z
  .object({
    sessionId: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .describe("Another saved task ID from this workspace."),
    view: z.literal("messages"),
    cursor: z
      .string()
      .min(1)
      .max(1024)
      .optional()
      .describe("The exact nextCursor of the preceding page."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Visible messages per page, default 20."),
  })
  .strict();

export const appControlReadSessionOperationSchema = appControlReadSessionInputSchema.extend({
  kind: z.literal("read_session"),
});

export const appControlSessionPageSchema = z
  .object({
    sessionId: z.string().min(1).max(256),
    messages: z
      .array(
        z
          .object({
            id: z.string().min(1).max(256),
            role: z.enum(["user", "assistant"]),
            text: z.string().min(1).max(12_000),
            createdAt: z.number().int().nonnegative(),
            offset: z.number().int().nonnegative().optional(),
            continued: z.boolean().optional(),
          })
          .strict(),
      )
      .max(100),
    nextCursor: z.string().min(1).max(1024).nullable(),
    hasMore: z.boolean(),
    totalVisibleCount: z.number().int().nonnegative(),
    coldRead: z.literal(true),
  })
  .strict()
  .refine(
    (page) =>
      page.hasMore === (page.nextCursor !== null) &&
      (!page.hasMore || page.messages.length > 0) &&
      page.messages.length <= page.totalVisibleCount &&
      new TextEncoder().encode(JSON.stringify(page)).length <= 12_000,
  );
export type AppControlSessionPage = z.infer<typeof appControlSessionPageSchema>;

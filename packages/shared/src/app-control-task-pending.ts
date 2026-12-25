import { z } from "zod";

export const appControlTaskPendingReadResultSchema = z.object({
  taskId: z.string().min(1).max(256),
  total: z.number().int().nonnegative(),
  requests: z.array(z.object({
    kind: z.enum(["permission", "userInput"]),
    toolName: z.string().max(300).optional(),
    message: z.string().max(8_000),
    detailsJson: z.string().max(16_000).optional(),
    redacted: z.boolean(),
    truncated: z.boolean(),
  }).strict()).max(20),
}).strict();
export type AppControlTaskPendingReadResult = z.infer<typeof appControlTaskPendingReadResultSchema>;

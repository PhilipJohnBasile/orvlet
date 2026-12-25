import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const WAIT_TOOL_NAME = "Wait";
export const WAIT_MAX_DURATION_MS = 60_000;
export const WaitInputSchema = z
  .object({
    duration_ms: contractInteger()
      .min(1)
      .max(WAIT_MAX_DURATION_MS)
      .describe("Milliseconds to wait, from 1 to 60000. Cancellation stops the wait."),
  })
  .strict();
export const WaitOutputSchema = z
  .object({
    requested_ms: contractInteger().min(1).max(WAIT_MAX_DURATION_MS),
    elapsed_ms: contractInteger().nonnegative(),
    completed: z.literal(true),
  })
  .strict();
export type WaitInput = z.infer<typeof WaitInputSchema>;
export type WaitOutput = z.infer<typeof WaitOutputSchema>;
export const WaitInputJsonSchema = lazyToolJsonSchema(WaitInputSchema);
export const WaitOutputJsonSchema = lazyToolJsonSchema(WaitOutputSchema);

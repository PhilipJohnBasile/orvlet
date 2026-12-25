// ============================================================
// UserTerminalRead Tool - read the user's integrated terminal
// ============================================================
// specs/interactive-terminals.md, "Reading the user's terminal".

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const USER_TERMINAL_READ_TOOL_NAME = "UserTerminalRead";
export const USER_TERMINAL_READ_TOOL_DEFAULT_LINES = 100;
export const USER_TERMINAL_READ_TOOL_MAX_LINES = 500;
export const USER_TERMINAL_READ_TOOL_MAX_WAIT_SECONDS = 30;

export const UserTerminalReadInputSchema = z.object({
  terminal_id: z
    .string()
    .optional()
    .describe("A terminal id from a previous result; omit to read the terminal the user used last"),
  lines: z.preprocess(
    (value) => (typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value),
    contractInteger()
      .min(1)
      .max(USER_TERMINAL_READ_TOOL_MAX_LINES)
      .optional()
      .describe(`How many of the last lines to read (default ${USER_TERMINAL_READ_TOOL_DEFAULT_LINES}, at most ${USER_TERMINAL_READ_TOOL_MAX_LINES})`),
  ),
  wait_seconds: z.preprocess(
    (value) => (typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value),
    contractInteger()
      .min(1)
      .max(USER_TERMINAL_READ_TOOL_MAX_WAIT_SECONDS)
      .optional()
      .describe(`Wait up to this many seconds for new output before reading (at most ${USER_TERMINAL_READ_TOOL_MAX_WAIT_SECONDS}); use it after an edit so a watcher or dev server has time to react`),
  ),
});

export type UserTerminalReadInput = z.infer<typeof UserTerminalReadInputSchema>;
export const UserTerminalReadInputJsonSchema = lazyToolJsonSchema(UserTerminalReadInputSchema);

export const UserTerminalReadOutputSchema = z
  .object({
    status: z.enum(["success", "no_terminal", "unavailable", "failed"]),
    terminalId: z.string().optional(),
    terminals: z.array(z.object({ terminalId: z.string(), cwd: z.string(), lastUsedAt: z.string() }).strict()),
    lines: z.array(z.string()),
    truncated: z.boolean(),
    /** With wait_seconds: how long the read waited, and whether new output arrived (false: the wait ran out). */
    waitedMs: z.number().int().nonnegative().optional(),
    newOutput: z.boolean().optional(),
    error: z.string().optional(),
  })
  .strict();

export type UserTerminalReadOutput = z.infer<typeof UserTerminalReadOutputSchema>;
export const UserTerminalReadOutputJsonSchema = lazyToolJsonSchema(UserTerminalReadOutputSchema);

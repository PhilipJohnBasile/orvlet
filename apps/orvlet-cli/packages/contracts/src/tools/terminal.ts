// ============================================================
// Interactive terminal tools (specs/interactive-terminals.md)
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";
import { INTERACTIVE_TERMINAL_KEYS } from "./terminal-port.js";

export const TERMINAL_START_TOOL_NAME = "TerminalStart";
export const TERMINAL_WRITE_TOOL_NAME = "TerminalWrite";
export const TERMINAL_READ_TOOL_NAME = "TerminalRead";
export const TERMINAL_CLOSE_TOOL_NAME = "TerminalClose";
export const TERMINAL_LIST_TOOL_NAME = "TerminalList";

export const TERMINAL_TOOL_NAMES = [
  TERMINAL_START_TOOL_NAME,
  TERMINAL_WRITE_TOOL_NAME,
  TERMINAL_READ_TOOL_NAME,
  TERMINAL_CLOSE_TOOL_NAME,
  TERMINAL_LIST_TOOL_NAME,
] as const;

export const TERMINAL_MAX_COMMAND_CHARS = 16 * 1024;
export const TERMINAL_MAX_INPUT_CHARS = 8 * 1024;
export const TERMINAL_MAX_WAIT_MS = 30_000;
export const TERMINAL_MAX_PATTERN_CHARS = 512;

const TRUE_STRINGS = new Set(["true", "1", "yes", "on"]);
const FALSE_STRINGS = new Set(["false", "0", "no", "off"]);

// Local models often send numbers and booleans as strings; accept the obvious spellings.
function lenientNumber(schema: z.ZodNumber) {
  return z.preprocess((value) => {
    if (typeof value !== "string" || value.trim().length === 0) return value;
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : value;
  }, schema);
}

function lenientBoolean() {
  return z.preprocess((value) => {
    if (typeof value !== "string") return value;
    const normalized = value.trim().toLowerCase();
    if (TRUE_STRINGS.has(normalized)) return true;
    if (FALSE_STRINGS.has(normalized)) return false;
    return value;
  }, z.boolean());
}

const terminalIdField = z
  .string()
  .min(1)
  .max(128)
  .describe("The terminal id returned by TerminalStart (term_…).");

const waitForField = z
  .string()
  .min(1)
  .max(TERMINAL_MAX_PATTERN_CHARS)
  .describe(
    "JavaScript regular expression (no slashes or flags). Return as soon as the unread output matches it, for example a prompt such as '>>> $' or 'package name:'.",
  );

function timeoutField(defaultMs: number) {
  return lenientNumber(contractInteger().min(0).max(TERMINAL_MAX_WAIT_MS)).describe(
    `How long to wait for output in milliseconds (default ${defaultMs}, max ${TERMINAL_MAX_WAIT_MS}). Without wait_for, the call returns once output has been quiet for 400 ms.`,
  );
}

export const TerminalStartInputSchema = z
  .object({
    command: z
      .string()
      .min(1)
      .max(TERMINAL_MAX_COMMAND_CHARS)
      .describe("Shell command that starts the interactive program, for example 'python3' or 'npm init'."),
    description: z
      .string()
      .max(200)
      .optional()
      .describe("What the session is for, in active voice and 5-10 words."),
    cwd: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe("Working folder (absolute, or relative to the current working directory)."),
    cols: lenientNumber(contractInteger().min(20).max(500)).optional().describe("Terminal width (default 120)."),
    rows: lenientNumber(contractInteger().min(5).max(200)).optional().describe("Terminal height (default 30)."),
    wait_for: waitForField.optional(),
    timeout_ms: timeoutField(5000).optional(),
    dangerouslyDisableSandbox: lenientBoolean()
      .optional()
      .describe("Run outside the command sandbox. Always asks the user first."),
  })
  .strict();
export type TerminalStartInput = z.infer<typeof TerminalStartInputSchema>;

export const TerminalWriteInputSchema = z
  .object({
    terminal_id: terminalIdField,
    input: z
      .string()
      .max(TERMINAL_MAX_INPUT_CHARS)
      .optional()
      .describe("Text to type. Enter is pressed after it unless submit is false."),
    key: z
      .enum(INTERACTIVE_TERMINAL_KEYS)
      .optional()
      .describe("A key to press instead of text, for example ctrl-c to interrupt or ctrl-d to end input."),
    submit: lenientBoolean().optional().describe("Press Enter after the text (default true)."),
    wait_for: waitForField.optional(),
    timeout_ms: timeoutField(2000).optional(),
  })
  .strict();
export type TerminalWriteInput = z.infer<typeof TerminalWriteInputSchema>;

export const TerminalReadInputSchema = z
  .object({
    terminal_id: terminalIdField,
    wait_for: waitForField.optional(),
    timeout_ms: timeoutField(2000).optional(),
  })
  .strict();
export type TerminalReadInput = z.infer<typeof TerminalReadInputSchema>;

export const TerminalCloseInputSchema = z.object({ terminal_id: terminalIdField }).strict();
export type TerminalCloseInput = z.infer<typeof TerminalCloseInputSchema>;

export const TerminalListInputSchema = z.object({}).strict();
export type TerminalListInput = z.infer<typeof TerminalListInputSchema>;

export const TerminalListOutputSchema = z
  .object({
    terminals: z.array(
      z
        .object({
          terminalId: z.string(),
          status: z.enum(["running", "exited", "stopped"]),
          command: z.string(),
          startedAt: z.string(),
          pid: z.number().optional(),
          exitCode: z.number().optional(),
          signal: z.string().optional(),
        })
        .strict(),
    ),
  })
  .strict();
export type TerminalListOutput = z.infer<typeof TerminalListOutputSchema>;

export const TerminalToolOutputSchema = z
  .object({
    terminalId: z.string(),
    status: z.enum(["running", "exited", "stopped", "backgrounded"]),
    /** Terminal status of the program; `status` is "backgrounded" for a running TerminalStart result. */
    programStatus: z.enum(["running", "exited", "stopped"]),
    output: z.string(),
    omittedBytes: z.number(),
    droppedBytes: z.number(),
    matched: z.boolean().optional(),
    timedOut: z.boolean(),
    exitCode: z.number().optional(),
    signal: z.string().optional(),
    command: z.string(),
    /** Background task id for the executor's tracking (TerminalStart only). */
    backgroundTaskId: z.string().optional(),
    rawOutputPath: z.string().optional(),
    persistedOutputPath: z.string().optional(),
  })
  .strict();
export type TerminalToolOutput = z.infer<typeof TerminalToolOutputSchema>;

export const TerminalStartInputJsonSchema = lazyToolJsonSchema(TerminalStartInputSchema);
export const TerminalWriteInputJsonSchema = lazyToolJsonSchema(TerminalWriteInputSchema);
export const TerminalReadInputJsonSchema = lazyToolJsonSchema(TerminalReadInputSchema);
export const TerminalCloseInputJsonSchema = lazyToolJsonSchema(TerminalCloseInputSchema);
export const TerminalToolOutputJsonSchema = lazyToolJsonSchema(TerminalToolOutputSchema);
export const TerminalListInputJsonSchema = lazyToolJsonSchema(TerminalListInputSchema);
export const TerminalListOutputJsonSchema = lazyToolJsonSchema(TerminalListOutputSchema);

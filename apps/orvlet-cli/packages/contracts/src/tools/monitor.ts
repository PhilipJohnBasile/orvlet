import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

// Monitor (specs/monitor-tool.md): watch the output of a background command line by line and get a
// task notification for new matching lines, and when a line matches `until`.

export const MONITOR_TOOL_NAME = "Monitor";
export const MONITOR_PATTERN_MAX_CHARS = 500;
export const MONITOR_DEFAULT_MAX_LINES = 50;
export const MONITOR_MAX_LINES = 500;
export const MONITOR_DEFAULT_TIMEOUT_MS = 30 * 60_000;
export const MONITOR_MAX_TIMEOUT_MS = 24 * 60 * 60_000;

export const MonitorInputSchema = z
  .object({
    task_id: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .describe("The id of a running background command (Bash with run_in_background, or TerminalStart)."),
    filter: z
      .string()
      .min(1)
      .max(MONITOR_PATTERN_MAX_CHARS)
      .optional()
      .describe("Regular expression (JavaScript syntax). Only output lines that match are reported. Omit to report every line."),
    until: z
      .string()
      .min(1)
      .max(MONITOR_PATTERN_MAX_CHARS)
      .optional()
      .describe("Regular expression (JavaScript syntax). When an output line matches, you are notified at once and the monitor stops."),
    ignore_case: z.boolean().optional().describe("Match filter and until without regard to case."),
    max_lines: contractInteger()
      .min(1)
      .max(MONITOR_MAX_LINES)
      .optional()
      .describe(`Stop after reporting this many lines (default ${MONITOR_DEFAULT_MAX_LINES}).`),
    timeout_ms: contractInteger()
      .min(1_000)
      .max(MONITOR_MAX_TIMEOUT_MS)
      .optional()
      .describe("Stop monitoring after this many milliseconds (default 30 minutes)."),
  })
  .strict();

export const MonitorOutputSchema = z
  .object({
    monitor_id: z.string(),
    task_id: z.string(),
    status: z.enum(["monitoring", "already_matched", "task_finished"]),
    message: z.string(),
    matched_line: z.string().optional(),
  })
  .strict();

export type MonitorInput = z.infer<typeof MonitorInputSchema>;
export type MonitorOutput = z.infer<typeof MonitorOutputSchema>;
export const MonitorInputJsonSchema = lazyToolJsonSchema(MonitorInputSchema);
export const MonitorOutputJsonSchema = lazyToolJsonSchema(MonitorOutputSchema);

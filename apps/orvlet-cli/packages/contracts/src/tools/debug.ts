// ============================================================
// Debug tool - Debug Adapter Protocol sessions for agents (specs/debugging.md)
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const DEBUG_TOOL_NAME = "Debug";

export const DEBUG_ACTIONS = [
  "launch",
  "attach",
  "set_breakpoint",
  "remove_breakpoint",
  "continue",
  "step_over",
  "step_in",
  "step_out",
  "pause",
  "stack_trace",
  "threads",
  "scopes",
  "variables",
  "evaluate",
  "output",
  "terminate",
  "sessions",
] as const;

export type DebugAction = (typeof DEBUG_ACTIONS)[number];

/** Actions that only read debugger state; they never run code in the program. */
export const DEBUG_READ_ACTIONS: ReadonlySet<DebugAction> = new Set<DebugAction>([
  "stack_trace",
  "threads",
  "scopes",
  "variables",
  "output",
  "sessions",
]);

export const DEBUG_TIMEOUT_DEFAULT_SECONDS = 30;
export const DEBUG_TIMEOUT_MIN_SECONDS = 5;
export const DEBUG_TIMEOUT_MAX_SECONDS = 300;

const positiveInt = contractInteger().min(1);

export const DebugInputSchema = z
  .object({
    action: z.enum(DEBUG_ACTIONS).describe("What to do."),
    program: z
      .string()
      .min(1)
      .optional()
      .describe("launch: program to debug (script, executable or Go package directory)."),
    args: z.array(z.string()).max(64).optional().describe("launch: program arguments."),
    cwd: z.string().min(1).optional().describe("launch/attach: working directory."),
    adapter: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe("Debug adapter to use (debugpy, lldb-dap, dlv, js-debug or a configured one)."),
    stop_on_entry: z
      .boolean()
      .optional()
      .describe("launch: stop at the first line (default: only when no breakpoints are set)."),
    pid: positiveInt.optional().describe("attach: process id."),
    host: z.string().min(1).max(255).optional().describe("attach: debug server host."),
    port: contractInteger().min(1).max(65_535).optional().describe("attach: debug server port."),
    file: z.string().min(1).optional().describe("Breakpoint source file."),
    line: positiveInt.optional().describe("Breakpoint line (1-based)."),
    function: z.string().min(1).max(512).optional().describe("Function breakpoint name."),
    condition: z.string().min(1).max(2048).optional().describe("Breakpoint condition expression."),
    hit_condition: z.string().min(1).max(256).optional().describe("Breakpoint hit count condition."),
    expression: z.string().min(1).max(16_384).optional().describe("evaluate: expression."),
    frame_id: positiveInt.optional().describe("Frame for evaluate/scopes (default: top frame)."),
    thread_id: positiveInt.optional().describe("Thread (default: the stopped thread)."),
    variables_reference: positiveInt.optional().describe("variables: reference from scopes/variables."),
    levels: contractInteger().min(1).max(200).optional().describe("stack_trace: frames (default 20)."),
    session_id: z.string().min(1).max(32).optional().describe("Session of the tree (default: last stopped)."),
    timeout: z
      .number()
      .min(DEBUG_TIMEOUT_MIN_SECONDS)
      .max(DEBUG_TIMEOUT_MAX_SECONDS)
      .optional()
      .describe("Seconds for this action (default 30)."),
  })
  .strict();
export type DebugInput = z.infer<typeof DebugInputSchema>;

/**
 * `ok`: the action completed. `running`: a resume/step did not stop within the timeout; the program
 * keeps running. Tool errors (no session, bad arguments, adapter errors) are tool failures instead.
 */
export const DebugToolStatusSchema = z.enum(["ok", "running"]);
export type DebugToolStatus = z.infer<typeof DebugToolStatusSchema>;

export const DebugToolOutputSchema = z
  .object({
    action: z.enum(DEBUG_ACTIONS),
    status: DebugToolStatusSchema,
    /** Model-visible text; its layout is specified in specs/debugging.md "Result text". */
    text: z.string(),
    sessionId: z.string().optional(),
    adapter: z.string().optional(),
    state: z.enum(["starting", "running", "stopped", "terminated"]).optional(),
    truncated: z.boolean(),
  })
  .strict();
export type DebugToolOutput = z.infer<typeof DebugToolOutputSchema>;

export const DebugInputJsonSchema = lazyToolJsonSchema(DebugInputSchema);
export const DebugToolOutputJsonSchema = lazyToolJsonSchema(DebugToolOutputSchema);

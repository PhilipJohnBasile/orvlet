import type { JsonSchema } from "@orvlet/contracts";
import {
  ProgramKernel,
  type ProgramRunOutcome,
  type RunProgramOptions,
} from "../run-code/program-runner.js";

export const RUN_CODE_DEFAULT_TIMEOUT_MS = 60_000;
export const RUN_CODE_MAX_TIMEOUT_MS = 300_000;
export const RUN_CODE_MIN_TIMEOUT_MS = 1_000;
export const RUN_CODE_MAX_CODE_CHARS = 100_000;
export const RUN_CODE_MODEL_OUTPUT_MAX_CHARS = 30_000;
export const HEAD_CHARS = 10_000;
export const TAIL_CHARS = 20_000;
export const CLEANUP_GRACE_MS = 5_000;
export const RUN_CODE_KERNEL_IDLE_MS = 15 * 60_000;
export const RUN_CODE_KERNELS_PER_SESSION = 3;
export const KERNEL_NAME = /^[A-Za-z0-9_-]{1,32}$/u;

export const RUN_CODE_ERROR_CODE = {
  INVALID: 1,
  SYNTAX: 2,
  FAILED: 3,
  TIMED_OUT: 4,
  UNAVAILABLE: 5,
} as const;

export const RUN_CODE_TOOL_DESCRIPTION = [
  "Run a short JavaScript or TypeScript program that calls your other tools; only what the program prints or returns comes back to you.",
  "Use it when a task needs many tool calls whose intermediate results you do not need to see (for example: grep, read every match, then report a summary).",
  "The program is the body of an async function: top-level await and return work.",
  "`await tools.<ToolName>(input)` calls any other tool you have with the same input object as that tool and resolves to the text the tool returns; a failed or denied call rejects with an Error named ToolError.",
  "Every call is checked and approved exactly like a direct call.",
  "`print(...)` and `console.log(...)` write output. `tools.$names` lists the callable tools and `tools.$describe(name)` returns a tool's TypeScript signature.",
  "There is no import, require, process, fetch, file system, network or timers: use tools for everything.",
  `Output longer than ${RUN_CODE_MODEL_OUTPUT_MAX_CHARS} characters is shortened.`,
  "Pass `kernel` (a name) to keep state between calls: values you put on `globalThis` stay for later calls with the same kernel; `reset_kernel: true` starts it fresh.",
].join(" ");

export const RUN_CODE_INPUT_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    code: {
      type: "string",
      description:
        "The program: the body of an async function. Call tools as `await tools.Read({ file_path: \"/abs/path\" })`; print or return the result.",
    },
    description: {
      type: "string",
      description: "What the program does, in active voice and 5-10 words.",
    },
    kernel: {
      type: "string",
      pattern: "^[A-Za-z0-9_-]{1,32}$",
      description: "Run in this persistent kernel of the session; values stored on globalThis stay for later calls with the same kernel.",
    },
    reset_kernel: {
      type: "boolean",
      description: "End the kernel first and start a fresh one.",
    },
    timeout_ms: {
      type: "integer",
      minimum: RUN_CODE_MIN_TIMEOUT_MS,
      maximum: RUN_CODE_MAX_TIMEOUT_MS,
      description: `Limit for the program's own running time in milliseconds (default ${RUN_CODE_DEFAULT_TIMEOUT_MS}); time spent waiting for tool calls is not counted.`,
    },
  },
  required: ["code"],
  additionalProperties: false,
};

export const RUN_CODE_OUTPUT_SCHEMA: JsonSchema = {
  type: "object",
  required: ["text", "toolCalls"],
  properties: {
    text: { type: "string" },
    truncated: { type: "boolean" },
    toolCalls: {
      type: "array",
      items: {
        type: "object",
        required: ["tool", "ok", "durationMs"],
        properties: {
          tool: { type: "string" },
          ok: { type: "boolean" },
          durationMs: { type: "number" },
        },
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
};

export interface RunCodeInput {
  code: string;
  description?: string;
  timeout_ms?: number;
  kernel?: string;
  reset_kernel?: boolean;
}

export interface RunCodeOutput {
  text: string;
  truncated?: boolean;
  toolCalls: Array<{ tool: string; ok: boolean; durationMs: number }>;
}

export interface RunCodeToolOptions {
  /** Replaces the program runner (tests). */
  run?: (options: RunProgramOptions) => Promise<ProgramRunOutcome>;
  /** Creates kernels (tests pass one with a test process command). */
  createKernel?: () => ProgramKernel;
}

/** Kernels by session, then by name (specs/programmatic-tool-calling.md, "Persistent kernels"). */

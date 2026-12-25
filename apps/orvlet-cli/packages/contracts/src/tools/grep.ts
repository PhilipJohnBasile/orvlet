// ============================================================
// Grep Tool - Content Search Tool
// ============================================================
// Reference: grep-style search tool

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import type { ToolCallId, TraceId } from "../interfaces/shared.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const GrepOutputMode = {
  Content: "content",
  FilesWithMatches: "files_with_matches",
  Count: "count",
} as const;

export type GrepOutputMode = (typeof GrepOutputMode)[keyof typeof GrepOutputMode];

// -----------------------------------------------
// Input Schema
// -----------------------------------------------

export const GrepInputSchema = z.object({
  /**
   * Ripgrep-compatible regular expression pattern to search for in file contents.
   */
  pattern: z
    .string()
    .describe("Regular expression to match against file contents."),
  /**
   * Optional file or directory to search. Defaults to the current working directory.
   */
  path: z
    .string()
    .optional()
    .describe(
      "Target file or folder to scan; defaults to the active workspace directory.",
    ),
  /**
   * Glob pattern to filter files.
   */
  glob: z
    .string()
    .optional()
    .describe('Optional filename glob filter (for example "*.ts" or "*.{js,jsx}").'),
  output_mode: z
    .enum(["content", "files_with_matches", "count"])
    .optional()
    .describe(
      'Result format: "files_with_matches" (default) lists matching paths, "content" prints matching lines with optional line numbers and surrounding context, and "count" reports per-file match totals.',
    ),
  "-B": z
    .number()
    .optional()
    .describe(
      'Leading context lines printed before each match (active only in "content" mode).',
    ),
  "-A": z
    .number()
    .optional()
    .describe(
      'Trailing context lines printed after each match (active only in "content" mode).',
    ),
  "-C": z
    .number()
    .optional()
    .describe("Shorthand for symmetric before/after context lines."),
  context: z
    .number()
    .optional()
    .describe(
      'Symmetric context lines printed around each match (active only in "content" mode).',
    ),
  "-n": z
    .boolean()
    .optional()
    .describe(
      'Include 1-based line numbers in "content" mode (defaults to true).',
    ),
  "-i": z.boolean().optional().describe("Match without regard to letter case."),
  "-o": z
    .boolean()
    .optional()
    .describe(
      'Emit only the matched non-empty substring per line (active only in "content" mode; defaults to false).',
    ),
  type: z
    .string()
    .optional()
    .describe(
      "Restrict search to a built-in ripgrep file type such as ts, py, rust, or go.",
    ),
  head_limit: z
    .number()
    .optional()
    .describe(
      "Maximum number of lines or entries to return across all output modes (defaults to 250; set 0 for no cap).",
    ),
  offset: z
    .number()
    .optional()
    .describe(
      "Number of leading lines or entries to skip before applying head_limit (defaults to 0).",
    ),
  multiline: z
    .boolean()
    .optional()
    .describe(
      "Allow regular expressions to cross line breaks with dot matching newlines (defaults to false).",
    ),
});

export type GrepInput = z.infer<typeof GrepInputSchema>;

export const GrepInputJsonSchema = lazyToolJsonSchema(GrepInputSchema);

// -----------------------------------------------
// Output Types
// -----------------------------------------------

export interface GrepOutput {
  mode: GrepOutputMode;
  durationMs: number;
  numFiles: number;
  filenames: string[];
  content?: string;
  numLines?: number;
  numMatches?: number;
  truncated: boolean;
  appliedLimit?: number;
  appliedOffset?: number;
  withheldSecretFiles?: { count: number; example: string };
  /** Broader searches tried because the pattern matched nothing (specs/search-fallback.md). */
  fallback?: GrepFallback;
}

/** One broader search Grep tried after an empty result (specs/search-fallback.md). */
export const GrepFallbackStepSchema = z
  .object({
    step: z.enum(["ignore_case", "file_names", "knowledge"]),
    /** The pattern, glob or words that step searched for. */
    query: z.string(),
    found: contractInteger().nonnegative(),
    /** At most 20 display paths (knowledge: locations only, never passage text). */
    results: z.array(z.string()),
    note: z.string().optional(),
  })
  .strict();
export type GrepFallbackStep = z.infer<typeof GrepFallbackStepSchema>;
export const GrepFallbackSchema = z.object({ steps: z.array(GrepFallbackStepSchema) }).strict();
export type GrepFallback = z.infer<typeof GrepFallbackSchema>;

export const GrepOutputSchema = z
  .object({
    mode: z.enum(["content", "files_with_matches", "count"]),
    durationMs: contractInteger().nonnegative(),
    numFiles: contractInteger().nonnegative(),
    filenames: z.array(z.string()),
    content: z.string().optional(),
    numLines: contractInteger().nonnegative().optional(),
    numMatches: contractInteger().nonnegative().optional(),
    truncated: z.boolean(),
    appliedLimit: contractInteger().nonnegative().optional(),
    appliedOffset: contractInteger().nonnegative().optional(),
    /** Files that may contain secrets left out of a folder search (specs/tool-approvals.md). */
    withheldSecretFiles: z
      .object({ count: contractInteger().positive(), example: z.string() })
      .strict()
      .optional(),
    /** Broader searches tried because the pattern matched nothing (specs/search-fallback.md). */
    fallback: GrepFallbackSchema.optional(),
  })
  .strict();

export const GrepOutputJsonSchema = lazyToolJsonSchema(GrepOutputSchema);

// -----------------------------------------------
// Tool Call Structure
// -----------------------------------------------

export interface GrepToolCall {
  id: ToolCallId;
  name: "Grep";
  input: GrepInput;
  traceId: TraceId;
  startedAt: Date;
}

export interface GrepToolResult {
  toolCallId: ToolCallId;
  output: GrepOutput;
  traceId: TraceId;
  durationMs: number;
}

// -----------------------------------------------
// Grep Errors
// -----------------------------------------------

export const GrepErrorCode = {
  INVALID_PATTERN: "grep_invalid_pattern",
  INVALID_PATH: "grep_invalid_path",
  PERMISSION_DENIED: "grep_permission_denied",
  TOO_LARGE: "grep_too_large",
  CANCELLED: "grep_cancelled",
  IO_ERROR: "grep_io_error",
} as const;

export type GrepErrorCode = (typeof GrepErrorCode)[keyof typeof GrepErrorCode];

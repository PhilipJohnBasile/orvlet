// ============================================================
// Write Tool - File Writing Tool
// ============================================================
// Reference: file write input / output shape

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import type { ToolCallId, TraceId } from "../interfaces/shared.js";
import { lazyToolJsonSchema } from "./json-schema.js";
import { ToolExecutionTelemetrySchema } from "./performance.js";

// -----------------------------------------------
// Input Schema
// -----------------------------------------------

export const WriteInputSchema = z.object({
  /**
   * Absolute path of the target file to create or replace.
   */
  file_path: z
    .string()
    .describe("Absolute filesystem path of the target file (relative paths are not accepted)."),
  /**
   * Full text body to store in the target file.
   */
  content: z.string().describe("Full text body to store in the file."),
});

export type WriteInput = z.infer<typeof WriteInputSchema>;

export const WriteInputJsonSchema = lazyToolJsonSchema(WriteInputSchema);

// -----------------------------------------------
// Output Types
// -----------------------------------------------

export interface WriteOutput {
  /**
   * Whether a new file was created or an existing file was updated
   */
  type: "create" | "update";
  /**
   * The path to the file that was written
   */
  filePath: string;
  /**
   * The content that was written to the file
   */
  content: string;
  /**
   * Diff patch showing the changes
   */
  structuredPatch: DiffHunk[];
  /**
   * The original file content before the write (null for new files)
   */
  originalFile: string | null;
  /**
   * Git diff information (for remote scenarios)
   */
  gitDiff?: GitDiff;
  /**
   * Set when the user altered the proposed file body during approval.
   */
  userModified?: boolean;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

export interface GitDiff {
  filename: string;
  status: "modified" | "added";
  additions: number;
  deletions: number;
  changes: number;
  patch: string;
  /**
   * GitHub owner/repo when available
   */
  repository?: string | null;
}

export const WriteDiffHunkSchema = z
  .object({
    oldStart: contractInteger(),
    oldLines: contractInteger(),
    newStart: contractInteger(),
    newLines: contractInteger(),
    lines: z.array(z.string()),
  })
  .strict();

export const WriteGitDiffSchema = z
  .object({
    filename: z.string(),
    status: z.enum(["modified", "added"]),
    additions: contractInteger(),
    deletions: contractInteger(),
    changes: contractInteger(),
    patch: z.string(),
    repository: z.string().nullable().optional(),
  })
  .strict();

export const WriteOutputSchema = z
  .object({
    type: z.enum(["create", "update"]),
    filePath: z.string(),
    content: z.string(),
    structuredPatch: z.array(WriteDiffHunkSchema),
    originalFile: z.string().nullable(),
    gitDiff: WriteGitDiffSchema.optional(),
    userModified: z.boolean().optional(),
    perf: ToolExecutionTelemetrySchema.optional(),
  })
  .strict();

export const WriteOutputJsonSchema = lazyToolJsonSchema(WriteOutputSchema);

// -----------------------------------------------
// Tool Call Structure
// -----------------------------------------------

export interface WriteToolCall {
  id: ToolCallId;
  name: "Write";
  input: WriteInput;
  traceId: TraceId;
  startedAt: Date;
}

export interface WriteToolResult {
  toolCallId: ToolCallId;
  output: WriteOutput;
  traceId: TraceId;
  durationMs: number;
}

// -----------------------------------------------
// Write Errors
// -----------------------------------------------

export const WriteErrorCode = {
  FILE_NOT_READ: "write_file_not_read",
  PARTIAL_READ: "write_partial_read",
  STALE_FILE: "write_stale_file",
  PERMISSION_DENIED: "write_permission_denied",
  SECRET_DETECTED: "write_secret_detected",
  IO_ERROR: "write_io_error",
  DIRECTORY_NOT_FOUND: "write_directory_not_found",
} as const;

export type WriteErrorCode = (typeof WriteErrorCode)[keyof typeof WriteErrorCode];

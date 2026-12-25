// ============================================================
// ApplyPatch Tool - Structured patch editing tool
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import type { ToolCallId, TraceId } from "../interfaces/shared.js";
import { EditDiffHunkSchema, type DiffHunk } from "./edit.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const ApplyPatchInputSchema = z
  .object({
    patch_text: z
      .string()
      .describe(
        "The whole patch, from '*** Begin Patch' to '*** End Patch', with Add File, Update File (optionally Move to) and Delete File sections",
      ),
  })
  .strict();

export type ApplyPatchInput = z.infer<typeof ApplyPatchInputSchema>;

export const ApplyPatchInputJsonSchema = lazyToolJsonSchema(ApplyPatchInputSchema);

export const ApplyPatchFileChangeSchema = z
  .object({
    filePath: z.string(),
    type: z.enum(["add", "update", "delete", "move"]),
    movePath: z.string().optional(),
    structuredPatch: z.array(EditDiffHunkSchema),
    additions: contractInteger().nonnegative(),
    deletions: contractInteger().nonnegative(),
  })
  .strict();

export interface ApplyPatchFileChange {
  filePath: string;
  type: "add" | "update" | "delete" | "move";
  movePath?: string;
  structuredPatch: DiffHunk[];
  additions: number;
  deletions: number;
}

/**
 * One file of a multi-file tool call as the workspace checkpoint records it (ApplyPatch, ast_edit;
 * specs/patch-and-structural-edit-tools.md). `content: null` means the file was removed.
 */
export const MultiFileCheckpointEntrySchema = z
  .object({
    filePath: z.string().min(1),
    originalFile: z.string().nullable(),
    content: z.string().nullable(),
    structuredPatch: z.array(EditDiffHunkSchema),
  })
  .strict();

export type MultiFileCheckpointEntry = z.infer<typeof MultiFileCheckpointEntrySchema>;

export interface ApplyPatchOutput {
  files: ApplyPatchFileChange[];
  structuredPatch: DiffHunk[];
  summary: string;
  /** Before/after content of every file, for undo and rewind. */
  checkpointFiles?: MultiFileCheckpointEntry[];
}

export const ApplyPatchOutputSchema = z
  .object({
    files: z.array(ApplyPatchFileChangeSchema),
    structuredPatch: z.array(EditDiffHunkSchema),
    summary: z.string(),
    checkpointFiles: z.array(MultiFileCheckpointEntrySchema).optional(),
  })
  .strict();

export const ApplyPatchOutputJsonSchema = lazyToolJsonSchema(ApplyPatchOutputSchema);

export interface ApplyPatchToolCall {
  id: ToolCallId;
  name: "ApplyPatch";
  input: ApplyPatchInput;
  traceId: TraceId;
  startedAt: Date;
}

export interface ApplyPatchToolResult {
  toolCallId: ToolCallId;
  output: ApplyPatchOutput;
  traceId: TraceId;
  durationMs: number;
}

export const ApplyPatchErrorCode = {
  INVALID_PATCH: "apply_patch_invalid_patch",
  EMPTY_PATCH: "apply_patch_empty_patch",
  FILE_NOT_EXIST: "apply_patch_file_not_exist",
  FILE_EXISTS: "apply_patch_file_exists",
  HUNK_NOT_FOUND: "apply_patch_hunk_not_found",
  IO_ERROR: "apply_patch_io_error",
  TOO_LARGE: "apply_patch_too_large",
} as const;

export type ApplyPatchErrorCode = (typeof ApplyPatchErrorCode)[keyof typeof ApplyPatchErrorCode];

/** Numeric failure codes of ApplyPatch tool results (the handler failure contract). */
export const ApplyPatchFailureCode = {
  INVALID_PATCH: 1,
  EMPTY_PATCH: 2,
  FILE_NOT_EXIST: 3,
  FILE_EXISTS: 4,
  HUNK_NOT_FOUND: 5,
  IO_ERROR: 6,
  OUTSIDE_WORKSPACE: 7,
  STALE_FILE: 8,
  UNSUPPORTED_FILE: 9,
  /** The patch text, its files or its hunks exceed the limits (specs/patch-and-structural-edit-tools.md). */
  TOO_LARGE: 10,
  /** A path that may hold credentials or secrets; ApplyPatch refuses it by default (row 2360). */
  SENSITIVE_PATH: 11,
} as const;

export type ApplyPatchFailureCode = (typeof ApplyPatchFailureCode)[keyof typeof ApplyPatchFailureCode];

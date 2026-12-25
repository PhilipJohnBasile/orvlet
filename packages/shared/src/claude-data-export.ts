import { z } from "zod";
import { modelSelectionSchema } from "./model-selection.js";

export const CLAUDE_EXPORT_MAX_ROWS = 1_000;
export const CLAUDE_EXPORT_MAX_STAGED_BYTES = 40 * 1024 * 1024;
export const CLAUDE_EXPORT_MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
const path = z
  .string()
  .min(1)
  .max(4096)
  .refine((text) => !text.includes("\0"));
const workspace = z.object({
  workspacePath: path,
  workspaceIdentity: z.string().max(4096).optional(),
});
export const claudeExportInspectSchema = workspace.extend({ filePath: path }).strict();
export const claudeExportTokenSchema = workspace.extend({ token: z.string().uuid() }).strict();
export const claudeExportCommitSchema = workspace
  .extend({
    token: z.string().uuid(),
    entryIds: z.array(z.string().min(1).max(100)).min(1).max(CLAUDE_EXPORT_MAX_ROWS),
    model: modelSelectionSchema.optional(),
  })
  .strict();
export const claudeExportRowSchema = z
  .object({
    id: z.string().max(100),
    title: z.string().max(500),
    conversationId: z.string().max(200),
    branch: z.number().int().nonnegative(),
    messages: z.number().int().nonnegative(),
    excerpt: z.string().max(256),
    warnings: z.array(z.string().max(300)).max(16),
    error: z.string().max(300).optional(),
  })
  .strict();
export const claudeExportInspectionSchema = z
  .object({
    token: z.string().uuid(),
    fileName: z.string().max(255),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    expiresAt: z.number().int().positive(),
    rows: z.array(claudeExportRowSchema).max(CLAUDE_EXPORT_MAX_ROWS),
  })
  .strict();
export const claudeExportCommitResultSchema = z
  .object({
    results: z
      .array(
        z
          .object({
            entryId: z.string().max(100),
            taskId: z.string().min(1).max(500).optional(),
            error: z.string().max(300).optional(),
          })
          .strict(),
      )
      .max(CLAUDE_EXPORT_MAX_ROWS),
  })
  .strict();
export type ClaudeExportInspect = z.infer<typeof claudeExportInspectSchema>;
export type ClaudeExportToken = z.infer<typeof claudeExportTokenSchema>;
export type ClaudeExportCommit = z.infer<typeof claudeExportCommitSchema>;
export type ClaudeExportRow = z.infer<typeof claudeExportRowSchema>;
export type ClaudeExportInspection = z.infer<typeof claudeExportInspectionSchema>;
export type ClaudeExportCommitResult = z.infer<typeof claudeExportCommitResultSchema>;

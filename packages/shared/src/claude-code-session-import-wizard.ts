/**
 * Conversation import wizard contract (specs/conversation-import-wizard.md, row 1623 third
 * slice). Zod schemas only: the renderer asks the Host to discover, stage (preview) and apply
 * Claude Code sessions; it never sends roots or file contents, and nothing imports before an
 * explicit apply of a staged preview token.
 */
import { z } from "zod";
import { modelSelectionSchema } from "./model-selection.js";
import { CLAUDE_CODE_IMPORT_MAX_FILES } from "./claude-code-session-import.js";
import { CONVERSATION_IMPORT_SOURCES } from "./conversation-import-sources.js";

/** Which tool's sessions to discover/stage; absent means Claude Code (the first source). */
export const conversationImportSourceSchema = z.enum(CONVERSATION_IMPORT_SOURCES);

export const CLAUDE_CODE_IMPORT_PREVIEW_TTL_MS = 15 * 60_000;
export const CLAUDE_CODE_IMPORT_MAX_PREVIEWS = 2;

const path = z
  .string()
  .min(1)
  .max(4096)
  .refine((text) => !text.includes("\0"));
const workspace = z.object({
  workspacePath: path,
  workspaceIdentity: z.string().max(4096).optional(),
});

export const claudeCodeSessionDiscoverSchema = workspace
  .extend({ source: conversationImportSourceSchema.optional() })
  .strict();
export const claudeCodeSessionDiscoveredSchema = z
  .object({
    path,
    fileName: z.string().min(1).max(512),
    relativePath: z.string().max(4096),
    projectSlug: z.string().max(512).optional(),
    sizeBytes: z.number().int().nonnegative(),
    mtimeMs: z.number().nonnegative(),
  })
  .strict();
export const claudeCodeSessionDiscoverySchema = z
  .object({
    source: conversationImportSourceSchema.optional(),
    sessions: z.array(claudeCodeSessionDiscoveredSchema).max(2_000),
    missingRoots: z.array(path).max(16),
    /**
     * Session-shaped files discovery saw but cannot import (Codex `.jsonl.zst` compressed
     * rollouts when this Host's runtime has no zstd decoder); counted, never listed or opened.
     */
    unsupportedFiles: z.number().int().nonnegative().optional(),
  })
  .strict();

export const claudeCodeSessionStageSchema = workspace
  .extend({
    paths: z.array(path).min(1).max(CLAUDE_CODE_IMPORT_MAX_FILES),
    source: conversationImportSourceSchema.optional(),
  })
  .strict();
export const claudeCodeSessionPreviewFileSchema = z
  .object({
    path,
    fileName: z.string().min(1).max(512),
    sizeBytes: z.number().int().nonnegative(),
    sourceByteIdentical: z.boolean(),
    /** 1 when this file converted to a bundle ready to apply, else 0. */
    bundleCount: z.number().int().min(0).max(1),
    dedupeKey: z.string().max(300).optional(),
    title: z.string().max(500).optional(),
    entries: z.number().int().nonnegative().optional(),
    /** Values the existing bundle redaction replaced (`bundle.redaction.count`). */
    redactions: z.number().int().nonnegative().optional(),
    warnings: z.array(z.string().max(300)).max(16),
    /** Whole-file refusal; this file contributes no bundle. */
    refusal: z.string().max(500).optional(),
    /** Already imported by an earlier apply; this file contributes no new bundle. */
    skipped: z.boolean().optional(),
    /** Why it was skipped, when another import path or an earlier Host run created the task. */
    skippedReason: z.string().max(300).optional(),
  })
  .strict();
export const claudeCodeSessionPreviewSchema = z
  .object({
    token: z.string().uuid(),
    source: conversationImportSourceSchema.optional(),
    expiresAt: z.number().int().positive(),
    files: z.array(claudeCodeSessionPreviewFileSchema).max(CLAUDE_CODE_IMPORT_MAX_FILES),
    bundlesReady: z.number().int().nonnegative(),
    /**
     * Sessions in a staged ZCode database beyond this preview's row limit (newest first are
     * shown); import these, then preview again for the rest.
     */
    moreSessions: z.number().int().positive().optional(),
  })
  .strict();

export const claudeCodeSessionApplySchema = workspace
  .extend({
    token: z.string().uuid(),
    dedupeKeys: z.array(z.string().min(1).max(300)).min(1).max(CLAUDE_CODE_IMPORT_MAX_FILES),
    model: modelSelectionSchema.optional(),
  })
  .strict();
export const claudeCodeSessionTokenSchema = workspace.extend({ token: z.string().uuid() }).strict();
export const claudeCodeSessionApplyResultSchema = z
  .object({
    results: z
      .array(
        z
          .object({
            dedupeKey: z.string().max(300),
            taskId: z.string().min(1).max(500).optional(),
            error: z.string().max(300).optional(),
          })
          .strict(),
      )
      .max(CLAUDE_CODE_IMPORT_MAX_FILES),
  })
  .strict();

export type ConversationImportSourceId = z.infer<typeof conversationImportSourceSchema>;
export type ClaudeCodeSessionDiscover = z.infer<typeof claudeCodeSessionDiscoverSchema>;
export type ClaudeCodeSessionDiscovered = z.infer<typeof claudeCodeSessionDiscoveredSchema>;
export type ClaudeCodeSessionDiscovery = z.infer<typeof claudeCodeSessionDiscoverySchema>;
export type ClaudeCodeSessionStage = z.infer<typeof claudeCodeSessionStageSchema>;
export type ClaudeCodeSessionPreviewFile = z.infer<typeof claudeCodeSessionPreviewFileSchema>;
export type ClaudeCodeSessionPreview = z.infer<typeof claudeCodeSessionPreviewSchema>;
export type ClaudeCodeSessionApply = z.infer<typeof claudeCodeSessionApplySchema>;
export type ClaudeCodeSessionToken = z.infer<typeof claudeCodeSessionTokenSchema>;
export type ClaudeCodeSessionApplyResult = z.infer<typeof claudeCodeSessionApplyResultSchema>;

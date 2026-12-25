// Runtime-validated protocol of the file editor's AI completions on the Local Host
// (specs/inline-tab-completion.md, "Host operation").
import { z } from "zod";

export const EDITOR_COMPLETION_MAX_PREFIX_CHARS = 8_000;
export const EDITOR_COMPLETION_MAX_SUFFIX_CHARS = 2_000;
export const EDITOR_COMPLETION_TIMEOUT_MS = 20_000;
export const EDITOR_COMPLETION_TOKENS_PER_LINE = 64;
export const EDITOR_COMPLETION_MAX_TOKENS = 512;

export const COMPLETION_CONTEXT_FILES = 2;
export const COMPLETION_CONTEXT_FILE_BYTES = 768;
export const COMPLETION_CONTEXT_CHARS = 1536;
export const COMPLETION_PACKED_MIN_TOKENS = 1200;
export const COMPLETION_PACKED_MAX_TOKENS = 3400;
export const COMPLETION_PACKED_DEFAULT_TOKENS = 2048;
export const COMPLETION_PACKED_FILE_BYTES = 2 * 1024 * 1024;
export const COMPLETION_PACKED_MAX_RECENT_EDITS = 8;
export const COMPLETION_PACKED_MAX_EDIT_CHARS = 4096;

const WINDOWS_ABSOLUTE_PATH = /^[A-Za-z]:[\\/]/u;

export function isAbsoluteWorkspacePath(value: string): boolean {
  return (value.startsWith("/") || WINDOWS_ABSOLUTE_PATH.test(value)) && !value.includes("\0");
}

const absolutePath = z
  .string()
  .min(1)
  .max(4096)
  .refine(isAbsoluteWorkspacePath, "Expected an absolute path.");

/** The last segment of a POSIX or Windows path. */
export function baseNameOf(path: string): string {
  return path.split(/[\\/]/u).filter(Boolean).pop() ?? "";
}

export const editorCompletionWorkspaceSchema = z
  .object({ workspacePath: absolutePath, workspaceIdentity: z.string().max(2048).optional() })
  .strict();

export const editorCompletionFimFormatSchema = z.enum(["auto", "qwen", "deepseek", "starcoder", "off"]);
export type EditorCompletionFimFormat = z.infer<typeof editorCompletionFimFormatSchema>;

export const editorCompletionModelOverrideSchema = z
  .object({ providerId: z.string().min(1).max(200), modelId: z.string().min(1).max(300) })
  .strict();
export type EditorCompletionModelOverride = z.infer<typeof editorCompletionModelOverrideSchema>;

export const editorCompletionRequestSchema = editorCompletionWorkspaceSchema
  .extend({
    requestId: z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/u, "Invalid id."),
    fileName: z
      .string()
      .min(1)
      .max(255)
      .refine((value) => !value.includes("/") && !value.includes("\\") && !value.includes("\0"), "Expected a file name, not a path."),
    /** The file's absolute path: checked by the Host (real path, secrets) and never sent to the model. */
    path: absolutePath,
    previews: z.literal(true).optional(),
    contextPaths: z.array(absolutePath).max(COMPLETION_CONTEXT_FILES).optional(),
    /** Optional 1,200–3,400 token budget activating `fim-context-packer` cross-file symbol packing (row 3413). */
    contextTokenBudget: z.number().int().min(COMPLETION_PACKED_MIN_TOKENS).max(COMPLETION_PACKED_MAX_TOKENS).optional(),
    /** Optional bounded recent edit hunks conditioned via `RecentEdits` (row 3413). */
    recentEdits: z.array(z.string().max(COMPLETION_PACKED_MAX_EDIT_CHARS)).max(COMPLETION_PACKED_MAX_RECENT_EDITS).optional(),
    languageId: z.string().min(1).max(64),
    prefix: z.string().max(EDITOR_COMPLETION_MAX_PREFIX_CHARS),
    suffix: z.string().max(EDITOR_COMPLETION_MAX_SUFFIX_CHARS),
    indentUnit: z.string().min(1).max(16).regex(/^( +|\t)$/u, "Invalid indent unit."),
    multiline: z.boolean(),
    maxLines: z.number().int().min(1).max(16),
    fimFormat: editorCompletionFimFormatSchema,
    modelOverride: editorCompletionModelOverrideSchema.optional(),
    remoteConsentProviderId: z.string().min(1).max(200).optional(),
  })
  .strict()
  .refine((value) => baseNameOf(value.path) === value.fileName, { message: "The file name must be the path's base name.", path: ["fileName"] });
export type EditorCompletionRequest = z.infer<typeof editorCompletionRequestSchema>;

export const editorCompletionResultSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("ok"),
      text: z.string().max(64_000),
      providerId: z.string(),
      modelId: z.string(),
      path: z.enum(["fim", "chat"]),
      latencyMs: z.number().nonnegative(),
    })
    .strict(),
  z.object({ status: z.literal("empty"), latencyMs: z.number().nonnegative() }).strict(),
  z.object({ status: z.literal("cancelled") }).strict(),
  z.object({ status: z.enum(["unavailable", "needs-consent", "failed"]), message: z.string().max(2000), providerId: z.string().optional() }).strict(),
]);
export type EditorCompletionResult = z.infer<typeof editorCompletionResultSchema>;

export const editorCompletionPreviewSchema = z.string().max(64_000);

export const editorCompletionDescriptionSchema = z
  .object({
    available: z.boolean(),
    previews: z.literal(true).optional(),
    providerId: z.string().optional(),
    providerName: z.string().optional(),
    modelId: z.string().optional(),
    local: z.boolean(),
    path: z.enum(["fim", "chat"]).optional(),
    fimFormat: z.enum(["qwen", "deepseek", "starcoder"]).optional(),
    reason: z.string().max(2000).optional(),
  })
  .strict();
export type EditorCompletionDescription = z.infer<typeof editorCompletionDescriptionSchema>;

export const editorCompletionDescribeRequestSchema = editorCompletionWorkspaceSchema
  .extend({ fimFormat: editorCompletionFimFormatSchema, modelOverride: editorCompletionModelOverrideSchema.optional() })
  .strict();
export type EditorCompletionDescribeRequest = z.infer<typeof editorCompletionDescribeRequestSchema>;

export const editorCompletionCancelSchema = z.object({ requestId: z.string().min(1).max(128) }).strict();

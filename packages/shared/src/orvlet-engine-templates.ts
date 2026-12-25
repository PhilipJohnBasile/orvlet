/** Engine-owned per-model template edits (specs/model-chat-template-editor.md). */
import { z } from "zod";

export const ORVLET_TEMPLATE_MAX_BYTES = 32_768;
const source = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !value.includes("\0") && new TextEncoder().encode(value).length <= ORVLET_TEMPLATE_MAX_BYTES,
    "A template must be at most 32 KiB and contain no NUL characters.",
  );
export const orvletChatTemplateSourcesSchema = z
  .object({ default: source.optional(), tool_use: source.optional() })
  .strict();
export const orvletChatTemplateEditSchema = z
  .object({
    expectedRevision: z.number().int().nonnegative(),
    baseFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    overrides: orvletChatTemplateSourcesSchema,
  })
  .strict()
  .refine(
    (value) => new TextEncoder().encode(JSON.stringify(value)).length <= 48_000,
    "The encoded template edit exceeds 48,000 bytes.",
  );
export const orvletChatTemplateViewSchema = z
  .object({
    model: z.string().min(1),
    format: z.enum(["mlx", "gguf"]),
    revision: z.number().int().nonnegative(),
    baseFingerprint: z.string(),
    installed: z
      .object({
        default: z.string().max(1_048_576).optional(),
        tool_use: z.string().max(1_048_576).optional(),
      })
      .strict(),
    overrides: orvletChatTemplateSourcesSchema,
    savedDigest: z.string(),
    activeDigest: z.string().nullable().default(null),
    requiresReload: z.boolean(),
    baseChanged: z.boolean(),
  })
  .strict();
export const orvletChatTemplatePreviewSchema = z
  .object({
    prompt: z.string().max(131_072),
    tokens: z.number().int().nonnegative(),
    checks: z
      .array(z.object({ name: z.string(), tokens: z.number().int().nonnegative() }).strict())
      .max(8),
    digest: z.string(),
    controlTokenGuardWarning: z.string().max(1024).optional(),
  })
  .strict();
export type OrvletChatTemplateSources = z.infer<typeof orvletChatTemplateSourcesSchema>;
export type OrvletChatTemplateEdit = z.infer<typeof orvletChatTemplateEditSchema>;
export type OrvletChatTemplateView = z.infer<typeof orvletChatTemplateViewSchema>;
export type OrvletChatTemplatePreview = z.infer<typeof orvletChatTemplatePreviewSchema>;
export type OrvletChatTemplateAction = "read" | "preview" | "save" | "reset" | "reload";
export type OrvletChatTemplateResult = OrvletChatTemplateView | OrvletChatTemplatePreview;

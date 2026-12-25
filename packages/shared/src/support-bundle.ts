// Local support bundle protocol (specs/support-bundle-row-1022.md). The renderer asks Main for a
// redacted preview of the sections the user selected, then for a save of exactly that preview into a
// new folder the user chooses. Nothing is uploaded or submitted; every payload is validated here.
import { z } from "zod";
import { appUsageSnapshotSchema } from "./usage-stats.js";

export const SUPPORT_BUNDLE_SECTION_IDS = ["diagnostics", "logs", "analytics", "exports"] as const;
export type SupportBundleSectionId = (typeof SUPPORT_BUNDLE_SECTION_IDS)[number];
export const supportBundleSectionIdSchema = z.enum(SUPPORT_BUNDLE_SECTION_IDS);

/** Words shorter than this would replace parts of ordinary words, so they are refused. */
export const SUPPORT_BUNDLE_EXCLUDE_TERM_MIN_CHARS = 3;
export const SUPPORT_BUNDLE_MAX_EXCLUDE_TERMS = 32;
export const SUPPORT_BUNDLE_MAX_EXPORT_FILES = 16;
export const SUPPORT_BUNDLE_ISSUE_DRAFT_MAX_CHARS = 64_000;
/** The preview shows at most this many characters of each redacted file. */
export const SUPPORT_BUNDLE_PREVIEW_EXCERPT_CHARS = 8_000;

const opaqueIdSchema = z.string().regex(/^[A-Za-z0-9-]{8,64}$/u);

export const supportBundlePreviewRequestSchema = z
  .object({
    sections: z.array(supportBundleSectionIdSchema).max(SUPPORT_BUNDLE_SECTION_IDS.length),
    /** Archive names (as shown in an earlier preview) the user unchecked. */
    excludedFiles: z.array(z.string().min(1).max(200)).max(256),
    /** User words or names to hide from every member, e.g. a client or project name. */
    excludeTerms: z
      .array(z.string().trim().min(SUPPORT_BUNDLE_EXCLUDE_TERM_MIN_CHARS).max(200))
      .max(SUPPORT_BUNDLE_MAX_EXCLUDE_TERMS),
    /** Ids handed out by `pickSupportBundleFiles`; the renderer never sends a path. */
    exportFileIds: z.array(opaqueIdSchema).max(SUPPORT_BUNDLE_MAX_EXPORT_FILES),
    /** The aggregate usage snapshot read through the renderer's usage service, when selected. */
    usage: appUsageSnapshotSchema.nullable(),
    /** The user's own description; it becomes the "What happened" part of the issue draft. */
    description: z.string().max(SUPPORT_BUNDLE_ISSUE_DRAFT_MAX_CHARS),
  })
  .strict();
export type SupportBundlePreviewRequest = z.infer<typeof supportBundlePreviewRequestSchema>;

export const supportBundleManifestSchema = z
  .object({
    schemaVersion: z.literal(2),
    createdAt: z.string(),
    submitted: z.literal(false),
    about: z.string(),
    sections: z.array(
      z.object({
        id: supportBundleSectionIdSchema,
        selected: z.boolean(),
        included: z.number().int().nonnegative(),
        note: z.string(),
      }),
    ),
    files: z.array(
      z.object({
        name: z.string(),
        section: supportBundleSectionIdSchema,
        bytes: z.number().int().nonnegative(),
        sha256: z.string(),
        redactions: z.number().int().nonnegative(),
        note: z.string().optional(),
      }),
    ),
    skipped: z.array(z.object({ name: z.string(), section: supportBundleSectionIdSchema, reason: z.string() })),
    excludedByUser: z.array(z.object({ name: z.string(), section: supportBundleSectionIdSchema })),
    /** How many user exclusion words were applied; the words themselves are never written. */
    excludeTermCount: z.number().int().nonnegative(),
    issueDraft: z.object({ name: z.literal("issue-draft.md"), editable: z.literal(true) }),
  })
  .strict();
export type SupportBundleManifestV2 = z.infer<typeof supportBundleManifestSchema>;

export const supportBundlePreviewSchema = z
  .object({
    previewId: opaqueIdSchema,
    manifest: supportBundleManifestSchema,
    files: z.array(
      z.object({
        name: z.string(),
        section: supportBundleSectionIdSchema,
        bytes: z.number().int().nonnegative(),
        redactions: z.number().int().nonnegative(),
        excerpt: z.string(),
        excerptTruncated: z.boolean(),
      }),
    ),
    issueDraft: z.string(),
  })
  .strict();
export type SupportBundlePreview = z.infer<typeof supportBundlePreviewSchema>;

export const supportBundleSaveRequestSchema = z
  .object({ previewId: opaqueIdSchema, issueDraft: z.string().max(SUPPORT_BUNDLE_ISSUE_DRAFT_MAX_CHARS) })
  .strict();
export type SupportBundleSaveRequest = z.infer<typeof supportBundleSaveRequestSchema>;

export const supportBundleSaveResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("saved"), directory: z.string(), fileCount: z.number().int().nonnegative() }),
  z.object({ status: z.literal("canceled") }),
  z.object({ status: z.literal("error"), message: z.string() }),
]);
export type SupportBundleSaveResult = z.infer<typeof supportBundleSaveResultSchema>;

/** Row 3170: a fresh redacted bundle for guided triage, written without a picker. */
export const supportBundleTriageExportSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("saved"),
      directory: z.string(),
      dataRoot: z.string(),
      appVersion: z.string(),
    })
    .strict(),
  z.object({ status: z.literal("error"), message: z.string() }).strict(),
]);
export type SupportBundleTriageExport = z.infer<typeof supportBundleTriageExportSchema>;

export const supportBundlePickedFilesSchema = z.object({
  files: z.array(z.object({ id: opaqueIdSchema, name: z.string(), bytes: z.number().int().nonnegative() })),
  refused: z.array(z.object({ name: z.string(), reason: z.string() })),
});
export type SupportBundlePickedFiles = z.infer<typeof supportBundlePickedFilesSchema>;

export const supportBundleOpenResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("opened"),
    openId: opaqueIdSchema,
    directory: z.string(),
    manifest: supportBundleManifestSchema,
    issueDraft: z.string(),
  }),
  z.object({ status: z.literal("canceled") }),
  z.object({ status: z.literal("error"), message: z.string() }),
]);
export type SupportBundleOpenResult = z.infer<typeof supportBundleOpenResultSchema>;

export const supportBundleDraftSaveRequestSchema = z
  .object({ openId: opaqueIdSchema, issueDraft: z.string().max(SUPPORT_BUNDLE_ISSUE_DRAFT_MAX_CHARS) })
  .strict();
export type SupportBundleDraftSaveRequest = z.infer<typeof supportBundleDraftSaveRequestSchema>;

export const supportBundleDraftSaveResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("saved") }),
  z.object({ status: z.literal("error"), message: z.string() }),
]);
export type SupportBundleDraftSaveResult = z.infer<typeof supportBundleDraftSaveResultSchema>;

// Settings → Memory review (specs/memory-review-corrections.md, "Protocol"): Host → CLI methods
// answered by the management agent process, which runs the CLI file memory store on one project's
// memory folder. The folder is named by its id under the agent's own `memories/projects` folder.
import { z } from "zod";
import { REVIEW_FEEDBACK_MAX_COMMENTS, reviewFeedbackBindingSchema } from "../review-feedback-memory.js";

export const orvletMemoryReviewMethods = {
  review: "memory/review",
  revise: "memory/revise",
  /** The Host deleted tasks (memory sources) of a workspace (specs/memory-review-corrections.md). */
  sourcesDeleted: "memory/sourcesDeleted",
} as const;

const folderIdSchema = z.string().regex(/^[a-z0-9._-]{1,48}-[a-f0-9]{16}$/u);
const memoryNameSchema = z.string().trim().min(1).max(128);
const exclusionKindSchema = z.enum(["phrase", "task", "sourceDeleted", "deleted"]);

export const orvletMemoryReviewParamsSchema = z.object({ folderId: folderIdSchema }).strict();
export type OrvletMemoryReviewParams = z.infer<typeof orvletMemoryReviewParamsSchema>;

export const orvletMemoryReviewEntrySchema = z
  .object({
    name: z.string().max(128),
    description: z.string().max(1000),
    body: z.string().max(64_000),
    type: z.string().max(40).optional(),
    layer: z.string().max(40),
    author: z.enum(["model", "user"]),
    originTaskId: z.string().max(200).optional(),
    updatedAt: z.number(),
    status: z.enum(["shown", "hidden"]),
    hiddenBy: z.object({ exclusionId: z.string().max(40), kind: exclusionKindSchema, label: z.string().max(300) }).strict().optional(),
    event: z
      .object({
        start: z.string().max(40),
        end: z.string().max(40).optional(),
        state: z.enum(["upcoming", "ongoing", "past"]),
        label: z.string().max(200),
      })
      .strict()
      .optional(),
    supersedes: z.array(z.string().max(128)).max(50),
    mergedFrom: z
      .array(z.object({ name: z.string().max(128), taskId: z.string().max(200).optional(), at: z.string().max(40).optional() }).strict())
      .max(200),
    contradictedBy: z.string().max(128).optional(),
    pinned: z.boolean(),
    editedByUser: z.boolean(),
    /** Sensitive categories (row 1765); absent from agents of earlier builds. */
    sensitive: z.array(z.string().max(40)).max(10).default([]),
  })
  .strict();
export type OrvletMemoryReviewEntry = z.infer<typeof orvletMemoryReviewEntrySchema>;

export const orvletMemoryReviewResultSchema = z
  .object({
    folderId: z.string(),
    today: z.string().max(20),
    revision: z.number().int().nonnegative(),
    memories: z.array(orvletMemoryReviewEntrySchema).max(500),
    replaced: z
      .array(
        z
          .object({
            name: z.string().max(128),
            description: z.string().max(1000),
            supersededBy: z.string().max(128).optional(),
            supersededAt: z.string().max(40).optional(),
            updatedAt: z.number(),
          })
          .strict(),
      )
      .max(100),
    exclusions: z
      .array(z.object({ id: z.string().max(40), kind: exclusionKindSchema, label: z.string().max(300), createdAt: z.number() }).strict())
      .max(500),
    truncated: z.boolean(),
    /** "Include sensitive topics" (default off, row 1765). */
    includeSensitive: z.boolean().default(false),
    /** Sensitive saves the user has not reviewed yet. */
    sensitiveNotices: z
      .array(
        z
          .object({ id: z.string().max(40), name: z.string().max(128), categories: z.array(z.string().max(40)).max(10), at: z.number() })
          .strict(),
      )
      .max(200)
      .default([]),
  })
  .strict();
export type OrvletMemoryReviewResult = z.infer<typeof orvletMemoryReviewResultSchema>;

export const orvletMemoryRevisionSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("edit"),
      name: memoryNameSchema,
      description: z.string().trim().min(1).max(300).optional(),
      body: z.string().trim().min(1).max(16_000).optional(),
    })
    .strict(),
  z.object({ action: z.literal("delete"), names: z.array(memoryNameSchema).min(1).max(200) }).strict(),
  z
    .object({
      action: z.literal("exclude"),
      exclusion: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("phrase"), phrase: z.string().trim().min(2).max(100) }).strict(),
        z.object({ kind: z.literal("task"), taskId: z.string().trim().min(1).max(200) }).strict(),
      ]),
    })
    .strict(),
  z.object({ action: z.literal("removeExclusion"), exclusionId: z.string().regex(/^[a-f0-9]{12}$/u) }).strict(),
  z.object({ action: z.literal("restore"), name: memoryNameSchema }).strict(),
  // Row 1765 (specs/memory-sensitive-topics.md): the "Include sensitive topics" setting. Turning it
  // off removes every sensitive memory; `reviewSensitive` marks sensitive-save notices as reviewed.
  z.object({ action: z.literal("setIncludeSensitive"), enabled: z.boolean() }).strict(),
  z
    .object({
      action: z.literal("reviewSensitive"),
      ids: z.union([z.literal("all"), z.array(z.string().regex(/^[a-f0-9]{12}$/u)).min(1).max(200)]),
    })
    .strict(),
  // Row 1878 (specs/memory-import-export.md): entries the user accepted from an imported export.
  z
    .object({
      action: z.literal("importMemories"),
      entries: z
        .array(
          z
            .object({
              description: z.string().trim().min(1).max(300),
              content: z.string().trim().min(1).max(16_000),
              type: z.enum(["user", "feedback", "project", "reference"]).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(100),
    })
    .strict(),
  // Row 1714 (specs/review-feedback-memory.md): the user chose to keep these resolved review comments.
  z
    .object({
      action: z.literal("retainReviewFeedback"),
      bindings: z.array(reviewFeedbackBindingSchema).min(1).max(REVIEW_FEEDBACK_MAX_COMMENTS),
    })
    .strict(),
]);
export type OrvletMemoryRevision = z.infer<typeof orvletMemoryRevisionSchema>;

export const orvletMemoryReviseParamsSchema = z.object({ folderId: folderIdSchema, revision: orvletMemoryRevisionSchema }).strict();
export type OrvletMemoryReviseParams = z.infer<typeof orvletMemoryReviseParamsSchema>;

export const orvletMemoryReviseResultSchema = z
  .object({ message: z.string().max(4000), revision: z.number().int().nonnegative() })
  .strict();
export type OrvletMemoryReviseResult = z.infer<typeof orvletMemoryReviseResultSchema>;

export const orvletMemorySourcesDeletedParamsSchema = z
  .object({
    workspacePath: z.string().min(1).max(4096),
    workspaceIdentity: z.string().trim().min(1).max(4096).optional(),
    taskIds: z.array(z.string().trim().min(1).max(200)).min(1).max(500),
  })
  .strict();
export type OrvletMemorySourcesDeletedParams = z.infer<typeof orvletMemorySourcesDeletedParamsSchema>;

export const orvletMemorySourcesDeletedResultSchema = z
  .object({ hidden: z.array(z.string().max(128)).max(5000), revision: z.number().int().nonnegative() })
  .strict();
export type OrvletMemorySourcesDeletedResult = z.infer<typeof orvletMemorySourcesDeletedResultSchema>;

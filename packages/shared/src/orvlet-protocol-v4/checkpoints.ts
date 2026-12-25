// Checkpoint tree queries and the restore command (specs/checkpoints.md).
// Read-only queries: stateless and safe to resend after a timeout. The command is a CAS command
// admitted through the session CommandInbox like every other conversation command.
import { z } from "zod";

export const CHECKPOINT_RESTORE_MODES = ["both", "files", "conversation"] as const;
export const checkpointRestoreModeSchema = z.enum(CHECKPOINT_RESTORE_MODES);
export type CheckpointRestoreMode = z.infer<typeof checkpointRestoreModeSchema>;

export const checkpointExternalEditChoiceSchema = z.enum(["keep", "overwrite"]);
export type CheckpointExternalEditChoice = z.infer<typeof checkpointExternalEditChoiceSchema>;

/** `start`, `turn:<userMessageId>`, `step:<checkpointId>`, `restore:<restoreId>` or `compaction:<boundaryId>`. */
export const checkpointIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^(start|(turn|step|restore|compaction):[^\s]+)$/);

const checkpointTreeFileSchema = z
  .object({
    path: z.string().min(1),
    additions: z.number().int().nonnegative().optional(),
    deletions: z.number().int().nonnegative().optional(),
  })
  .strict();
export type CheckpointTreeFile = z.infer<typeof checkpointTreeFileSchema>;

export const checkpointTreeItemSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("start"), id: z.literal("start"), depth: z.literal(0) }).strict(),
  z
    .object({
      kind: z.literal("turn"),
      id: z.string().min(1),
      depth: z.literal(0),
      turnIndex: z.number().int().positive(),
      preview: z.string(),
      createdAt: z.number(),
      files: z.array(checkpointTreeFileSchema),
      unreadableFileCount: z.number().int().nonnegative(),
      latest: z.boolean(),
      // Row 3408: the turn's message ids; tool-call rows match by assistantResponseId.
      messageIds: z.array(z.string().min(1)).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("step"),
      id: z.string().min(1),
      depth: z.literal(1),
      turnIndex: z.number().int().positive(),
      stepIndex: z.number().int().positive(),
      createdAt: z.number(),
      toolNames: z.array(z.string()),
      files: z.array(checkpointTreeFileSchema),
      unreadableFileCount: z.number().int().nonnegative(),
      // Row 3408: the step's assistant message id(s).
      messageIds: z.array(z.string().min(1)).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("branch"),
      id: z.string().min(1),
      depth: z.literal(1),
      restoredAt: z.number(),
      targetId: z.string().min(1),
      mode: checkpointRestoreModeSchema,
      undoneTurns: z.array(
        z.object({ turnIndex: z.number().int().positive(), preview: z.string() }).strict(),
      ),
      files: z.array(checkpointTreeFileSchema),
      conversationChanged: z.boolean(),
      redoOf: z.string().min(1).optional(),
    })
    .strict(),
  // The full conversation just before a context compaction (specs/checkpoints.md, "Before a compaction").
  z
    .object({
      kind: z.literal("compaction"),
      id: z.string().min(1),
      depth: z.literal(1),
      createdAt: z.number(),
      automatic: z.boolean(),
      tokensBefore: z.number().int().nonnegative().optional(),
      tokensAfter: z.number().int().nonnegative().optional(),
      restoresToTurnIndex: z.number().int().positive().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("fork"),
      id: z.string().min(1),
      depth: z.literal(1),
      sessionId: z.string().min(1),
      title: z.string(),
      createdAt: z.number(),
    })
    .strict(),
]);
export type CheckpointTreeItem = z.infer<typeof checkpointTreeItemSchema>;

export const v4ConversationCheckpointsParamsSchema = z
  .object({ sessionId: z.string().min(1) })
  .strict();
export type V4ConversationCheckpointsParams = z.infer<typeof v4ConversationCheckpointsParamsSchema>;

export const v4ConversationCheckpointsResultSchema = z
  .object({
    items: z.array(checkpointTreeItemSchema),
    forkedFrom: z.object({ sessionId: z.string().min(1), title: z.string() }).strict().optional(),
    running: z.boolean(),
    // Row 3136: the provider/runtime can restore an earlier conversation state. Optional so an
    // older host's successful reply still validates; absent means the query itself is the capability.
    canRewindConversation: z.boolean().optional(),
  })
  .strict();
export type V4ConversationCheckpointsResult = z.infer<typeof v4ConversationCheckpointsResultSchema>;

export const CHECKPOINT_MODE_UNAVAILABLE_REASONS = [
  "conversationInsideTurn",
  "conversationUnchanged",
  "conversationNotChangedByRestore",
  "conversationEditedLater",
  "conversationUnavailable",
  "filesUnchanged",
  "filesUnreadable",
  "compactionConversationOnly",
] as const;

const checkpointModeAvailabilitySchema = z
  .object({
    available: z.boolean(),
    reason: z.enum(CHECKPOINT_MODE_UNAVAILABLE_REASONS).optional(),
  })
  .strict();

const checkpointDiffHunkSchema = z
  .object({
    oldStart: z.number(),
    oldLines: z.number(),
    newStart: z.number(),
    newLines: z.number(),
    lines: z.array(z.string()),
  })
  .strict();

export const CHECKPOINT_FILE_STATUSES = [
  "restore",
  "create",
  "delete",
  "unchanged",
  "externalEdit",
  "unreadable",
] as const;
export type CheckpointFileStatus = (typeof CHECKPOINT_FILE_STATUSES)[number];

export const checkpointRestorePreviewSchema = z
  .object({
    checkpointId: z.string().min(1),
    modes: z
      .object({
        both: checkpointModeAvailabilitySchema,
        files: checkpointModeAvailabilitySchema,
        conversation: checkpointModeAvailabilitySchema,
      })
      .strict(),
    conversation: z
      .object({
        changed: z.boolean(),
        removedTurnCount: z.number().int().nonnegative(),
        restoredTurnCount: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
    files: z.array(
      z
        .object({
          path: z.string().min(1),
          status: z.enum(CHECKPOINT_FILE_STATUSES),
          message: z.string().optional(),
          additions: z.number().int().nonnegative(),
          deletions: z.number().int().nonnegative(),
          hunks: z.array(checkpointDiffHunkSchema),
          diffOmitted: z.boolean(),
        })
        .strict(),
    ),
    notTracked: z.array(
      z.object({ path: z.string().min(1), toolNames: z.array(z.string()) }).strict(),
    ),
    externalEditCount: z.number().int().nonnegative(),
  })
  .strict();
export type CheckpointRestorePreview = z.infer<typeof checkpointRestorePreviewSchema>;

export const v4ConversationCheckpointRestorePreviewParamsSchema = z
  .object({ sessionId: z.string().min(1), checkpointId: checkpointIdSchema })
  .strict();
export type V4ConversationCheckpointRestorePreviewParams = z.infer<
  typeof v4ConversationCheckpointRestorePreviewParamsSchema
>;

export const v4ConversationCheckpointRestorePreviewResultSchema = checkpointRestorePreviewSchema;
export type V4ConversationCheckpointRestorePreviewResult = CheckpointRestorePreview;

// Row 3408 (specs/trajectory-time-travel-row3408.md): the content of every agent-tracked path at a
// checkpoint. Read-only, stateless and safe to resend after a timeout.
export const v4ConversationCheckpointFileStateParamsSchema = z
  .object({ sessionId: z.string().min(1), checkpointId: checkpointIdSchema })
  .strict();
export type V4ConversationCheckpointFileStateParams = z.infer<
  typeof v4ConversationCheckpointFileStateParamsSchema
>;

export const v4ConversationCheckpointFileStateResultSchema = z
  .object({
    checkpointId: z.string().min(1),
    files: z.array(
      z
        .object({
          path: z.string().min(1),
          content: z.string().nullable().optional(),
          omitted: z.enum(["unrecorded", "tooLarge", "binary"]).optional(),
        })
        .strict(),
    ),
    notTracked: z.array(
      z.object({ path: z.string().min(1), toolNames: z.array(z.string()) }).strict(),
    ),
    unreadable: z.array(z.object({ id: z.string().min(1), message: z.string() }).strict()),
    // Git step checkpoint of the point (round 2); absent from older Hosts.
    git: z
      .object({
        commit: z.string().regex(/^[0-9a-f]{40,64}$/u),
        head: z.string().regex(/^[0-9a-f]{40,64}$/u).nullable(),
        // Orvlet's checkpoint store holding the commit (absent for first-format records).
        store: z.string().min(1).max(4096).optional(),
        skippedFiles: z.array(z.string()),
        // Untracked files never stored because their names say they hold credentials.
        skippedCredentialFiles: z.array(z.string()).optional(),
        truncatedPaths: z.number().int().nonnegative(),
      })
      .strict()
      .nullable()
      .optional(),
    gitUnavailable: z.enum(["notGit", "notRecorded", "failed", "off", "gone"]).optional(),
  })
  .strict();
export type V4ConversationCheckpointFileStateResult = z.infer<
  typeof v4ConversationCheckpointFileStateResultSchema
>;

export const restoreCheckpointPayloadSchema = z
  .object({
    checkpointId: checkpointIdSchema,
    mode: checkpointRestoreModeSchema,
    externalEdits: checkpointExternalEditChoiceSchema.optional(),
  })
  .strict();

export const CHECKPOINT_RESTORE_BLOCK_REASONS = [
  "checkpointNotFound",
  "modeUnavailable",
  "externalEdits",
  "unreadableFiles",
  "running",
  "writeFailed",
] as const;
export type CheckpointRestoreBlockReason = (typeof CHECKPOINT_RESTORE_BLOCK_REASONS)[number];

export const restoreCheckpointResultSchema = z
  .object({
    type: z.literal("restoreCheckpoint"),
    disposition: z.enum(["restored", "blocked"]),
    restoreId: z.string().min(1).optional(),
    reason: z.enum(CHECKPOINT_RESTORE_BLOCK_REASONS).optional(),
    conversationChanged: z.boolean().optional(),
    writtenFileCount: z.number().int().nonnegative().optional(),
    preview: checkpointRestorePreviewSchema.optional(),
    response: z.string(),
  })
  .strict();
export type RestoreCheckpointResult = z.infer<typeof restoreCheckpointResultSchema>;

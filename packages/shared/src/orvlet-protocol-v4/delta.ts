// ConversationDelta: five operations, a closed set.
// No row.inserted (insert in the middle), no row.moved, no field-level JSON patch —
// For any structural change this model cannot express, the server always does a snapshot resync, deliberately minimizing the client error surface.
import { z } from "zod";
import { streamablePathSchema } from "./core.js";
import { conversationRowSchema, tokenMetricsSchema } from "./rows.js";
import { sharedContextImportStateSchema } from "./shared-context-import.js";
import {
  backgroundWorkSummarySchema,
  commandStateSummarySchema,
  goalStateSchema,
  inputRoutingSchema,
  pendingInteractionSchema,
  planStateSchema,
  queueStateSchema,
  sessionActionAvailabilitySchema,
  sessionConfigStateSchema,
  sessionControlSchema,
  sessionMetaStateSchema,
  sessionModelTransitionSchema,
  sessionUsageStateSchema,
  subagentProjectionStateSchema,
  turnInterruptionStateSchema,
  transcriptSaveStateSchema,
  workspaceHookAdmissionStateSchema,
} from "./snapshot.js";
import { workflowRunsStateSchema } from "./workflow-runs.js";

// StatePatch: full replacement (Object.assign); the key set is closed, keys are never deep-merged.
export const statePatchSchema = z.object({
  revision: z.number().optional(),
  control: sessionControlSchema.optional(),
  sharedContextImport: sharedContextImportStateSchema.optional(),
  availability: sessionActionAvailabilitySchema.optional(),
  inputRouting: inputRoutingSchema.optional(),
  meta: sessionMetaStateSchema.optional(),
  config: sessionConfigStateSchema.optional(),
  modelTransition: sessionModelTransitionSchema.nullable().optional(),
  usage: sessionUsageStateSchema.optional(),
  queue: queueStateSchema.optional(),
  pendingInteractions: z.array(pendingInteractionSchema).optional(),
  pendingCommands: z.array(commandStateSummarySchema).optional(),
  backgroundWorks: z.array(backgroundWorkSummarySchema).optional(),
  subagents: subagentProjectionStateSchema.optional(),
  // workflow run real-time operating mode. The container itself is not strict, so the old desktop receiving this new key will only **remove a key**,
  // to keep the rest of the patch's keys — that's exactly why it doesn't need any version sliding defense.
  workflowRuns: workflowRunsStateSchema.optional(),
  goal: goalStateSchema.nullable().optional(),
  plan: planStateSchema.nullable().optional(),
  // Soft gate forbidden: null = pending clear to zero (message disappears); object = update review status.
  workspaceHookAdmission: workspaceHookAdmissionStateSchema.nullable().optional(),
  // Interrupted turn (specs/interrupted-turns.md): null = none.
  interruption: turnInterruptionStateSchema.nullable().optional(),
  transcriptSave: transcriptSaveStateSchema.nullable().optional(),
});
export type StatePatch = z.infer<typeof statePatchSchema>;

export const conversationDeltaSchema = z.discriminatedUnion("op", [
  // Added to the end ( 99%).
  z.object({ op: z.literal("row.appended"), row: conversationRowSchema }),
  // Full replacement by rowId (state machine migration)
  z.object({ op: z.literal("row.upserted"), row: conversationRowSchema }),
  // Remove the row and all after it (edit/retry operates on the client for all loaded collections with rowId >= fromRowId).
  z.object({ op: z.literal("row.removed"), fromRowId: z.number() }),
  // Stream text append. Only allowed on Stream rows (guaranteed by the server, client can assert).
  z.object({
    op: z.literal("row.delta"),
    rowId: z.number(),
    path: streamablePathSchema,
    append: z.string(),
    tokenMetrics: tokenMetricsSchema.optional(),
  }),
  z.object({ op: z.literal("state.updated"), patch: statePatchSchema }),
]);
export type ConversationDelta = z.infer<typeof conversationDeltaSchema>;

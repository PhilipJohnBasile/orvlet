// ============================================================
// Workflow row data (the turnHeader / userInput members of rows.ts).
// ============================================================
// Extracted from rows.ts: notification manifest, result attribution, and direct-start schemas in three sections, so rows.ts can get past the
// max-lines limit (same precedent as create-workflow-display.ts — the character-level schema is a single module).
// The name is unchanged: rows.ts re-exports it again; both the @orvlet/shared barrel and relative imports remain as before.

import { z } from "zod";
import { toolCallCreateWorkflowDisplaySchema } from "./create-workflow-display.js";
import { WORKFLOW_RUNS_LIMITS } from "./workflow-runs.js";

// Structured payload of the workflow notification.
// The launch side is locked down with boundaries; reverse-parsing the notification text from the model-side turnHeader row is prohibited.
// Defer to the protocol + snapshot and report truthfully (resultTruncated / count≠shown ⇒ the preview is local).
// The full-volume run id is deliberately not carried across rounds (one round at a time); the manifest does not hold it per batch.
export const workflowNotificationMetaSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("terminal"),
    status: z.enum(["completed", "errored", "stopped"]),
    // `status === "stopped"` just indicates presence.
    stopReason: z.enum(["user", "model", "provider", "interrupted", "superseded"]).optional(),
    summary: z.string().min(1).max(500),
    result: z.string().max(4000).optional(),
    resultForm: z.enum(["prose", "json"]).optional(),
    resultTruncated: z.literal(true).optional(),
    error: z.string().max(2000).optional(),
    reports: z
      .object({
        count: z.number().int().nonnegative(),
        shown: z.number().int().nonnegative(),
        preview: z.array(z.string().max(500)).max(8),
      })
      .optional(),
    // Payload of the user's product chips.
    // ⚠ Terminology: here artifact refers to the product published to the user by the `artifact.*` script, in the same payload.
    // `result` (the script's top-level return value; internally the engine also calls it artifact) does not matter.
    // Only fields that carry chip can be rendered below: byte count / number of points visible on the page; chip is not passed upward.
    // The upper world 8, Out of (including filtering of the type) artifactsTruncated; title of 120 and
    // ARTIFACT_CAPS.maxTitleLength The same value, the launch side is cut.
    // Exceptions are the delivery (`primary`)It also carries `description`(≤ 500, same ARTIFACT_CAPS), because
    // Complete the card to paint it into a line of text delivery, cold transcript Only this load can be read. list primary in front.
    artifacts: z
      .array(
        z.object({
          id: z.string().min(1).max(64),
          kind: z.enum(["file", "markdown", "chart", "table", "metrics", "board"]),
          title: z.string().max(120).optional(),
          version: z.number().int().positive(),
          contentType: z.string().max(255).optional(),
          primary: z.literal(true).optional(),
          description: z.string().max(500).optional(),
        }),
      )
      .max(8)
      .optional(),
    artifactsTruncated: z.literal(true).optional(),
    durationMs: z.number().nonnegative().optional(),
  }),
  z.object({
    kind: z.literal("escalation"),
    qid: z.string().min(1),
    actor: z.string().min(1),
    question: z.string().min(1).max(4000),
    context: z.string().max(4000).optional(),
    askedAt: z.number().optional(),
  }),
  // run Level stagnation: each stall Part one, not a final.
  z.object({
    kind: z.literal("stall"),
    sinceMs: z.number().int().nonnegative(),
    reason: z.string().max(64).optional(),
    cap: z.number().int().nonnegative().optional(),
  }),
]);
export type WorkflowNotificationMeta = z.infer<typeof workflowNotificationMetaSchema>;

export const backgroundResultOriginMetaSchema = z.object({
  // Three values and contracts of BackgroundResultOriginMeta Keep synchronized.
  // "workflow" is dynamic-workflow run (workId ≡ runId), Repeat the entire backboard notification pipeline.
  backgroundSource: z.enum(["bash", "subagent", "workflow"]),
  workId: z.string().min(1),
  title: z.string().min(1),
  // only when backgroundSource === "workflow" The single notification is present on the wheel; zod to the unknown key,
  // This is not the whole link quiet — this field is manifest the only source of data rendering.
  workflowNotification: workflowNotificationMetaSchema.optional(),
});
export type BackgroundResultOriginMeta = z.infer<typeof backgroundResultOriginMetaSchema>;

// Directly launched workflow turn metadata.
// When starting a stored workflow from the UI launcher into a session, the agent creates a control-only turn.
// Both turnHeader and userInput carry origin: "workflowLaunch" along with this metadata.
// Retains same shape whether restored from cold message history or streamed live via TurnStarted payload.
const workflowSubagentModelTextSchema = z
  .string()
  .min(1)
  .max(WORKFLOW_RUNS_LIMITS.maxSubagentModelLength);

// Workflow settings amendment metadata: records setting diffs when adjusting a run
// from the run details panel (e.g. subagentModel, maxConcurrency, host concurrency ceiling).
export const workflowSettingsAmendMetaSchema = z.object({
  predecessorRunId: z.string().min(1).max(128),
  subagentModel: z
    .object({
      from: workflowSubagentModelTextSchema.optional(),
      to: workflowSubagentModelTextSchema.optional(),
    })
    .optional(),
  maxConcurrency: z
    .object({
      from: z.number().int().positive().optional(),
      to: z.number().int().positive().optional(),
    })
    .optional(),
  ceiling: z.number().int().positive().optional(),
});
export type WorkflowSettingsAmendMeta = z.infer<typeof workflowSettingsAmendMetaSchema>;

export const workflowLaunchMetaSchema = z.object({
  // runId matches workId for linking across cards, cancel/resume operations, and side panes.
  runId: z.string().min(1).max(128),
  // launch-<uuid> synthetic tool call identifier.
  toolCallId: z.string().min(1).max(128),
  // Workflow name analyzed from script or workflow definition.
  name: z.string().min(1).max(200).optional(),
  // Scope of the workflow (project or global).
  scope: z.enum(["project", "global"]).optional(),
  // Path to the saved workflow file on disk.
  path: z.string().min(1).max(1024).optional(),
  // Arguments passed to the workflow launch.
  args: z
    .record(z.string(), z.unknown())
    .refine((value) => JSON.stringify(value).length <= 4096, {
      message: "workflowLaunch.args JSON must be ≤ 4096 bytes",
    })
    .optional(),
  // Description displayed on the launch card.
  description: z.string().max(500).optional(),
  // Compiled display metadata (causality graph and diagnostics).
  display: toolCallCreateWorkflowDisplaySchema.optional(),
  // Workflow script content executed by this run.
  script: z.string().max(256_000).optional(),
  // Amendment metadata if this run modified settings of a predecessor run.
  amend: workflowSettingsAmendMetaSchema.optional(),
});
export type WorkflowLaunchMeta = z.infer<typeof workflowLaunchMetaSchema>;

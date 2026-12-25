// ============================================================
// amendWorkflowRunSettings: change the two settings of one run from the GUI
// ============================================================
// Split from command.ts (max-lines disabled): the payload, accepted result, and rejection vocabulary are all in these three sections,
// Bootstrap cast fault codes and UI review document; both sides share this dictionary to avoid drift.

import { z } from "zod";
import { WORKFLOW_RUNS_LIMITS } from "./workflow-runs.js";

/**
 * Same tri-state rule for the two settings guard fields: Ignore = inherit, `null` = reset to the default (session model) / agent limit,
 * Value = set. The GUI sends it only when the user has changed it; baseRevision is the same as for cancelBackgroundWork /
 * resumeWorkflowRun (revision on the `workflowRuns` row).
 */
export const amendWorkflowRunSettingsPayloadSchema = z.object({
  /** ≡ runId; cancellation and resume share the same identity equation. */
  workId: z.string(),
  /** Standard format `providerId/modelId[$level]`; `null` = the subagent falls back to the session model. */
  subagentModel: z
    .string()
    .min(1)
    .max(WORKFLOW_RUNS_LIMITS.maxSubagentModelLength)
    .nullable()
    .optional(),
  /** the subagent limit at the same time; `null` = remove this run's own limit (fall back to the local top-level limit). On the agent side range `[1, cap]`. */
  maxConcurrency: z.number().int().min(1).nullable().optional(),
});
export type AmendWorkflowRunSettingsPayload = z.infer<typeof amendWorkflowRunSettingsPayloadSchema>;

/**
 * Accepted ACK result. `runId` / `toolCallId` identify the **new** run (toolCallId = `settings-<uuid>`,
 * linking the run card and details page); `supersededRunId` is present only when the old run is still in flight and this change stops it.
 */
export const amendWorkflowRunSettingsResultSchema = z.object({
  type: z.literal("amendWorkflowRunSettings"),
  runId: z.string().min(1),
  toolCallId: z.string().min(1),
  supersededRunId: z.string().min(1).optional(),
});

/**
 * All rejection occurs before anything is stopped or newly built:
 * not_found / not_configurable / unchanged / script_missing / model_unavailable / compile_failed
 * are checked in their own order; missing_boundaries is the pre-check port, start_failed if the port is missing or wrong.
 */
export const workflowRunSettingsRejectionReasonSchema = z.enum([
  "not_found",
  "not_configurable",
  "unchanged",
  "script_missing",
  "model_unavailable",
  "compile_failed",
  "missing_boundaries",
  "start_failed",
]);
export type WorkflowRunSettingsRejectionReason = z.infer<
  typeof workflowRunSettingsRejectionReasonSchema
>;

/** Full fault code = the preview + reason; same as workflowRunResumeRejected. */
export const WORKFLOW_RUN_SETTINGS_REJECTED_FAULT_PREFIX =
  "fault.command.workflowRunSettingsRejected." as const;

import { resolveExecutionState } from "./execution-state.js";
import { z } from "zod";
import { modelSelectionSchema } from "./model-selection.js";
import { orvletTaskModeSchema } from "./orvlet-task-mode-schema.js";
import { outputSchemaProblem } from "./run-output.js";

export const scheduledTaskReservationSchema = z.object({
  automationId: z.string().min(1), instanceId: z.string().min(1),
  taskId: z.string().min(1), taskReservationId: z.string().min(1),
  workspaceKey: z.string().min(1), workspacePath: z.string().min(1),
  workspaceIdentity: z.string().optional(), remoteSessionId: z.string().min(1).optional(),
  allowCreate: z.boolean(),
}).strict();
export type ScheduledTaskReservation = z.infer<typeof scheduledTaskReservationSchema>;
export const scheduledOutputSchema = z.record(z.string(), z.unknown()).superRefine((value, ctx) => {
  const problem = outputSchemaProblem(value);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});

export const scheduledRunOperationSchema = z.object({
  operationId: z.string().min(1), revision: z.string().min(1),
  promptCommandId: z.string().min(1), reservation: scheduledTaskReservationSchema,
  prompt: z.string(), modelSelection: modelSelectionSchema, mode: orvletTaskModeSchema.optional(),
  contextMode: z.enum(["one-continuing-task", "fresh-provider-session-every-run-in-one-task"]),
  outputSchema: scheduledOutputSchema.optional(),
}).strict();
export type ScheduledRunOperation = z.infer<typeof scheduledRunOperationSchema>;
export type ScheduledOperationPhase = "reserved" | "admitting" | "accepted" | "rejected";
export interface ScheduledOperationRecord { operation: ScheduledRunOperation; phase: ScheduledOperationPhase }
export type ScheduledAdmission = "accepted" | "rejected" | "unknown";

/** The exact submission state used by both the Host and the admitting session owner. */
export function scheduledSubmissionState(mode: ScheduledRunOperation["mode"]) {
  const state=resolveExecutionState({mode:mode==="autoEdit"?"build":mode});
  return {...state,mode:state.mode==="auto"?"build" as const:state.mode};
}
export const scheduledAdmissionReceiptSchema = z.object({
  operation: scheduledRunOperationSchema,
  disposition: z.enum(["accepted","rejected"]),
}).strict();

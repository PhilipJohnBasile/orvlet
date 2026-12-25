import { z } from "zod";

/** Ordered, user-confirmed checkpoints for code workers (`specs/lead-worker-orchestration.md`). */
export const APP_CONTROL_WORKFLOW_GATES = ["review", "fix", "tests", "ledger", "merge_to_main"] as const;
export type AppControlWorkflowGate = (typeof APP_CONTROL_WORKFLOW_GATES)[number];

export const APP_CONTROL_WORKFLOW_EVIDENCE_LIMIT = 1_200;
export const APP_CONTROL_WORKFLOW_REQUEST_ID_LIMIT = 256;

export const appControlWorkflowGateRecordSchema = z
  .object({
    gate: z.enum(APP_CONTROL_WORKFLOW_GATES),
    result: z.enum(["passed", "not_required", "changes_requested"]),
    evidence: z.string().trim().min(1).max(APP_CONTROL_WORKFLOW_EVIDENCE_LIMIT),
    requestId: z.string().trim().min(1).max(APP_CONTROL_WORKFLOW_REQUEST_ID_LIMIT),
    verifiedAt: z.number().int().nonnegative(),
  })
  .strict();

export const appControlWorkerWorkflowSchema = z
  .object({
    version: z.literal(1),
    records: z.array(appControlWorkflowGateRecordSchema).max(APP_CONTROL_WORKFLOW_GATES.length),
  })
  .strict()
  .superRefine((workflow, context) => {
    const seen = new Set<AppControlWorkflowGate>();
    const requestIds = new Set<string>();
    for (const [index, record] of workflow.records.entries()) {
      if (seen.has(record.gate)) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["records", index, "gate"], message: "Gate is already recorded." });
      }
      seen.add(record.gate);
      if (requestIds.has(record.requestId)) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["records", index, "requestId"], message: "Request id is already recorded." });
      }
      requestIds.add(record.requestId);
      const expected = APP_CONTROL_WORKFLOW_GATES[index];
      if (record.gate !== expected) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["records", index, "gate"], message: "Gates must be recorded in order." });
      }
      if (record.gate === "review" && record.result === "not_required") {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["records", index, "result"], message: "Review is required." });
      }
      if (record.gate !== "fix" && record.result === "not_required") {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["records", index, "result"], message: "Only fix may be marked not required." });
      }
      if (record.gate !== "review" && record.result === "changes_requested") {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["records", index, "result"], message: "Only review can request changes." });
      }
      if (record.gate === "fix" && record.result === "not_required" && workflow.records[0]?.result !== "passed") {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["records", index, "result"], message: "Fix cannot be skipped when review requested changes." });
      }
    }
  });

export type AppControlWorkerWorkflow = z.infer<typeof appControlWorkerWorkflowSchema>;
export type AppControlWorkflowGateRecord = z.infer<typeof appControlWorkflowGateRecordSchema>;

export function createAppControlWorkerWorkflow(): AppControlWorkerWorkflow {
  return { version: 1, records: [] };
}

export function nextAppControlWorkflowGate(
  workflow: AppControlWorkerWorkflow,
): AppControlWorkflowGate | null {
  return APP_CONTROL_WORKFLOW_GATES[workflow.records.length] ?? null;
}

/** Append exactly the next gate; callers persist the returned value under the task-index write owner. */
export function appendAppControlWorkflowGate(
  workflow: AppControlWorkerWorkflow,
  input: AppControlWorkflowGateRecord,
): AppControlWorkerWorkflow {
  const normalizedEvidence = input.evidence.trim();
  const normalizedInput = { ...input, evidence: normalizedEvidence, requestId: input.requestId.trim() };
  const replay = workflow.records.find((record) => record.requestId === normalizedInput.requestId);
  if (replay) {
    if (
      replay.gate === normalizedInput.gate &&
      replay.result === normalizedInput.result &&
      replay.evidence === normalizedInput.evidence
    ) {
      return workflow;
    }
    throw new Error("The workflow request id was already used with different gate data.");
  }
  const expected = nextAppControlWorkflowGate(workflow);
  if (!expected || normalizedInput.gate !== expected) {
    throw new Error(expected ? `The next workflow gate is ${expected}.` : "All workflow gates are already recorded.");
  }
  const candidate = appControlWorkerWorkflowSchema.parse({
    version: 1,
    records: [...workflow.records, normalizedInput],
  });
  return candidate;
}

export function isAppControlWorkerWorkflowResolved(
  workflow: AppControlWorkerWorkflow | undefined,
): boolean {
  return Boolean(workflow && workflow.records.length === APP_CONTROL_WORKFLOW_GATES.length);
}

export function canCompleteAppControlWorker(
  workflow: AppControlWorkerWorkflow | undefined,
  status: string | undefined,
): boolean {
  return isAppControlWorkerWorkflowResolved(workflow) && (status === "completed" || status === "error" || status === "stopped");
}

export function canArchiveAppControlWorker(
  _workflow: AppControlWorkerWorkflow | undefined,
  _completedAt: number | undefined,
  _status: string | undefined,
): boolean {
  // The operation is still a manually requested task action. Gate progress never locks it or
  // automatically archives a worker; callers separately check whether it is already archived.
  return true;
}

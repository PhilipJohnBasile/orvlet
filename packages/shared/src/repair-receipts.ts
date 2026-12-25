// Durable observed repair facts (specs/task-loops.md). History never resumes a run.
import { z } from "zod";

export const REPAIR_RECEIPT_ENTRY_TYPE = "runtime/repair_receipt";
export const REPAIR_OUTPUT_TAIL_CHARS = 4000;
const timestamp = z.number().int().nonnegative();
const text = z.string().max(REPAIR_OUTPUT_TAIL_CHARS);
const workspace = z.object({
  workspacePath: z.string().min(1),
  workspaceIdentity: z.string().trim().min(1).optional(),
  workspaceKey: z.string().min(1),
}).strict().superRefine((value, context) => {
  if (value.workspaceKey !== (value.workspaceIdentity?.trim() || value.workspacePath)) {
    context.addIssue({ code: "custom", message: "The repair workspace identity is not canonical." });
  }
});
export const repairSourceObservationSchema = z.object({
  observedAt: timestamp,
  revision: z.string().min(1).nullable(),
  dirty: z.boolean().nullable(),
  changes: z.array(z.object({ path: z.string(), status: z.string(), source: z.enum(["staged", "unstaged"]) }).strict()).max(1000),
  changesTruncated: z.boolean(),
  unavailable: z.array(z.string().min(1).max(500)).max(8),
  // Git status/HEAD are observations; they do not fingerprint untracked or dirty file bytes.
  sourceDigest: z.null(),
}).strict();
export const repairToolObservationSchema = z.object({
  shellPath: z.string().min(1),
  launchPath: z.string().min(1),
  shellDigest: z.null(),
  launchDigest: z.null(),
  commandToolsDigest: z.null(),
  unavailable: z.literal("The runner observes launch paths, not executable bytes or the command's resolved tools."),
}).strict();
export const repairStageObservationSchema = z.object({
  name: z.string().min(1).max(80),
  command: z.string().min(1).max(2000),
  status: z.enum(["passed", "failed", "timed-out", "not-run"]),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().nonnegative().nullable(),
  outputTail: text,
  stdoutTail: text.nullable(),
  stderrTail: text.nullable(),
  outputTruncated: z.boolean(),
  stdoutTruncated: z.boolean().nullable(),
  stderrTruncated: z.boolean().nullable(),
  tool: repairToolObservationSchema.nullable(),
}).strict().superRefine((value, context) => {
  const invalid = (message: string) => context.addIssue({ code: "custom", message });
  if (value.status === "passed" && value.exitCode !== 0) invalid("A passed repair stage requires exit code zero.");
  if (value.status === "failed" && value.exitCode === 0) invalid("A failed repair stage cannot claim exit code zero.");
  if (value.status === "not-run" && (value.exitCode !== null || value.durationMs !== null || value.outputTail !== "" ||
      value.stdoutTail !== null || value.stderrTail !== null || value.outputTruncated ||
      value.stdoutTruncated !== null || value.stderrTruncated !== null || value.tool !== null)) {
    invalid("An unrun repair stage cannot claim an execution observation.");
  }
  if (value.status !== "not-run" && value.durationMs === null) invalid("A run repair stage requires an observed duration.");
  if ((value.stdoutTail === null) !== (value.stdoutTruncated === null) ||
      (value.stderrTail === null) !== (value.stderrTruncated === null)) invalid("Separate output availability is inconsistent.");
});
export const repairOwnerSchema = z.object({
  logEpoch: z.string().min(1), branchGeneration: z.number().int().nonnegative(),
}).strict();
export const repairPromptOwnerSchema = repairOwnerSchema.extend({ runId: z.string().uuid() }).strict();
export const repairBoundaryQuerySchema = z.object({ sessionId: z.string().min(1), workspace }).strict();
export const repairBoundaryResultSchema = z.object({ owner: repairOwnerSchema, busy: z.boolean() }).strict();
export type RepairOwner = z.infer<typeof repairOwnerSchema>;
export type RepairPromptOwner = z.infer<typeof repairPromptOwnerSchema>;
export type RepairBoundaryQuery = z.infer<typeof repairBoundaryQuerySchema>;
export type RepairBoundaryResult = z.infer<typeof repairBoundaryResultSchema>;
const base = z.object({
  version: z.literal(1),
  id: z.string().min(1).max(500),
  runId: z.string().uuid(),
  sessionId: z.string().min(1).max(200),
  workspace,
  owner: repairOwnerSchema,
  observedAt: timestamp,
  iteration: z.number().int().min(0).max(50),
});
export const repairReceiptSchema = z.discriminatedUnion("kind", [
  base.extend({
    kind: z.literal("started"),
    prompt: z.string().min(1).max(20000),
    maxIterations: z.number().int().min(1).max(50),
    check: z.object({
      command: z.string().min(1).max(2000), timeoutMs: z.number().int().min(10000).max(3600000),
      stages: z.array(z.object({ name: z.string().min(1).max(80), command: z.string().min(1).max(2000) }).strict()).min(1).max(4),
    }).strict(),
  }).strict(),
  base.extend({
    kind: z.literal("checked"),
    phase: z.enum(["initial", "after-turn"]),
    sourceBefore: repairSourceObservationSchema,
    sourceAfter: repairSourceObservationSchema,
    stages: z.array(repairStageObservationSchema).min(1).max(4),
  }).strict(),
  base.extend({
    kind: z.literal("finished"),
    status: z.enum(["passed", "finished", "check-failed", "stopped", "failed"]),
    reason: z.string().min(1).max(2000),
  }).strict(),
]).superRefine((value, context) => {
  const suffix = value.kind === "checked" ? `checked:${value.iteration}` : value.kind;
  if (value.id !== repairReceiptId(value.sessionId, value.runId, suffix)) {
    context.addIssue({ code: "custom", message: "The repair receipt identity is not canonical." });
  }
  if ((value.kind === "started" || (value.kind === "checked" && value.phase === "initial")) && value.iteration !== 0) {
    context.addIssue({ code: "custom", message: "The initial repair receipt cannot claim an agent turn." });
  }
  if (value.kind === "checked" && value.phase === "after-turn" && value.iteration === 0) {
    context.addIssue({ code: "custom", message: "A later check requires an observed agent turn." });
  }
});
export type RepairReceipt = z.infer<typeof repairReceiptSchema>;
export type RepairSourceObservation = z.infer<typeof repairSourceObservationSchema>;
export type RepairStageObservation = z.infer<typeof repairStageObservationSchema>;
export type RepairToolObservation = z.infer<typeof repairToolObservationSchema>;
export function repairReceiptId(sessionId: string, runId: string, suffix: string): string {
  return `repair:${sessionId}:${runId}:${suffix}`;
}
export const repairHistoryQuerySchema = z.object({
  sessionId: z.string().min(1),
  workspace,
  limit: z.number().int().min(1).max(500).default(256),
}).strict();
export const repairHistoryResultSchema = z.object({ receipts: z.array(repairReceiptSchema).max(500), hasMore: z.boolean() }).strict();
export type RepairHistoryQuery = z.infer<typeof repairHistoryQuerySchema>;
export type RepairHistoryResult = z.infer<typeof repairHistoryResultSchema>;

/** Failure output is untrusted ordinary task content and grants no permissions. */
export function buildRepairFollowUp(prompt: string, receipt: Extract<RepairReceipt, { kind: "checked" }>): string {
  const failed = receipt.stages.find((stage) => stage.status !== "passed" && stage.status !== "not-run");
  if (!failed) throw new Error("A repair follow-up requires an observed failure.");
  return [
    prompt,
    `Verification failed (${receipt.phase === "initial" ? "before the first agent turn" : `after agent turn ${receipt.iteration}`}).`,
    `Stage: ${failed.name}`, `Command (unchanged): ${failed.command}`,
    `Exit code: ${failed.exitCode ?? "none"}${failed.status === "timed-out" ? " (timed out)" : ""}`,
    `stdout${failed.stdoutTruncated ? " (tail, truncated)" : ""}:`, failed.stdoutTail ?? "(separate stdout unavailable)",
    `stderr${failed.stderrTruncated ? " (tail, truncated)" : ""}:`, failed.stderrTail ?? "(separate stderr unavailable)",
    ...(failed.stdoutTail === null || failed.stderrTail === null ? ["Combined output tail:", failed.outputTail] : []),
    `Stage outcomes: ${receipt.stages.map((stage) => `${stage.name}: ${stage.status}`).join(", ")}`,
    // The check runs in the project folder; without naming it a model may write into the task's
    // scratch folder (specs/task-loops.md, "Repair from an observed failure").
    `The check runs in: ${receipt.workspace.workspacePath}. Make the fix there; files written elsewhere, such as this task's scratch folder, are not seen by the check.`,
    "Fix the cause within this task's current permissions. The exact verification runs again when your turn succeeds.",
  ].join("\n");
}

import { z } from "zod";

/**
 * Agent-driven training with approvals (row 2814, specs/model-studio-agent-row2814.md). The agent proposes a job with
 * `app_plan_training_job`; Main computes the plan (expected cost, success criteria, warnings) and signs it. The agent can
 * only start a job by passing that exact plan back to `app_start_training_job`, which always asks the user, showing the
 * plan, and which Main refuses unless the signature matches and the plan is fresh. Supported jobs: fine-tune, adapter
 * merge (soup) and MLX quantization.
 */
export const TRAINING_AGENT_PLAN_TTL_MS = 30 * 60_000;

const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/u);
const path = z.string().min(1).max(4096).startsWith("/");

export const trainingAgentJobSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("fine_tune"), model: z.string().min(1).max(2048), datasetPath: path, name, iterations: z.number().int().min(1).max(5000).default(100) }),
  z.strictObject({ kind: z.literal("merge_adapters"), adapterIds: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u)).min(2).max(4), weights: z.array(z.number().min(-1).max(2)).min(2).max(4), name }),
  z.strictObject({ kind: z.literal("quantize"), model: z.string().min(1).max(2048), name, bits: z.union([z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(6), z.literal(8)]) }),
]);
export type TrainingAgentJob = z.infer<typeof trainingAgentJobSchema>;

export const trainingAgentPlanSchema = z.strictObject({
  job: trainingAgentJobSchema,
  summary: z.string().max(600),
  expectedCost: z.strictObject({ seconds: z.number().nonnegative().optional(), memoryBytes: z.number().nonnegative().optional(), diskBytes: z.number().nonnegative().optional(), basis: z.string().max(200) }),
  successCriteria: z.array(z.string().min(1).max(300)).min(1).max(6),
  warnings: z.array(z.string().max(400)).max(6),
  issuedAt: z.number().int().positive(),
  /** HMAC-SHA256 (Main's per-run secret) over everything above; the agent cannot alter a plan without breaking it. */
  signature: z.string().regex(/^[0-9a-f]{64}$/u),
});
export type TrainingAgentPlan = z.infer<typeof trainingAgentPlanSchema>;

/** One object (a Host message union needs plain objects); `trainingAgentRequestProblem` checks which fields each action needs. */
export const hostTrainingAgentRequestSchema = z.strictObject({
  type: z.literal("training-agent-request"),
  requestId: z.string().uuid(),
  action: z.enum(["plan", "start"]),
  job: trainingAgentJobSchema.optional(),
  successCriteria: z.array(z.string().min(1).max(300)).min(1).max(6).optional(),
  plan: trainingAgentPlanSchema.optional(),
});
export type HostTrainingAgentRequest = z.infer<typeof hostTrainingAgentRequestSchema>;

export const hostTrainingAgentResultSchema = z.strictObject({
  type: z.literal("training-agent-result"),
  requestId: z.string().uuid(),
  ok: z.boolean(),
  error: z.string().max(2000).optional(),
  plan: trainingAgentPlanSchema.optional(),
  /** The training job (or adapter) the approved plan started. */
  started: z.strictObject({ kind: z.string().max(40), id: z.string().max(200), message: z.string().max(400) }).optional(),
});
export type HostTrainingAgentResult = z.infer<typeof hostTrainingAgentResultSchema>;

/** The text the user reads in the approval prompt. */
export function describeTrainingAgentPlan(plan: TrainingAgentPlan): string[] {
  const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  const cost = plan.expectedCost;
  const parts = [cost.seconds !== undefined ? `about ${cost.seconds < 90 ? `${Math.round(cost.seconds)} s` : `${(cost.seconds / 60).toFixed(1)} min`}` : undefined, cost.memoryBytes !== undefined ? `peak memory ${gib(cost.memoryBytes)}` : undefined, cost.diskBytes !== undefined ? `disk ${gib(cost.diskBytes)}` : undefined].filter(Boolean);
  return [plan.summary, `Expected cost: ${parts.join(", ") || "not estimated"} (${cost.basis}).`, ...plan.successCriteria.map((item) => `Success: ${item}`), ...plan.warnings.map((item) => `Warning: ${item}`)];
}

export function trainingAgentRequestProblem(request: HostTrainingAgentRequest): string | undefined {
  if (request.action === "plan") return request.job && request.successCriteria ? undefined : "A plan needs the job and its success criteria.";
  return request.plan ? undefined : "Starting needs the plan Main issued.";
}

/** "about 50 s, peak memory 4.0 GiB (basis)" for the approval prompt; tolerates a partial plan. */
export function trainingAgentCostText(cost: Partial<TrainingAgentPlan["expectedCost"]> | undefined): string {
  const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  const parts = [cost?.seconds !== undefined ? `about ${cost.seconds < 90 ? `${Math.round(cost.seconds)} s` : `${(cost.seconds / 60).toFixed(1)} min`}` : undefined, cost?.memoryBytes !== undefined ? `peak memory ${gib(cost.memoryBytes)}` : undefined, cost?.diskBytes !== undefined ? `disk ${gib(cost.diskBytes)}` : undefined].filter(Boolean);
  return `${parts.join(", ") || "not estimated"} (${cost?.basis ?? "no basis"})`;
}

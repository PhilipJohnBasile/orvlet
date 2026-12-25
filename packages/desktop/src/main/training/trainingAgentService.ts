/**
 * Main's side of agent-driven training (row 2814, specs/model-studio-agent-row2814.md): turns a proposed job into a signed
 * plan with its expected cost, and starts a job only from an unchanged, fresh plan that Main itself issued (the tool that
 * carries it always asks the user first). The agent never reaches the training supervisor any other way.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  presetHyperparameters,
  type TrainingRequest,
  type TrainingResult,
} from "@orvlet/shared/train-and-export";
import {
  TRAINING_AGENT_PLAN_TTL_MS,
  trainingAgentPlanSchema,
  trainingAgentRequestProblem,
  type HostTrainingAgentRequest,
  type HostTrainingAgentResult,
  type TrainingAgentJob,
  type TrainingAgentPlan,
} from "@orvlet/shared/training-agent";

type Handle = (request: TrainingRequest) => Promise<TrainingResult>;

const canonical = (plan: Omit<TrainingAgentPlan, "signature">): string => {
  const sort = (value: unknown): unknown =>
    Array.isArray(value) ? value.map(sort) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, sort(v)])) : value;
  return JSON.stringify(sort(plan));
};

export function createTrainingAgentService(options: { handle: Handle; now: () => number; models: () => Promise<readonly { id: string; sizeBytes: number }[]>; secret?: Buffer }) {
  const secret = options.secret ?? randomBytes(32);
  const sign = (plan: Omit<TrainingAgentPlan, "signature">) => createHmac("sha256", secret).update(canonical(plan)).digest("hex");

  const costOf = async (job: TrainingAgentJob): Promise<{ summary: string; expectedCost: TrainingAgentPlan["expectedCost"]; warnings: string[] }> => {
    if (job.kind === "fine_tune") {
      const hyperparameters = { ...presetHyperparameters("quick"), iterations: job.iterations, saveEvery: Math.max(1, Math.min(job.iterations, 50)), stepsPerEval: Math.max(1, Math.min(job.iterations, 25)) };
      const planned = await options.handle({ op: "planTraining", model: job.model, hyperparameters });
      if (!planned.ok || !planned.trainingPlan) throw new Error(planned.error ?? "The job cannot be planned on this Mac.");
      const plan = planned.trainingPlan;
      return {
        summary: `LoRA fine-tune of ${job.model} on ${job.datasetPath.split("/").at(-1)} for ${job.iterations} iterations, adapter "${job.name}".`,
        expectedCost: { seconds: plan.predictedTotalSeconds, memoryBytes: plan.predictedPeakBytes, basis: plan.throughputBasis === "measured-history" ? "calibrated from your earlier jobs on this Mac" : "rough default; no earlier job to calibrate from" },
        warnings: [...plan.warnings],
      };
    }
    const models = await options.models();
    if (job.kind === "quantize") {
      const size = models.find((model) => model.id === job.model)?.sizeBytes;
      if (size === undefined) throw new Error(`${job.model} is not a local model.`);
      return { summary: `${job.bits}-bit MLX quantization of ${job.model} as "${job.name}".`, expectedCost: { diskBytes: Math.round((size * job.bits) / 16), basis: "model size × bits ÷ 16" }, warnings: [] };
    }
    return { summary: `Weighted average of adapters ${job.adapterIds.join(", ")} (weights ${job.weights.join(", ")}) saved as "${job.name}".`, expectedCost: { basis: "a few seconds; the result is a small adapter" }, warnings: job.adapterIds.length === job.weights.length ? [] : ["The number of weights differs from the number of adapters."] };
  };

  return {
    async handle(request: HostTrainingAgentRequest): Promise<Omit<HostTrainingAgentResult, "type" | "requestId">> {
      try {
        const problem = trainingAgentRequestProblem(request);
        if (problem) return { ok: false, error: problem };
        if (request.action === "plan") {
          const job = request.job!;
          const cost = await costOf(job);
          const unsigned = { job, summary: cost.summary, expectedCost: cost.expectedCost, successCriteria: request.successCriteria!, warnings: cost.warnings, issuedAt: options.now() };
          return { ok: true, plan: trainingAgentPlanSchema.parse({ ...unsigned, signature: sign(unsigned) }) };
        }
        const { signature, ...unsigned } = request.plan!;
        const expected = Buffer.from(sign(unsigned), "hex");
        const given = Buffer.from(signature, "hex");
        if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, error: "This plan was not issued by Orvlet or was changed after it was issued. Plan the job again." };
        if (options.now() - unsigned.issuedAt > TRAINING_AGENT_PLAN_TTL_MS) return { ok: false, error: "This plan is more than 30 minutes old. Plan the job again." };
        const job = unsigned.job;
        let result: TrainingResult;
        if (job.kind === "fine_tune") {
          const hyperparameters = { ...presetHyperparameters("quick"), iterations: job.iterations, saveEvery: Math.max(1, Math.min(job.iterations, 50)), stepsPerEval: Math.max(1, Math.min(job.iterations, 25)) };
          result = await options.handle({ op: "startTraining", model: job.model, datasetPath: job.datasetPath, name: job.name, hyperparameters });
          return result.ok && result.jobId ? { ok: true, started: { kind: "fine_tune", id: result.jobId, message: `Started the fine-tune ${job.name} (job ${result.jobId}); progress shows in Settings → Model library → Train.` } } : { ok: false, error: result.error ?? "The job did not start." };
        }
        if (job.kind === "quantize") {
          result = await options.handle({ op: "quantizeMlx", model: job.model, name: job.name, bits: job.bits });
          return result.ok ? { ok: true, started: { kind: "quantize", id: job.name, message: `Started quantizing ${job.model} to ${job.bits}-bit as ${job.name}.` } } : { ok: false, error: result.error ?? "The job did not start." };
        }
        result = await options.handle({ op: "saveSoup", adapterIds: job.adapterIds, weights: job.weights, name: job.name });
        return result.ok ? { ok: true, started: { kind: "merge_adapters", id: result.soupAdapterId ?? job.name, message: `Saved the merged adapter ${result.soupAdapterId ?? job.name}.` } } : { ok: false, error: result.error ?? "The merge did not run." };
      } catch (error) {
        return { ok: false, error: (error instanceof Error ? error.message : String(error)).slice(0, 1900) };
      }
    },
  };
}

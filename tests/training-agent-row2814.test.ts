// Row 2814 (specs/model-studio-agent-row2814.md): Main signs a plan with its expected cost; only an unchanged, fresh plan
// starts a job; the host tool path refuses without it. No training runs: the supervisor is a recording stub.
import assert from "node:assert/strict";
import test from "node:test";
import { type TrainingRequest, type TrainingResult } from "../packages/shared/src/train-and-export/index.ts";
import { describeTrainingAgentPlan, TRAINING_AGENT_PLAN_TTL_MS, type TrainingAgentPlan } from "../packages/shared/src/training-agent.ts";
import { createTrainingAgentService } from "../packages/desktop/src/main/training/trainingAgentService.ts";
import { APP_CONTROL_TOOL_NAMES, appControlToolGroup } from "../packages/shared/src/app-control-tool-registry.ts";
import { appControlOperationSchema } from "../packages/shared/src/app-control.ts";

function harness() {
  const calls: TrainingRequest[] = [];
  let now = 1_000_000;
  const service = createTrainingAgentService({
    now: () => now,
    models: async () => [{ id: "orvlet/base", sizeBytes: 8 * 1024 ** 3 }],
    handle: async (request): Promise<TrainingResult> => {
      calls.push(request);
      if (request.op === "planTraining") return { ok: true, trainingPlan: { parameters: 1e8, predictedPeakBytes: 4 * 1024 ** 3, tokensPerStep: 512, predictedStepSeconds: 0.5, predictedTotalSeconds: 50, throughputBasis: "rough-default", tokensPerSecond: 1000, engineFootprintBytes: 0, fitsAlone: true, fitsWithEngine: true, warnings: ["rough default"] } };
      if (request.op === "startTraining") return { ok: true, jobId: "job-1" };
      if (request.op === "quantizeMlx") return { ok: true };
      if (request.op === "saveSoup") return { ok: true, soupAdapterId: request.name };
      return { ok: false, error: "unexpected" };
    },
  });
  return { service, calls, advance: (ms: number) => { now += ms; } };
}
const fineTune = { kind: "fine_tune" as const, model: "orvlet/base", datasetPath: "/data/train.jsonl", name: "support", iterations: 40 };
const plan = async (h: ReturnType<typeof harness>, job: object = fineTune) => (await h.service.handle({ type: "training-agent-request", requestId: "3d6f0c5e-2a3b-4c4d-8e9f-0123456789ab", action: "plan", job: job as never, successCriteria: ["held-out loss falls by 5%"] })).plan!;
const start = (h: ReturnType<typeof harness>, planned: TrainingAgentPlan) => h.service.handle({ type: "training-agent-request", requestId: "3d6f0c5e-2a3b-4c4d-8e9f-0123456789ab", action: "start", plan: planned });

test("planning shows the expected cost and success criteria and starts nothing", async () => {
  const h = harness();
  const planned = await plan(h);
  assert.equal(planned.expectedCost.seconds, 50);
  assert.equal(planned.expectedCost.memoryBytes, 4 * 1024 ** 3);
  assert.deepEqual(planned.successCriteria, ["held-out loss falls by 5%"]);
  assert.ok(describeTrainingAgentPlan(planned).some((line) => line.startsWith("Expected cost: about 50 s, peak memory 4.0 GiB")));
  assert.deepEqual(h.calls.map((c) => c.op), ["planTraining"], "no job started");
});

test("an unchanged, fresh plan starts exactly its job", async () => {
  const h = harness();
  const result = await start(h, await plan(h));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.started!.id, "job-1");
  const started = h.calls.find((c) => c.op === "startTraining")!;
  assert.equal(started.op === "startTraining" && started.name, "support");
  assert.equal(started.op === "startTraining" && started.hyperparameters.iterations, 40);
});

test("a plan the agent changed, forged, or let go stale is refused and nothing starts", async () => {
  const h = harness();
  const planned = await plan(h);
  for (const tampered of [{ ...planned, job: { ...fineTune, iterations: 5000 } }, { ...planned, expectedCost: { ...planned.expectedCost, seconds: 1 } }, { ...planned, signature: "0".repeat(64) }]) {
    const result = await start(h, tampered as TrainingAgentPlan);
    assert.equal(result.ok, false);
    assert.match(result.error!, /not issued by Orvlet or was changed/u);
  }
  h.advance(TRAINING_AGENT_PLAN_TTL_MS + 1);
  const stale = await start(h, planned);
  assert.match(stale.error!, /more than 30 minutes old/u);
  assert.equal(h.calls.filter((c) => c.op === "startTraining").length, 0);
  // Another Main (another secret) cannot honour this plan either.
  const other = harness();
  assert.equal((await start(other, planned)).ok, false);
});

test("quantize and merge jobs plan and start through the same gate", async () => {
  const h = harness();
  const quant = await plan(h, { kind: "quantize", model: "orvlet/base", name: "base-4bit", bits: 4 });
  assert.equal(quant.expectedCost.diskBytes, 2 * 1024 ** 3);
  assert.equal((await start(h, quant)).ok, true);
  const merge = await plan(h, { kind: "merge_adapters", adapterIds: ["a", "b"], weights: [0.5, 0.5], name: "mixed" });
  assert.equal((await start(h, merge)).started!.id, "mixed");
  assert.deepEqual(h.calls.map((c) => c.op), ["quantizeMlx", "saveSoup"]);
});

test("the tools exist, planning is read-only and starting is a tasks-group operation", () => {
  assert.equal(appControlToolGroup(APP_CONTROL_TOOL_NAMES.planTrainingJob), "read");
  assert.equal(appControlToolGroup(APP_CONTROL_TOOL_NAMES.startTrainingJob), "tasks");
  assert.equal(appControlOperationSchema.safeParse({ kind: "training_start", plan: { nope: true } }).success, false);
});

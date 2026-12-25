import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";
import type { SyntheticTrainingRecipeDraft } from "../packages/shared/src/train-and-export/syntheticRecipesV153Row1421.ts";

const recipe: SyntheticTrainingRecipeDraft = {
  title: "Supervisor-owned recipe",
  systemPrompt: "Write one original answer.",
  promptTemplate: "Answer {{seed}} at {{difficulty}} difficulty ({{sampleIndex}}).",
  difficulty: "medium",
  outputMapping: { format: "completions", promptField: "prompt", responseField: "completion" },
  temperature: 0.5,
  maxOutputTokens: 128,
};

function supervisor(dataRoot: string, generator: NonNullable<Parameters<typeof createTrainingSupervisor>[0]["syntheticGenerator"]>, syntheticVerifier?: Parameters<typeof createTrainingSupervisor>[0]["syntheticVerifier"]) {
  return createTrainingSupervisor({
    dataRoot,
    workerScript: "/unused/orvlet_train.py",
    converterScript: undefined,
    engineExecutable: null,
    env: {},
    logger: { info: () => undefined, warn: () => undefined },
    models: async () => [],
    modelsDirectory: async () => join(dataRoot, "models"),
    networkEnv: async () => ({}),
    totalMemoryBytes: 8 * 1024 ** 3,
    pythonCandidates: [],
    syntheticGenerator: generator,
    ...(syntheticVerifier ? { syntheticVerifier } : {}),
  });
}

test("TrainingSupervisor composes explicit Generate, Review and Export without starting training", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "orvlet-synthetic-supervisor-"));
  let calls = 0;
  const owner = supervisor(dataRoot, {
    async generate(request) {
      calls += 1;
      assert.equal(request.modelId, "models/selected-local-model");
      return { modelId: request.modelId, text: `Response ${calls}` };
    },
  });
  try {
    const listed = await owner.handle({ op: "listSyntheticRecipes" }, 17);
    assert.equal(listed.ok, true);
    assert.equal(listed.syntheticRecipes?.recipes.length, 0);
    assert.equal(calls, 0, "listing never starts the Engine generator");

    const saved = await owner.handle({ op: "saveSyntheticRecipe", recipe }, 17);
    assert.equal(saved.ok, true);
    assert.ok(saved.syntheticRecipe);
    assert.equal(calls, 0, "saving never starts the Engine generator");

    const generated = await owner.handle({
      op: "generateSyntheticSamples",
      requestId: "c5f64113-7929-49f4-a99d-69c2817953df",
      recipeId: saved.syntheticRecipe!.recipe.id,
      recipeSHA256: saved.syntheticRecipe!.recipeSHA256,
      modelId: "models/selected-local-model",
      seed: "local seed",
      sampleCount: 2,
    }, 17);
    assert.equal(generated.ok, true);
    assert.equal(generated.syntheticRun?.samples.length, 2);
    assert.equal(calls, 2);

    const reviewed = await owner.handle({
      op: "reviewSyntheticSample",
      runId: generated.syntheticRun!.id,
      sampleId: generated.syntheticRun!.samples[0]!.id,
      review: "accepted",
    }, 17);
    assert.equal(reviewed.ok, true);
    const exported = await owner.handle({ op: "exportSyntheticAcceptedSamples", runId: generated.syntheticRun!.id }, 17);
    assert.equal(exported.ok, true);
    assert.equal(exported.syntheticExport?.acceptedCount, 1);

    const state = await owner.handle({ op: "state" }, 17);
    assert.equal(state.state?.jobs.length, 0, "export does not create or start a training job");
  } finally {
    await owner.dispose();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("TrainingSupervisor rejects a synthetic export with a mismatched manifest before job admission", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "orvlet-synthetic-admission-"));
  const pythonDirectory = join(dataRoot, "fake-python");
  const python = join(pythonDirectory, "python3");
  const workerScript = join(dataRoot, "orvlet_train.py");
  const modelDirectory = join(dataRoot, "model");
  await mkdir(pythonDirectory, { recursive: true });
  await mkdir(modelDirectory, { recursive: true });
  const fakePythonSource = await readFile(new URL("./fixtures/fake-train-python.mjs", import.meta.url), "utf8");
  await writeFile(python, `#!${process.execPath}\n${fakePythonSource}`);
  await chmod(python, 0o755);
  await writeFile(join(pythonDirectory, "fake-train-python.mode.json"), "{}");
  await writeFile(workerScript, "# fake worker for the probe fixture\n");
  let processStarted = false;
  const owner = createTrainingSupervisor({
    dataRoot,
    workerScript,
    converterScript: undefined,
    engineExecutable: null,
    env: process.env,
    logger: { info: () => undefined, warn: () => undefined },
    models: async () => [{
      id: "models/selected-local-model",
      name: "Selected local model",
      source: "orvlet",
      format: "mlx",
      path: modelDirectory,
      sizeBytes: 1024,
      kind: "chat",
      readiness: "",
      quantization: "4bit",
    }],
    modelsDirectory: async () => join(dataRoot, "models"),
    networkEnv: async () => ({}),
    totalMemoryBytes: 8 * 1024 ** 3,
    pythonCandidates: [],
    syntheticGenerator: { async generate(request) { return { modelId: request.modelId, text: "A reviewed completion." }; } },
    startProcess: async () => {
      processStarted = true;
      throw new Error("A provenance-rejected request must not start the worker.");
    },
  });
  try {
    assert.equal((await owner.handle({ op: "usePython", path: python }, 17)).ok, true);
    const saved = await owner.handle({ op: "saveSyntheticRecipe", recipe }, 17);
    const generated = await owner.handle({
      op: "generateSyntheticSamples",
      requestId: "e1cc58d6-b452-469d-b529-dd569971b421",
      recipeId: saved.syntheticRecipe!.recipe.id,
      recipeSHA256: saved.syntheticRecipe!.recipeSHA256,
      modelId: "models/selected-local-model",
      seed: "admission target",
      sampleCount: 1,
    }, 17);
    const sample = generated.syntheticRun!.samples[0]!;
    assert.equal((await owner.handle({
      op: "reviewSyntheticSample",
      runId: generated.syntheticRun!.id,
      sampleId: sample.id,
      review: "accepted",
    }, 17)).ok, true);
    const exported = await owner.handle({ op: "exportSyntheticAcceptedSamples", runId: generated.syntheticRun!.id }, 17);
    const value = exported.syntheticExport!;
    const rejected = await owner.handle({
      op: "startTraining",
      model: "models/selected-local-model",
      datasetPath: value.jsonlPath,
      name: "reviewed-data",
      hyperparameters: {
        method: "sft",
        iterations: 1,
        batchSize: 1,
        learningRate: 0.0001,
        numLayers: 1,
        rank: 1,
        scale: 1,
        dropout: 0,
        maxSequenceLength: 64,
        stepsPerEval: 1,
        validationBatches: 1,
        saveEvery: 1,
        gradientCheckpointing: false,
        maskPrompt: true,
        seed: 1,
      },
      syntheticExportId: value.id,
      syntheticExportManifestSHA256: "0".repeat(64) === value.manifestSHA256 ? "1".repeat(64) : "0".repeat(64),
    }, 17);
    assert.equal(rejected.ok, false);
    assert.match(rejected.error ?? "", /provenance changed/u);
    assert.equal(processStarted, false);
    assert.equal((await owner.handle({ op: "state" }, 17)).state?.jobs.length, 0);
  } finally {
    await owner.dispose();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("TrainingSupervisor scopes cancellation to the caller and drops a late sample", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "orvlet-synthetic-cancel-"));
  let startedResolve: (() => void) | undefined;
  const started = new Promise<void>((resolve) => { startedResolve = resolve; });
  let modelSignal: AbortSignal | undefined;
  let calls = 0;
  const owner = supervisor(dataRoot, {
    generate(request) {
      calls += 1;
      modelSignal = request.signal;
      startedResolve?.();
      return new Promise((_resolve, reject) => {
        request.signal.addEventListener("abort", () => reject(request.signal.reason ?? new Error("aborted")), { once: true });
      });
    },
  });
  try {
    const saved = await owner.handle({ op: "saveSyntheticRecipe", recipe }, 17);
    const generation = owner.handle({
      op: "generateSyntheticSamples",
      requestId: "d334276d-c33f-463b-97a5-34dc65ba7f0d",
      recipeId: saved.syntheticRecipe!.recipe.id,
      recipeSHA256: saved.syntheticRecipe!.recipeSHA256,
      modelId: "models/selected-local-model",
      seed: "cancel target",
      sampleCount: 2,
    }, 17);
    await started;
    assert.ok(modelSignal);
    const foreignCancellation = await owner.handle({ op: "cancelSyntheticGeneration", requestId: "d334276d-c33f-463b-97a5-34dc65ba7f0d" }, 42);
    assert.equal(foreignCancellation.ok, false);
    assert.equal(modelSignal.aborted, false, "another window cannot cancel this request");
    const cancellation = await owner.handle({ op: "cancelSyntheticGeneration", requestId: "d334276d-c33f-463b-97a5-34dc65ba7f0d" }, 17);
    assert.equal(cancellation.ok, true);
    const result = await generation;
    assert.equal(result.syntheticRun?.status, "cancelled");
    assert.equal(result.syntheticRun?.samples.length, 0);
    assert.equal(calls, 1, "cancellation prevents subsequent samples");
  } finally {
    await owner.dispose();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("a caller that closes before dispatch starts no local model request", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "orvlet-synthetic-sender-closed-"));
  let calls = 0;
  const owner = supervisor(dataRoot, { async generate(request) { calls += 1; return { modelId: request.modelId, text: "never" }; } });
  const sender = new AbortController();
  sender.abort(new Error("window closed"));
  try {
    const saved = await owner.handle({ op: "saveSyntheticRecipe", recipe }, 17);
    const result = await owner.handle({
      op: "generateSyntheticSamples",
      requestId: "1d2389b7-d2cb-42f0-a3a8-0366d0d9ce9a",
      recipeId: saved.syntheticRecipe!.recipe.id,
      recipeSHA256: saved.syntheticRecipe!.recipeSHA256,
      modelId: "models/selected-local-model",
      seed: "closed window",
      sampleCount: 1,
    }, 17, sender.signal);
    assert.equal(result.ok, false);
    assert.equal(calls, 0);
  } finally {
    await owner.dispose();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("TrainingSupervisor scopes verification cancellation to the caller and keeps the in-flight record (row 1548)", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "orvlet-synthetic-verify-cancel-"));
  let startedResolve: (() => void) | undefined;
  const started = new Promise<void>((resolve) => { startedResolve = resolve; });
  const verifierRecipe: SyntheticTrainingRecipeDraft = { ...recipe, verifier: { id: "python-execute", requireConstrainedDecode: false } };
  const owner = supervisor(dataRoot, { async generate(request) { return { modelId: request.modelId, text: "print('x')\n" }; } }, {
    async verify(request) {
      const sample = request.samples[0]!;
      startedResolve?.();
      await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }));
      // The executor persists an incomplete judgment for the in-flight sample, then rethrows the cancel.
      await request.onSample(sample.id, {
        verifierId: request.verifierId, harnessVersion: 1, harnessSHA256: "0".repeat(64), responseSHA256: sample.responseSHA256,
        outcome: "unjudged", reason: "cancelled", diagnostic: "cancelled", verifiedAt: 1,
      });
      throw request.signal.reason;
    },
  });
  try {
    const saved = await owner.handle({ op: "saveSyntheticRecipe", recipe: verifierRecipe }, 17);
    const generated = await owner.handle({
      op: "generateSyntheticSamples", requestId: "2bd16c2a-4ce3-4a0d-8a0c-1d7a1f2a7a01", recipeId: saved.syntheticRecipe!.recipe.id,
      recipeSHA256: saved.syntheticRecipe!.recipeSHA256, modelId: "models/selected-local-model", seed: "s", sampleCount: 1,
    }, 17);
    const requestId = "7f1b7a9a-2d0b-4a58-9b57-0d4a5a0c9e11";
    const verification = owner.handle({ op: "verifySyntheticSamples", runId: generated.syntheticRun!.id, requestId }, 17);
    await started;
    const foreign = await owner.handle({ op: "cancelSyntheticVerification", requestId }, 42);
    assert.equal(foreign.ok, false);
    assert.equal((await owner.handle({ op: "cancelSyntheticVerification", requestId }, 17)).ok, true);
    const result = await verification;
    assert.equal(result.ok, true);
    assert.match(result.syntheticMessage ?? "", /cancelled/u);
    assert.equal(result.syntheticRun?.samples[0]?.verifications?.at(-1)?.reason, "cancelled");
  } finally {
    await owner.dispose();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

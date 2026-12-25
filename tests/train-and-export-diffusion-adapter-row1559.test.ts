import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { trainingRequestSchema } from "../packages/shared/src/train-and-export/protocol.ts";
import { diffusionAdapterArguments } from "../packages/desktop/src/main/training/trainingDiffusionAdapter.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

async function harness(engineBody: string) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-diffusion-row1559-"));
  const dataRoot = join(root, "data");
  const model = join(root, "sd15");
  const dataset = join(root, "dataset");
  const argsFile = join(root, "engine-args.txt");
  const engine = join(root, "fake-engine");
  await mkdir(model, { recursive: true });
  await mkdir(dataset, { recursive: true });
  await writeFile(
    engine,
    `#!/bin/sh\n[ "$1" = "diffusion-train" ] || exit 9\nprintf '%s\\n' "$@" > ${shellQuote(argsFile)}\nout=""\nwhile [ $# -gt 0 ]; do [ "$1" = "--output" ] && out="$2"; shift; done\n${engineBody}\n`,
  );
  await chmod(engine, 0o755);
  const supervisor = createTrainingSupervisor({
    dataRoot,
    workerScript: join(root, "unused-trainer.py"),
    converterScript: undefined,
    engineExecutable: engine,
    env: process.env,
    logger: { info: () => {}, warn: () => {} },
    models: async () => [],
    modelsDirectory: async () => join(dataRoot, "models"),
    networkEnv: async () => ({}),
    totalMemoryBytes: 64 * 1024 ** 3,
    backoff: { failureWindowMs: 60_000, maxFailuresInWindow: 3, healthyAfterMs: 60_000, initialDelayMs: 50 },
    pythonCandidates: [],
  });
  async function finish(jobId: string) {
    let job = (await supervisor.handle({ op: "state" })).state!.jobs.find((item) => item.id === jobId)!;
    for (let attempt = 0; attempt < 300 && job.state !== "completed" && job.state !== "failed"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      job = (await supervisor.handle({ op: "state" })).state!.jobs.find((item) => item.id === jobId)!;
    }
    return job;
  }
  return { root, model, dataset, argsFile, supervisor, finish };
}

test("the diffusion adapter request is bounded and built into explicit engine arguments", () => {
  const base = { op: "trainDiffusionAdapter", modelPath: "/m/sd", datasetPath: "/d", name: "style one" } as const;
  assert.equal(trainingRequestSchema.safeParse(base).success, true);
  assert.equal(trainingRequestSchema.safeParse({ ...base, rank: 0 }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...base, rank: 65 }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...base, resolution: 100 }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...base, modelPath: "relative" }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...base, learningRate: 0.5 }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...base, extra: true }).success, false);
  const parsed = trainingRequestSchema.parse({ ...base, rank: 8, alpha: 16, steps: 40, resolution: 256, seed: 7, strength: 0.7 });
  assert.equal(parsed.op, "trainDiffusionAdapter");
  if (parsed.op !== "trainDiffusionAdapter") return;
  assert.deepEqual(diffusionAdapterArguments(parsed, "/out"), [
    "diffusion-train", "--model", "/m/sd", "--dataset", "/d", "--output", "/out",
    "--rank", "8", "--alpha", "16", "--steps", "40", "--resolution", "256", "--seed", "7", "--strength", "0.7",
  ]);
});

test("Main runs the diffusion adapter job through the engine and records its output folder", async () => {
  const h = await harness(`mkdir -p "$out" && printf '{"improved":true}' > "$out/evaluation.json"; echo '{"object":"orvlet.diffusion_adapter_train"}'; exit 0`);
  try {
    const started = await h.supervisor.handle({ op: "trainDiffusionAdapter", modelPath: h.model, datasetPath: h.dataset, name: "emblem", rank: 4, steps: 5 });
    assert.equal(started.ok, true, started.error);
    const job = await h.finish(started.jobId!);
    assert.equal(job.kind, "diffusion");
    assert.equal(job.state, "completed", job.detail);
    assert.ok(job.outputPath?.endsWith("/adapter"));
    const args = (await readFile(h.argsFile, "utf8")).trim().split("\n");
    assert.deepEqual(args.slice(0, 5), ["diffusion-train", "--model", h.model, "--dataset", h.dataset]);
    assert.deepEqual(args.slice(-4), ["--rank", "4", "--steps", "5"]);
  } finally {
    await h.supervisor.dispose();
    await rm(h.root, { recursive: true, force: true });
  }
});

test("a trained adapter that does not beat the base is a failed job, not an accepted one", async () => {
  const h = await harness(`mkdir -p "$out" && printf '{"improved":false,"deltaLoss":0.01,"deltaPixelMSE":0.02}' > "$out/evaluation.json"; exit 3`);
  try {
    const started = await h.supervisor.handle({ op: "trainDiffusionAdapter", modelPath: h.model, datasetPath: h.dataset, name: "weak" });
    assert.equal(started.ok, true, started.error);
    const job = await h.finish(started.jobId!);
    assert.equal(job.state, "failed");
    assert.match(job.detail ?? "", /did not beat the base model/u);
    assert.match(job.detail ?? "", /held-out loss change/u);
  } finally {
    await h.supervisor.dispose();
    await rm(h.root, { recursive: true, force: true });
  }
});

test("an engine refusal and a missing folder both fail the job with their reason", async () => {
  const h = await harness(`exit 1`);
  try {
    const refused = await h.supervisor.handle({ op: "trainDiffusionAdapter", modelPath: h.model, datasetPath: h.dataset, name: "refused" });
    assert.equal(refused.ok, true, refused.error);
    const job = await h.finish(refused.jobId!);
    assert.equal(job.state, "failed");
    assert.match(job.detail ?? "", /Image adapter training failed/u);

    const missing = await h.supervisor.handle({ op: "trainDiffusionAdapter", modelPath: join(h.root, "nope"), datasetPath: h.dataset, name: "missing" });
    assert.equal(missing.ok, true, missing.error);
    const gone = await h.finish(missing.jobId!);
    assert.equal(gone.state, "failed");
    assert.match(gone.detail ?? "", /is not a model folder/u);
  } finally {
    await h.supervisor.dispose();
    await rm(h.root, { recursive: true, force: true });
  }
});

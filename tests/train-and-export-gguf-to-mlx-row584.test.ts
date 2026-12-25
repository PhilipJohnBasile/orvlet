// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Main's GGUF-to-MLX job (specs/vmlx-model-conversions.md, "GGUF to MLX conversion"). The first test
// drives the validated IPC operation with a scripted engine; the second runs the real engine on a
// real GGUF when ORVLET_ROW584_ENGINE and ORVLET_ROW584_GGUF are set.
import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";
import { trainingRequestSchema } from "../packages/shared/src/train-and-export/protocol.ts";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.ts";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function supervisorFor(root: string, engine: string, models: OrvletEngineModel[]) {
  const dataRoot = join(root, "data");
  return {
    outputRoot: join(dataRoot, "models"),
    supervisor: createTrainingSupervisor({
      dataRoot,
      workerScript: join(root, "unused-trainer.py"),
      converterScript: undefined,
      engineExecutable: engine,
      env: process.env,
      logger: { info: () => {}, warn: () => {} },
      models: async () => models,
      modelsDirectory: async () => join(dataRoot, "models"),
      networkEnv: async () => ({}),
      totalMemoryBytes: 64 * 1024 ** 3,
      backoff: { failureWindowMs: 60_000, maxFailuresInWindow: 3, healthyAfterMs: 60_000, initialDelayMs: 50 },
      pythonCandidates: [],
    }),
  };
}

async function finished(supervisor: ReturnType<typeof createTrainingSupervisor>, jobId: string, attempts = 200, delayMs = 10) {
  let job;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const state = await supervisor.handle({ op: "state" });
    job = state.state!.jobs.find((item) => item.id === jobId)!;
    if (job.state === "completed" || job.state === "failed") return job;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return job!;
}

test("Main converts a Library GGUF to a new MLX folder through the validated operation", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-gguf-mlx-row584-"));
  try {
    const gguf = join(root, "source", "tiny.gguf");
    await mkdir(join(root, "source"), { recursive: true });
    await writeFile(gguf, "GGUF-bytes");
    const argsFile = join(root, "engine-args.txt");
    const engine = join(root, "fake-engine");
    await writeFile(engine, `#!/bin/sh
[ "$1" = "convert-gguf-mlx" ] || exit 3
printf '%s\\n' "$@" > ${shellQuote(argsFile)}
case "$3" in *broken*) printf '%s\\n' '{"event":"error","message":"GGUF architecture llama has no reviewed MLX mapping"}'; exit 1;; esac
mkdir -p "$5" || exit 4
printf '%s\\n' '{"model_type":"qwen3"}' > "$5/config.json"
printf '%s\\n' '{"object":"orvlet.convert-gguf-mlx","mappedTensors":3,"rejectedTensors":0,"tokenizerMismatches":0}'
`);
    await chmod(engine, 0o755);
    const model = { id: "local/tiny-gguf", name: "tiny", source: "local", format: "gguf", path: gguf, sizeBytes: 10, kind: "chat", readiness: "ready" } satisfies OrvletEngineModel;
    const broken = { ...model, id: "local/broken-gguf", path: join(root, "source", "broken.gguf") } satisfies OrvletEngineModel;
    const mlx = { ...model, id: "local/tiny-mlx", format: "mlx", path: join(root, "source") } satisfies OrvletEngineModel;
    const { supervisor, outputRoot } = supervisorFor(root, engine, [model, broken, mlx]);
    try {
      const request = { op: "convertGgufToMlx", model: model.id, name: "tiny-mlx-4bit" } as const;
      assert.equal(trainingRequestSchema.safeParse(request).success, true);
      assert.equal(trainingRequestSchema.safeParse({ ...request, bits: 3 }).success, false);
      assert.equal(trainingRequestSchema.safeParse({ ...request, path: "/etc" }).success, false, "no extra fields");
      const started = await supervisor.handle(request);
      assert.equal(started.ok, true, started.error);
      const job = await finished(supervisor, started.jobId!);
      assert.equal(job.state, "completed", job.error);
      const output = join(outputRoot, "tiny-mlx-4bit");
      assert.equal(job.outputPath, output);
      assert.deepEqual((await readFile(argsFile, "utf8")).trim().split("\n"),
        ["convert-gguf-mlx", "--input", gguf, "--output", output, "--bits", "4"]);
      const record = JSON.parse(await readFile(join(output, ".orvlet-model.json"), "utf8"));
      assert.deepEqual(record.derivedFrom, { baseModel: model.id, conversion: { from: "gguf", to: "mlx", bits: 4, groupSize: 64 } });
      assert.equal(await readFile(gguf, "utf8"), "GGUF-bytes", "the source GGUF is unchanged");

      // Output collision, a non-GGUF source and an engine refusal.
      assert.equal((await supervisor.handle(request)).ok, false);
      assert.equal((await supervisor.handle({ op: "convertGgufToMlx", model: mlx.id, name: "other" })).ok, false);
      const refused = await supervisor.handle({ op: "convertGgufToMlx", model: broken.id, name: "broken-mlx", bits: 8 });
      assert.equal(refused.ok, true, refused.error);
      const failedJob = await finished(supervisor, refused.jobId!);
      assert.equal(failedJob.state, "failed");
      assert.match(JSON.stringify(failedJob), /Converting/u);
      await assert.rejects(stat(join(outputRoot, "broken-mlx")), "a failed conversion publishes nothing");
    } finally {
      await supervisor.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Main converts a real GGUF with the real engine", { skip: !process.env.ORVLET_ROW584_ENGINE || !process.env.ORVLET_ROW584_GGUF }, async () => {
  const root = await mkdtemp(join(process.env.ORVLET_ROW584_ROOT ?? tmpdir(), "orvlet-gguf-mlx-row584-real-"));
  try {
    const gguf = process.env.ORVLET_ROW584_GGUF!;
    const model = { id: "local/real-gguf", name: "real", source: "local", format: "gguf", path: gguf, sizeBytes: 1, kind: "chat", readiness: "ready" } satisfies OrvletEngineModel;
    const { supervisor, outputRoot } = supervisorFor(root, process.env.ORVLET_ROW584_ENGINE!, [model]);
    try {
      const started = await supervisor.handle({ op: "convertGgufToMlx", model: model.id, name: "real-mlx" });
      assert.equal(started.ok, true, started.error);
      const job = await finished(supervisor, started.jobId!, 6000, 500);
      assert.equal(job.state, "completed", job.error);
      const output = join(outputRoot, "real-mlx");
      const files = await readdir(output);
      console.log(`[row584-main] ${output}: ${files.sort().join(", ")}`);
      for (const name of ["config.json", "tokenizer.json", "tokenizer_config.json", "model.safetensors.index.json", ".orvlet-model.json"]) {
        assert.ok(files.includes(name), name);
      }
      assert.ok(files.some((name) => name.endsWith(".safetensors")));
      assert.equal(files.some((name) => name.endsWith(".partial")), false);
    } finally {
      await supervisor.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

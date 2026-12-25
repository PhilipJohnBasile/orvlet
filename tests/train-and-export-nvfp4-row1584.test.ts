import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.ts";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

test("Main runs the explicit NVFP4 export and records its recipe without Python", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-nvfp4-row1584-"));
  try {
    const dataRoot = join(root, "data");
    const source = join(root, "source-model");
    const outputRoot = join(dataRoot, "models");
    const argsFile = join(root, "engine-args.txt");
    const engine = join(root, "fake-engine");
    await mkdir(source, { recursive: true });
    const sourceConfig = JSON.stringify({ model_type: "qwen3" });
    await writeFile(join(source, "config.json"), sourceConfig);
    await writeFile(join(source, "model.safetensors"), "source-weights");
    await writeFile(
      engine,
      `#!/bin/sh
[ "$1" = "quantize-mlx" ] || exit 3
printf '%s\\n' "$@" > ${shellQuote(argsFile)}
mkdir -p "$5" || exit 4
printf '%s\\n' '{"model_type":"qwen3","quantization":{"group_size":16,"bits":4,"mode":"nvfp4"}}' > "$5/config.json"
printf '%s\\n' '{"object":"orvlet.quantize-mlx-nvfp4","quantizedLayers":2,"inputBytes":4096,"outputBytes":600}'
`,
    );
    await chmod(engine, 0o755);

    const model = {
      id: "mlx-community/tiny-text",
      name: "tiny-text",
      source: "huggingface",
      format: "mlx",
      path: source,
      sizeBytes: 4096,
      kind: "chat",
      readiness: "ready",
    } satisfies OrvletEngineModel;
    const supervisor = createTrainingSupervisor({
      dataRoot,
      workerScript: join(root, "unused-trainer.py"),
      converterScript: undefined,
      engineExecutable: engine,
      env: process.env,
      logger: { info: () => {}, warn: () => {} },
      models: async () => [model],
      modelsDirectory: async () => outputRoot,
      networkEnv: async () => ({}),
      totalMemoryBytes: 64 * 1024 ** 3,
      backoff: {
        failureWindowMs: 60_000,
        maxFailuresInWindow: 3,
        healthyAfterMs: 60_000,
        initialDelayMs: 50,
      },
      pythonCandidates: [],
    });
    try {
      const started = await supervisor.handle({
        op: "quantizeMlx",
        model: model.id,
        name: "tiny-nvfp4",
        bits: 4,
        groupSize: 16,
        method: "nvfp4",
      });
      assert.equal(started.ok, true, started.error);
      const jobId = started.jobId!;
      let job = started.state!.jobs.find((item) => item.id === jobId)!;
      for (let attempt = 0; attempt < 200 && job.state !== "completed" && job.state !== "failed"; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const state = await supervisor.handle({ op: "state" });
        job = state.state!.jobs.find((item) => item.id === jobId)!;
      }

      assert.equal(job.state, "completed", job.error);
      const output = join(outputRoot, "tiny-nvfp4");
      assert.equal(job.outputPath, output);
      assert.equal(await readFile(join(source, "config.json"), "utf8"), sourceConfig);
      const args = (await readFile(argsFile, "utf8")).trim().split("\n");
      assert.deepEqual(args, ["quantize-mlx", "--input", source, "--output", output, "--mode", "nvfp4"]);
      const record = JSON.parse(await readFile(join(output, ".orvlet-model.json"), "utf8"));
      assert.deepEqual(record.derivedFrom, {
        baseModel: model.id,
        quantization: { method: "NVFP4", bits: 4, groupSize: 16 },
      });
      const config = JSON.parse(await readFile(join(output, "config.json"), "utf8")) as {
        quantization?: { mode?: string; bits?: number; group_size?: number };
      };
      assert.deepEqual(config.quantization, { group_size: 16, bits: 4, mode: "nvfp4" });
      assert.equal((await supervisor.handle({ op: "quantizeMlx", model: model.id, name: "tiny-nvfp4", bits: 4, groupSize: 16, method: "nvfp4" })).ok, false);
      assert.equal((await supervisor.handle({ op: "quantizeMlx", model: model.id, name: "other-nvfp4", bits: 4, groupSize: 32, method: "nvfp4" })).ok, false);
    } finally {
      await supervisor.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import type { DerivationLicenseCheck, TrainingJob } from "@orvlet/shared/train-and-export";
import { exists, failure, type ExportContext } from "./trainingExports.js";
import { admitQuantizationFactoryGates, type QuantizationFactoryGateOptions } from "./modelFactoryPipelineGates.js";
import { recordDerivedModel } from "./trainingLineageRows2815-2816.js";

/**
 * Recipe requantization (specs/orvlet-engine-recipe-requantization-row-1712.md): the engine converts a
 * Library model or a pinned Hugging Face commit shard by shard above the free-disk floor, verifies the
 * recorded quantization against the packed tensors, and renames `<output>.partial` into place. Main
 * then adds Orvlet's record with the recipe's SHA-256. No Python.
 */
export async function runMlxRecipeQuantizeJob(
  context: ExportContext,
  job: TrainingJob,
  input: {
    base?: OrvletEngineModel;
    repository?: string;
    revision?: string;
    outputDirectory: string;
    recipePath: string;
    imatrixPath?: string;
    freeDiskFloorGb?: number;
    /** Row 2816: the licence check that admitted this job. */
    licenseCheck?: DerivationLicenseCheck;
    /** Row 3419: optional FM #54 / FM #75 Model Factory admission gates. */
    factoryGates?: QuantizationFactoryGateOptions;
  },
): Promise<void> {
  const factoryVerdict = admitQuantizationFactoryGates(input.factoryGates);
  if (!factoryVerdict.ok) return context.finish(job.id, { error: factoryVerdict.error });
  if (!context.engineExecutable) return context.finish(job.id, { error: "This build does not include the Orvlet Engine, which quantizes MLX models." });
  if (await exists(input.outputDirectory)) return context.finish(job.id, { error: `${input.outputDirectory} already exists.` });
  const recipe = await readFile(input.recipePath).catch(() => undefined);
  if (!recipe || recipe.byteLength > 1 << 20) return context.finish(job.id, { error: "Choose a recipe JSON file of at most 1 MiB." });
  const source = input.base ? ["--input", input.base.path]
    : input.repository && input.revision ? ["--repository", input.repository, "--revision", input.revision]
    : undefined;
  if (!source) return context.finish(job.id, { error: "Choose a Library model or a pinned Hugging Face repository." });
  const args = [
    "quantize-mlx",
    "--recipe",
    input.recipePath,
    ...source,
    "--output",
    input.outputDirectory,
    ...(input.imatrixPath ? ["--imatrix", input.imatrixPath] : []),
    ...(input.freeDiskFloorGb !== undefined ? ["--free-disk-floor-gb", String(input.freeDiskFloorGb)] : []),
  ];
  const step = input.base ? "Quantizing with the recipe" : `Fetching and quantizing ${input.repository} shard by shard`;
  const quantized = await context.runner.runStep(job.id, step, context.engineExecutable, args);
  if (quantized.code !== 0) return context.finish(job.id, { error: failure("Quantizing", quantized) });
  const recipeSha256 = createHash("sha256").update(recipe).digest("hex");
  await writeFile(
    join(input.outputDirectory, ".orvlet-model.json"),
    JSON.stringify(
      {
        derivedFrom: {
          ...(input.base ? { baseModel: input.base.id } : { repository: input.repository, revision: input.revision }),
          quantization: { method: "recipe", recipeSha256, imatrix: Boolean(input.imatrixPath) },
        },
        ...(input.base?.license ? { license: { id: input.base.license.id, name: input.base.license.name, link: input.base.license.link } } : {}),
        createdAt: new Date(context.now()).toISOString(),
      },
      null,
      2,
    ),
  );
  await recordDerivedModel({
    outputDirectory: input.outputDirectory, hashTarget: input.outputDirectory, modelName: basename(input.outputDirectory), now: context.now,
    parents: input.base ? [input.base] : [],
    step: {
      kind: "quantize", label: `Requantize ${input.base?.id ?? `${input.repository}@${input.revision}`} with a recipe`,
      recipe: {
        op: "quantizeMlxRecipe", recipeSha256, imatrix: Boolean(input.imatrixPath),
        ...(input.base ? { model: input.base.id } : { repository: input.repository ?? null, revision: input.revision ?? null }),
      },
    },
    licenseCheck: input.licenseCheck, logger: context.logger,
  });
  context.finish(job.id, { outputPath: input.outputDirectory });
}

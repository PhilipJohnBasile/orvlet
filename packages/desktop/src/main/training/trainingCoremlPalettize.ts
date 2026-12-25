import { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import type { CoremlPalettizeMode, DerivationLicenseCheck, TrainingJob } from "@orvlet/shared/train-and-export";
import { exists, failure, ok, type ExportContext } from "./trainingExports.js";
import { recordDerivedModel } from "./trainingLineageRows2815-2816.js";

/**
 * Core ML palettization (specs/coreml-palettization-row-1185.md): the worker converts the sentence
 * encoder, palettizes its weights (k-means, or training-aware DKM distilled to the fp32 encoder),
 * reloads the artifact, measures the held-out quality and compiles `model.mlmodelc` into
 * `<output>.partial`, renamed into place only when everything succeeded; Main then adds Orvlet's record.
 */
export async function runCoremlPalettizeJob(
  context: ExportContext,
  job: TrainingJob,
  python: string,
  input: {
    base: OrvletEngineModel;
    outputDirectory: string;
    mode: CoremlPalettizeMode;
    bits: number;
    groupSize: number;
    textPath: string;
    steps?: number;
    licenseCheck?: DerivationLicenseCheck;
  },
): Promise<void> {
  if (await exists(input.outputDirectory)) return context.finish(job.id, { error: `${input.outputDirectory} already exists.` });
  const config = join(context.jobDirectory(job.id), "palettize.json");
  await writeFile(
    config,
    JSON.stringify({
      sourceDirectory: input.base.path,
      outputDirectory: input.outputDirectory,
      mode: input.mode,
      bits: input.bits,
      groupSize: input.groupSize,
      textPath: input.textPath,
      ...(input.mode === "trainingAware" && input.steps !== undefined ? { steps: input.steps } : {}),
    }),
    { mode: 0o600 },
  );
  const step = input.mode === "trainingAware"
    ? `Training-aware palettization to ${input.bits}-bit lookup tables`
    : `Palettizing to ${input.bits}-bit lookup tables (k-means)`;
  const result = await context.runner.runStep(job.id, step, python, ["-E", "-s", "-B", context.workerScript, "palettize-coreml", config]);
  if (!ok(result)) return context.finish(job.id, { error: failure("Palettizing", result) });
  if (!(await exists(join(input.outputDirectory, "model.mlmodelc"))) || !(await exists(join(input.outputDirectory, "palettization.json")))) {
    return context.finish(job.id, { error: "Palettizing ended without a compiled model.mlmodelc and its palettization.json report." });
  }
  await writeFile(
    join(input.outputDirectory, ".orvlet-model.json"),
    JSON.stringify(
      {
        derivedFrom: {
          baseModel: input.base.id,
          palettization: {
            method: input.mode === "trainingAware" ? "coreml-dkm" : "coreml-kmeans",
            bits: input.bits,
            granularity: input.groupSize ? "per_grouped_channel" : "per_tensor",
            ...(input.groupSize ? { groupSize: input.groupSize } : {}),
          },
        },
        ...(input.base.license ? { license: { id: input.base.license.id, name: input.base.license.name, link: input.base.license.link } } : {}),
        createdAt: new Date(context.now()).toISOString(),
      },
      null,
      2,
    ),
  );
  const summary = result.lines
    .map((line) => {
      try {
        const value = JSON.parse(line) as { event?: string; summary?: string };
        return value.event === "completed" ? value.summary : undefined;
      } catch {
        return undefined;
      }
    })
    .find((text) => text);
  await recordDerivedModel({
    outputDirectory: input.outputDirectory, hashTarget: input.outputDirectory, modelName: basename(input.outputDirectory), now: context.now,
    parents: [input.base],
    step: {
      kind: "quantize", label: `Palettize ${input.base.id} to ${input.bits}-bit Core ML lookup tables`,
      recipe: { op: "palettizeCoreml", model: input.base.id, mode: input.mode, bits: input.bits, groupSize: input.groupSize ?? null, ...(input.steps !== undefined ? { steps: input.steps } : {}) },
    },
    licenseCheck: input.licenseCheck, logger: context.logger,
  });
  context.finish(job.id, { outputPath: input.outputDirectory, ...(summary ? { summary } : {}) });
}

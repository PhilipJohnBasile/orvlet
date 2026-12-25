import { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import type { DerivationLicenseCheck, TrainingJob } from "@orvlet/shared/train-and-export";
import { exists, failure, type ExportContext } from "./trainingExports.js";
import { recordDerivedModel } from "./trainingLineageRows2815-2816.js";

/**
 * GGUF to MLX (specs/vmlx-model-conversions.md, "GGUF to MLX conversion"): the engine reads the local
 * GGUF, writes `<output>.partial`, checks the rebuilt tokenizer against the GGUF vocabulary and renames
 * it into place; Main then adds Orvlet's record. Nothing is downloaded and no Python runs.
 */
export async function runGgufToMlxJob(
  context: ExportContext,
  job: TrainingJob,
  input: { base: OrvletEngineModel; outputDirectory: string; bits: 4 | 8; licenseCheck?: DerivationLicenseCheck },
): Promise<void> {
  if (!context.engineExecutable) return context.finish(job.id, { error: "This build does not include the Orvlet Engine, which converts GGUF models." });
  if (input.base.format !== "gguf") return context.finish(job.id, { error: "GGUF to MLX conversion needs a GGUF model." });
  if (await exists(input.outputDirectory)) return context.finish(job.id, { error: `${input.outputDirectory} already exists.` });
  const converted = await context.runner.runStep(job.id, `Converting GGUF to ${input.bits}-bit MLX`, context.engineExecutable, [
    "convert-gguf-mlx",
    "--input",
    input.base.path,
    "--output",
    input.outputDirectory,
    "--bits",
    String(input.bits),
  ]);
  if (converted.code !== 0) return context.finish(job.id, { error: failure("Converting", converted) });
  await writeFile(
    join(input.outputDirectory, ".orvlet-model.json"),
    JSON.stringify(
      {
        derivedFrom: { baseModel: input.base.id, conversion: { from: "gguf", to: "mlx", bits: input.bits, groupSize: 64 } },
        ...(input.base.license ? { license: { id: input.base.license.id, name: input.base.license.name, link: input.base.license.link } } : {}),
        createdAt: new Date(context.now()).toISOString(),
      },
      null,
      2,
    ),
  );
  await recordDerivedModel({
    outputDirectory: input.outputDirectory, hashTarget: input.outputDirectory, modelName: basename(input.outputDirectory), now: context.now,
    parents: [input.base],
    step: { kind: "convert", label: `Convert ${input.base.id} from GGUF to ${input.bits}-bit MLX`, recipe: { op: "convertGgufToMlx", model: input.base.id, bits: input.bits, groupSize: 64 } },
    licenseCheck: input.licenseCheck, logger: context.logger,
  });
  context.finish(job.id, { outputPath: input.outputDirectory });
}

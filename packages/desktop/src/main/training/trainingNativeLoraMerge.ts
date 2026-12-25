import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import {
  buildNativeLoraMergeArgs,
  hasPathTraversal,
  type AdapterRecord,
  type DerivationLicenseCheck,
  type TrainingJob,
} from "@orvlet/shared/train-and-export";
import { exists, failure, type ExportContext } from "./trainingExports.js";
import { admitMergeFactoryGates, type MergeFactoryGateOptions } from "./modelFactoryPipelineGates.js";
import { recordFuseLineage } from "./trainingLineageRows2815-2816.js";

/**
 * Native Apple Silicon MLX LoRA fold (specs/train-and-export.md, "Export → Fuse"; row 1705):
 * invokes the bundled `orvlet-engine lora-merge` directly against a quantized 4-bit MLX base and a
 * PEFT LoRA adapter folder — requiring NO Python add-on and NO dense bf16 base checkpoint.
 */
export async function runNativeLoraMergeJob(
  context: ExportContext,
  job: TrainingJob,
  input: {
    modelPath: string;
    adapterDirectory: string;
    outputDirectory: string;
    base?: OrvletEngineModel;
    adapterId: string;
    adapter?: AdapterRecord;
    calibrationPath?: string;
    licenseCheck?: DerivationLicenseCheck;
    /** Row 3419: optional FM #66 / FM #72 / FM #75 / FM #76 Model Factory admission gates. */
    factoryGates?: MergeFactoryGateOptions;
  },
): Promise<void> {
  const factoryVerdict = admitMergeFactoryGates(input.factoryGates);
  if (!factoryVerdict.ok) return context.finish(job.id, { error: factoryVerdict.error });
  if (!context.engineExecutable) {
    return context.finish(job.id, { error: "This build does not include the Orvlet Engine, which natively folds PEFT LoRA adapters." });
  }
  if (await exists(input.outputDirectory)) {
    return context.finish(job.id, { error: `${input.outputDirectory} already exists.` });
  }
  if (input.calibrationPath) {
    if (!input.calibrationPath.startsWith("/") || hasPathTraversal(input.calibrationPath)) {
      return context.finish(job.id, { error: "Calibration file path must be an absolute path without '..' segments." });
    }
    const calInfo = await lstat(input.calibrationPath).catch(() => undefined);
    if (!calInfo || calInfo.isSymbolicLink() || !calInfo.isFile()) {
      return context.finish(job.id, { error: "The calibration file must be an existing regular file (symbolic links are refused)." });
    }
  }
  // NativeLoRAFoldRow1705 creates `<output>.tmp` with `withIntermediateDirectories: false`, so ensure parent exists.
  await mkdir(dirname(input.outputDirectory), { recursive: true });
  const args = buildNativeLoraMergeArgs({
    modelPath: input.modelPath,
    adapterDirectory: input.adapterDirectory,
    outputDirectory: input.outputDirectory,
    ...(input.calibrationPath ? { calibrationPath: input.calibrationPath } : {}),
  });
  const stepLabel = input.calibrationPath
    ? "Folding LoRA natively into quantized MLX with calibration (orvlet-engine)"
    : "Folding LoRA natively into quantized MLX (orvlet-engine)";
  const merged = await context.runner.runStep(job.id, stepLabel, context.engineExecutable, args);
  if (merged.code !== 0 || merged.spawnError) {
    const engineDetail = await readFile(join(context.jobDirectory(job.id), "worker.log"), "utf8")
      .then((text) =>
        text
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.startsWith("[orvlet-engine]"))
          .at(-1)
          ?.replace(/^\[orvlet-engine\]\s*/u, ""),
      )
      .catch(() => undefined);
    return context.finish(job.id, { error: engineDetail ? `Native LoRA fold: ${engineDetail}` : failure("Native LoRA fold", merged) });
  }
  await writeFile(
    join(input.outputDirectory, ".orvlet-model.json"),
    JSON.stringify(
      {
        derivedFrom: { baseModel: input.base?.id, adapter: input.adapterId, foldMode: "native-lora-merge" },
        ...(input.base?.license ? { license: { id: input.base.license.id, name: input.base.license.name, link: input.base.license.link } } : {}),
        createdAt: new Date(context.now()).toISOString(),
      },
      null,
      2,
    ),
  );
  await recordFuseLineage(context, {
    outputDirectory: input.outputDirectory,
    base: input.base,
    adapterId: input.adapterId,
    adapter: input.adapter,
    licenseCheck: input.licenseCheck,
  });
  let summary: string | undefined;
  try {
    const receipt = JSON.parse(merged.lines.join("\n")) as { foldedModules?: unknown; changedCodes?: unknown; adapterRank?: unknown };
    if (typeof receipt.foldedModules === "number" && typeof receipt.changedCodes === "number") {
      summary = `Natively folded ${receipt.foldedModules} projections (${receipt.changedCodes.toLocaleString("en-US")} quantized codes updated${typeof receipt.adapterRank === "number" ? `, r=${receipt.adapterRank}` : ""}).`;
    }
  } catch {
    // Non-JSON stdout is fine; the merged checkpoint is still complete.
  }
  context.finish(job.id, { outputPath: input.outputDirectory, ...(summary ? { summary } : {}) });
}

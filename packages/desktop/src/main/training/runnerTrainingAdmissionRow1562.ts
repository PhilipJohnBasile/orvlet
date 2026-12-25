import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { adapterRecordSchema, type AdapterRecord, type RunnerTrainingJob, type TrainingHyperparameters } from "@orvlet/shared/train-and-export";
import { inspectLoraSafetensors } from "./externalTrainingAdmissionRow1562.js";
import { sha256File } from "./trainingData.js";

/**
 * An imported adapter folder must hold a structurally valid LoRA safetensors file of the requested
 * rank and an `adapter_config.json` naming the requested rank, scale and layers. Returns the tensor count.
 */
export async function validateImportedLoraAdapter(directory: string, hp: TrainingHyperparameters): Promise<number> {
  const tensorCount = await inspectLoraSafetensors(join(directory, "adapters.safetensors"), hp.rank).catch((error: unknown) => {
    throw new Error(`The adapter is not a valid LoRA file: ${error instanceof Error ? error.message : String(error)}`);
  });
  const config = JSON.parse(await readFile(join(directory, "adapter_config.json"), "utf8")) as { num_layers?: unknown; lora_parameters?: { rank?: unknown; scale?: unknown } };
  if (config.lora_parameters?.rank !== hp.rank || config.lora_parameters?.scale !== hp.scale || config.num_layers !== hp.numLayers) {
    throw new Error("adapter_config.json does not describe the requested LoRA shape; nothing was imported.");
  }
  return tensorCount;
}

/**
 * Admission of a runner job's imported, verified adapter into the adapter Library
 * (specs/runner-training-jobs-row-1562.md, "Retention and import"): re-hash, copy into a private
 * staging folder, write the real training record, verify the copy, rename into place.
 */
export async function admitRunnerTrainingAdapter(
  job: RunnerTrainingJob,
  adaptersRoot: string | undefined,
  request: { readonly adapterId: string; readonly name: string },
  now: number,
): Promise<void> {
  if (!adaptersRoot) throw new Error("The adapter Library folder is not available.");
  if (job.workload.kind !== "sft-lora") throw new Error("An image adapter is used from its job folder after the engine's evaluation; it is not a language-model Library adapter.");
  if (!job.imported?.adapterSHA256) throw new Error("Import and verify the outputs first.");
  if (job.admittedAdapterId) throw new Error(`This adapter was already admitted as "${job.admittedAdapterId}".`);
  await mkdir(adaptersRoot, { recursive: true, mode: 0o700 });
  const finalDirectory = join(adaptersRoot, request.adapterId);
  if (await lstat(finalDirectory).then(() => true, () => false)) throw new Error(`An adapter named "${request.adapterId}" already exists in the Library.`);
  const source = join(job.imported.directory, "adapter");
  if ((await sha256File(join(source, "adapters.safetensors")).catch(() => "")) !== job.imported.adapterSHA256) {
    throw new Error("The imported adapter no longer matches its verified SHA-256; it was not admitted.");
  }
  const staging = join(adaptersRoot, `.admit-${randomUUID()}`);
  try {
    await mkdir(staging, { mode: 0o700 });
    await copyFile(join(source, "adapters.safetensors"), join(staging, "adapters.safetensors"), constants.COPYFILE_EXCL);
    await copyFile(join(source, "adapter_config.json"), join(staging, "adapter_config.json"), constants.COPYFILE_EXCL);
    const adapterSHA256 = await sha256File(join(staging, "adapters.safetensors"));
    if (adapterSHA256 !== job.imported.adapterSHA256) throw new Error("The Library copy does not match the verified adapter.");
    const hp = job.workload.hyperparameters;
    const record: AdapterRecord = adapterRecordSchema.parse({
      format: "orvlet.adapter",
      version: 1,
      id: request.adapterId,
      name: request.name,
      baseModel: job.modelId,
      datasetName: job.datasetName,
      datasetSHA256: job.datasetSHA256,
      trainExamples: job.trainExamples,
      validExamples: job.validExamples,
      ...(job.progress?.trainedTokens !== undefined ? { trainTokens: job.progress.trainedTokens } : {}),
      hyperparameters: hp,
      iterations: job.progress?.iteration ?? hp.iterations,
      finalTrainLoss: job.progress?.trainLoss ?? null,
      finalValidLoss: job.progress?.validLoss ?? null,
      peakMemoryBytes: null,
      trainedSeconds: job.remote?.wallSeconds ?? null,
      tokensPerSecond: null,
      mlxLm: null,
      python: null,
      createdAt: now,
      adapterSHA256,
      source: "runner",
      runnerJobId: job.id,
      runnerIdentity: job.identity,
      runnerRemoteId: job.remoteId,
    });
    await writeFile(join(staging, ".orvlet-adapter.json"), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    await rename(staging, finalDirectory);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

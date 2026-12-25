import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  adapterRecordSchema,
  trainingHyperparametersSchema,
  type AdapterRecord,
  type ExternalTrainingJob,
} from "@orvlet/shared/train-and-export";
import { sha256File } from "./trainingData.js";
import type { ExternalTrainingStoreRow1562 } from "./externalTrainingStoreRow1562.js";

export interface AdmitRequest {
  readonly jobId: string;
  readonly adapterId: string;
  readonly name: string;
  readonly baseModel: string;
  readonly rank: number;
  readonly scale: number;
  readonly numLayers: number;
  readonly approveAdmission: true;
}

/**
 * Reads only the safetensors header and checks it is a LoRA adapter of the declared rank: tensor names end in
 * `lora_a` / `lora_b`, every `lora_a` has its `lora_b`, and 2-D shapes agree with `rank`.
 */
export async function inspectLoraSafetensors(path: string, rank: number): Promise<number> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const prefix = Buffer.alloc(8);
    await handle.read(prefix, 0, 8, 0);
    const length = Number(prefix.readBigUInt64LE(0));
    if (!Number.isSafeInteger(length) || length < 2 || length > 100 * 1024 * 1024) throw new Error("The artifact has an invalid safetensors header.");
    const header = Buffer.alloc(length);
    await handle.read(header, 0, length, 8);
    const parsed = JSON.parse(header.toString("utf8")) as Record<string, { shape?: unknown }>;
    const names = Object.keys(parsed).filter((name) => name !== "__metadata__");
    if (names.length === 0) throw new Error("The artifact contains no tensors.");
    const sides = new Map<string, { a?: readonly number[]; b?: readonly number[] }>();
    for (const name of names) {
      const match = /^(.*)lora_([ab])$/u.exec(name);
      if (!match) throw new Error(`Tensor "${name.slice(0, 80)}" is not a LoRA weight (names must end in lora_a or lora_b).`);
      const shape = parsed[name]?.shape;
      if (!Array.isArray(shape)) throw new Error(`Tensor "${name.slice(0, 80)}" has no shape.`);
      const entry = sides.get(match[1]!) ?? {};
      entry[match[2] as "a" | "b"] = shape as number[];
      sides.set(match[1]!, entry);
    }
    for (const [prefixName, { a, b }] of sides) {
      if (!a || !b) throw new Error(`LoRA weight "${prefixName.slice(0, 80)}" is missing its lora_a or lora_b partner.`);
      if (a.length === 2 && a[1] !== rank) throw new Error(`LoRA weight "${prefixName.slice(0, 80)}" has rank ${a[1]} but rank ${rank} was declared.`);
      if (b.length === 2 && b[0] !== rank) throw new Error(`LoRA weight "${prefixName.slice(0, 80)}" has rank ${b[0]} but rank ${rank} was declared.`);
    }
    return names.length;
  } finally {
    await handle.close();
  }
}

/** Specified in specs/external-training-jobs-row-1562.md, "Admission into the adapter Library". */
export async function admitExternalTrainingArtifact(
  store: ExternalTrainingStoreRow1562,
  adaptersRoot: string | undefined,
  request: AdmitRequest,
): Promise<ExternalTrainingJob> {
  await store.ensureReady();
  if (!adaptersRoot) throw new Error("The adapter Library folder is not available.");
  return store.serial(request.jobId, async () => {
    const job = await store.job(request.jobId);
    if (job.state !== "succeeded" || job.artifact.kind !== "retained") throw new Error("Only a retained artifact of a succeeded job can be admitted.");
    if (job.admittedAdapterId) throw new Error(`This artifact was already admitted as "${job.admittedAdapterId}".`);
    const retained = job.artifact;
    const finalDirectory = join(adaptersRoot, request.adapterId);
    await mkdir(adaptersRoot, { recursive: true, mode: 0o700 });
    if (await lstat(finalDirectory).then(() => true, () => false)) throw new Error(`An adapter named "${request.adapterId}" already exists in the Library.`);

    const refuse = async (message: string): Promise<never> => {
      const next: ExternalTrainingJob = { ...job, events: [...job.events] };
      store.event(next, "admission-refused", `Not admitted: ${message}`);
      await store.saveJob(next);
      throw new Error(`Not admitted: ${message}`);
    };

    if ((await sha256File(retained.path).catch(() => "")) !== retained.sha256) return refuse("the retained file no longer matches its recorded SHA-256.");
    let tensors: number;
    try {
      tensors = await inspectLoraSafetensors(retained.path, request.rank);
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error));
    }
    if (tensors !== retained.tensorCount) return refuse("the tensor count differs from the retained record.");

    const staging = join(adaptersRoot, `.admit-${randomUUID()}`);
    try {
      await mkdir(staging, { mode: 0o700 });
      const weights = join(staging, "adapters.safetensors");
      await copyFile(retained.path, weights, constants.COPYFILE_EXCL);
      const adapterSHA256 = await sha256File(weights);
      if (adapterSHA256 !== retained.sha256) throw new Error("the copy does not match the retained file.");
      await writeFile(
        join(staging, "adapter_config.json"),
        `${JSON.stringify({ fine_tune_type: "lora", num_layers: request.numLayers, lora_parameters: { rank: request.rank, scale: request.scale, dropout: 0 } }, null, 2)}\n`,
        { mode: 0o600 },
      );
      const record: AdapterRecord = adapterRecordSchema.parse({
        format: "orvlet.adapter",
        version: 1,
        id: request.adapterId,
        name: request.name,
        baseModel: request.baseModel,
        datasetName: job.upload.fileName,
        datasetSHA256: job.upload.sha256,
        trainExamples: job.upload.records,
        validExamples: 0,
        // The provider's training settings are unknown: only rank, scale and layers are the user's declared values.
        hyperparameters: trainingHyperparametersSchema.parse({
          iterations: 1, batchSize: 1, learningRate: 1e-4, numLayers: request.numLayers, rank: request.rank, scale: request.scale,
          dropout: 0, maxSequenceLength: 64, stepsPerEval: 1, validationBatches: 0, saveEvery: 1,
          gradientCheckpointing: false, maskPrompt: false, seed: 0,
        }),
        iterations: 0,
        finalTrainLoss: null,
        finalValidLoss: null,
        peakMemoryBytes: null,
        trainedSeconds: null,
        tokensPerSecond: null,
        mlxLm: null,
        python: null,
        createdAt: store.now(),
        adapterSHA256,
        source: "external-provider",
        externalJobId: job.id,
        providerHost: job.host,
        ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
      });
      await writeFile(join(staging, ".orvlet-adapter.json"), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
      await rename(staging, finalDirectory);
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      return refuse(error instanceof Error ? error.message : String(error));
    }
    const next: ExternalTrainingJob = { ...job, events: [...job.events], admittedAdapterId: request.adapterId };
    store.event(next, "adapter-admitted", `Admitted the validated artifact into the adapter Library as "${request.adapterId}" for base model ${request.baseModel.slice(0, 120)}.`);
    return store.saveJob(next);
  });
}

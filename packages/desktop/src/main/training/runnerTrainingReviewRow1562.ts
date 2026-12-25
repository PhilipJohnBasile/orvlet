import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { runnerIdentity } from "@orvlet/shared/node/runner-environments";
import {
  RUNNER_TRAINING_MAX_UPLOAD_BYTES,
  runnerTrainingReviewSchema,
  runnerUploadDigestInput,
  type RunnerTrainingReview,
  type RunnerTrainingUploadFile,
  type RunnerTrainingWorkload,
} from "@orvlet/shared/train-and-export";
import { writePrivate } from "./externalTrainingStoreRow1562.js";
import { resolveRunnerEnvironment, sha256OfLocalFile, type RunnerTrainingHost } from "./runnerTrainingRemoteRow1562.js";
import { workerProgramFiles } from "./runnerTrainingTransferRow1562.js";
import { readTrainingDataset, writeTrainingSplit } from "./trainingData.js";

/**
 * The upload review of a runner training job (specs/runner-training-jobs-row-1562.md, "Workload
 * sft-lora"): validates the dataset, stages the deterministic split and the worker's job file, and
 * lists every file that would leave the Mac with its size and SHA-256. Nothing is sent.
 */
const MODEL_FILE = /\.(?:json|safetensors|txt|model|tiktoken|jinja)$/u;

export interface ReviewContext {
  readonly host: RunnerTrainingHost;
  readonly resolveModel: (id: string) => Promise<{ readonly id: string; readonly name: string; readonly path: string }>;
  readonly workerDirectory: string;
  readonly reviewsDirectory: string;
  readonly now: number;
}

/** The approved file name in the job folder -> the local file it is read from (Main only). */
export interface ReviewSources {
  readonly sources: Record<string, string>;
}

export async function buildRunnerTrainingReview(context: ReviewContext, request: { environment: string; workload: Extract<RunnerTrainingWorkload, { kind: "sft-lora" }> }): Promise<RunnerTrainingReview> {
  const environment = await resolveRunnerEnvironment(context.host, request.environment);
  const workload = request.workload;
  const model = await context.resolveModel(workload.model);
  const dataset = await readTrainingDataset(workload.datasetPath);
  if (!dataset.validation.ok) throw new Error(`The dataset is not valid training data (${dataset.validation.errorCount} problem${dataset.validation.errorCount === 1 ? "" : "s"}); check it in Train first.`);
  const id = randomUUID();
  const staging = join(context.reviewsDirectory, id);
  await mkdir(staging, { mode: 0o700 });
  try {
    const split = await writeTrainingSplit(join(staging, "data"), dataset.content, workload.hyperparameters.batchSize, dataset.sha256);
    if (split.train < workload.hyperparameters.batchSize) {
      throw new Error(`The dataset has ${split.train} training examples; a batch needs ${workload.hyperparameters.batchSize}.`);
    }
    const hp = workload.hyperparameters;
    const trainJob = {
      modelPath: "inputs/model",
      dataDirectory: "inputs/data",
      adapterDirectory: "outputs/adapter",
      iterations: hp.iterations,
      saveEvery: hp.saveEvery,
      hyperparameters: hp,
    };
    await writeFile(join(staging, "train-job.json"), `${JSON.stringify(trainJob, null, 2)}\n`, { mode: 0o600 });
    const sources: Record<string, string> = {};
    const files: RunnerTrainingUploadFile[] = [];
    const add = async (role: RunnerTrainingUploadFile["role"], name: string, path: string) => {
      const real = await realpath(path);
      const info = await stat(real);
      if (!info.isFile()) throw new Error(`${basename(path)} is not a regular file.`);
      const hashed = await sha256OfLocalFile(real);
      sources[name] = real;
      files.push({ role, name, bytes: hashed.bytes, sha256: hashed.sha256 });
    };
    for (const entry of (await readdir(model.path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!MODEL_FILE.test(entry.name) || !/^[A-Za-z0-9._+@-]+$/u.test(entry.name)) continue;
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      await add("model", `inputs/model/${entry.name}`, join(model.path, entry.name));
    }
    if (!files.some((file) => file.name === "inputs/model/config.json")) throw new Error(`${model.name} has no config.json; it cannot be trained on a runner.`);
    if (!files.some((file) => file.name.endsWith(".safetensors"))) throw new Error(`${model.name} has no safetensors weights.`);
    await add("data", "inputs/data/train.jsonl", join(staging, "data", "train.jsonl"));
    if (split.valid > 0) await add("data", "inputs/data/valid.jsonl", join(staging, "data", "valid.jsonl"));
    await add("job", "inputs/train-job.json", join(staging, "train-job.json"));
    for (const file of await workerProgramFiles(context.workerDirectory)) {
      sources[file.name] = file.localPath;
      files.push({ role: "program", name: file.name, bytes: file.bytes, sha256: file.sha256 });
    }
    const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
    if (totalBytes > RUNNER_TRAINING_MAX_UPLOAD_BYTES) throw new Error(`The upload would be ${Math.round(totalBytes / 1024 / 1024)} MiB; at most ${RUNNER_TRAINING_MAX_UPLOAD_BYTES / 1024 / 1024} MiB is supported.`);
    const review = runnerTrainingReviewSchema.parse({
      id,
      environment: environment.name,
      identity: runnerIdentity(environment),
      workload,
      modelId: model.id,
      datasetName: basename(workload.datasetPath).slice(0, 255) || "dataset.jsonl",
      datasetSHA256: dataset.sha256,
      trainExamples: split.train,
      validExamples: split.valid,
      files,
      totalBytes,
      uploadSHA256: createHash("sha256").update(runnerUploadDigestInput(files)).digest("hex"),
      createdAt: context.now,
    });
    await writePrivate(join(staging, "sources.json"), `${JSON.stringify({ sources } satisfies ReviewSources)}\n`);
    await writePrivate(join(context.reviewsDirectory, `${id}.json`), `${JSON.stringify(review, null, 2)}\n`);
    return review;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

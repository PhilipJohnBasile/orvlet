import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  adapterRecordSchema,
  type AdapterRecord,
  type PythonAssessment,
  type TrainingAdapterView,
  type TrainingJob,
} from "@orvlet/shared/train-and-export";
import { inspectTrainingEvaluationReports } from "./trainingEvaluationReports.js";
import { folderBytes, sha256File } from "./trainingData.js";
import { removeCheckpoints } from "./trainingRunner.js";

/**
 * The adapter library on disk (specs/train-and-export.md, "Adapter library"): Main writes
 * `.orvlet-adapter.json` when a fine-tune finishes, and lists the folders that have one.
 */
export async function writeAdapterRecord(
  directory: string,
  job: TrainingJob,
  assessment: PythonAssessment | undefined,
  createdAt: number,
): Promise<void> {
  if (!job.adapterId || !job.baseModel || !job.hyperparameters || !job.datasetSHA256) return;
  await removeCheckpoints(directory);
  const record: AdapterRecord = {
    format: "orvlet.adapter",
    version: 1,
    id: job.adapterId,
    name: job.name,
    baseModel: job.baseModel,
    datasetName: job.datasetName ?? "dataset",
    datasetSHA256: job.datasetSHA256,
    trainExamples: job.dataset?.trainExamples ?? 0,
    validExamples: job.dataset?.validExamples ?? 0,
    ...(job.dataset ? { trainTokens: job.dataset.trainTokens } : {}),
    hyperparameters: job.hyperparameters,
    iterations: job.iteration ?? job.hyperparameters.iterations,
    finalTrainLoss: job.trainLoss?.at(-1)?.loss ?? null,
    finalValidLoss: job.validLoss?.at(-1)?.loss ?? null,
    peakMemoryBytes: job.peakMemoryBytes ?? null,
    trainedSeconds: job.trainedSeconds ?? null,
    tokensPerSecond: job.tokensPerSecond ?? null,
    mlxLm: assessment?.packages["mlx-lm"] ?? null,
    python: assessment?.python ?? null,
    createdAt,
    adapterSHA256: await sha256File(join(directory, "adapters.safetensors")),
    // Row 1431: the receipt bound at admission, present only on decision-trained adapters.
    ...(job.hyperparameters.method === "decision" && job.decisionTraining ? { decision: job.decisionTraining } : {}),
  };
  await writeFile(join(directory, ".orvlet-adapter.json"), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
}

/** Folders in the adapters folder with a valid record whose id is the folder's name, newest first. */
export async function listAdapters(adaptersRoot: string, resolveModel?: (id: string) => Promise<string | undefined>): Promise<TrainingAdapterView[]> {
  const views: TrainingAdapterView[] = [];
  for (const entry of await readdir(adaptersRoot, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const path = join(adaptersRoot, entry.name);
    try {
      const record = adapterRecordSchema.safeParse(JSON.parse(await readFile(join(path, ".orvlet-adapter.json"), "utf8")));
      if (record.success && record.data.id === entry.name) views.push({ record: record.data, path, sizeBytes: await folderBytes(path), evaluationReports: await inspectTrainingEvaluationReports(path, record.data, resolveModel) });
    } catch {
      // Still training, or not an Orvlet adapter.
    }
  }
  return views.sort((a, b) => b.record.createdAt - a.record.createdAt);
}

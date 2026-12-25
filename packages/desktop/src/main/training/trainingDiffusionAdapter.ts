import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { TrainingJob, TrainingRequest } from "@orvlet/shared/train-and-export";
import type { ExportContext } from "./trainingExports.js";

/**
 * Image diffusion / paired-edit adapter job (specs/diffusion-adapter-training-row-1559.md). One
 * engine process: `orvlet-engine diffusion-train` trains, writes the adapter, then reloads that file
 * through the shipping loader and compares it with the base on held-out references. Exit 0 means the
 * reloaded adapter beat the base, 3 means it trained but did not, anything else is a refusal or error.
 * No Python and no network.
 */
export type DiffusionAdapterRequest = Extract<TrainingRequest, { op: "trainDiffusionAdapter" }>;

const FLAGS: ReadonlyArray<readonly [keyof DiffusionAdapterRequest, string]> = [
  ["rank", "--rank"],
  ["alpha", "--alpha"],
  ["steps", "--steps"],
  ["batchSize", "--batch"],
  ["learningRate", "--learning-rate"],
  ["resolution", "--resolution"],
  ["seed", "--seed"],
  ["strength", "--strength"],
  ["guidance", "--guidance"],
  ["captionDropout", "--caption-dropout"],
  ["previewSteps", "--preview-steps"],
];

export function diffusionAdapterArguments(request: DiffusionAdapterRequest, outputDirectory: string): string[] {
  const args = ["diffusion-train", "--model", request.modelPath, "--dataset", request.datasetPath, "--output", outputDirectory];
  for (const [key, flag] of FLAGS) {
    const value = request[key];
    if (value !== undefined) args.push(flag, String(value));
  }
  return args;
}

async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then((info) => info.isDirectory(), () => false);
}

export async function runDiffusionAdapterJob(context: ExportContext, job: TrainingJob, request: DiffusionAdapterRequest): Promise<void> {
  if (!context.engineExecutable) return context.finish(job.id, { error: "This build does not include the Orvlet Engine, which trains image adapters." });
  if (!(await isDirectory(request.modelPath))) return context.finish(job.id, { error: `${request.modelPath} is not a model folder.` });
  if (!(await isDirectory(request.datasetPath))) return context.finish(job.id, { error: `${request.datasetPath} is not a dataset folder.` });
  const output = join(context.jobDirectory(job.id), "adapter");
  const result = await context.runner.runStep(job.id, "Training and re-evaluating the image adapter", context.engineExecutable, diffusionAdapterArguments(request, output));
  if (result.code === 0) return context.finish(job.id, { outputPath: output });
  if (result.code === 3) {
    let detail = "";
    try {
      const evaluation = JSON.parse(await readFile(join(output, "evaluation.json"), "utf8")) as { deltaLoss?: number; deltaPixelMSE?: number };
      detail = ` (held-out loss change ${evaluation.deltaLoss?.toExponential(2)}, pixel error change ${evaluation.deltaPixelMSE?.toExponential(2)})`;
    } catch {
      // The report is the job's own file; its absence only shortens the message.
    }
    return context.finish(job.id, { error: `The adapter trained but did not beat the base model on the held-out references${detail}. It was not accepted; evaluation.json in the job folder has the numbers.` });
  }
  const reason = result.spawnError ?? `exit code ${result.code ?? "unknown"}${result.signal ? ` (signal ${result.signal})` : ""}`;
  return context.finish(job.id, { error: `Image adapter training failed: ${reason}. The job's worker.log names the refusal.` });
}

import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import {
  shortlistDrafterConfigSchema,
  shortlistDrafterProvenanceSchema,
  shortlistDrafterStepLine,
  shortlistDrafterSummary,
  shortlistDrafterWorkerEventSchema,
  shortlistDrafterWorkerJob,
  type ShortlistDrafterRequest,
  type TrainingJob,
} from "@orvlet/shared/train-and-export";
import type { ExportContext } from "./trainingExports.js";
import { hashRegularFile, hashTrainingModelDirectory } from "./trainingEvidenceFiles.js";

/** The worker's provenance file next to the drafter (orvlet_shortlist_drafter.PROVENANCE_NAME). */
export const SHORTLIST_DRAFTER_PROVENANCE_FILE = "orvlet-drafter-provenance.json";

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

async function moveFolder(source: string, destination: string): Promise<void> {
  try {
    await rename(source, destination);
  } catch {
    // Different volume: copy the tree (the drafter folder holds files and one `dense` folder).
    await mkdir(destination, { recursive: true });
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (entry.isDirectory()) await moveFolder(join(source, entry.name), join(destination, entry.name));
      else await copyFile(join(source, entry.name), join(destination, entry.name));
    }
    await rm(source, { recursive: true, force: true });
  }
}

type TargetConfig = { model_type?: unknown; hidden_size?: unknown; num_hidden_layers?: unknown; vocab_size?: unknown };

/** The target's config when it is a local Qwen3 model, else a reason. */
export async function shortlistDrafterTargetProblem(model: OrvletEngineModel): Promise<string | undefined> {
  if (model.kind !== "chat" || (model.format !== "mlx" && model.format !== "safetensors")) {
    return "Drafter training needs a local Qwen3 MLX chat model from the Library.";
  }
  let config: TargetConfig;
  try {
    config = JSON.parse(await readFile(join(model.path, "config.json"), "utf8")) as TargetConfig;
  } catch {
    return "The target model's config.json could not be read.";
  }
  if (config.model_type !== "qwen3") return "Shortlist drafters draft for a local Qwen3 MLX text target (model_type qwen3).";
  return undefined;
}

function workerFailure(lines: readonly string[], fallback: string): string {
  for (const line of lines) {
    const parsed = parseEvent(line);
    if (parsed?.event === "error") return parsed.message;
  }
  return fallback;
}

function parseEvent(line: string) {
  try {
    const result = shortlistDrafterWorkerEventSchema.safeParse(JSON.parse(line));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Shortlist drafter training job (row 1690, specs/orvlet-engine-eagle4-speculation-rows-1688-1690.md,
 * "Model Lab job"). The worker trains into a staging folder in the job folder. Main then checks that
 * the target tree is unchanged, validates the provenance and config, and moves the drafter into the
 * models folder, where the Engine discovers it.
 */
export async function runShortlistDrafterJob(
  context: ExportContext,
  job: TrainingJob,
  python: string,
  input: { target: OrvletEngineModel; outputDirectory: string; request: ShortlistDrafterRequest },
): Promise<void> {
  const { target, request } = input;
  const problem = await shortlistDrafterTargetProblem(target);
  if (problem) return context.finish(job.id, { error: problem });
  if (await exists(input.outputDirectory)) return context.finish(job.id, { error: `${input.outputDirectory} already exists.` });
  let datasetSHA256: string;
  try {
    datasetSHA256 = await hashRegularFile(request.datasetPath);
  } catch {
    return context.finish(job.id, { error: "The dataset is not a readable regular file." });
  }
  const targetBefore = await hashTrainingModelDirectory(target.path).catch(() => undefined);
  if (!targetBefore) return context.finish(job.id, { error: "The target model could not be hashed as a stable local file tree." });
  const targetConfig = JSON.parse(await readFile(join(target.path, "config.json"), "utf8")) as TargetConfig;

  const directory = context.jobDirectory(job.id);
  const staged = join(directory, "drafter");
  await rm(staged, { recursive: true, force: true });
  const jobPath = join(directory, "drafter.json");
  await writeFile(jobPath, JSON.stringify(shortlistDrafterWorkerJob(request, { modelPath: target.path, outputDirectory: staged })), { mode: 0o600 });

  let lastLine = "";
  const run = await context.runner.runStep(job.id, "Starting the drafter worker", python, ["-E", "-s", "-B", context.workerScript, "drafter-train", jobPath], {}, (line) => {
    const event = parseEvent(line);
    const step = event ? shortlistDrafterStepLine(event) : undefined;
    if (step && step !== lastLine) {
      lastLine = step;
      context.runner.setStep(job.id, step);
    }
  });
  if (run.code !== 0 || run.spawnError) {
    return context.finish(job.id, {
      error: `Drafter training: ${workerFailure(run.lines, run.spawnError ?? `The worker ended (${run.signal ? `signal ${run.signal}` : `exit code ${run.code ?? "unknown"}`}). The job's worker.log has the details.`)}`,
    });
  }
  const targetAfter = await hashTrainingModelDirectory(target.path).catch(() => undefined);
  if (targetAfter !== targetBefore) return context.finish(job.id, { error: "The target model changed while the drafter was training; nothing was added." });
  let provenance: ReturnType<typeof shortlistDrafterProvenanceSchema.parse>;
  let config: ReturnType<typeof shortlistDrafterConfigSchema.parse>;
  try {
    provenance = shortlistDrafterProvenanceSchema.parse(JSON.parse(await readFile(join(staged, SHORTLIST_DRAFTER_PROVENANCE_FILE), "utf8")));
    config = shortlistDrafterConfigSchema.parse(JSON.parse(await readFile(join(staged, "config.json"), "utf8")));
  } catch {
    return context.finish(job.id, { error: "Drafter training: the worker did not write a valid drafter and provenance; nothing was added." });
  }
  if (provenance.dataset.sha256 !== datasetSHA256) return context.finish(job.id, { error: "The worker trained on a different dataset file; nothing was added." });
  if (
    config.target.hidden_size !== targetConfig.hidden_size ||
    config.target.num_hidden_layers !== targetConfig.num_hidden_layers ||
    config.target.vocab_size !== targetConfig.vocab_size
  ) {
    return context.finish(job.id, { error: "The drafter was written for a different target; nothing was added." });
  }
  const weights = await hashRegularFile(join(staged, "model.safetensors")).catch(() => undefined);
  if (weights !== provenance.weights.shortlist) return context.finish(job.id, { error: "The drafter weights do not match its provenance; nothing was added." });
  if (await exists(input.outputDirectory)) return context.finish(job.id, { error: `${input.outputDirectory} already exists.` });
  await writeFile(
    join(staged, ".orvlet-model.json"),
    JSON.stringify(
      {
        derivedFrom: { baseModel: target.id, shortlistDrafter: { targetTreeSHA256: targetBefore, datasetSHA256, weightsSHA256: weights } },
        ...(target.license ? { license: { id: target.license.id, name: target.license.name, link: target.license.link } } : {}),
        createdAt: new Date(context.now()).toISOString(),
      },
      null,
      2,
    ),
  );
  await mkdir(join(input.outputDirectory, ".."), { recursive: true });
  await moveFolder(staged, input.outputDirectory);
  context.finish(job.id, { outputPath: input.outputDirectory, summary: shortlistDrafterSummary(provenance) });
}

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { exportLines, runScriptOnRunner, runnerIdentity, shQuote, type RunnerEnvironment } from "@orvlet/shared/node/runner-environments";
import {
  RUNNER_TRAINING_MAX_UPLOAD_BYTES,
  runnerTrainingReviewSchema,
  runnerUploadDigestInput,
  type RunnerTrainingJob,
  type RunnerTrainingReview,
  type RunnerTrainingUploadFile,
  type RunnerTrainingWorkload,
} from "@orvlet/shared/train-and-export";
import { writePrivate } from "./externalTrainingStoreRow1562.js";
import { resolveRunnerEnvironment, runnerPython, sha256OfLocalFile, type RunnerTrainingHost } from "./runnerTrainingRemoteRow1562.js";
import type { ReviewContext } from "./runnerTrainingReviewRow1562.js";

/**
 * The `diffusion-lora` runner workload (row 1559, specs/diffusion-adapter-training-row-1559.md, "Runner
 * route"): a FLUX.2 Klein caption LoRA trained on the user's runner by `orvlet_diffusion_lora_torch.py`
 * against the runner's own copy of the base, then accepted only after the engine's shipping loader
 * re-evaluates the imported file on this Mac (`orvlet-engine diffusion-eval`).
 */
type DiffusionWorkload = Extract<RunnerTrainingWorkload, { kind: "diffusion-lora" }>;
const TRAINER = "orvlet_diffusion_lora_torch.py";
const IMAGE = /\.(?:png|jpe?g)$/iu;
const SAFE_NAME = /^[A-Za-z0-9._+@-]+(?:\/[A-Za-z0-9._+@-]+)*$/u;
const EVALUATION_TIMEOUT_MS = 60 * 60_000;

/** The engine's base fingerprint: SHA-256 of transformer/config.json, then `\n<name>:<size>` per weight file. */
export async function localDiffusionFingerprint(folder: string): Promise<string> {
  const transformer = join(folder, "transformer");
  const hash = createHash("sha256").update(await readFile(join(transformer, "config.json")));
  const weights = (await readdir(transformer)).filter((name) => name.endsWith(".safetensors")).sort();
  if (weights.length === 0) throw new Error(`${basename(folder)} has no transformer weights.`);
  for (const name of weights) hash.update(`\n${name}:${(await stat(await realpath(join(transformer, name)))).size}`);
  return hash.digest("hex");
}

/** The same fingerprint computed on the runner, by its own Python, for its copy of the base. */
export async function runnerDiffusionFingerprint(host: RunnerTrainingHost, environment: RunnerEnvironment, modelPath: string): Promise<string> {
  const program = [
    "import hashlib,os,sys",
    "t=os.path.join(sys.argv[1],'transformer')",
    "h=hashlib.sha256(open(os.path.join(t,'config.json'),'rb').read())",
    "[h.update(('\\n%s:%d'%(n,os.path.getsize(os.path.realpath(os.path.join(t,n))))).encode()) for n in sorted(x for x in os.listdir(t) if x.endswith('.safetensors'))]",
    "print(h.hexdigest())",
  ].join("\n");
  const script = [...exportLines(environment.env), `${shQuote(runnerPython(environment))} -c ${shQuote(program)} ${shQuote(modelPath)}`, ""].join("\n");
  const result = await runScriptOnRunner(environment, script, { env: host.env, timeoutMs: 120_000, ...(host.sshProgram ? { sshProgram: host.sshProgram } : {}) });
  const fingerprint = result.stdout.trim();
  if (result.exitCode !== 0 || !/^[0-9a-f]{64}$/u.test(fingerprint)) {
    throw new Error(`The runner could not read its FLUX.2 Klein folder ${modelPath}: ${result.stderr.trim().split("\n").slice(-2).join(" ").slice(0, 300) || "no answer"}.`);
  }
  return fingerprint;
}

/** Upload review for `diffusion-lora`: the dataset folder's files and the trainer; the base is checked, not sent. */
export async function buildDiffusionReview(context: ReviewContext, request: { environment: string; workload: DiffusionWorkload }): Promise<RunnerTrainingReview> {
  const environment = await resolveRunnerEnvironment(context.host, request.environment);
  const workload = request.workload;
  const index = JSON.parse(await readFile(join(workload.modelPath, "model_index.json"), "utf8")) as { _class_name?: unknown };
  if (index._class_name !== "Flux2KleinPipeline") throw new Error(`${basename(workload.modelPath)} is not a FLUX.2 Klein folder; the runner trainer supports FLUX.2 Klein only.`);
  const local = await localDiffusionFingerprint(workload.modelPath);
  const remote = await runnerDiffusionFingerprint(context.host, environment, workload.runnerModelPath);
  if (remote !== local) throw new Error(`The runner's ${workload.runnerModelPath} is not the same FLUX.2 Klein as ${basename(workload.modelPath)} on this Mac (fingerprint ${remote.slice(0, 12)}… vs ${local.slice(0, 12)}…); nothing was sent.`);
  const datasetBytes = await readFile(join(workload.datasetPath, "dataset.json"));
  const dataset = JSON.parse(datasetBytes.toString("utf8")) as { mode?: unknown; license?: unknown; items?: Array<{ image?: unknown; split?: unknown }> };
  if (dataset.mode !== "caption") throw new Error("The runner image trainer supports caption datasets only.");
  if (typeof dataset.license !== "string" || !dataset.license.trim()) throw new Error("dataset.json needs a license; nothing is sent without one.");
  const items = Array.isArray(dataset.items) ? dataset.items : [];
  const root = await realpath(workload.datasetPath);
  const files: RunnerTrainingUploadFile[] = [];
  const sources: Record<string, string> = {};
  const add = async (role: RunnerTrainingUploadFile["role"], name: string, path: string) => {
    if (sources[name]) return;
    if (!SAFE_NAME.test(name) || name.split("/").includes("..")) throw new Error(`${name} is not a safe file name for a runner.`);
    const real = await realpath(path);
    const handle = await open(real, constants.O_RDONLY);
    await handle.close();
    sources[name] = real;
    files.push({ role, name, ...(await sha256OfLocalFile(real)) });
  };
  await add("dataset", "inputs/dataset/dataset.json", join(workload.datasetPath, "dataset.json"));
  let train = 0;
  let validation = 0;
  for (const item of items) {
    const image = typeof item.image === "string" ? item.image : "";
    const real = await realpath(join(workload.datasetPath, image)).catch(() => "");
    if (!real.startsWith(root + sep) || !IMAGE.test(real)) throw new Error(`The dataset image ${image.slice(0, 80)} is missing, outside the folder or not PNG/JPEG.`);
    await add("dataset", `inputs/dataset/${relative(root, real).split(sep).join("/")}`, real);
    if (item.split === "validation") validation += 1;
    else train += 1;
  }
  if (train === 0 || validation === 0) throw new Error("The dataset needs at least one train and one validation item.");
  for (const name of ["orvlet_runner_job.py", TRAINER]) await add("program", `program/${name}`, join(context.workerDirectory, name));
  const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  if (totalBytes > RUNNER_TRAINING_MAX_UPLOAD_BYTES) throw new Error("The dataset is larger than the runner upload limit.");
  const id = randomUUID();
  await mkdir(join(context.reviewsDirectory, id), { mode: 0o700 });
  const review = runnerTrainingReviewSchema.parse({
    id,
    environment: environment.name,
    identity: runnerIdentity(environment),
    workload,
    modelId: basename(workload.modelPath),
    datasetName: basename(workload.datasetPath).slice(0, 255) || "dataset",
    datasetSHA256: createHash("sha256").update(datasetBytes).digest("hex"),
    trainExamples: train,
    validExamples: validation,
    files,
    totalBytes,
    uploadSHA256: createHash("sha256").update(runnerUploadDigestInput(files)).digest("hex"),
    createdAt: context.now,
  });
  await writePrivate(join(context.reviewsDirectory, id, "sources.json"), `${JSON.stringify({ sources })}\n`);
  await writePrivate(join(context.reviewsDirectory, `${id}.json`), `${JSON.stringify(review, null, 2)}\n`);
  return review;
}

export function diffusionJobArgv(workload: DiffusionWorkload): string[] {
  return [
    "{python}", "-E", "-s", "-B", `program/${TRAINER}`, "train",
    "--model", workload.runnerModelPath, "--dataset", "inputs/dataset", "--output", "outputs/adapter",
    "--rank", String(workload.rank), "--alpha", String(workload.alpha), "--steps", String(workload.steps),
    "--learning-rate", String(workload.learningRate), "--resolution", String(workload.resolution), "--seed", String(workload.seed),
    "--device", workload.device, "--dtype", workload.dtype, ...(workload.gradientCheckpointing ? ["--gradient-checkpointing"] : []),
  ];
}

/** The imported file must be an `orvlet-diffusion-lora` v1 FLUX.2 Klein adapter for exactly the local base. */
export async function validateImportedDiffusionAdapter(directory: string, workload: DiffusionWorkload): Promise<number> {
  const handle = await open(join(directory, "adapter.safetensors"), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const prefix = Buffer.alloc(8);
    await handle.read(prefix, 0, 8, 0);
    const length = Number(prefix.readBigUInt64LE(0));
    if (!Number.isSafeInteger(length) || length < 2 || length > 64 * 1024 * 1024) throw new Error("The adapter has an invalid safetensors header.");
    const header = Buffer.alloc(length);
    await handle.read(header, 0, length, 8);
    const parsed = JSON.parse(header.toString("utf8")) as Record<string, unknown> & { __metadata__?: Record<string, string> };
    const metadata = parsed.__metadata__ ?? {};
    const expected = await localDiffusionFingerprint(workload.modelPath);
    if (metadata["orvlet.format"] !== "orvlet-diffusion-lora" || metadata["orvlet.version"] !== "1" || metadata["orvlet.family"] !== "flux2-klein") {
      throw new Error("The imported file is not an orvlet-diffusion-lora v1 FLUX.2 Klein adapter.");
    }
    if (metadata["orvlet.base_fingerprint"] !== expected) throw new Error("The imported adapter names a different base than the FLUX.2 Klein folder on this Mac.");
    if (Number(metadata["orvlet.rank"]) !== workload.rank) throw new Error("The imported adapter's rank differs from the requested rank.");
    const tensors = Object.keys(parsed).filter((key) => key !== "__metadata__");
    if (tensors.length === 0 || tensors.some((key) => !key.startsWith("transformer."))) throw new Error("The imported adapter has tensors outside the transformer.");
    return tensors.length;
  } finally {
    await handle.close();
  }
}

/**
 * Runs `orvlet-engine diffusion-eval` on the imported adapter against the local base and dataset. Exit 0:
 * improved; exit 3: measured but not better; anything else is a refusal. The evaluation folder is new.
 */
export async function evaluateDiffusionAdapter(engineExecutable: string, job: RunnerTrainingJob, adapterDirectory: string, outputDirectory: string, now: () => number): Promise<NonNullable<RunnerTrainingJob["evaluation"]>> {
  const workload = job.workload;
  if (workload.kind !== "diffusion-lora") throw new Error("Only an image adapter job is evaluated this way.");
  await rm(outputDirectory, { recursive: true, force: true });
  const args = [
    "diffusion-eval", "--model", workload.modelPath, "--adapter", join(adapterDirectory, "adapter.safetensors"),
    "--dataset", workload.datasetPath, "--output", outputDirectory, "--resolution", String(workload.resolution), "--seed", String(workload.seed),
  ];
  const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn(engineExecutable, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString("utf8")}`.slice(-4000);
    });
    child.stdout.resume();
    const timer = setTimeout(() => child.kill("SIGTERM"), EVALUATION_TIMEOUT_MS);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`The Orvlet Engine could not be started: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });
  if (result.code !== 0 && result.code !== 3) throw new Error(`The engine refused the imported adapter: ${result.stderr.trim().split("\n").slice(-2).join(" ").slice(0, 400)}`);
  const evaluation = JSON.parse(await readFile(join(outputDirectory, "evaluation.json"), "utf8")) as {
    improved?: boolean;
    checks?: { zeroScaleIdentity?: boolean };
    base?: { lossMean?: number; pixelMSEMean?: number };
    adapter?: { lossMean?: number; pixelMSEMean?: number };
  };
  return {
    improved: evaluation.improved === true && result.code === 0,
    zeroScaleIdentity: evaluation.checks?.zeroScaleIdentity === true,
    baseLoss: Number(evaluation.base?.lossMean),
    adapterLoss: Number(evaluation.adapter?.lossMean),
    basePixelMSE: Number(evaluation.base?.pixelMSEMean),
    adapterPixelMSE: Number(evaluation.adapter?.pixelMSEMean),
    directory: outputDirectory,
    evaluatedAt: now(),
  };
}

/** Checks the imported adapter, runs the engine's evaluation and words the verdict for the job history. */
export async function evaluateRunnerDiffusionJob(job: RunnerTrainingJob, engineExecutable: string | null | undefined, jobDirectory: string, now: () => number) {
  if (job.workload.kind !== "diffusion-lora") throw new Error("Only an image adapter job is evaluated by the engine.");
  if (!job.imported) throw new Error("Import and verify the outputs first.");
  if (!engineExecutable) throw new Error("This build does not include the Orvlet Engine, which evaluates image adapters.");
  const adapterDirectory = join(job.imported.directory, "adapter");
  if ((await sha256OfLocalFile(join(adapterDirectory, "adapter.safetensors")).catch(() => undefined))?.sha256 !== job.imported.adapterSHA256) {
    throw new Error("The imported adapter no longer matches its verified SHA-256; it was not evaluated.");
  }
  const evaluation = await evaluateDiffusionAdapter(engineExecutable, job, adapterDirectory, join(jobDirectory, `evaluation-${now()}`), now);
  const figures = `held-out flow loss ${evaluation.baseLoss.toFixed(5)} → ${evaluation.adapterLoss.toFixed(5)}, pixel error ${evaluation.basePixelMSE.toFixed(5)} → ${evaluation.adapterPixelMSE.toFixed(5)}`;
  const verdict = evaluation.improved
    ? `Accepted: on this Mac the reloaded adapter improved ${figures}${evaluation.zeroScaleIdentity ? ", with scale-0 identity" : ""}.`
    : `Not accepted: the reloaded adapter did not beat the base on this Mac (${figures}).`;
  return { evaluation, verdict };
}

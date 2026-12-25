import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RunnerEnvironment } from "@orvlet/shared/node/runner-environments";
import { RUNNER_TRAINING_MAX_IMPORT_BYTES, type RunnerTrainingJob } from "@orvlet/shared/train-and-export";
import { validateImportedDiffusionAdapter } from "./runnerDiffusionWorkloadRow1559.js";
import { validateImportedLoraAdapter } from "./runnerTrainingAdmissionRow1562.js";
import { sha256File } from "./trainingData.js";
import {
  RUNNER_TRAINING_FILE_NAME,
  RunnerTrainingError,
  downloadRemoteFile,
  prepareRemoteJob,
  readRemoteManifest,
  removeRemoteJob,
  resolveRunnerEnvironment,
  sha256OfLocalFile,
  uploadRemoteFile,
  verifyRemoteInputs,
  type RunnerTrainingHost,
} from "./runnerTrainingRemoteRow1562.js";

/**
 * Sending a job folder and bringing its outputs back (specs/runner-training-jobs-row-1562.md, "Submit"
 * steps 3–5 and "Retention and import"), on top of the single SSH operations in
 * runnerTrainingRemoteRow1562.ts. Shared by the row 1562 job service and the row 1564 runner route.
 */
export interface VerifiedOutputFile {
  readonly name: string;
  readonly bytes: number;
  readonly sha256: string;
}

/**
 * Downloads every file the runner's output manifest lists into `directory` (which must not exist yet)
 * and refuses unless the manifest's SHA-256 equals `expectedManifestSHA256` (recorded when the job
 * ended) and every file's size and SHA-256 match the manifest. On refusal nothing is left behind.
 */
export async function importVerifiedOutputs(
  host: RunnerTrainingHost,
  environment: RunnerEnvironment,
  remoteId: string,
  expectedManifestSHA256: string,
  directory: string,
  maxTotalBytes: number,
): Promise<{ manifestSHA256: string; files: VerifiedOutputFile[] }> {
  const manifestFile = await readRemoteManifest(host, environment, remoteId);
  if (manifestFile.sha256 !== expectedManifestSHA256) throw new RunnerTrainingError("The runner's output manifest changed after the job ended; nothing was imported.", "refused");
  let manifest: { files?: unknown };
  try {
    manifest = JSON.parse(manifestFile.bytes.toString("utf8")) as { files?: unknown };
  } catch {
    throw new RunnerTrainingError("The runner's output manifest is not JSON; nothing was imported.", "refused");
  }
  const files = Array.isArray(manifest.files) ? (manifest.files as VerifiedOutputFile[]) : [];
  let total = 0;
  for (const file of files) {
    if (typeof file?.name !== "string" || !RUNNER_TRAINING_FILE_NAME.test(file.name) || file.name.split("/").includes("..")) {
      throw new RunnerTrainingError("The manifest names an unsafe output path; nothing was imported.", "refused");
    }
    if (!Number.isSafeInteger(file.bytes) || file.bytes < 0 || !/^[0-9a-f]{64}$/u.test(String(file.sha256))) throw new RunnerTrainingError("The manifest is malformed; nothing was imported.", "refused");
    total += file.bytes;
  }
  if (total > maxTotalBytes) throw new RunnerTrainingError("The outputs are larger than the import limit; nothing was imported.", "refused");
  await mkdir(directory, { mode: 0o700 });
  try {
    for (const file of files) {
      const target = join(directory, ...file.name.split("/"));
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      const received = await downloadRemoteFile(host, environment, remoteId, file.name, target, file.bytes).catch((error: unknown) => {
        if (error instanceof RunnerTrainingError && error.kind === "refused") throw new RunnerTrainingError(`${file.name} does not match the runner's manifest (it is larger than listed); nothing was imported.`, "refused");
        throw error;
      });
      if (received.sha256 !== file.sha256 || received.bytes !== file.bytes) throw new RunnerTrainingError(`${file.name} does not match the runner's manifest; nothing was imported.`, "refused");
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return { manifestSHA256: manifestFile.sha256, files: files.map((file) => ({ name: file.name, bytes: file.bytes, sha256: file.sha256 })) };
}

export interface LaunchFile {
  /** Path inside the job folder (`inputs/...` or `program/...`). */
  readonly name: string;
  readonly localPath: string;
  readonly sha256: string;
  readonly bytes: number;
}

/**
 * Prepare, upload and verify one job folder (specs/runner-training-jobs-row-1562.md, steps 3–5). Any
 * failure after the folder exists removes it again: nothing ran.
 */
export async function sendRemoteJob(
  host: RunnerTrainingHost,
  environment: RunnerEnvironment,
  remoteId: string,
  jobFile: unknown,
  files: readonly LaunchFile[],
  signal?: AbortSignal,
): Promise<void> {
  const inputsFile = { version: 1, files: Object.fromEntries(files.map((file) => [file.name, { sha256: file.sha256, bytes: file.bytes }])) };
  await prepareRemoteJob(host, environment, remoteId, jobFile, inputsFile);
  try {
    for (const file of files) await uploadRemoteFile(host, environment, remoteId, file.localPath, file.name, file, signal);
    const verified = await verifyRemoteInputs(host, environment, remoteId);
    if (!verified.ok) {
      throw new RunnerTrainingError(`The runner's copy does not match the approved files (${verified.problems.map((problem) => `${problem.name}: ${problem.problem}`).slice(0, 3).join("; ")}).`, "refused");
    }
  } catch (error) {
    await removeRemoteJob(host, environment, remoteId).catch(() => undefined);
    throw error;
  }
}

/** The worker program sent to a runner: the train worker's top-level `orvlet_*.py` modules. */
export async function workerProgramFiles(workerDirectory: string): Promise<LaunchFile[]> {
  const files: LaunchFile[] = [];
  for (const name of (await readdir(workerDirectory)).sort()) {
    if (!/^orvlet_[a-z0-9_]+\.py$/u.test(name)) continue;
    const localPath = join(workerDirectory, name);
    files.push({ name: `program/${name}`, localPath, ...(await sha256OfLocalFile(localPath)) });
  }
  if (!files.some((file) => file.name === "program/orvlet_runner_job.py") || !files.some((file) => file.name === "program/orvlet_train.py")) {
    throw new RunnerTrainingError("The train worker program is incomplete in this build.", "refused");
  }
  return files;
}

/**
 * Imports a succeeded job's outputs into `<jobDirectory>/outputs` after manifest verification and the
 * workload's own adapter validation (LoRA shape for `sft-lora`; format, family and base fingerprint for
 * `diffusion-lora`). Nothing is kept when any check fails.
 */
export async function importRunnerJobOutputs(host: RunnerTrainingHost, job: RunnerTrainingJob, jobDirectory: string, now: number): Promise<{ imported: NonNullable<RunnerTrainingJob["imported"]>; message: string }> {
  if (!job.remote?.manifestSHA256) throw new Error("The runner did not record an output manifest for this job; nothing was imported.");
  const environment = await resolveRunnerEnvironment(host, job.environment, job.identity);
  const directory = join(jobDirectory, "outputs");
  const staging = join(jobDirectory, `.import-${randomUUID()}`);
  await mkdir(jobDirectory, { recursive: true, mode: 0o700 });
  try {
    const verified = await importVerifiedOutputs(host, environment, job.remoteId, job.remote.manifestSHA256, staging, RUNNER_TRAINING_MAX_IMPORT_BYTES);
    const workload = job.workload;
    const tensorCount = workload.kind === "diffusion-lora"
      ? await validateImportedDiffusionAdapter(join(staging, "adapter"), workload)
      : await validateImportedLoraAdapter(join(staging, "adapter"), workload.hyperparameters);
    await rm(directory, { recursive: true, force: true });
    await rename(staging, directory);
    const total = verified.files.reduce((sum, file) => sum + file.bytes, 0);
    const adapterSHA256 = await sha256File(join(directory, "adapter", workload.kind === "diffusion-lora" ? "adapter.safetensors" : "adapters.safetensors"));
    return {
      imported: { directory, manifestSHA256: verified.manifestSHA256, files: verified.files, importedAt: now, adapterSHA256, tensorCount },
      message: `Imported ${verified.files.length} files (${total} bytes); every SHA-256 matched the runner's manifest and the adapter has ${tensorCount} tensors of the requested shape.`,
    };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

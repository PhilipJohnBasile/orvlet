import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  pretrainingAttestationSchema,
  pretrainingExperimentIdSchema,
  pretrainingReportSchema,
  pretrainingRouteRecordSchema,
  pretrainingVerificationSchema,
  type PretrainingAttestation,
  type PretrainingExperimentRequest,
  type PretrainingExperimentView,
  type PretrainingReport,
  type TrainingJob,
} from "@orvlet/shared/train-and-export";
import type { ExportContext } from "./trainingExports.js";
import { hashRegularFile, readRegularFile } from "./trainingEvidenceFiles.js";
import { stageExternalUpload, type ExternalAdmission } from "./externalPretrainingRouteRow1564.js";
import type { RunnerRunRecord } from "./runnerPretrainingRouteRow1564.js";

/**
 * Bounded small-model and tokenizer pretraining experiments (row 1564,
 * specs/small-model-pretraining-row1564.md). The worker trains and measures; Main owns the
 * experiment directory, validates the report against the public schema, re-hashes every artifact the
 * report names and writes the attestation. A report the worker wrote is never trusted on its own.
 */

const REPORT_LIMIT_BYTES = 4 * 1024 * 1024;
const FILE_REPORT = "report.json";
const FILE_ATTESTATION = "attestation.json";
const FILE_VERIFICATION = "verification.json";
const FILE_ROUTE = "route.json";

export function pretrainingRoot(trainingRoot: string): string {
  return join(trainingRoot, "pretraining");
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function requireRegularFile(path: string, label: string): Promise<void> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`${label} was not found or is not a regular file.`);
}

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Reads and validates a report file; throws a bounded, user-readable error. */
export async function readPretrainingReport(directory: string): Promise<{ report: PretrainingReport; sha256: string }> {
  const path = join(directory, FILE_REPORT);
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw new Error("The experiment has no report.");
  if (info.size > REPORT_LIMIT_BYTES) throw new Error("The experiment report is larger than the supported limit.");
  const content = await readRegularFile(path);
  const parsed = pretrainingReportSchema.safeParse(JSON.parse(content.toString("utf8")));
  if (!parsed.success) throw new Error(`The experiment report does not match the report contract: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  return { report: parsed.data, sha256: sha256(content) };
}

function artifactPath(directory: string, relative: string): string {
  if (relative.startsWith("/") || relative.split("/").some((part) => part === ".." || part === "")) {
    throw new Error(`The report names an unsafe artifact path (${relative.slice(0, 80)}).`);
  }
  return join(directory, relative);
}

/** Re-hashes every artifact the report names. Returns the digests, or throws naming the first mismatch. */
export async function attestPretrainingExperiment(directory: string, now: () => number): Promise<PretrainingAttestation> {
  const { report, sha256: reportSha256 } = await readPretrainingReport(directory);
  if (report.status !== "completed") throw new Error("Only a completed experiment can be attested.");
  const named = report.artifacts;
  if (!named || Object.keys(named).length === 0) throw new Error("The completed report names no artifacts.");
  for (const required of ["manifest.json", "tokenizer.json", "model/model.safetensors", "model/config.json", "splits/train.jsonl", "splits/validation.jsonl"]) {
    if (!named[required]) throw new Error(`The completed report does not bind ${required}.`);
  }
  if (!report.reload?.ok) throw new Error("The completed report does not show a matching reload.");
  const artifacts: Record<string, string> = {};
  for (const [relative, expected] of Object.entries(named)) {
    const actual = await hashRegularFile(artifactPath(directory, relative)).catch(() => {
      throw new Error(`${relative} is missing or is not a regular file.`);
    });
    if (actual !== expected) throw new Error(`${relative} does not match the digest the worker reported.`);
    artifacts[relative] = actual;
  }
  if (artifacts["model/model.safetensors"] !== report.reload.modelSha256 || artifacts["tokenizer.json"] !== report.tokenizer?.sha256) {
    throw new Error("The reported reload does not bind the final model and tokenizer files.");
  }
  if (report.tokenizer?.trainedOnSplitSha256 !== artifacts["splits/train.jsonl"]) {
    throw new Error("The tokenizer was not trained on the frozen training split.");
  }
  const attestation: PretrainingAttestation = { format: "orvlet.pretraining-attestation", version: 1, reportSha256, artifacts, attestedAt: now() };
  await writeFile(join(directory, FILE_ATTESTATION), JSON.stringify(attestation, null, 2), { mode: 0o600 });
  return attestation;
}

async function readAttestation(directory: string, reportSha256: string): Promise<{ attested: boolean; problem?: string }> {
  try {
    const content = await readRegularFile(join(directory, FILE_ATTESTATION));
    const parsed = pretrainingAttestationSchema.safeParse(JSON.parse(content.toString("utf8")));
    if (!parsed.success) return { attested: false, problem: "The attestation file is invalid." };
    if (parsed.data.reportSha256 !== reportSha256) return { attested: false, problem: "The report changed after it was attested." };
    return { attested: true };
  } catch {
    return { attested: false, problem: "Main has not attested this experiment." };
  }
}

/** Every experiment under the root, newest first. Unreadable directories are skipped, never deleted. */
export async function listPretrainingExperiments(root: string): Promise<PretrainingExperimentView[]> {
  const names = await readdir(root).catch(() => [] as string[]);
  const views: PretrainingExperimentView[] = [];
  for (const id of names) {
    if (!pretrainingExperimentIdSchema.safeParse(id).success) continue;
    const directory = join(root, id);
    try {
      const { report, sha256: reportSha256 } = await readPretrainingReport(directory);
      const attestation = report.status === "completed" ? await readAttestation(directory, reportSha256) : { attested: false, problem: "A rejected experiment has no artifacts to attest." };
      let verification: PretrainingExperimentView["verification"];
      try {
        const parsed = pretrainingVerificationSchema.safeParse(JSON.parse((await readRegularFile(join(directory, FILE_VERIFICATION))).toString("utf8")));
        if (parsed.success) verification = parsed.data;
      } catch {
        verification = undefined;
      }
      let route: PretrainingExperimentView["route"];
      try {
        const parsed = pretrainingRouteRecordSchema.safeParse(JSON.parse((await readRegularFile(join(directory, FILE_ROUTE))).toString("utf8")));
        if (parsed.success) route = parsed.data;
      } catch {
        route = undefined;
      }
      views.push({
        id,
        path: directory,
        report,
        attested: attestation.attested,
        ...(attestation.problem ? { attestationProblem: attestation.problem } : {}),
        ...(verification ? { verification } : {}),
        ...(route ? { route } : {}),
      });
    } catch {
      continue;
    }
  }
  return views.sort((a, b) => b.report.createdAt.localeCompare(a.report.createdAt));
}

export async function removePretrainingExperiment(root: string, id: string): Promise<void> {
  if (!pretrainingExperimentIdSchema.safeParse(id).success) throw new Error("That experiment name is not valid.");
  const directory = join(root, id);
  if (!(await exists(directory))) throw new Error("No experiment with that name exists.");
  await rm(directory, { recursive: true, force: true });
}

function progressLabel(line: string): string | undefined {
  try {
    const value = JSON.parse(line) as { event?: string; stage?: string; step?: number; steps?: number; validationLoss?: number };
    if (value.event === "pretrainProgress" && typeof value.step === "number" && typeof value.steps === "number") {
      const loss = typeof value.validationLoss === "number" ? `, held-out loss ${value.validationLoss.toFixed(3)}` : "";
      return `Training step ${value.step} of ${value.steps}${loss}`;
    }
    if (value.event === "pretrainStage" && typeof value.stage === "string") {
      const labels: Record<string, string> = {
        splits: "Freezing the train, validation and test splits",
        "leakage-check": "Checking the splits for leakage",
        tokenizer: "Training the tokenizer",
        baselines: "Measuring baselines",
        train: "Training the model",
        save: "Saving the model",
        reload: "Reloading the saved model from disk",
        domain: "Generating and checking notation samples",
      };
      return labels[value.stage];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function failureText(lines: readonly string[]): string | undefined {
  for (const line of [...lines].reverse()) {
    try {
      const value = JSON.parse(line) as { event?: string; message?: string };
      if (value.event === "error" && value.message) return value.message;
    } catch {
      continue;
    }
  }
  return undefined;
}

export interface PretrainingJobInput {
  readonly experimentDirectory: string;
  readonly request: PretrainingExperimentRequest;
  /** Present only after `admitExternalRoute` (or the runner admission) accepted an explicitly selected route. */
  readonly external?: ExternalAdmission;
  /** Present for a runner route (row 1564 re-scope): what ran where; filled in while the run proceeds. */
  readonly runner?: RunnerRunRecord;
  /** How long a stopped external run may take to honor its abort signal before Orvlet stops waiting (tests shorten it). */
  readonly stopGraceMs?: number;
}

/** After a stop, Orvlet waits this long for the provider to settle, then ends the job and discards any later result. */
export const EXTERNAL_STOP_GRACE_MS = 15_000;

/** Checks the paths the request names before any process starts. */
export async function assertPretrainingInputs(request: PretrainingExperimentRequest): Promise<void> {
  if (request.corpus.mode === "auto") await requireRegularFile(request.corpus.path, "The corpus file");
  else {
    await requireRegularFile(request.corpus.trainPath, "The training split");
    await requireRegularFile(request.corpus.validationPath, "The validation split");
    if (request.corpus.testPath) await requireRegularFile(request.corpus.testPath, "The test split");
  }
  if (request.tokenizer.tokenizerPath) await requireRegularFile(request.tokenizer.tokenizerPath, "The tokenizer file");
}

export async function runPretrainingJob(context: ExportContext, job: TrainingJob, python: string, input: PretrainingJobInput): Promise<void> {
  const jobDirectory = context.jobDirectory(job.id);
  const staging = join(jobDirectory, "experiment");
  await rm(staging, { recursive: true, force: true });
  const { request } = input;
  const config = {
    experimentDirectory: staging,
    name: request.name,
    license: request.license,
    corpus: request.corpus,
    seed: request.seed,
    tokenizer: request.tokenizer.tokenizerPath
      ? { vocabSize: request.tokenizer.vocabSize, tokenizerPath: request.tokenizer.tokenizerPath }
      : { vocabSize: request.tokenizer.vocabSize },
    model: request.model,
    training: request.training,
    domain: request.domain,
    createdAt: new Date(context.now()).toISOString().replace(/\.\d+Z$/u, "Z"),
  };
  let result: { code: number | null; signal: string | null; lines: string[]; spawnError?: string };
  let chargedCents = 0;
  if (input.external) {
    const external = input.external;
    const signal = context.runner.beginExternalRun(job.id);
    const uploadDirectory = join(jobDirectory, "upload");
    context.runner.setStep(job.id, `Verifying the approved upload for ${external.provider.label}`);
    await mkdir(staging, { recursive: true, mode: 0o700 });
    try {
      const upload = await stageExternalUpload(external.files, request, uploadDirectory);
      if (signal.aborted) throw signal.reason;
      context.runner.setStep(job.id, `Running on ${external.provider.label} (explicitly selected external route)`);
      const running = external.provider.run({ files: upload.files, request: upload.request, outputDirectory: staging, budgetMaxCents: external.budgetMaxCents, signal });
      running.catch(() => undefined);
      const cancelled = new Promise<never>((_resolve, reject) => {
        const fire = () => {
          const timer = setTimeout(() => reject(signal.reason instanceof Error ? signal.reason : new Error("The job was stopped.")), input.stopGraceMs ?? EXTERNAL_STOP_GRACE_MS);
          timer.unref?.();
        };
        if (signal.aborted) fire();
        else signal.addEventListener("abort", fire, { once: true });
      });
      chargedCents = (await Promise.race([running, cancelled])).chargedCents;
      result = { code: 0, signal: null, lines: [] };
    } catch (error) {
      const message = `${external.provider.label} failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 400);
      result = { code: 1, signal: null, lines: [JSON.stringify({ event: "error", message })] };
    } finally {
      context.runner.endExternalRun(job.id);
      await rm(uploadDirectory, { recursive: true, force: true });
    }
    if (signal.aborted) {
      // Stopped by the user or by quit: whatever the provider returned is discarded.
      await rm(staging, { recursive: true, force: true });
      return context.finish(job.id, { error: "The external run was stopped." });
    }
    if (result.code === 0 && (!Number.isInteger(chargedCents) || chargedCents < 0 || chargedCents > input.external.budgetMaxCents)) {
      await rm(staging, { recursive: true, force: true });
      return context.finish(job.id, {
        error: `${input.external.provider.label} reported a charge of ${chargedCents} cents, above the approved ${input.external.budgetMaxCents} cent ceiling. The result was discarded; check your provider account.`,
      });
    }
  } else {
    const configPath = join(jobDirectory, "pretrain.json");
    await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
    result = await context.runner.runStep(
      job.id,
      "Starting the pretraining worker",
      python,
      ["-E", "-s", "-B", context.workerScript, "pretrain", configPath],
      {},
      (line) => {
        const label = progressLabel(line);
        if (label) context.runner.setStep(job.id, label);
      },
    );
  }
  // A rejected experiment keeps its report so the Train tab can show exactly why.
  let reportPresent = false;
  try {
    await readPretrainingReport(staging);
    reportPresent = true;
  } catch {
    reportPresent = false;
  }
  const finalDirectory = input.experimentDirectory;
  const keepReport = async () => {
    if (!reportPresent) return;
    await mkdir(join(finalDirectory, ".."), { recursive: true, mode: 0o700 });
    await rm(finalDirectory, { recursive: true, force: true });
    await rename(staging, finalDirectory);
  };
  if (result.code !== 0) {
    const reason =
      failureText(result.lines) ??
      (result.spawnError
        ? `${python} could not be started: ${result.spawnError}`
        : `The pretraining worker failed (${result.signal ? `signal ${result.signal}` : `exit code ${result.code ?? "unknown"}`}). The job's worker.log has the details.`);
    await keepReport();
    return context.finish(job.id, { error: reason });
  }
  try {
    const { report } = await readPretrainingReport(staging);
    if (report.status !== "completed") {
      await keepReport();
      return context.finish(job.id, { error: report.rejections[0]?.message ?? "The experiment was rejected." });
    }
    await rm(finalDirectory, { recursive: true, force: true });
    await mkdir(join(finalDirectory, ".."), { recursive: true, mode: 0o700 });
    await rename(staging, finalDirectory);
    await attestPretrainingExperiment(finalDirectory, context.now);
    if (input.external) {
      const record = {
        format: "orvlet.pretraining-route",
        version: 1,
        kind: input.runner ? "runner" : "external",
        providerId: input.external.provider.id,
        uploaded: input.external.files.map((file) => ({ role: file.role, sha256: file.sha256, bytes: file.bytes })),
        budgetMaxCents: input.external.budgetMaxCents,
        quotedCents: input.external.quotedCents,
        recordedAt: context.now(),
        ...(input.runner ? { runner: { ...input.runner } } : {}),
      };
      await writeFile(join(finalDirectory, FILE_ROUTE), JSON.stringify(pretrainingRouteRecordSchema.parse(record), null, 2), { mode: 0o600 });
    }
    context.finish(job.id, { outputPath: finalDirectory });
  } catch (error) {
    context.finish(job.id, { error: `The experiment could not be attested: ${error instanceof Error ? error.message : String(error)}` });
  }
}

/** Main re-hashes every artifact, then the worker re-checks leakage, drift and reload loss from disk. */
export async function runPretrainingVerification(context: ExportContext, job: TrainingJob, python: string, experimentDirectory: string): Promise<void> {
  try {
    await attestPretrainingExperiment(experimentDirectory, context.now);
  } catch (error) {
    await rm(join(experimentDirectory, FILE_ATTESTATION), { force: true });
    return context.finish(job.id, { error: `Verification failed: ${error instanceof Error ? error.message : String(error)}` });
  }
  const configPath = join(context.jobDirectory(job.id), "verify-pretrain.json");
  await writeFile(configPath, JSON.stringify({ experimentDirectory }), { mode: 0o600 });
  const result = await context.runner.runStep(job.id, "Re-checking the experiment from disk", python, ["-E", "-s", "-B", context.workerScript, "verify-pretrain", configPath]);
  if (result.code !== 0) {
    return context.finish(job.id, { error: failureText(result.lines) ?? "Verification failed. The job's worker.log has the details." });
  }
  context.finish(job.id, { outputPath: experimentDirectory });
}

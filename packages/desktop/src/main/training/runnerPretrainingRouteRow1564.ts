import { randomBytes } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { readRunnerEnvironments, runnerEnvironmentPaths, runnerIdentity } from "@orvlet/shared/node/runner-environments";
import { RUNNER_TRAINING_MAX_IMPORT_BYTES, type PretrainingExperimentRequest, type RunnerTrainingRemoteStatus } from "@orvlet/shared/train-and-export";
import { ExternalRouteRefusal, planExternalUpload, type ExternalAdmission, type ExternalPretrainingProvider, type ExternalPretrainingRunInput, type ExternalUploadFile } from "./externalPretrainingRouteRow1564.js";
import {
  cancelRemoteJob,
  readRemoteStatus,
  removeRemoteJob,
  resolveRunnerEnvironment,
  sha256OfLocalFile,
  startRemoteJob,
  type RunnerTrainingHost,
} from "./runnerTrainingRemoteRow1562.js";
import { importVerifiedOutputs, sendRemoteJob, workerProgramFiles } from "./runnerTrainingTransferRow1562.js";

/**
 * The runner route of a pretraining experiment (row 1564, specs/small-model-pretraining-row1564.md,
 * "Runner route"): the same worker (`orvlet_train.py pretrain`) runs with the user's runner's Python
 * through the runner job layer of row 1562 (approved upload, wall-clock/CPU limit, cancel, verified
 * import). Main still validates `report.json` and attests the imported experiment exactly as for a
 * local run. Nothing is bought or provisioned; the quote is always 0 cents.
 */
export const RUNNER_PROVIDER_PREFIX = "runner:";
const POLL_MS = 3_000;
const TERMINAL = new Set(["succeeded", "failed", "cancelled", "timed-out", "cpu-limit", "lost", "missing"]);

export interface RunnerRunRecord {
  environment: string;
  identity: string;
  remoteId: string;
  maxMinutes: number;
  maxCpuMinutes?: number;
  retention: "keep-on-runner" | "delete-after-import";
  state?: string;
  wallSeconds?: number;
  cpuSeconds?: number;
  manifestSHA256?: string;
  remoteRemoved?: boolean;
}

/** Runner environments offered as places to run an experiment (Train card "Where to run"). */
export async function runnerPretrainingChoices(host: RunnerTrainingHost): Promise<Array<{ id: string; label: string }>> {
  try {
    return (await readRunnerEnvironments(runnerEnvironmentPaths(host.env).file)).map((environment) => ({
      id: `${RUNNER_PROVIDER_PREFIX}${environment.name}`,
      label: `Runner ${environment.name} (${runnerIdentity(environment)})`,
    }));
  } catch {
    return [];
  }
}

function relativeName(file: ExternalUploadFile): string {
  return `inputs/data/${basename(file.path)}`;
}

/** The worker's config with every path relative to the runner's job folder. */
function remoteConfig(request: PretrainingExperimentRequest, files: readonly ExternalUploadFile[], createdAt: string) {
  const of = (role: ExternalUploadFile["role"]) => {
    const file = files.find((item) => item.role === role);
    return file ? relativeName(file) : undefined;
  };
  const corpus = request.corpus.mode === "auto"
    ? { ...request.corpus, path: of("corpus")! }
    : { ...request.corpus, trainPath: of("train")!, validationPath: of("validation")!, ...(request.corpus.testPath ? { testPath: of("test")! } : {}) };
  const tokenizerPath = of("tokenizer");
  return {
    experimentDirectory: "outputs/experiment",
    name: request.name,
    license: request.license,
    corpus,
    seed: request.seed,
    tokenizer: tokenizerPath ? { vocabSize: request.tokenizer.vocabSize, tokenizerPath } : { vocabSize: request.tokenizer.vocabSize },
    model: request.model,
    training: request.training,
    domain: request.domain,
    createdAt,
  };
}

function runnerProvider(host: RunnerTrainingHost, workerDirectory: string, environmentName: string, identity: string, record: RunnerRunRecord, onStatus?: (status: RunnerTrainingRemoteStatus) => void): ExternalPretrainingProvider {
  return {
    id: `${RUNNER_PROVIDER_PREFIX}${environmentName}`,
    label: `runner ${environmentName}`,
    quote: async () => ({ cents: 0 }),
    run: async (input: ExternalPretrainingRunInput) => {
      const environment = await resolveRunnerEnvironment(host, environmentName, identity);
      const scratch = join(input.outputDirectory, "..", `.runner-config-${record.remoteId}.json`);
      await writeFile(scratch, `${JSON.stringify(remoteConfig(input.request, input.files, new Date().toISOString().replace(/\.\d+Z$/u, "Z")))}\n`, { mode: 0o600 });
      try {
        const files = [
          ...input.files.map((file) => ({ name: relativeName(file), localPath: file.path, sha256: file.sha256, bytes: file.bytes })),
          { name: "inputs/pretrain.json", localPath: scratch, ...(await sha256OfLocalFile(scratch)) },
          ...(await workerProgramFiles(workerDirectory)),
        ];
        const jobFile = {
          version: 1,
          id: record.remoteId,
          argv: ["{python}", "-E", "-s", "-B", "program/orvlet_train.py", "pretrain", "inputs/pretrain.json"],
          env: {},
          maxSeconds: record.maxMinutes * 60,
          ...(record.maxCpuMinutes ? { maxCpuSeconds: record.maxCpuMinutes * 60 } : {}),
          stopGraceSeconds: 30,
          stdinStop: false,
        };
        await sendRemoteJob(host, environment, record.remoteId, jobFile, files, input.signal);
        await startRemoteJob(host, environment, record.remoteId);
      } finally {
        await rm(scratch, { force: true });
      }
      // Follow until the runner reports an outcome; a stop or quit cancels the runner's job.
      let cancelSent = false;
      let status: RunnerTrainingRemoteStatus;
      for (;;) {
        if (input.signal.aborted && !cancelSent) {
          cancelSent = true;
          await cancelRemoteJob(host, environment, record.remoteId).catch(() => undefined);
        }
        status = await readRemoteStatus(host, environment, record.remoteId);
        onStatus?.(status);
        if (TERMINAL.has(status.state)) break;
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
      record.state = status.state;
      if (status.wallSeconds !== undefined) record.wallSeconds = status.wallSeconds;
      if (status.cpuSeconds !== undefined) record.cpuSeconds = status.cpuSeconds;
      if (status.manifestSHA256) record.manifestSHA256 = status.manifestSHA256;
      if (input.signal.aborted) throw new Error("The runner job was cancelled.");
      if (status.state === "timed-out") throw new Error(`The runner stopped the experiment at its ${record.maxMinutes}-minute wall-clock limit.`);
      if (status.state === "cpu-limit") throw new Error(`The runner stopped the experiment at its ${record.maxCpuMinutes}-minute CPU-time limit.`);
      if (status.state === "lost" || status.state === "missing") throw new Error("The runner lost the experiment (its supervisor stopped without an outcome).");
      // A rejected experiment exits non-zero but still leaves its report; both outcomes are imported and validated.
      if (!status.manifestSHA256) throw new Error("The runner recorded no output manifest.");
      const imported = join(input.outputDirectory, "..", `.runner-import-${record.remoteId}`);
      await importVerifiedOutputs(host, environment, record.remoteId, status.manifestSHA256, imported, RUNNER_TRAINING_MAX_IMPORT_BYTES);
      await rm(input.outputDirectory, { recursive: true, force: true });
      await rename(join(imported, "experiment"), input.outputDirectory).catch(async () => {
        await rm(imported, { recursive: true, force: true });
        throw new Error(status.state === "failed" ? `The worker failed on the runner: ${(status.stderrTail ?? "").split("\n").slice(-2).join(" ").slice(0, 300)}` : "The runner's outputs contain no experiment folder.");
      });
      await rm(imported, { recursive: true, force: true });
      if (record.retention === "delete-after-import") {
        await removeRemoteJob(host, environment, record.remoteId);
        record.remoteRemoved = true;
      }
      return { chargedCents: 0 };
    },
  };
}

/**
 * Admits a runner route before a job exists: the environment must still have the identity the user
 * approved, and the approved digests must equal exactly the files the experiment would send.
 */
export async function admitRunnerPretrainingRoute(
  request: PretrainingExperimentRequest,
  options: { readonly host: RunnerTrainingHost; readonly workerDirectory: string; readonly onStatus?: (status: RunnerTrainingRemoteStatus) => void },
): Promise<{ admission: ExternalAdmission; record: RunnerRunRecord }> {
  const route = request.route;
  if (route.kind !== "runner") throw new Error("admitRunnerPretrainingRoute needs a runner route.");
  let environment;
  try {
    environment = await resolveRunnerEnvironment(options.host, route.environment, route.expectedIdentity);
  } catch (error) {
    throw new ExternalRouteRefusal("unknown_provider", error instanceof Error ? error.message : String(error));
  }
  const files = await planExternalUpload(request);
  const planned = [...new Set(files.map((file) => file.sha256))].sort();
  const approved = [...new Set(route.uploadScope.approvedFileSha256)].sort();
  if (planned.length !== approved.length || planned.some((value, index) => value !== approved[index])) {
    throw new ExternalRouteRefusal("upload_scope_mismatch", `The approved upload scope (${approved.length} file digests) does not match the files this experiment would send (${planned.length}). Review the upload list and approve it again.`);
  }
  const record: RunnerRunRecord = {
    environment: environment.name,
    identity: runnerIdentity(environment),
    remoteId: `t-${randomBytes(6).toString("hex")}`,
    maxMinutes: route.budget.maxMinutes,
    ...(route.budget.maxCpuMinutes ? { maxCpuMinutes: route.budget.maxCpuMinutes } : {}),
    retention: route.retention,
  };
  const provider = runnerProvider(options.host, options.workerDirectory, environment.name, record.identity, record, options.onStatus);
  return { admission: { provider, files, quotedCents: 0, budgetMaxCents: 0 }, record };
}

/** The read-only upload plan for a runner (Train card "Review upload"): files and the runner identity. */
export async function planRunnerPretrainingUpload(request: PretrainingExperimentRequest, host: RunnerTrainingHost, providerId: string) {
  const name = providerId.slice(RUNNER_PROVIDER_PREFIX.length);
  const environment = await resolveRunnerEnvironment(host, name).catch((error: unknown) => {
    throw new ExternalRouteRefusal("unknown_provider", error instanceof Error ? error.message : String(error));
  });
  const files = await planExternalUpload(request);
  return {
    providerId,
    providerLabel: `Runner ${environment.name}`,
    identity: runnerIdentity(environment),
    quoteCents: 0,
    files: files.map((file) => ({ role: file.role, name: basename(file.path), sha256: file.sha256, bytes: file.bytes })),
  };
}

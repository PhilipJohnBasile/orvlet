import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { readRunnerEnvironments, runnerEnvironmentPaths, runnerIdentity } from "@orvlet/shared/node/runner-environments";
import {
  RUNNER_TRAINING_POLL_INTERVAL_MS,
  isRunnerTrainingFollowed,
  isRunnerTrainingTerminal,
  type RunnerTrainingBudget,
  type RunnerTrainingJob,
  type RunnerTrainingRemoteStatus,
  type RunnerTrainingRetention,
  type RunnerTrainingReview,
  type RunnerTrainingView,
  type RunnerTrainingWorkload,
} from "@orvlet/shared/train-and-export";
import { admitRunnerTrainingAdapter } from "./runnerTrainingAdmissionRow1562.js";
import {
  RunnerTrainingError,
  cancelRemoteJob,
  readRemoteStatus,
  removeRemoteJob,
  resolveRunnerEnvironment,
  runnerPython,
  sha256OfLocalFile,
  startRemoteJob,
  type RunnerTrainingHost,
} from "./runnerTrainingRemoteRow1562.js";
import { buildRunnerTrainingReview } from "./runnerTrainingReviewRow1562.js";
import { buildDiffusionReview, diffusionJobArgv, evaluateRunnerDiffusionJob } from "./runnerDiffusionWorkloadRow1559.js";
import { applyRunnerStatus, clipRunnerText, withRunnerEvent } from "./runnerTrainingStatusRow1562.js";
import { RunnerTrainingStoreRow1562 } from "./runnerTrainingStoreRow1562.js";
import { importRunnerJobOutputs, sendRemoteJob } from "./runnerTrainingTransferRow1562.js";

export interface RunnerTrainingModel {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

export interface RunnerTrainingServiceOptions {
  /** `{dataRoot}/training/runner/v1`. */
  readonly root: string;
  readonly host: RunnerTrainingHost;
  /** Resolves a Library catalog id to a trainable local model folder (refuses otherwise). */
  readonly resolveModel: (id: string) => Promise<RunnerTrainingModel>;
  /** Orvlet's train worker folder; its top-level `*.py` files are the program sent to the runner. */
  readonly workerDirectory: string;
  /** The adapter Library folder (`{dataRoot}/adapters`). */
  readonly adaptersRoot?: string;
  /** The Orvlet Engine, which re-evaluates imported image adapters (row 1559). */
  readonly engineExecutable?: string | null;
  readonly now?: () => number;
  readonly pollIntervalMs?: number;
  readonly logger?: { info(message: string): void; warn(message: string): void };
}


const STOP_GRACE_SECONDS = 60;

/**
 * Main's owner of training jobs on a user-owned SSH runner (specs/runner-training-jobs-row-1562.md).
 * Nothing is sent until the user approves a reviewed upload; afterwards it only follows, cancels,
 * imports or removes jobs the user submitted. It never retries a submission.
 */
export class RunnerTrainingServiceRow1562 {
  readonly #options: RunnerTrainingServiceOptions;
  readonly #now: () => number;
  readonly #store: RunnerTrainingStoreRow1562;
  readonly #queues = new Map<string, Promise<unknown>>();
  #timer: NodeJS.Timeout | undefined;
  #started = false;
  #disposed = false;
  #polling = false;

  constructor(options: RunnerTrainingServiceOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#store = new RunnerTrainingStoreRow1562(options.root, options.logger);
  }

  #serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(key) ?? Promise.resolve();
    const next = previous.then(work, work);
    this.#queues.set(key, next.catch(() => undefined));
    return next;
  }

  #event(job: RunnerTrainingJob, kind: string, message: string): RunnerTrainingJob {
    return withRunnerEvent(job, this.#now(), kind, message);
  }

  #saveJob(job: RunnerTrainingJob): Promise<RunnerTrainingJob> {
    return this.#store.saveJob(job, this.#now());
  }

  job(id: string): Promise<RunnerTrainingJob> {
    return this.#store.job(id);
  }

  async view(): Promise<RunnerTrainingView> {
    await this.#store.ensureReady();
    let environments: RunnerTrainingView["environments"] = [];
    let environmentsError: string | undefined;
    try {
      environments = (await readRunnerEnvironments(runnerEnvironmentPaths(this.#options.host.env).file)).map((environment) => ({
        name: environment.name,
        identity: runnerIdentity(environment),
        python: runnerPython(environment),
        ...(environment.description ? { description: environment.description } : {}),
      }));
    } catch (error) {
      environmentsError = clipRunnerText(error instanceof Error ? error.message : String(error));
    }
    return {
      environments,
      ...(environmentsError ? { environmentsError } : {}),
      jobs: (await this.#store.jobs()).sort((a, b) => b.createdAt - a.createdAt),
      reviews: (await this.#store.openReviews()).sort((a, b) => b.createdAt - a.createdAt),
    };
  }

  // ---- review ----------------------------------------------------------------------------

  /** Builds the exact upload list (names, sizes, SHA-256) without sending anything. */
  async review(request: { environment: string; workload: RunnerTrainingWorkload }): Promise<RunnerTrainingReview> {
    await this.#store.ensureReady();
    const context = {
      host: this.#options.host,
      resolveModel: this.#options.resolveModel,
      workerDirectory: this.#options.workerDirectory,
      reviewsDirectory: this.#store.reviewsDirectory,
      now: this.#now(),
    };
    const workload = request.workload;
    return workload.kind === "diffusion-lora"
      ? buildDiffusionReview(context, { environment: request.environment, workload })
      : buildRunnerTrainingReview(context, { environment: request.environment, workload });
  }

  // ---- submit ----------------------------------------------------------------------------

  async submit(request: {
    reviewId: string;
    uploadSHA256: string;
    confirmIdentity: string;
    approveUpload: true;
    budget: RunnerTrainingBudget;
    retention: RunnerTrainingRetention;
  }): Promise<RunnerTrainingJob> {
    await this.#store.ensureReady();
    const job = await this.#serial(`review:${request.reviewId}`, async () => {
      const review = await this.#store.review(request.reviewId);
      if (review.consumedByJobId) throw new Error("This upload review was already used. Review the upload again.");
      if (request.approveUpload !== true) throw new Error("Approve the upload first.");
      if (request.uploadSHA256 !== review.uploadSHA256) throw new Error("The approved upload digest does not match the review. Review the upload again.");
      if (request.confirmIdentity.trim() !== review.identity) throw new Error(`The confirmed runner (${clipRunnerText(request.confirmIdentity, 120)}) is not the reviewed runner ${review.identity}; nothing was sent.`);
      // Refuses when the environment was edited since the review, before anything is sent.
      await resolveRunnerEnvironment(this.#options.host, review.environment, review.identity);
      const sources = await this.#store.reviewSources(review);
      for (const file of review.files) {
        if (file.role === "model" || file.role === "program") continue;
        const now = await sha256OfLocalFile(sources[file.name]!).catch(() => undefined);
        if (!now || now.sha256 !== file.sha256 || now.bytes !== file.bytes) throw new Error(`${file.name} changed after the review; nothing was sent. Review the upload again.`);
      }
      const now = this.#now();
      const created: RunnerTrainingJob = {
        id: randomUUID(),
        remoteId: `t-${randomBytes(6).toString("hex")}`,
        environment: review.environment,
        identity: review.identity,
        reviewId: review.id,
        workload: review.workload,
        modelId: review.modelId,
        datasetName: review.datasetName,
        datasetSHA256: review.datasetSHA256,
        trainExamples: review.trainExamples,
        validExamples: review.validExamples,
        uploadSHA256: review.uploadSHA256,
        uploadBytes: review.totalBytes,
        uploadFiles: review.files.length,
        budget: request.budget,
        retention: request.retention,
        state: "submitting",
        events: [],
        createdAt: now,
        updatedAt: now,
      };
      // The job and its runner folder name exist before the first byte is sent; the review is single use.
      const saved = await this.#saveJob(this.#event(created, "submitting", `Approved upload of ${review.files.length} files (${review.totalBytes} bytes, digest ${review.uploadSHA256.slice(0, 16)}…) to ${review.identity}.`));
      await this.#store.consumeReview(review, saved.id);
      return { job: saved, review, sources };
    });
    return this.#serial(job.job.id, () => this.#send(job.job, job.review, job.sources));
  }

  async #send(job: RunnerTrainingJob, review: RunnerTrainingReview, sources: Record<string, string>): Promise<RunnerTrainingJob> {
    const host = this.#options.host;
    let current = job;
    let environment;
    try {
      environment = await resolveRunnerEnvironment(host, job.environment, job.identity);
      const jobFile = {
        version: 1,
        id: job.remoteId,
        argv: job.workload.kind === "diffusion-lora" ? diffusionJobArgv(job.workload) : ["{python}", "-E", "-s", "-B", "program/orvlet_train.py", "train", "inputs/train-job.json"],
        env: {},
        maxSeconds: job.budget.maxMinutes * 60,
        ...(job.budget.maxCpuMinutes ? { maxCpuSeconds: job.budget.maxCpuMinutes * 60 } : {}),
        stopGraceSeconds: STOP_GRACE_SECONDS,
        stdinStop: true,
      };
      await sendRemoteJob(host, environment, job.remoteId, jobFile, review.files.map((file) => ({ name: file.name, localPath: sources[file.name]!, sha256: file.sha256, bytes: file.bytes })));
      current = this.#event(current, "uploaded", `Sent ${review.files.length} files; the runner verified every SHA-256.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Nothing ran; `sendRemoteJob` removed any partial folder so it cannot be mistaken for a job.
      current = this.#event({ ...current, state: "failed", error: clipRunnerText(`Not started: ${message}`) }, "submit-failed", `Nothing was started: ${message}`);
      return this.#saveJob(current);
    }
    try {
      const started = await startRemoteJob(host, environment, job.remoteId);
      current = this.#event({ ...current, state: "running" }, "started", started === "started" ? `Started on ${job.identity} with a ${job.budget.maxMinutes}-minute limit${job.budget.maxCpuMinutes ? ` and a ${job.budget.maxCpuMinutes}-minute CPU limit` : ""}.` : "The runner reports this job folder was already started; following it.");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const ambiguous = error instanceof RunnerTrainingError && (error.kind === "ambiguous" || error.kind === "connection");
      current = ambiguous
        ? this.#event({ ...current, state: "submission-unconfirmed" }, "start-unconfirmed", `${message} Orvlet will read the runner's status; it does not send the start again.`)
        : this.#event({ ...current, state: "failed", error: clipRunnerText(`Not started: ${message}`) }, "start-failed", message);
    }
    current = await this.#saveJob(current);
    if (current.state === "running" || current.state === "submission-unconfirmed") {
      const refreshed = await this.#refreshUnlocked(current);
      void this.#reconcileTimer();
      return refreshed;
    }
    void this.#reconcileTimer();
    return current;
  }

  // ---- follow ----------------------------------------------------------------------------

  #syncTimer(followed: boolean): void {
    if (this.#started && !this.#disposed && followed) {
      if (!this.#timer) {
        this.#timer = setInterval(() => void this.#poll(), this.#options.pollIntervalMs ?? RUNNER_TRAINING_POLL_INTERVAL_MS);
        this.#timer.unref?.();
      }
    } else if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }

  async #reconcileTimer(): Promise<void> {
    if (this.#disposed || !this.#started) return;
    try {
      const jobs = await this.#store.jobs();
      if (this.#disposed) return;
      this.#syncTimer(jobs.some((job) => isRunnerTrainingFollowed(job.state)));
    } catch {
      // Leave timer state unchanged on transient read failure.
    }
  }

  start(): void {
    if (this.#disposed) return;
    this.#started = true;
    void this.#store.ensureReady().then(async () => {
      if (this.#disposed) return;
      for (const job of await this.#store.jobs()) {
        if (this.#disposed) return;
        if (job.state === "submitting") await this.#serial(job.id, () => this.#recoverSubmitting(job)).catch(() => undefined);
      }
      await this.#poll();
    }).catch(() => undefined);
  }

  dispose(): void {
    this.#disposed = true;
    this.#started = false;
    this.#syncTimer(false);
  }

  /** Orvlet stopped while sending: adopt a started job, otherwise record that nothing ran (never resubmit). */
  async #recoverSubmitting(job: RunnerTrainingJob): Promise<RunnerTrainingJob> {
    try {
      const environment = await resolveRunnerEnvironment(this.#options.host, job.environment, job.identity);
      const status = await readRemoteStatus(this.#options.host, environment, job.remoteId);
      if (status.state === "missing" || status.state === "prepared") {
        if (status.state === "prepared") await removeRemoteJob(this.#options.host, environment, job.remoteId).catch(() => undefined);
        return this.#saveJob(this.#event({ ...job, state: "failed", error: "Orvlet stopped while sending this job; it was not started and is not sent again." }, "interrupted", "Orvlet stopped while sending; the runner never started the job, and the partial folder was removed."));
      }
      return this.#refreshUnlocked(this.#event({ ...job, state: "running" }, "adopted", `Orvlet stopped while sending; the runner reports ${status.state}, so the job is followed, not sent again.`));
    } catch (error) {
      return this.#saveJob(this.#event({ ...job, state: "submission-unconfirmed" }, "recovery-pending", `Could not read the runner after a restart: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  async #poll(): Promise<void> {
    if (this.#polling || this.#disposed) return;
    this.#polling = true;
    try {
      for (const job of await this.#store.jobs()) {
        if (this.#disposed) return;
        if (isRunnerTrainingFollowed(job.state)) await this.refresh(job.id).catch(() => undefined);
      }
      if (!this.#disposed) {
        const remaining = await this.#store.jobs();
        this.#syncTimer(remaining.some((job) => isRunnerTrainingFollowed(job.state)));
      }
    } finally {
      this.#polling = false;
    }
  }

  refresh(jobId: string): Promise<RunnerTrainingJob> {
    return this.#serial(jobId, async () => {
      const updated = await this.#refreshUnlocked(await this.job(jobId));
      void this.#reconcileTimer();
      return updated;
    });
  }

  async #refreshUnlocked(job: RunnerTrainingJob): Promise<RunnerTrainingJob> {
    if (isRunnerTrainingTerminal(job.state) || job.state === "submitting") return job;
    let status: RunnerTrainingRemoteStatus;
    try {
      const environment = await resolveRunnerEnvironment(this.#options.host, job.environment, job.identity);
      status = await readRemoteStatus(this.#options.host, environment, job.remoteId);
    } catch (error) {
      return this.#saveJob(this.#event({ ...job, lastPolledAt: this.#now() }, "poll-failed", `Status check failed: ${error instanceof Error ? error.message : String(error)}`));
    }
    const applied = applyRunnerStatus(job, status, this.#now());
    // The runner enforces the limit; this is the second fence when its supervisor did not.
    if (applied.cancelForDeadline) await this.#cancelRemote(applied.job).catch(() => undefined);
    return this.#saveJob(applied.job);
  }

  async #cancelRemote(job: RunnerTrainingJob): Promise<"cancel-requested" | "not-running"> {
    const environment = await resolveRunnerEnvironment(this.#options.host, job.environment, job.identity);
    return cancelRemoteJob(this.#options.host, environment, job.remoteId);
  }

  cancel(jobId: string): Promise<RunnerTrainingJob> {
    return this.#serial(jobId, async () => {
      const job = await this.job(jobId);
      if (isRunnerTrainingTerminal(job.state)) throw new Error("This job has already ended.");
      if (job.state === "submitting") throw new Error("The job is still being sent; cancel it once it has started.");
      let next = this.#event({ ...job, cancelRequestedAt: this.#now(), state: "cancelling" }, "cancel-requested", "Cancel requested on this Mac.");
      try {
        const answer = await this.#cancelRemote(next);
        next = this.#event(next, "cancel-sent", answer === "cancel-requested" ? "The runner's supervisor received the cancel." : "The runner reports the job is not running.");
      } catch (error) {
        next = this.#event(next, "cancel-failed", `The cancel did not reach the runner: ${error instanceof Error ? error.message : String(error)}`);
      }
      next = await this.#saveJob(next);
      const refreshed = await this.#refreshUnlocked(next);
      void this.#reconcileTimer();
      return refreshed;
    });
  }

  // ---- outputs ---------------------------------------------------------------------------

  /** Downloads every output file, verifies it against the runner's manifest, then validates the adapter. */
  importOutputs(jobId: string): Promise<RunnerTrainingJob> {
    return this.#serial(jobId, async () => {
      const job = await this.job(jobId);
      if (job.state !== "succeeded") throw new Error("Only a succeeded job's outputs can be imported.");
      if (job.imported) throw new Error("The outputs were already imported.");
      if (job.remoteRemovedAt) throw new Error("The runner's copy was removed; there is nothing to import.");
      let next: RunnerTrainingJob;
      try {
        const { imported, message } = await importRunnerJobOutputs(this.#options.host, job, join(this.#store.jobsDirectory, job.id), this.#now());
        next = this.#event({ ...job, imported }, "imported", message);
      } catch (error) {
        await this.#saveJob(this.#event(job, "import-refused", error instanceof Error ? error.message : String(error)));
        throw error;
      }
      next = await this.#saveJob(next);
      if (job.retention === "delete-after-import") next = await this.#removeRemoteUnlocked(next, "Removed the runner's copy after the verified import, as chosen.");
      return next;
    });
  }

  removeRemote(jobId: string): Promise<RunnerTrainingJob> {
    return this.#serial(jobId, async () => {
      const job = await this.job(jobId);
      if (!isRunnerTrainingTerminal(job.state)) throw new Error("Cancel the job before removing it from the runner.");
      if (job.remoteRemovedAt) throw new Error("The runner's copy was already removed.");
      return this.#removeRemoteUnlocked(job, "Removed the job folder (uploaded files and outputs) from the runner.");
    });
  }

  async #removeRemoteUnlocked(job: RunnerTrainingJob, message: string): Promise<RunnerTrainingJob> {
    const environment = await resolveRunnerEnvironment(this.#options.host, job.environment, job.identity);
    await removeRemoteJob(this.#options.host, environment, job.remoteId);
    return this.#saveJob(this.#event({ ...job, remoteRemovedAt: this.#now() }, "remote-removed", message));
  }

  /** Copies an imported, verified adapter into the Library with its real training record. */
  admit(request: { jobId: string; adapterId: string; name: string; approveAdmission: true }): Promise<RunnerTrainingJob> {
    return this.#serial(request.jobId, async () => {
      const job = await this.job(request.jobId);
      await admitRunnerTrainingAdapter(job, this.#options.adaptersRoot, request, this.#now());
      return this.#saveJob(this.#event({ ...job, admittedAdapterId: request.adapterId }, "adapter-admitted", `Added to the adapter Library as "${request.adapterId}" for ${job.modelId.slice(0, 120)}.`));
    });
  }

  /** `diffusion-lora`: the engine's reloaded-artifact evaluation of the imported adapter on this Mac. */
  evaluate(jobId: string): Promise<RunnerTrainingJob> {
    return this.#serial(jobId, async () => {
      const job = await this.job(jobId);
      const { evaluation, verdict } = await evaluateRunnerDiffusionJob(job, this.#options.engineExecutable, join(this.#store.jobsDirectory, job.id), this.#now);
      return this.#saveJob(this.#event({ ...job, evaluation }, evaluation.improved ? "evaluated" : "evaluation-not-improved", verdict));
    });
  }

  /** Test seam: the job file as stored (used by acceptance tests to simulate an interrupted send). */
  async writeJobForTest(job: RunnerTrainingJob): Promise<void> {
    await this.#store.ensureReady();
    await this.#saveJob(job);
  }

  /** The private folder of a review (staged data files), for tests. */
  reviewDirectory(reviewId: string): string {
    return join(this.#store.reviewsDirectory, reviewId);
  }
}

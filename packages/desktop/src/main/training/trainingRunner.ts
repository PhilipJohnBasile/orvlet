/* eslint-disable max-lines -- The training runner owns worker lifecycle, events and resume in one place. */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RestartBackoff, waitForRestartDelay } from "@orvlet/shared/restart-backoff";
import {
  parseVlmEvaluationReport,
  parseVlmGrpoEvaluationReport,
  reduceTrainingJob,
  reduceVlmProgress,
  trainingWorkerEventSchema,
  type VlmGrpoTrainingJob,
  type VlmTrainingJob,
  type TrainingJob,
  type TrainingJobInput,
  isTrainingJobActive,
} from "@orvlet/shared/train-and-export";
import { trainingChildEnvironment, type StartTrainingProcess, type TrainingProcess } from "./trainingProcess.js";
import { resolveGemma4WorkerRecipe } from "./gemma4TrainingRecipeGate.js";
import type { TrainingJobStore } from "./trainingJobStore.js";
import { writeVisionAdapterRecord } from "./trainingVisionAdapterRecord.js";

/**
 * Runs one job's processes for the supervisor (specs/train-and-export.md, "Supervision"): the
 * fine-tuning worker with pause, stop, resume and crash restarts, and the single-process steps of the
 * export jobs. One process at a time; every input goes through the pure job reducer.
 */
export interface TrainingRunnerContext {
  readonly store: TrainingJobStore;
  readonly startProcess: StartTrainingProcess;
  readonly env: NodeJS.ProcessEnv;
  readonly workerScript: string;
  readonly now: () => number;
  readonly logger: { info(message: string): void; warn(message: string): void };
  /** Where a job's files live. */
  jobDirectory(id: string): string;
  /** Where a trained adapter lives (`{dataRoot}/adapters/<id>`). */
  adapterDirectory(adapterId: string): string;
  /** The Python the add-on uses, or an error naming what is missing. */
  python(): Promise<string>;
  /** The interpreter for vision-language jobs: the add-on's, which must also have `mlx-vlm` (row 1557). */
  visionLanguagePython?(): Promise<string>;
  /** Called after a training job completed, to write the adapter's record. */
  onTrainingCompleted(job: TrainingJob): Promise<void>;
  /** Restart policy for crashed workers (tests shorten it). */
  readonly backoff?: { failureWindowMs: number; maxFailuresInWindow: number; healthyAfterMs: number; initialDelayMs?: number };
}

export const TRAINING_STOP_GRACE_MS = 60_000;
export const TRAINING_QUIT_GRACE_MS = 3_000;

export function newJobId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 50);
  return `${slug || "job"}-${randomBytes(3).toString("hex")}`;
}

export class TrainingRunner {
  #current: { jobId: string; process: TrainingProcess; graceMs: number } | undefined;
  #restartTimers = new Map<string, AbortController>();
  #backoffs = new Map<string, RestartBackoff>();
  #disposed = false;
  /** Abort controllers of running external-compute pretraining jobs (row 1564). */
  #externalRuns = new Map<string, AbortController>();
  /** A fine-tune's `completed` event waits until its adapter is recorded, so "Done" means usable. */
  #completions = new Map<string, TrainingJobInput>();

  constructor(private readonly context: TrainingRunnerContext) {}

  get busyJobId(): string | undefined {
    return this.#current?.jobId;
  }

  apply(id: string, input: TrainingJobInput, options: { progressOnly?: boolean } = {}): TrainingJob | undefined {
    const job = this.context.store.get(id);
    if (!job) return undefined;
    const next = reduceTrainingJob(job, input, this.context.now());
    if (next !== job) this.context.store.put(next, options);
    return next;
  }

  #backoff(id: string): RestartBackoff {
    let backoff = this.#backoffs.get(id);
    if (!backoff) {
      const policy = this.context.backoff ?? { failureWindowMs: 60_000, maxFailuresInWindow: 3, healthyAfterMs: 60_000 };
      backoff = new RestartBackoff(policy);
      this.#backoffs.set(id, backoff);
    }
    return backoff;
  }

  /** Starts (or resumes) a training job's worker. The job must be `queued`. */
  async runTraining(id: string, options: { modelPath: string; userResumed?: boolean }): Promise<void> {
    if (this.#disposed) return;
    const job = this.context.store.get(id);
    if (!job || job.kind !== "train" || !job.hyperparameters || !job.adapterId) return;
    if (options.userResumed) this.#backoff(id).reset();
    const directory = this.context.jobDirectory(id);
    const adapterDirectory = this.context.adapterDirectory(job.adapterId);
    const start = job.lastCheckpoint ?? 0;
    const attempt = job.attempt + 1;
    const hp = job.hyperparameters;
    const gemma4Gate = await resolveGemma4WorkerRecipe({
      modelPath: options.modelPath,
      ...(job.baseModel ? { baseModel: job.baseModel } : {}),
      hyperparameters: hp,
    });
    if (!gemma4Gate.ok) {
      if (this.#disposed) return;
      this.apply(id, { type: "started", attempt });
      this.apply(id, {
        type: "event",
        attempt,
        event: { event: "error", message: `${gemma4Gate.code}: ${gemma4Gate.reason}` },
      });
      return;
    }
    const config = {
      adapterDirectory,
      modelPath: options.modelPath,
      dataDirectory: join(directory, "data"),
      iterations: hp.iterations,
      startIteration: start,
      saveEvery: hp.saveEvery,
      ...(start > 0
        ? {
            resumeAdapterFile: join(adapterDirectory, `${String(start).padStart(7, "0")}_adapters.safetensors`),
            // The worker verifies this full-state manifest; when it is missing, incomplete or drifted it
            // continues from the adapter alone and reports an optimizer restart (never a silent "exact").
            resumeStateManifest: join(adapterDirectory, `${String(start).padStart(7, "0")}_trainstate.json`),
          }
        : {}),
      ...(gemma4Gate.config.workerRecipe ? { gemma4Recipe: gemma4Gate.config.workerRecipe } : {}),
      ...(gemma4Gate.config.dpoLdAlpha !== undefined ? { dpoLdAlpha: gemma4Gate.config.dpoLdAlpha } : {}),
      hyperparameters: hp,
    };
    await mkdir(adapterDirectory, { recursive: true, mode: 0o700 });
    await writeFile(join(directory, "job.json"), JSON.stringify(config, null, 2), { mode: 0o600 });
    let python: string;
    try {
      python = await this.context.python();
    } catch (error) {
      if (this.#disposed) return;
      this.apply(id, { type: "started", attempt });
      this.apply(id, { type: "event", attempt, event: { event: "error", message: error instanceof Error ? error.message : String(error) } });
      return;
    }
    if (this.#disposed) return;
    this.apply(id, { type: "started", attempt });
    const startedAt = this.context.now();
    const process = this.context.startProcess({
      command: python,
      args: ["-E", "-s", "-B", this.context.workerScript, "train", join(directory, "job.json")],
      cwd: directory,
      env: trainingChildEnvironment(this.context.env),
      logFile: join(directory, "worker.log"),
      onLine: (line) => this.#onWorkerLine(id, attempt, line),
    });
    this.#current = { jobId: id, process, graceMs: TRAINING_STOP_GRACE_MS };
    const exit = await process.exited;
    if (this.#current?.process === process) this.#current = undefined;
    if (this.#disposed) return;
    const after = this.context.store.get(id);
    if (!after || after.attempt !== attempt) return;
    const completion = this.#completions.get(id);
    this.#completions.delete(id);
    if (completion && after.state === "running") {
      const finished = reduceTrainingJob(after, completion, this.context.now());
      try {
        await this.context.onTrainingCompleted(finished);
        this.context.store.put(finished);
      } catch (error) {
        this.apply(id, { type: "event", attempt, event: { event: "error", message: `The adapter could not be recorded: ${String(error)}` } });
      }
      return;
    }
    if (after.state !== "running" && after.state !== "pausing" && after.state !== "stopping") return;
    if (exit.spawnError) {
      this.apply(id, { type: "event", attempt, event: { event: "error", message: `${python} could not be started: ${exit.spawnError}` } });
      return;
    }
    if (after.state !== "running") {
      this.apply(id, { type: "exit", attempt, code: exit.code, signal: exit.signal, restart: "none" });
      return;
    }
    // A worker that ended without a final event crashed: restart from the last checkpoint with backoff.
    const backoff = this.#backoff(id);
    backoff.recordExit({ startedAt, endedAt: this.context.now(), unexpected: true });
    const decision = backoff.nextStart();
    const restart = decision.kind === "blocked" ? "blocked" : decision.delayMs > 0 ? "later" : "now";
    this.context.logger.warn(`[training] worker of ${id} ended unexpectedly (code ${exit.code}, signal ${exit.signal}); restart: ${restart}`);
    this.apply(id, { type: "exit", attempt, code: exit.code, signal: exit.signal, restart });
    if (decision.kind === "start") await this.#restartLater(id, decision.delayMs, options.modelPath);
  }

  async #restartLater(id: string, delayMs: number, modelPath: string): Promise<void> {
    const controller = new AbortController();
    this.#restartTimers.set(id, controller);
    try {
      await waitForRestartDelay(delayMs, controller.signal);
    } catch {
      return;
    } finally {
      this.#restartTimers.delete(id);
    }
    const job = this.context.store.get(id);
    if (this.#disposed || job?.state !== "restarting") return;
    this.context.store.put({ ...job, state: "queued", updatedAt: this.context.now() });
    await this.runTraining(id, { modelPath });
  }

  #onWorkerLine(id: string, attempt: number, line: string): void {
    if (this.#disposed) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    const event = trainingWorkerEventSchema.safeParse(value);
    if (!event.success) {
      this.context.logger.warn(`[training] ignored a worker line that does not match the protocol (${id})`);
      return;
    }
    const job = this.context.store.get(id);
    if (event.data.event === "completed" && job?.kind === "train" && job.attempt === attempt) {
      this.#completions.set(id, { type: "event", attempt, event: event.data });
      return;
    }
    this.apply(id, { type: "event", attempt, event: event.data }, { progressOnly: event.data.event === "progress" });
  }

  /** Updates the running step's label (an in-progress detail line); a no-op for unknown jobs. */
  setStep(id: string, step: string): void {
    const job = this.context.store.get(id);
    if (!job || job.step === step) return;
    this.context.store.put({ ...job, step: step.slice(0, 200), updatedAt: this.context.now() }, { progressOnly: true });
  }

  /** Sets the running step label and a multi-line detail (for example a candidate list); a no-op for unknown jobs. */
  setProgress(id: string, step: string, detail: string): void {
    const job = this.context.store.get(id);
    if (!job) return;
    this.context.store.put({ ...job, step: step.slice(0, 200), detail: detail.slice(-4000), updatedAt: this.context.now() }, { progressOnly: true });
  }

  pause(id: string): void {
    if (this.#current?.jobId !== id) return;
    const job = this.apply(id, { type: "command", command: "pause" });
    if (job?.state === "pausing") this.#current.process.send("pause");
  }

  /** Registers an external job; `stop` and quit abort the returned signal. */
  beginExternalRun(id: string): AbortSignal {
    const controller = new AbortController();
    this.#externalRuns.set(id, controller);
    return controller.signal;
  }

  endExternalRun(id: string): void {
    this.#externalRuns.delete(id);
  }

  async stop(id: string): Promise<void> {
    const external = this.#externalRuns.get(id);
    if (external) {
      this.apply(id, { type: "command", command: "stop" });
      external.abort(new Error("The job was stopped by the user."));
      return;
    }
    const timer = this.#restartTimers.get(id);
    if (timer) {
      timer.abort();
      this.apply(id, { type: "command", command: "stop" });
      const job = this.context.store.get(id);
      if (job) this.context.store.put({ ...job, state: "stopped", updatedAt: this.context.now() });
      return;
    }
    if (this.#current?.jobId !== id) return;
    this.apply(id, { type: "command", command: "stop" });
    await this.#current.process.stop({ request: "stop", graceMs: this.#current.graceMs, killMs: 5_000 });
  }

  /**
   * Runs a vision-language adapter job (row 1557, specs/train-vision-language-adapters-row1557.md,
   * "Product path"): `vlm-train`, then, for a run that finished all iterations without being stopped,
   * `vlm-evaluate` in a second process. A restart starts from iteration 0 and replaces the adapter.
   * With `method: "grpo"` (row 1635, specs/train-vlm-grpo-row-1635.md) the same lifecycle runs
   * `vlm-grpo-train` and `vlm-grpo-evaluate`, and the job keeps the held-out reward summary.
   */
  async runVisionLanguage(
    id: string,
    options:
      | { modelPath: string; method?: "sft"; request: Omit<VlmTrainingJob, "modelPath" | "adapterDirectory"> }
      | { modelPath: string; method: "grpo"; request: Omit<VlmGrpoTrainingJob, "modelPath" | "adapterDirectory"> },
  ): Promise<void> {
    const grpo = options.method === "grpo";
    if (this.#disposed) return;
    const first = this.context.store.get(id);
    if (!first || first.kind !== "vlm" || !first.adapterId || !this.context.visionLanguagePython) return;
    const directory = this.context.jobDirectory(id);
    const adapterDirectory = this.context.adapterDirectory(first.adapterId);
    const attempt = first.attempt + 1;
    const total = options.request.hyperparameters.iterations;
    await rm(adapterDirectory, { recursive: true, force: true });
    await mkdir(adapterDirectory, { recursive: true, mode: 0o700 });
    await rm(join(directory, "vlm-report.json"), { force: true });
    const clean: TrainingJob = { ...first };
    delete clean.trainLoss;
    delete clean.visionLanguage;
    delete clean.visionLanguageGrpo;
    this.context.store.put({ ...clean, iteration: 0, iterations: total, step: undefined, detail: undefined, outputPath: undefined, updatedAt: this.context.now() });
    const jobFile = join(directory, "job.json");
    const trainJob: VlmTrainingJob | VlmGrpoTrainingJob = { ...options.request, modelPath: options.modelPath, adapterDirectory };
    await writeFile(jobFile, JSON.stringify(trainJob, null, 2), { mode: 0o600 });
    let python: string;
    try {
      python = await this.context.visionLanguagePython();
    } catch (error) {
      if (this.#disposed) return;
      this.apply(id, { type: "started", attempt });
      this.apply(id, { type: "event", attempt, event: { event: "error", message: error instanceof Error ? error.message : String(error) } });
      return;
    }
    if (this.#disposed) return;
    this.apply(id, { type: "started", attempt });
    this.#vlmUpdate(id, attempt, { step: "Training" });
    const seen: { error?: string; completed?: { stopped: unknown } } = {};
    const train = this.context.startProcess({
      command: python,
      args: ["-E", "-s", "-B", this.context.workerScript, grpo ? "vlm-grpo-train" : "vlm-train", jobFile],
      cwd: directory,
      env: trainingChildEnvironment(this.context.env),
      logFile: join(directory, "worker.log"),
      onLine: (line) => this.#onVlmLine(id, attempt, line, seen),
    });
    this.#current = { jobId: id, process: train, graceMs: TRAINING_STOP_GRACE_MS };
    const exit = await train.exited;
    if (this.#current?.process === train) this.#current = undefined;
    if (this.#disposed) return;
    const after = this.context.store.get(id);
    if (!after || after.attempt !== attempt || !isTrainingJobActive(after)) return;
    if (after.state === "stopping") {
      this.apply(id, { type: "exit", attempt, code: exit.code, signal: exit.signal, restart: "none" });
      return;
    }
    if (exit.spawnError) {
      this.apply(id, { type: "event", attempt, event: { event: "error", message: `${python} could not be started: ${exit.spawnError}` } });
      return;
    }
    if (exit.code !== 0 || !seen.completed || seen.completed.stopped) {
      const message = seen.error ?? (seen.completed?.stopped ? "The worker was told to stop without a stop request from Orvlet." : `The vision-language worker ended without finishing (exit code ${exit.code ?? "unknown"}, signal ${exit.signal ?? "none"}).`);
      this.apply(id, { type: "event", attempt, event: { event: "error", message } });
      return;
    }
    // Independent evaluation in a fresh process, from the adapter on disk.
    this.#vlmUpdate(id, attempt, { step: "Evaluating" });
    const reportPath = join(directory, "vlm-report.json");
    const evaluationFile = join(directory, "evaluation.json");
    // The GRPO evaluation scores held-out answers with the same verifiers, user reward script included.
    const rewardScript = grpo ? (options.request as { rewardScript?: string }).rewardScript : undefined;
    await writeFile(
      evaluationFile,
      JSON.stringify({ modelPath: options.modelPath, datasetDirectory: options.request.datasetDirectory, adapterDirectory, reportPath, ...(rewardScript ? { rewardScript } : {}) }, null, 2),
      { mode: 0o600 },
    );
    const evaluationSeen: { error?: string; completed?: { stopped: unknown } } = {};
    const evaluate = this.context.startProcess({
      command: python,
      args: ["-E", "-s", "-B", this.context.workerScript, grpo ? "vlm-grpo-evaluate" : "vlm-evaluate", evaluationFile],
      cwd: directory,
      env: trainingChildEnvironment(this.context.env),
      logFile: join(directory, "worker.log"),
      onLine: (line) => this.#onVlmLine(id, attempt, line, evaluationSeen),
    });
    this.#current = { jobId: id, process: evaluate, graceMs: 1_000 };
    const evaluated = await evaluate.exited;
    if (this.#current?.process === evaluate) this.#current = undefined;
    if (this.#disposed) return;
    const last = this.context.store.get(id);
    if (!last || last.attempt !== attempt || !isTrainingJobActive(last)) return;
    if (last.state === "stopping") {
      this.apply(id, { type: "exit", attempt, code: evaluated.code, signal: evaluated.signal, restart: "none" });
      return;
    }
    try {
      if (evaluated.code !== 0) throw new Error(evaluationSeen.error ?? `The evaluation worker ended without a report (exit code ${evaluated.code ?? "unknown"}).`);
      if (grpo) {
        const report = parseVlmGrpoEvaluationReport(JSON.parse(await readFile(reportPath, "utf8")));
        if (last.baseModel && last.adapterId) {
          await writeVisionAdapterRecord(adapterDirectory, { id: last.adapterId, name: last.name, baseModel: last.baseModel, method: "grpo", evaluationPassed: report.passed, createdAt: this.context.now() });
        }
        const finished =reduceTrainingJob(last, { type: "event", attempt, event: { event: "completed", iteration: report.training.completedIterations, outputDirectory: adapterDirectory } }, this.context.now());
        const percent = (value: number | null) => (value === null ? "n/a" : `${Math.round(value * 100)}%`);
        const verdict = report.passed
          ? `The independent evaluation passed: held-out reward ${percent(report.base.meanReward)} to ${percent(report.adapter.meanReward)}.`
          : `The independent evaluation did NOT pass: ${Object.entries(report.checks).filter(([, ok]) => !ok).map(([name]) => name).join(", ")}. The adapter is kept but is not shown as validated.`;
        this.context.store.put({
          ...finished,
          step: undefined,
          outputPath: adapterDirectory,
          detail: verdict,
          visionLanguageGrpo: {
            passed: report.passed,
            modelType: report.modelType,
            base: report.base,
            adapter: report.adapter,
            checks: report.checks,
            appliedUpdates: report.training.appliedUpdates,
            chatAnswer: report.chat.answer.slice(0, 512),
            chatCorrect: report.chat.correct,
            completedIterations: report.training.completedIterations,
            requestedIterations: report.training.requestedIterations,
            reportPath,
          },
        });
        return;
      }
      const report = parseVlmEvaluationReport(JSON.parse(await readFile(reportPath, "utf8")));
      if (last.baseModel && last.adapterId) {
        await writeVisionAdapterRecord(adapterDirectory, { id: last.adapterId, name: last.name, baseModel: last.baseModel, method: "sft", evaluationPassed: report.passed, createdAt: this.context.now() });
      }
      const finished =reduceTrainingJob(last, { type: "event", attempt, event: { event: "completed", iteration: report.training.completedIterations, outputDirectory: adapterDirectory } }, this.context.now());
      const verdict = report.passed
        ? "The independent evaluation passed all four checks."
        : `The independent evaluation did NOT pass: ${Object.entries(report.checks).filter(([, ok]) => !ok).map(([name]) => name).join(", ")}. The adapter is kept but is not shown as validated.`;
      this.context.store.put({
        ...finished,
        step: undefined,
        outputPath: adapterDirectory,
        detail: verdict,
        visionLanguage: {
          passed: report.passed,
          modelType: report.modelType,
          base: report.base,
          adapter: report.adapter,
          checks: report.checks,
          completedIterations: report.training.completedIterations,
          requestedIterations: report.training.requestedIterations,
          reportPath,
        },
      });
    } catch (error) {
      this.apply(id, { type: "event", attempt, event: { event: "error", message: `Evaluation failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 4000) } });
    }
  }

  /**
   * Runs an MTP-head adapter job (row 523, specs/train-mtp-adapters.md, "Train and export product
   * path"): `orvlet_train.py mtp-train job.json`. Pause and Stop checkpoint at a step boundary; a
   * resumed job continues from the manifest's checkpoint with a fresh optimizer. On a clean
   * completion `onMtpCompleted` validates the worker's manifest and records the library entry before
   * the job shows as completed. No crash restarts: Resume is the user's action.
   */
  async runMtp(
    id: string,
    options: { modelPath: string; onMtpCompleted: (job: TrainingJob, adapterDirectory: string) => Promise<string> },
  ): Promise<void> {
    if (this.#disposed) return;
    const first = this.context.store.get(id);
    if (!first || first.kind !== "mtp" || !first.adapterId || !first.baseModel || !first.mtpHyperparameters) return;
    const directory = this.context.jobDirectory(id);
    const adapterDirectory = this.context.adapterDirectory(first.adapterId);
    const attempt = first.attempt + 1;
    const hp = first.mtpHyperparameters;
    let start = 0;
    let resumeAdapterFile: string | undefined;
    if ((first.lastCheckpoint ?? 0) > 0) {
      // The manifest names the newest checkpoint file; the worker re-verifies it against the
      // checkpoint, tokenizer and dataset digests before loading it.
      try {
        const manifest = JSON.parse(await readFile(join(adapterDirectory, "orvlet-mtp-adapter.json"), "utf8")) as { checkpointFile?: unknown; checkpointIteration?: unknown };
        if (typeof manifest.checkpointFile === "string" && Number.isInteger(manifest.checkpointIteration) && (manifest.checkpointIteration as number) > 0) {
          start = manifest.checkpointIteration as number;
          resumeAdapterFile = join(adapterDirectory, manifest.checkpointFile);
        }
      } catch {
        start = 0;
      }
    }
    if (start === 0) {
      await rm(adapterDirectory, { recursive: true, force: true });
    }
    await mkdir(adapterDirectory, { recursive: true, mode: 0o700 });
    const jobFile = join(directory, "job.json");
    const config = {
      modelPath: options.modelPath,
      dataDirectory: join(directory, "data"),
      adapterDirectory,
      iterations: hp.iterations,
      saveEvery: hp.saveEvery,
      baseModel: first.baseModel,
      ...(resumeAdapterFile ? { resumeAdapterFile, startIteration: start } : {}),
      hyperparameters: hp,
    };
    await writeFile(jobFile, JSON.stringify(config, null, 2), { mode: 0o600 });
    let python: string;
    try {
      python = await this.context.python();
    } catch (error) {
      if (this.#disposed) return;
      this.apply(id, { type: "started", attempt });
      this.apply(id, { type: "event", attempt, event: { event: "error", message: error instanceof Error ? error.message : String(error) } });
      return;
    }
    if (this.#disposed) return;
    this.apply(id, { type: "started", attempt });
    if (resumeAdapterFile) {
      this.apply(id, { type: "event", attempt, event: { event: "resume", mode: "optimizerRestart", iteration: start, reasons: ["mtpAdapterOnly"], detail: "Continued from the saved MTP adapter checkpoint with a fresh optimizer." } });
    }
    const seen: { error?: string; completed?: boolean; interrupted?: boolean } = {};
    const train = this.context.startProcess({
      command: python,
      args: ["-E", "-s", "-B", this.context.workerScript, "mtp-train", jobFile],
      cwd: directory,
      env: trainingChildEnvironment(this.context.env),
      logFile: join(directory, "worker.log"),
      onLine: (line) => this.#onMtpLine(id, attempt, line, seen),
    });
    this.#current = { jobId: id, process: train, graceMs: TRAINING_STOP_GRACE_MS };
    const exit = await train.exited;
    if (this.#current?.process === train) this.#current = undefined;
    if (this.#disposed) return;
    const after = this.context.store.get(id);
    if (!after || after.attempt !== attempt || !isTrainingJobActive(after)) return;
    if (after.state === "stopping" || after.state === "pausing") {
      this.apply(id, { type: "exit", attempt, code: exit.code, signal: exit.signal, restart: "none" });
      return;
    }
    if (exit.spawnError) {
      this.apply(id, { type: "event", attempt, event: { event: "error", message: `${python} could not be started: ${exit.spawnError}` } });
      return;
    }
    if (exit.code !== 0 || !seen.completed) {
      const message = seen.error ?? `The MTP adapter worker ended without finishing (exit code ${exit.code ?? "unknown"}, signal ${exit.signal ?? "none"}).`;
      this.apply(id, { type: "event", attempt, event: { event: "error", message } });
      return;
    }
    try {
      const summary = await options.onMtpCompleted(after, adapterDirectory);
      const latest = this.context.store.get(id);
      if (!latest || latest.attempt !== attempt) return;
      const finished = reduceTrainingJob(latest, { type: "event", attempt, event: { event: "completed", iteration: hp.iterations, outputDirectory: adapterDirectory, summary } }, this.context.now());
      this.context.store.put({ ...finished, outputPath: adapterDirectory });
    } catch (error) {
      this.apply(id, { type: "event", attempt, event: { event: "error", message: `The MTP adapter was not recorded: ${error instanceof Error ? error.message : String(error)}`.slice(0, 4000) } });
    }
  }

  #onMtpLine(id: string, attempt: number, line: string, seen: { error?: string; completed?: boolean; interrupted?: boolean }): void {
    if (this.#disposed) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const event = value as Record<string, unknown>;
    const job = this.context.store.get(id);
    if (!job || job.attempt !== attempt) return;
    const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
    const integer = (x: unknown): x is number => Number.isInteger(x) && (x as number) >= 0;
    const strings = (x: unknown) => (Array.isArray(x) ? x.filter((item): item is string => typeof item === "string").slice(0, 16).map((item) => item.slice(0, 128)) : undefined);
    switch (event.event) {
      case "dataset":
        if (integer(event.trainExamples) && integer(event.validExamples)) {
          this.context.store.put({ ...job, mtpTraining: { ...job.mtpTraining, trainExamples: event.trainExamples, validExamples: event.validExamples }, updatedAt: this.context.now() });
        }
        return;
      case "started":
        this.context.store.put({
          ...job,
          mtpTraining: {
            ...job.mtpTraining,
            ...(integer(event.trainableParameters) && event.trainableParameters > 0 ? { trainableParameters: event.trainableParameters } : {}),
            ...(strings(event.loraTargets) ? { loraTargets: strings(event.loraTargets) } : {}),
            ...(strings(event.frozenQuantizedLinears) ? { frozenQuantizedLinears: strings(event.frozenQuantizedLinears) } : {}),
          },
          updatedAt: this.context.now(),
        });
        return;
      case "progress":
        if (integer(event.iteration) && event.iteration > 0 && integer(event.iterations) && event.iterations > 0 && finite(event.peakMemoryBytes) && finite(event.elapsedSeconds)) {
          const next = reduceVlmProgress(
            job,
            { attempt, iteration: event.iteration, iterations: event.iterations, trainLoss: finite(event.trainLoss) ? event.trainLoss : null, peakMemoryBytes: Math.round(event.peakMemoryBytes), elapsedSeconds: event.elapsedSeconds },
            this.context.now(),
          );
          const withRate = finite(event.tokensPerSecond) ? { ...next, tokensPerSecond: event.tokensPerSecond } : next;
          if (withRate !== job) this.context.store.put(withRate, { progressOnly: true });
        }
        return;
      case "validation":
        if (integer(event.iteration) && finite(event.validLoss)) this.apply(id, { type: "event", attempt, event: { event: "validation", iteration: event.iteration, validLoss: event.validLoss } });
        return;
      case "checkpoint":
        if (integer(event.iteration) && event.iteration > 0 && typeof event.file === "string" && /^\d{7}_mtp-adapters\.safetensors$/u.test(event.file)) {
          this.apply(id, { type: "event", attempt, event: { event: "checkpoint", iteration: event.iteration, file: event.file, exactState: false } });
        }
        return;
      case "paused":
      case "stopped":
        seen.interrupted = true;
        if (integer(event.iteration)) this.apply(id, { type: "event", attempt, event: { event: event.event, iteration: event.iteration } });
        return;
      case "error":
        seen.error = (typeof event.message === "string" ? event.message : "The MTP adapter worker failed.").slice(0, 4000);
        this.apply(id, { type: "event", attempt, event: { event: "error", message: seen.error } });
        return;
      case "completed":
        seen.completed = true;
        return;
      default:
        return;
    }
  }

  #vlmUpdate(id: string, attempt: number, patch: { step: string }): void {
    const job = this.context.store.get(id);
    if (job && job.attempt === attempt && isTrainingJobActive(job)) this.context.store.put({ ...job, ...patch, updatedAt: this.context.now() });
  }

  #onVlmLine(id: string, attempt: number, line: string, seen: { error?: string; completed?: { stopped: unknown } }): void {
    if (this.#disposed) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const event = value as Record<string, unknown>;
    const job = this.context.store.get(id);
    if (!job || job.attempt !== attempt) return;
    const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
    switch (event.event) {
      case "progress":
        if (Number.isInteger(event.iteration) && Number.isInteger(event.iterations) && finite(event.peakMemoryBytes) && finite(event.elapsedSeconds)) {
          const next = reduceVlmProgress(
            job,
            {
              attempt,
              iteration: event.iteration as number,
              iterations: event.iterations as number,
              trainLoss: finite(event.trainLoss) ? event.trainLoss : null,
              peakMemoryBytes: Math.round(event.peakMemoryBytes),
              elapsedSeconds: event.elapsedSeconds,
            },
            this.context.now(),
          );
          if (next !== job) this.context.store.put(next, { progressOnly: true });
        }
        return;
      case "error": {
        const rejections = Array.isArray(event.rejections) ? (event.rejections as { code?: unknown; message?: unknown }[]) : [];
        const detail = rejections.length > 0 ? ` ${rejections.slice(0, 8).map((r) => `${String(r.code)}: ${String(r.message)}`).join(" ")}` : "";
        seen.error = `${typeof event.message === "string" ? event.message : "The vision-language worker failed."}${detail}`.slice(0, 4000);
        this.apply(id, { type: "event", attempt, event: { event: "error", message: seen.error } });
        return;
      }
      case "completed":
        seen.completed = { stopped: event.stopped };
        return;
      default:
        return;
    }
  }

  /**
   * Runs one step of an export or environment job and resolves with its exit. Lines on stdout that
   * are worker events are folded in; the caller decides what the exit means.
   */
  async runStep(
    id: string,
    step: string,
    command: string,
    args: readonly string[],
    extraEnv: Record<string, string> = {},
    onLine?: (line: string) => void,
  ): Promise<{ code: number | null; signal: string | null; lines: string[]; spawnError?: string }> {
    const job = this.context.store.get(id);
    if (!job || this.#disposed) return { code: null, signal: null, lines: [] };
    this.context.store.put({ ...job, step, updatedAt: this.context.now() });
    const lines: string[] = [];
    const process = this.context.startProcess({
      command,
      args,
      cwd: this.context.jobDirectory(id),
      env: trainingChildEnvironment(this.context.env, extraEnv),
      logFile: join(this.context.jobDirectory(id), "worker.log"),
      onLine: (line) => {
        if (lines.length < 200) lines.push(line);
        else if (line.includes('"event":"error"')) lines[lines.length - 1] = line;
        onLine?.(line);
      },
    });
    this.#current = { jobId: id, process, graceMs: TRAINING_STOP_GRACE_MS };
    const exit = await process.exited;
    if (this.#current?.process === process) this.#current = undefined;
    return { code: exit.code, signal: exit.signal, lines, ...(exit.spawnError ? { spawnError: exit.spawnError } : {}) };
  }

  /** Quit: ends the running process and marks active jobs interrupted. */
  async dispose(): Promise<void> {
    this.#disposed = true;
    for (const controller of this.#externalRuns.values()) controller.abort(new Error("Orvlet is closing."));
    for (const controller of this.#restartTimers.values()) controller.abort();
    for (const job of this.context.store.list()) {
      const next = reduceTrainingJob(job, { type: "interrupted" }, this.context.now());
      if (next !== job) this.context.store.put(next);
    }
    const current = this.#current;
    if (current) await current.process.stop({ request: "stop", graceMs: TRAINING_QUIT_GRACE_MS, killMs: 2_000 });
    await this.context.store.flush();
  }
}

/** Removes intermediate checkpoints (adapter and full-state files) once an adapter is final. */
export async function removeCheckpoints(adapterDirectory: string): Promise<void> {
  for (const name of await readdir(adapterDirectory).catch(() => [] as string[])) {
    if (/^\d{7}_(?:adapters\.safetensors|trainstate\.(?:json|safetensors))$/u.test(name)) await rm(join(adapterDirectory, name), { force: true });
  }
}

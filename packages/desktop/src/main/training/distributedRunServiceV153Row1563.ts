import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  DATASET_MAX_BYTES,
  distributedRunSummarySchema,
  distributedTrainingPlanSchema,
  type DistributedJournalEntry,
  type DistributedRunRequest,
  type DistributedRunSummary,
  type DistributedTrainingPlan,
} from "@orvlet/shared/train-and-export";
import { runDistributedTraining, type DistributedTrainingResult, type RankLauncher } from "./distributedTrainingV153Row1563.js";
import { createRankLauncher } from "./distributedRankLauncherV153Row1563.js";
import { trainingChildEnvironment } from "./trainingProcess.js";

/**
 * Main's owner of distributed training runs (specs/train-distributed-orchestration-row-1563.md, "Train tab and IPC
 * wiring"): turns a Train tab request into a declared plan, runs the coordinator, and keeps a summary on disk.
 */
export interface DistributedRunServiceOptions {
  /** `<data root>/training/distributed`. */
  readonly root: string;
  /** The Python add-on interpreter (throws when none is ready). */
  python(): Promise<string>;
  /** Absolute path of `orvlet_distributed_rank_row1563.py`. */
  readonly rankScript: string;
  readonly env: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly logger: { info(message: string): void; warn(message: string): void };
  /** Resolves a Library model id to its folder (MLX chat models only). */
  resolveModel(id: string): Promise<{ readonly id: string; readonly name: string; readonly path: string }>;
  /** Test hook: replaces the rank launcher. */
  readonly launcher?: (input: { python: string; logFile: string; remote: DistributedRunRequest["remote"] }) => RankLauncher;
  /** Test hook: the ssh client used for `ssh` ranks. */
  readonly sshExecutable?: string;
  /** Time a rank may take to load its model and report ready (default 300 s). */
  readonly startTimeoutMs?: number;
}

const DEFAULT_LIMITS = { leaseTtlMs: 180_000, stepTimeoutMs: 900_000, maxGradientBytes: 64 * 1024 * 1024, maxRecoveries: 2, maxSteps: 100_000 };
const KEPT_JOURNAL = 60;
const LISTED_RUNS = 20;

function runId(now: number): string {
  const stamp = new Date(now).toISOString().replaceAll(/[-:.TZ]/gu, "").slice(0, 14);
  return `dist-${stamp}-${randomBytes(3).toString("hex")}`;
}

const describeRevisions = (python: string, script: string, env: NodeJS.ProcessEnv, args: unknown): Promise<{ modelRevision: string; dataRevision: string }> =>
  new Promise((resolve, reject) => {
    execFile(python, [script, "--describe", JSON.stringify(args)], { env: trainingChildEnvironment(env), timeout: 300_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`Could not read the model and data identity: ${(stderr || error.message).trim().split("\n").slice(-3).join(" ").slice(0, 400)}`));
        return;
      }
      try {
        const parsed = JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as { modelRevision?: unknown; dataRevision?: unknown };
        if (typeof parsed.modelRevision !== "string" || typeof parsed.dataRevision !== "string") throw new Error("missing revision");
        resolve({ modelRevision: parsed.modelRevision, dataRevision: parsed.dataRevision });
      } catch {
        reject(new Error("The rank module did not report a model and data identity."));
      }
    });
  });

export class DistributedRunServiceV153Row1563 {
  private readonly now: () => number;
  private readonly active = new Map<string, { readonly callerId: number; readonly controller: AbortController }>();

  constructor(private readonly options: DistributedRunServiceOptions) {
    this.now = options.now ?? Date.now;
  }

  isActive(): boolean {
    return this.active.size > 0;
  }

  async run(request: DistributedRunRequest, callerId: number, callerSignal?: AbortSignal): Promise<DistributedRunSummary> {
    if (this.active.size > 0) throw new Error("A distributed training run is already running. Wait for it or cancel it first.");
    if (this.active.has(request.requestId)) throw new Error("This distributed run request is already active.");
    const controller = new AbortController();
    this.active.set(request.requestId, { callerId, controller });
    try {
      const signal = callerSignal ? AbortSignal.any([controller.signal, callerSignal]) : controller.signal;
      return await this.execute(request, signal);
    } finally {
      this.active.delete(request.requestId);
    }
  }

  cancel(requestId: string, callerId: number): void {
    const active = this.active.get(requestId);
    if (!active || active.callerId !== callerId) throw new Error("There is no active distributed run to cancel in this window.");
    active.controller.abort(new Error("The distributed run was cancelled by the user."));
  }

  dispose(): void {
    for (const run of this.active.values()) run.controller.abort(new Error("Orvlet is closing."));
  }

  /** Persisted summaries, newest first. A run that was "running" when Orvlet stopped is shown as interrupted. */
  async list(): Promise<DistributedRunSummary[]> {
    const names = await readdir(this.options.root).catch(() => [] as string[]);
    const summaries: DistributedRunSummary[] = [];
    for (const name of names) {
      try {
        const parsed = distributedRunSummarySchema.parse(JSON.parse(await readFile(join(this.options.root, name, "summary.json"), "utf8")));
        summaries.push(parsed.status === "running" && !this.isRunning(parsed.jobId)
          ? { ...parsed, status: "failed", reason: "interrupted: Orvlet stopped while this run was in progress", finishedAt: parsed.finishedAt ?? parsed.startedAt }
          : parsed);
      } catch {
        // An unreadable summary is skipped; the run directory is kept.
      }
    }
    return summaries.sort((a, b) => b.startedAt - a.startedAt).slice(0, LISTED_RUNS);
  }

  private readonly runningJobs = new Set<string>();
  private isRunning(jobId: string): boolean {
    return this.runningJobs.has(jobId);
  }

  private async execute(request: DistributedRunRequest, signal: AbortSignal): Promise<DistributedRunSummary> {
    const python = await this.options.python();
    const startedAt = this.now();
    let workload: DistributedTrainingPlan["workload"];
    let modelId: string | null = null;
    let datasetName: string | null = null;
    if (request.workload.kind === "sft-lora") {
      const model = await this.options.resolveModel(request.workload.model);
      const info = await stat(request.workload.datasetPath).catch(() => undefined);
      if (!info?.isFile()) throw new Error(`${request.workload.datasetPath} is not a file.`);
      if (info.size > DATASET_MAX_BYTES) throw new Error(`The dataset is larger than ${DATASET_MAX_BYTES / 1024 / 1024} MB.`);
      workload = {
        kind: "sft-lora",
        modelPath: model.path,
        dataPath: request.workload.datasetPath,
        loraRank: request.workload.loraRank,
        loraScale: request.workload.loraScale,
        numLayers: request.workload.numLayers,
        maxSequenceLength: request.workload.maxSequenceLength,
        device: request.workload.device,
      };
      modelId = model.id;
      datasetName = basename(request.workload.datasetPath);
    } else {
      workload = { kind: "selfcheck" };
    }
    const revisions = await describeRevisions(python, this.options.rankScript, this.options.env, { seed: request.seed, workload });
    const jobId = runId(startedAt);
    const jobDirectory = join(this.options.root, jobId);
    const checkpointDir = join(jobDirectory, "checkpoints");
    await mkdir(checkpointDir, { recursive: true, mode: 0o700 });
    const ranks = request.ranks.map((rank, index) => ({ rank: index, workerId: `rank-${index}`, route: rank.route, host: rank.host }));
    const limits = { ...DEFAULT_LIMITS, ...request.limits };
    const plan = distributedTrainingPlanSchema.parse({
      jobId,
      topology: { worldSize: ranks.length, ranks },
      model: { id: modelId ?? "orvlet-selfcheck-mlp", revision: revisions.modelRevision },
      data: { id: datasetName ?? "orvlet-selfcheck-regression", revision: revisions.dataRevision },
      workload,
      seed: request.seed,
      steps: request.steps,
      learningRate: request.learningRate,
      checkpointEvery: request.checkpointEvery,
      limits: { ...limits, maxSteps: Math.max(limits.maxSteps, request.steps) },
    });

    const journal: DistributedJournalEntry[] = [];
    let firstLoss: number | null = null;
    let lastLoss: number | null = null;
    let stepsApplied = 0;
    let epochs = 0;
    let recoveries = 0;
    const summary = (status: DistributedRunSummary["status"], reason: string | null, finished: DistributedTrainingResult | null): DistributedRunSummary =>
      distributedRunSummarySchema.parse({
        jobId,
        status,
        reason: reason?.slice(0, 512) ?? null,
        startedAt,
        finishedAt: status === "running" ? null : this.now(),
        workload: workload.kind,
        modelId,
        datasetName,
        ranks: ranks.map((rank) => ({ rank: rank.rank, route: rank.route, host: rank.host })),
        steps: plan.steps,
        stepsApplied: finished?.stepsApplied ?? stepsApplied,
        epochs: finished?.epochs ?? epochs,
        recoveries: finished?.recoveries ?? recoveries,
        firstLoss,
        lastLoss,
        modelRevision: plan.model.revision,
        dataRevision: plan.data.revision,
        finalParamsDigest: finished?.finalParamsDigest ?? null,
        checkpointDir,
        journal: journal.slice(-KEPT_JOURNAL),
      });
    let pendingWrite: Promise<void> = Promise.resolve();
    const persist = (value: DistributedRunSummary) => {
      pendingWrite = pendingWrite.then(async () => {
        const target = join(jobDirectory, "summary.json");
        await writeFile(`${target}.tmp`, JSON.stringify(value, null, 2), { mode: 0o600 });
        await rename(`${target}.tmp`, target);
      }).catch((error: unknown) => this.options.logger.warn(`[Train] Could not save the distributed run summary: ${error instanceof Error ? error.message : String(error)}`));
      return pendingWrite;
    };

    const logFile = join(jobDirectory, "ranks.log");
    const launch =
      this.options.launcher?.({ python, logFile, remote: request.remote }) ??
      createRankLauncher({
        python,
        workerScript: this.options.rankScript,
        env: this.options.env,
        logFile,
        ...(request.remote ? { remote: request.remote } : {}),
        ...(this.options.sshExecutable ? { sshExecutable: this.options.sshExecutable } : {}),
      });
    this.runningJobs.add(jobId);
    await persist(summary("running", null, null));
    this.options.logger.info(`[Train] Distributed run ${jobId}: ${ranks.length} ranks, ${plan.steps} steps, ${workload.kind}`);
    try {
      const result = await runDistributedTraining({
        plan,
        launch,
        checkpointDir,
        startTimeoutMs: this.options.startTimeoutMs ?? 300_000,
        signal,
        onJournal: (entry) => {
          journal.push(entry);
          epochs = Math.max(epochs, entry.epoch);
          if (entry.kind === "recovery-started") recoveries += 1;
          void persist(summary("running", null, null));
        },
        onStep: ({ loss, stepsApplied: applied }) => {
          firstLoss ??= loss;
          lastLoss = loss;
          stepsApplied = applied;
        },
      });
      const finalSummary = summary(result.status, result.reason, result);
      await persist(finalSummary);
      return finalSummary;
    } catch (error) {
      const failed = summary("failed", error instanceof Error ? error.message : String(error), null);
      await persist(failed);
      return failed;
    } finally {
      this.runningJobs.delete(jobId);
    }
  }
}

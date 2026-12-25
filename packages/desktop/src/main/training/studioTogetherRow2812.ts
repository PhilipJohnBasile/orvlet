/**
 * Jobs trained together (row 2812, specs/model-studio-multi-lora-row2812.md): prepares each job's data like a normal
 * fine-tune, runs the worker's `train-multi` command once, follows its progress in a saved record, lets one job be
 * cancelled without touching the others, and on completion writes each job's adapter into the adapter library.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { togetherRecordSchema, type StartTogetherRequest, type TogetherRecord, type TrainingHyperparameters } from "@orvlet/shared/train-and-export";
import { StudioJsonStore } from "./studioJsonStore.js";
import { readTrainingDataset, sha256File, writeTrainingSplit } from "./trainingData.js";
import { trainingChildEnvironment, type StartTrainingProcess, type TrainingProcess } from "./trainingProcess.js";

export interface TogetherDeps {
  readonly root: string;
  readonly adaptersRoot: string;
  readonly now: () => number;
  readonly python: string;
  readonly workerScript: string;
  readonly env: NodeJS.ProcessEnv;
  readonly startProcess: StartTrainingProcess;
  readonly modelId: string;
  readonly modelPath: string;
  readonly logger: { warn(message: string): void };
}

interface WorkerResult {
  jobs: { id: string; state: "completed" | "stopped"; iterations: number; finalTrainLoss: number | null; finalValidLoss: number | null; adapterDirectory: string }[];
  seconds: number;
  sharedModules: number;
  solo?: TogetherRecord["solo"];
}

export class TogetherRunner {
  private readonly store: StudioJsonStore<TogetherRecord>;
  private readonly live = new Map<string, TrainingProcess>();

  constructor(file: string) {
    this.store = new StudioJsonStore(file, togetherRecordSchema);
  }

  async list(): Promise<TogetherRecord[]> {
    const records = await this.store.load();
    if (records.some((record) => record.state === "running" && !this.live.has(record.id))) {
      return this.store.update((all) => all.map((record) => (record.state === "running" && !this.live.has(record.id) ? { ...record, state: "interrupted" as const, members: record.members.map((m) => (m.state === "running" || m.state === "queued" ? { ...m, state: "failed" as const } : m)) } : record)));
    }
    return records;
  }

  busy(): boolean { return this.live.size > 0; }

  stopJob(batchId: string, name: string): void {
    const child = this.live.get(batchId);
    if (!child) throw new Error("This batch is not running.");
    child.send(`stop ${name}`);
  }

  async start(request: StartTogetherRequest, deps: TogetherDeps, hyperparameters: TrainingHyperparameters): Promise<TogetherRecord> {
    const id = randomUUID();
    const directory = join(deps.root, id);
    const prepared: { name: string; sha256: string; train: number; valid: number; datasetName: string; hp: TrainingHyperparameters }[] = [];
    const jobs: unknown[] = [];
    for (const job of request.jobs) {
      const dataset = await readTrainingDataset(job.datasetPath);
      if (!dataset.validation.ok) throw new Error(`${basename(job.datasetPath)} has errors; fix them before training.`);
      if (dataset.validation.format === "preference") throw new Error(`${basename(job.datasetPath)} holds preference pairs; training together runs SFT.`);
      const split = await writeTrainingSplit(join(directory, job.name, "data"), dataset.content, hyperparameters.batchSize, dataset.sha256);
      if (split.train < hyperparameters.batchSize || split.valid < hyperparameters.batchSize) throw new Error(`${basename(job.datasetPath)} is too small: ${split.train} training and ${split.valid} held-out rows for a batch of ${hyperparameters.batchSize}.`);
      const hp = { ...hyperparameters, ...(job.learningRate !== undefined ? { learningRate: job.learningRate } : {}), ...(job.seed !== undefined ? { seed: job.seed } : {}), ...(job.iterations !== undefined ? { iterations: job.iterations } : {}) };
      prepared.push({ name: job.name, sha256: dataset.sha256, train: split.train, valid: split.valid, datasetName: basename(job.datasetPath), hp });
      jobs.push({ id: job.name, dataDirectory: join(directory, job.name, "data"), adapterDirectory: join(directory, job.name, "adapter"), hyperparameters: { iterations: hp.iterations, batchSize: hp.batchSize, learningRate: hp.learningRate, rank: hp.rank, scale: hp.scale, numLayers: hp.numLayers, maxSequenceLength: hp.maxSequenceLength, seed: hp.seed, maskPrompt: hp.maskPrompt } });
    }
    const record: TogetherRecord = { id, at: deps.now(), model: deps.modelId, state: "running", members: prepared.map((p) => ({ name: p.name, state: "queued" as const, iteration: 0, iterations: p.hp.iterations, trainExamples: p.train })) };
    await this.store.update((all) => [record, ...all].slice(0, 30));
    const configFile = join(directory, "train-multi.json");
    await writeFile(configFile, JSON.stringify({ modelPath: deps.modelPath, jobs, soloCheck: request.compareSolo }), { mode: 0o600 });
    let result: WorkerResult | undefined;
    const failures: string[] = [];
    let lastWrite = 0;
    // Row 2434: every job's own loss curve. Points arrive for every sampled step; disk writes stay
    // throttled and always carry the curve accumulated so far.
    const curves = new Map<string, { iteration: number; loss: number }[]>();
    const child = deps.startProcess({
      command: deps.python, args: ["-E", "-s", "-B", deps.workerScript, "train-multi", configFile], cwd: directory, env: trainingChildEnvironment(deps.env), logFile: join(directory, "worker.log"),
      onLine: (line) => {
        try {
          const event = JSON.parse(line) as { event?: string; message?: string; job?: string; iteration?: number; trainLoss?: number; loadSeconds?: number; sharedModules?: number; result?: WorkerResult };
          if (event.event === "multiStarted") void this.patch(id, (r) => ({ ...r, loadSeconds: event.loadSeconds, sharedModules: event.sharedModules, members: r.members.map((m) => ({ ...m, state: "running" as const })) }));
          else if (event.event === "multiProgress" && event.job) {
            if (event.iteration !== undefined && event.trainLoss !== undefined && Number.isFinite(event.trainLoss)) {
              const points = curves.get(event.job) ?? [];
              if (points.at(-1)?.iteration !== event.iteration) points.push({ iteration: event.iteration, loss: event.trainLoss });
              curves.set(event.job, points);
            }
            if (deps.now() - lastWrite > 700) {
              lastWrite = deps.now();
              const snapshot = new Map(curves);
              void this.patch(id, (r) => ({ ...r, members: r.members.map((m) => (m.name === event.job ? { ...m, iteration: event.iteration ?? m.iteration, trainLoss: event.trainLoss ?? m.trainLoss, ...(snapshot.get(m.name) ? { lossCurve: snapshot.get(m.name) } : {}) } : m)) }));
            }
          } else if (event.event === "multiResult") result = event.result;
          else if (event.event === "error" && event.message) failures.push(event.message);
        } catch { /* not a protocol line */ }
      },
    });
    this.live.set(id, child);
    void this.finish(id, child, () => result, failures, prepared, deps, directory, curves);
    return record;
  }

  private async patch(id: string, change: (record: TogetherRecord) => TogetherRecord) {
    await this.store.update((all) => all.map((record) => (record.id === id ? change(record) : record))).catch(() => undefined);
  }

  private async finish(id: string, child: TrainingProcess, getResult: () => WorkerResult | undefined, failures: string[], prepared: { name: string; sha256: string; train: number; valid: number; datasetName: string; hp: TrainingHyperparameters }[], deps: TogetherDeps, directory: string, curves: Map<string, { iteration: number; loss: number }[]>) {
    try {
      const exit = await child.exited;
      const result = getResult();
      if (!result || exit.code !== 0) throw new Error(failures[0] ?? (exit.spawnError ? `The worker could not start: ${exit.spawnError}` : `The worker exited with ${exit.code ?? exit.signal}.`));
      const members: TogetherRecord["members"] = [];
      for (const outcome of result.jobs) {
        const info = prepared.find((p) => p.name === outcome.id)!;
        const final = join(deps.adaptersRoot, outcome.id);
        const adapterSHA256 = await sha256File(join(outcome.adapterDirectory, "adapters.safetensors"));
        await mkdir(deps.adaptersRoot, { recursive: true });
        const staging = join(deps.adaptersRoot, `.partial-together-${randomUUID()}`);
        await rename(outcome.adapterDirectory, staging);
        await writeFile(join(staging, ".orvlet-adapter.json"), JSON.stringify({
          format: "orvlet.adapter", version: 1, id: outcome.id, name: outcome.id, baseModel: deps.modelId, datasetName: info.datasetName, datasetSHA256: info.sha256, trainExamples: info.train, validExamples: info.valid,
          hyperparameters: info.hp, iterations: outcome.iterations, finalTrainLoss: outcome.finalTrainLoss, finalValidLoss: outcome.finalValidLoss, peakMemoryBytes: null, trainedSeconds: result.seconds, tokensPerSecond: null, mlxLm: null, python: null,
          createdAt: deps.now(), adapterSHA256, trainedTogether: { batch: id, withJobs: prepared.map((p) => p.name) },
        }, null, 1));
        await rename(staging, final).catch(async (error: unknown) => { await rm(staging, { recursive: true, force: true }); throw error; });
        members.push({ name: outcome.id, state: outcome.state, iteration: outcome.iterations, iterations: info.hp.iterations, trainLoss: outcome.finalTrainLoss, validLoss: outcome.finalValidLoss, adapterId: outcome.id, trainExamples: info.train, ...(curves.get(outcome.id)?.length ? { lossCurve: curves.get(outcome.id) } : {}) });
      }
      const stopped = members.some((m) => m.state === "stopped");
      await this.patch(id, (r) => ({ ...r, state: stopped && members.every((m) => m.state === "stopped") ? "stopped" : "completed", members, seconds: result.seconds, sharedModules: result.sharedModules, ...(result.solo ? { solo: result.solo } : {}) }));
    } catch (error) {
      await this.patch(id, (r) => ({ ...r, state: "failed", error: (error instanceof Error ? error.message : String(error)).slice(0, 1000), members: r.members.map((m) => (m.state === "completed" || m.state === "stopped" ? m : { ...m, state: "failed" as const })) }));
      deps.logger.warn(`Training together ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.live.delete(id);
      await rm(join(directory), { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async readLog(root: string, id: string): Promise<string> { return readFile(join(root, id, "worker.log"), "utf8").catch(() => ""); }
}

/**
 * Sweep runner (row 2810, specs/model-studio-sweep-row2810.md): queues the cells of a grid as ordinary
 * training jobs, one at a time, ranks them on the held-out loss, and keeps only the winner's adapter
 * unless the sweep says to keep all. Job state stays with the training store; this owns sweep records.
 */
import { randomUUID } from "node:crypto";
import {
  newSweepRecord,
  sweepCellHyperparameters,
  sweepRecordSchema,
  sweepWinner,
  type StartSweepRequest,
  type SweepCell,
  type SweepRecord,
  type TrainingHyperparameters,
  type TrainingJob,
} from "@orvlet/shared/train-and-export";
import { StudioJsonStore } from "./studioJsonStore.js";

export interface SweepDeps {
  readonly file: string;
  readonly now: () => number;
  /** Starts one training job and returns its id (the supervisor's own `startTraining`). */
  startJob(request: { model: string; datasetPath?: string; preparedDatasetId?: string; name: string; hyperparameters: TrainingHyperparameters }): Promise<string>;
  job(id: string): TrainingJob | undefined;
  /** True while any job (not ours alone) holds the training slot. */
  busy(): boolean;
  stopJob(id: string): Promise<void>;
  deleteAdapter(adapterId: string): Promise<void>;
  logger: { warn(message: string): void };
  tickMs?: number;
}

const TERMINAL = new Set(["completed", "failed", "stopped", "interrupted"]);

export class SweepRunner {
  private readonly store: StudioJsonStore<SweepRecord>;
  private readonly requests = new Map<string, StartSweepRequest>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking = false;
  private disposed = false;

  constructor(private readonly deps: SweepDeps) {
    this.store = new StudioJsonStore(deps.file, sweepRecordSchema);
  }

  private armTimer(): void {
    if (this.disposed || this.timer !== undefined || this.requests.size === 0) return;
    this.timer = setInterval(() => void this.tick(), this.deps.tickMs ?? 1000);
    this.timer.unref?.();
  }

  private disarmTimer(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private syncTimer(): void {
    if (!this.disposed && this.requests.size > 0) this.armTimer();
    else this.disarmTimer();
  }

  isPolling(): boolean {
    return this.timer !== undefined;
  }

  onSystemResume(): void {
    if (this.disposed || this.requests.size === 0) return;
    this.armTimer();
    void this.tick();
  }

  async list(): Promise<SweepRecord[]> {
    const records = await this.store.load();
    // A sweep saved as running by an earlier app run has no runner now: say so instead of showing it as live.
    if (records.some((record) => record.state === "running" && !this.requests.has(record.id) && !this.live.has(record.id))) {
      return this.store.update((all) =>
        all.map((record) =>
          record.state === "running" && !this.requests.has(record.id) && !this.live.has(record.id)
            ? { ...record, state: "interrupted", cells: record.cells.map((cell) => (cell.state === "running" || cell.state === "pending" ? { ...cell, state: "stopped" as const } : cell)) }
            : record,
        ),
      );
    }
    return records;
  }

  private readonly live = new Set<string>();

  async start(request: StartSweepRequest): Promise<SweepRecord> {
    if ((await this.list()).some((record) => record.state === "running")) throw new Error("A sweep is already running.");
    const record = newSweepRecord(randomUUID(), request, this.deps.now());
    this.requests.set(record.id, request);
    this.live.add(record.id);
    try {
      await this.store.update((all) => [record, ...all].slice(0, 50));
    } catch (error) {
      this.requests.delete(record.id);
      this.live.delete(record.id);
      this.syncTimer();
      throw error;
    }
    this.armTimer();
    void this.tick();
    return record;
  }

  async stop(sweepId: string): Promise<void> {
    const record = (await this.store.load()).find((item) => item.id === sweepId);
    if (!record || record.state !== "running") throw new Error("This sweep is not running.");
    const running = record.cells.find((cell) => cell.state === "running");
    if (running?.jobId) await this.deps.stopJob(running.jobId);
    await this.patch(sweepId, (current) => ({
      ...current,
      state: "stopped",
      cells: current.cells.map((cell) => (cell.state === "running" || cell.state === "pending" ? { ...cell, state: "stopped" as const } : cell)),
    }));
    await this.finish(sweepId);
  }

  dispose(): void {
    this.disposed = true;
    this.disarmTimer();
  }

  private async patch(sweepId: string, change: (record: SweepRecord) => SweepRecord): Promise<void> {
    await this.store.update((all) => all.map((record) => (record.id === sweepId ? change(record) : record)));
  }

  private async tick(): Promise<void> {
    if (this.disposed || this.ticking) return;
    if (this.requests.size === 0) {
      this.disarmTimer();
      return;
    }
    this.ticking = true;
    try {
      for (const record of await this.store.load()) {
        if (record.state !== "running" || !this.requests.has(record.id)) continue;
        await this.advance(record, this.requests.get(record.id)!);
      }
    } catch (error) {
      this.deps.logger.warn(`Sweep runner: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.ticking = false;
      this.syncTimer();
    }
  }

  private async advance(record: SweepRecord, request: StartSweepRequest): Promise<void> {
    const running = record.cells.find((cell) => cell.state === "running");
    if (running) {
      const job = running.jobId ? this.deps.job(running.jobId) : undefined;
      if (!job || !TERMINAL.has(job.state)) return;
      const heldOut = job.validLoss?.at(-1)?.loss;
      const finished: SweepCell =
        job.state === "completed" && heldOut !== undefined
          ? { ...running, state: "completed", heldOutLoss: heldOut }
          : { ...running, state: job.state === "completed" ? "failed" : job.state === "stopped" ? "stopped" : "failed", error: job.state === "completed" ? "The run reported no held-out evaluation." : (job.detail ?? `The run ${job.state}.`).slice(0, 500) };
      await this.patch(record.id, (current) => ({ ...current, cells: current.cells.map((cell) => (cell.index === finished.index ? finished : cell)) }));
      return;
    }
    const next = record.cells.find((cell) => cell.state === "pending");
    if (!next) {
      await this.finish(record.id);
      return;
    }
    if (this.deps.busy()) return;
    try {
      const jobId = await this.deps.startJob({
        model: request.model,
        ...(request.datasetPath ? { datasetPath: request.datasetPath } : {}),
        ...(request.preparedDatasetId ? { preparedDatasetId: request.preparedDatasetId } : {}),
        name: `${request.name}-${next.index}`,
        hyperparameters: sweepCellHyperparameters(request.hyperparameters, next.settings),
      });
      await this.patch(record.id, (current) => ({ ...current, cells: current.cells.map((cell) => (cell.index === next.index ? { ...cell, state: "running" as const, jobId } : cell)) }));
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      await this.patch(record.id, (current) => ({ ...current, cells: current.cells.map((cell) => (cell.index === next.index ? { ...cell, state: "failed" as const, error: message } : cell)) }));
    }
  }

  private async finish(sweepId: string): Promise<void> {
    const record = (await this.store.load()).find((item) => item.id === sweepId);
    if (!record) return;
    const winner = sweepWinner(record.cells);
    let cells = record.cells;
    for (const cell of record.cells) {
      if (cell.state !== "completed" || !cell.jobId) continue;
      const keep = record.keepAll || cell.index === winner;
      if (!keep) {
        try {
          await this.deps.deleteAdapter(cell.jobId);
        } catch (error) {
          this.deps.logger.warn(`Sweep ${sweepId}: could not remove adapter of run ${cell.index}: ${error instanceof Error ? error.message : String(error)}`);
          cells = cells.map((item) => (item.index === cell.index ? { ...item, adapterKept: true } : item));
          continue;
        }
      }
      cells = cells.map((item) => (item.index === cell.index ? { ...item, adapterKept: keep } : item));
    }
    const failed = !winner && record.state === "running";
    await this.patch(sweepId, (current) => ({ ...current, cells, ...(winner ? { winner } : {}), state: current.state === "stopped" ? "stopped" : failed ? "failed" : "completed" }));
    this.requests.delete(sweepId);
    this.live.delete(sweepId);
    this.syncTimer();
  }
}

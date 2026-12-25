import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isTrainingJobActive, reduceTrainingJob, trainingJobSchema, type TrainingJob } from "@orvlet/shared/train-and-export";

/** At most this many jobs are kept; the oldest finished ones are dropped first. */
const MAX_JOBS = 100;
/** Progress arrives every step; the file is rewritten at most this often for progress alone. */
const PROGRESS_WRITE_INTERVAL_MS = 2_000;

/**
 * Main's job list (`{dataRoot}/training/jobs.json`), the single owner of job records
 * (specs/train-and-export.md, "Ownership"). Writes are serialized and atomic (temporary file and
 * rename). Loading marks jobs that were active when Orvlet last quit (or crashed) as interrupted.
 */
export class TrainingJobStore {
  #jobs = new Map<string, TrainingJob>();
  #listeners = new Set<() => void>();
  #writing: Promise<void> = Promise.resolve();
  #pendingTimer: ReturnType<typeof setTimeout> | undefined;
  #lastWrite = 0;
  #loaded = false;

  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now,
  ) {}

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }

  async load(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    let values: unknown[] = [];
    try {
      const parsed = JSON.parse(await readFile(this.path, "utf8")) as unknown;
      if (Array.isArray(parsed)) values = parsed;
    } catch {
      values = [];
    }
    let changed = false;
    for (const value of values) {
      const job = trainingJobSchema.safeParse(value);
      if (!job.success) continue;
      const restored = isTrainingJobActive(job.data) ? reduceTrainingJob(job.data, { type: "interrupted" }, this.now()) : job.data;
      if (restored !== job.data) changed = true;
      this.#jobs.set(restored.id, restored);
    }
    if (changed) {
      this.#notify();
      await this.flush();
    }
  }

  list(): TrainingJob[] {
    return [...this.#jobs.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  get(id: string): TrainingJob | undefined {
    return this.#jobs.get(id);
  }

  active(): TrainingJob | undefined {
    return this.list().find(isTrainingJobActive);
  }

  /** Stores a job; `progressOnly` changes are written at most every two seconds. */
  put(job: TrainingJob, options: { progressOnly?: boolean } = {}): void {
    this.#jobs.set(job.id, job);
    this.#trim();
    this.#notify();
    if (options.progressOnly && this.now() - this.#lastWrite < PROGRESS_WRITE_INTERVAL_MS) {
      if (!this.#pendingTimer) {
        this.#pendingTimer = setTimeout(() => {
          this.#pendingTimer = undefined;
          void this.flush();
        }, PROGRESS_WRITE_INTERVAL_MS);
        this.#pendingTimer.unref?.();
      }
      return;
    }
    void this.flush();
  }

  remove(id: string): void {
    this.#jobs.delete(id);
    this.#notify();
    void this.flush();
  }

  flush(): Promise<void> {
    if (this.#pendingTimer) {
      clearTimeout(this.#pendingTimer);
      this.#pendingTimer = undefined;
    }
    this.#lastWrite = this.now();
    const snapshot = JSON.stringify(this.list(), null, 1);
    this.#writing = this.#writing.then(async () => {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      const temporary = `${this.path}.partial`;
      await writeFile(temporary, snapshot, { mode: 0o600 });
      await rename(temporary, this.path);
    }).catch(() => {});
    return this.#writing;
  }

  #trim(): void {
    if (this.#jobs.size <= MAX_JOBS) return;
    const finished = this.list().filter((job) => !isTrainingJobActive(job)).reverse();
    for (const job of finished) {
      if (this.#jobs.size <= MAX_JOBS) break;
      this.#jobs.delete(job.id);
    }
  }
}

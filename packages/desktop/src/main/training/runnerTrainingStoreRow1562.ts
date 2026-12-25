import { mkdir, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runnerTrainingJobSchema, runnerTrainingReviewSchema, type RunnerTrainingJob, type RunnerTrainingReview } from "@orvlet/shared/train-and-export";
import { readPrivate, writePrivate } from "./externalTrainingStoreRow1562.js";
import type { ReviewSources } from "./runnerTrainingReviewRow1562.js";

const UUID_FILE = /^[0-9a-f-]{36}\.json$/u;
const UUID = /^[0-9a-f-]{36}$/u;

/**
 * Main's private records of runner training jobs (specs/runner-training-jobs-row-1562.md, "Ownership"):
 * `{root}/jobs/<uuid>.json` and `{root}/reviews/<uuid>.json` (with the review's staged files beside
 * it). Folders are 0700, files 0600 and replaced atomically; every record is schema-validated on read.
 */
export class RunnerTrainingStoreRow1562 {
  readonly root: string;
  #ready: Promise<void> | undefined;

  constructor(root: string, private readonly logger?: { warn(message: string): void }) {
    this.root = resolve(root);
  }

  get jobsDirectory() { return join(this.root, "jobs"); }
  get reviewsDirectory() { return join(this.root, "reviews"); }

  async ensureReady(): Promise<void> {
    this.#ready ??= (async () => {
      for (const directory of [this.root, this.jobsDirectory, this.reviewsDirectory]) await mkdir(directory, { recursive: true, mode: 0o700 });
    })();
    await this.#ready;
  }

  async saveJob(job: RunnerTrainingJob, now: number): Promise<RunnerTrainingJob> {
    const parsed = runnerTrainingJobSchema.parse({ ...job, updatedAt: now });
    await writePrivate(join(this.jobsDirectory, `${parsed.id}.json`), `${JSON.stringify(parsed, null, 2)}\n`);
    return parsed;
  }

  async job(id: string): Promise<RunnerTrainingJob> {
    await this.ensureReady();
    if (!UUID.test(id)) throw new Error("Unknown runner training job.");
    const text = await readPrivate(join(this.jobsDirectory, `${id}.json`)).catch(() => {
      throw new Error("Unknown runner training job.");
    });
    return runnerTrainingJobSchema.parse(JSON.parse(text));
  }

  async jobs(): Promise<RunnerTrainingJob[]> {
    await this.ensureReady();
    const jobs: RunnerTrainingJob[] = [];
    for (const name of await readdir(this.jobsDirectory)) {
      if (!UUID_FILE.test(name)) continue;
      try {
        jobs.push(runnerTrainingJobSchema.parse(JSON.parse(await readPrivate(join(this.jobsDirectory, name)))));
      } catch (error) {
        this.logger?.warn(`Skipping an unreadable runner training job record ${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return jobs;
  }

  async review(id: string): Promise<RunnerTrainingReview> {
    if (!UUID.test(id)) throw new Error("Unknown upload review.");
    const text = await readPrivate(join(this.reviewsDirectory, `${id}.json`)).catch(() => {
      throw new Error("Unknown upload review. Review the upload again.");
    });
    return runnerTrainingReviewSchema.parse(JSON.parse(text));
  }

  /** Reviews not used by a job yet (a review is single use). */
  async openReviews(): Promise<RunnerTrainingReview[]> {
    await this.ensureReady();
    const reviews: RunnerTrainingReview[] = [];
    for (const name of await readdir(this.reviewsDirectory)) {
      if (!UUID_FILE.test(name)) continue;
      try {
        const review = runnerTrainingReviewSchema.parse(JSON.parse(await readPrivate(join(this.reviewsDirectory, name))));
        if (!review.consumedByJobId) reviews.push(review);
      } catch {
        // An unreadable review cannot be approved; it is ignored.
      }
    }
    return reviews;
  }

  async reviewSources(review: RunnerTrainingReview): Promise<Record<string, string>> {
    return (JSON.parse(await readPrivate(join(this.reviewsDirectory, review.id, "sources.json"))) as ReviewSources).sources;
  }

  async consumeReview(review: RunnerTrainingReview, jobId: string): Promise<void> {
    await writePrivate(join(this.reviewsDirectory, `${review.id}.json`), `${JSON.stringify({ ...review, consumedByJobId: jobId }, null, 2)}\n`);
  }
}

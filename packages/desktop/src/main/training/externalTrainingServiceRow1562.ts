import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  EXTERNAL_TRAINING_POLL_INTERVAL_MS,
  estimateExternalTrainingCostUSD,
  externalTrainingJobSchema,
  externalTrainingProfileDraftSchema,
  externalTrainingProfileSchema,
  externalTrainingReviewSchema,
  isExternalTrainingPollable,
  isExternalTrainingTerminal,
  type ExternalTrainingJob,
  type ExternalTrainingProfile,
  type ExternalTrainingProfileDraft,
  type ExternalTrainingReview,
  type ExternalTrainingView,
} from "@orvlet/shared/train-and-export";
import {
  ProviderHttpError,
  createFineTuningJob,
  uploadTrainingFile,
  type ProviderContext,
  type RemoteJob,
} from "./externalTrainingProviderRow1562.js";
import { admitExternalTrainingArtifact, type AdmitRequest } from "./externalTrainingAdmissionRow1562.js";
import { ExternalTrainingStatusRow1562 } from "./externalTrainingStatusRow1562.js";
import {
  ExternalTrainingStoreRow1562,
  hostOf,
  writePrivate,
  type ExternalTrainingEncryption,
} from "./externalTrainingStoreRow1562.js";

export type { ExternalTrainingEncryption } from "./externalTrainingStoreRow1562.js";

export interface ExternalTrainingServiceOptions {
  readonly root: string;
  readonly encryption?: ExternalTrainingEncryption;
  readonly fetch: typeof fetch;
  readonly now?: () => number;
  readonly pollIntervalMs?: number;
  /** The adapter Library folder (`{dataRoot}/adapters`); without it admission is refused. */
  readonly adaptersRoot?: string;
  readonly logger?: { info(message: string): void; warn(message: string): void };
}

const RETENTION = "The provider keeps this file until you delete it with the provider.";
const BILLING = /quota|billing|insufficient|payment|credit/iu;

/**
 * Main's owner of explicit external training jobs (specs/external-training-jobs-row-1562.md). It
 * never starts a request by itself except polling jobs the user already submitted.
 */
export class ExternalTrainingServiceRow1562 {
  readonly store: ExternalTrainingStoreRow1562;
  readonly status: ExternalTrainingStatusRow1562;
  readonly #options: ExternalTrainingServiceOptions;
  #timer: NodeJS.Timeout | undefined;
  #started = false;
  #disposed = false;
  #polling = false;
  readonly fetch: typeof fetch;

  constructor(options: ExternalTrainingServiceOptions) {
    this.#options = options;
    this.fetch = options.fetch;
    this.store = new ExternalTrainingStoreRow1562({
      root: options.root,
      ...(options.encryption ? { encryption: options.encryption } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.logger ? { logger: options.logger } : {}),
    });
    this.status = new ExternalTrainingStatusRow1562(this.store, options.fetch);
  }

  async refresh(jobId: string) {
    const job = await this.status.refresh(jobId);
    void this.#reconcileTimer();
    return job;
  }
  async cancel(jobId: string) {
    const job = await this.status.cancel(jobId);
    void this.#reconcileTimer();
    return job;
  }
  async reconcile(jobId: string) {
    const job = await this.status.reconcile(jobId);
    void this.#reconcileTimer();
    return job;
  }
  async abandon(jobId: string) {
    const job = await this.status.abandon(jobId);
    void this.#reconcileTimer();
    return job;
  }
  fetchArtifact(jobId: string) { return this.status.fetchArtifact(jobId); }
  admitArtifact(request: AdmitRequest) {
    return admitExternalTrainingArtifact(this.store, this.#options.adaptersRoot, request);
  }

  async view(): Promise<ExternalTrainingView> {
    await this.store.ensureReady();
    const [profiles, jobs, reviews, credentials] = await Promise.all([this.store.loadProfiles(), this.store.loadJobs(), this.store.loadReviews(), this.store.credentialMap()]);
    return {
      profiles: profiles
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((profile) => ({ profile, host: hostOf(profile.baseURL), hasCredential: profile.id in credentials })),
      jobs: jobs.sort((a, b) => b.createdAt - a.createdAt),
      reviews: reviews.filter((review) => !review.consumedByJobId).sort((a, b) => b.createdAt - a.createdAt),
      credentialStorageAvailable: this.#options.encryption !== undefined,
    };
  }

  // ---- profiles ----------------------------------------------------------------------------

  async saveProfile(request: { id?: string; profile: ExternalTrainingProfileDraft }): Promise<ExternalTrainingProfile> {
    await this.store.ensureReady();
    const draft = externalTrainingProfileDraftSchema.parse(request.profile);
    const existing = request.id ? await this.store.profile(request.id) : undefined;
    if (existing && hostOf(existing.baseURL) !== hostOf(draft.baseURL)) {
      // A credential must never be replayed to a different host than the one it was saved for.
      await this.store.mutateCredentials((map) => { delete map[existing.id]; });
    }
    const now = this.store.now();
    const profile = externalTrainingProfileSchema.parse({
      ...draft,
      id: existing?.id ?? randomUUID(),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
    await writePrivate(join(this.store.profilesDir, `${profile.id}.json`), `${JSON.stringify(profile, null, 2)}\n`);
    return profile;
  }

  async removeProfile(id: string): Promise<void> {
    await this.store.ensureReady();
    await this.store.profile(id);
    const active = (await this.store.loadJobs()).find((job) => job.profileId === id && !isExternalTrainingTerminal(job.state));
    if (active) throw new Error("This profile has a job that is not finished. Cancel it or let it end first.");
    await this.store.mutateCredentials((map) => { delete map[id]; });
    await rm(join(this.store.profilesDir, `${id}.json`), { force: true });
  }

  async saveCredential(profileId: string, secret: string): Promise<void> {
    await this.store.ensureReady();
    await this.store.profile(profileId);
    if (!this.#options.encryption) throw new Error("OS credential storage is unavailable, so the credential was not saved.");
    const sealed = await this.#options.encryption.encrypt(secret);
    await this.store.mutateCredentials((map) => { map[profileId] = sealed; });
    // A new credential clears an expired-credential stop so polling resumes for jobs already submitted.
    for (const job of await this.store.loadJobs()) {
      if (job.profileId === profileId && (job.attention === "auth-expired" || job.attention === "credential-missing")) {
        await this.store.serial(job.id, async () => {
          const fresh = await this.store.job(job.id);
          if (fresh.attention === undefined) return;
          const next = { ...fresh, events: [...fresh.events] };
          delete (next as { attention?: unknown }).attention;
          this.store.event(next, "credential-saved", "A new credential was saved; polling resumes.");
          await this.store.saveJob(next);
        });
      }
    }
    void this.#reconcileTimer();
  }

  async clearCredential(profileId: string): Promise<void> {
    await this.store.ensureReady();
    await this.store.mutateCredentials((map) => { delete map[profileId]; });
  }

  // ---- review and submit -------------------------------------------------------------------
  async review(request: { profileId: string; datasetPath: string }): Promise<ExternalTrainingReview> {
    await this.store.ensureReady();
    const profile = await this.store.profile(request.profileId);
    const dataset = await this.store.readDataset(request.datasetPath, profile.flavor);
    const review = externalTrainingReviewSchema.parse({
      id: randomUUID(),
      profileId: profile.id,
      host: hostOf(profile.baseURL),
      baseURL: profile.baseURL,
      datasetPath: request.datasetPath,
      fileName: basename(request.datasetPath).slice(0, 255),
      bytes: dataset.bytes.length,
      sha256: dataset.sha256,
      records: dataset.records,
      estimatedTokens: Math.max(1, Math.ceil(dataset.bytes.length / 4)),
      retention: RETENTION,
      createdAt: this.store.now(),
    });
    await writePrivate(join(this.store.reviewsDir, `${review.id}.json`), `${JSON.stringify(review, null, 2)}\n`);
    return review;
  }

  async submit(request: {
    reviewId: string;
    uploadSHA256: string;
    confirmHost: string;
    baseModel: string;
    epochs: number;
    budgetUSD: number;
  }): Promise<ExternalTrainingJob> {
    await this.store.ensureReady();
    const review = await this.store.loadReviews().then((all) => all.find((entry) => entry.id === request.reviewId));
    if (!review) throw new Error("Review the upload again: that review no longer exists.");
    if (review.consumedByJobId) throw new Error("That review was already used to submit a job. Review the upload again to submit another.");
    if (review.sha256 !== request.uploadSHA256) throw new Error("The approved file identity does not match the review.");
    const profile = await this.store.profile(review.profileId);
    if (hostOf(profile.baseURL) !== review.host) throw new Error("The provider profile changed after the review. Review the upload again.");
    if (request.confirmHost.trim().toLowerCase() !== review.host.toLowerCase()) {
      throw new Error(`Type the destination host exactly (${review.host}) to approve the upload.`);
    }
    const estimated = estimateExternalTrainingCostUSD(review.estimatedTokens, request.epochs, profile.pricePer1MTrainingTokensUSD);
    if (estimated > request.budgetUSD) {
      throw new Error(`The estimated cost (about $${estimated.toFixed(4)} at your declared price) exceeds the $${request.budgetUSD} ceiling, so nothing was uploaded.`);
    }
    const secret = await this.store.secret(profile.id);
    // Re-read the exact file and compare identity before any byte leaves the machine.
    const dataset = await this.store.readDataset(review.datasetPath, profile.flavor);
    if (dataset.sha256 !== review.sha256 || dataset.bytes.length !== review.bytes) {
      throw new Error("The dataset file changed after the review. Review the upload again; nothing was uploaded.");
    }
    const now = this.store.now();
    const id = randomUUID();
    let job = externalTrainingJobSchema.parse({
      id,
      profileId: profile.id,
      profileLabel: profile.label,
      host: review.host,
      flavor: profile.flavor,
      pricePer1MTrainingTokensUSD: profile.pricePer1MTrainingTokensUSD,
      artifactPolicy: profile.artifact,
      reviewId: review.id,
      baseModel: request.baseModel,
      epochs: request.epochs,
      budgetUSD: request.budgetUSD,
      estimatedCostUSD: estimated,
      upload: { fileName: review.fileName, bytes: review.bytes, sha256: review.sha256, records: review.records },
      state: "submitting",
      artifact: { kind: "none" },
      events: [{ at: now, kind: "approved", message: `Upload of ${review.fileName} (${review.bytes} bytes, sha256 ${review.sha256.slice(0, 12)}…) to ${review.host} approved by the user.` }],
      createdAt: now,
      updatedAt: now,
    });
    // The review is consumed with the job's ID before the first request: a crash cannot replay it.
    await writePrivate(join(this.store.reviewsDir, `${review.id}.json`), `${JSON.stringify({ ...review, consumedByJobId: id }, null, 2)}\n`);
    job = await this.store.saveJob(job);

    return this.store.serial(id, async () => {
      const context: ProviderContext = { baseURL: profile.baseURL, secret, fetch: this.fetch };
      let fileId: string;
      try {
        fileId = await uploadTrainingFile(context, review.fileName, dataset.bytes);
      } catch (error) {
        return this.failSubmit(job, error, secret, "upload");
      }
      job = { ...job, upload: { ...job.upload, providerFileId: fileId }, events: [...job.events] };
      this.store.event(job, "uploaded", "The provider stored the training file.");
      job = await this.store.saveJob(job);
      let remote: RemoteJob;
      try {
        remote = await createFineTuningJob(context, {
          fileId,
          model: request.baseModel,
          epochs: request.epochs,
          suffix: `orv${id.replaceAll("-", "").slice(0, 12)}`,
        });
      } catch (error) {
        return this.failSubmit(job, error, secret, "create");
      }
      job = { ...job, providerJobId: remote.id, events: [...job.events] };
      this.store.event(job, "created", `The provider created job ${remote.id}.`);
      const applied = await this.status.applyRemote(job, remote, context, secret);
      void this.#reconcileTimer();
      return applied;
    });
  }

  async failSubmit(job: ExternalTrainingJob, error: unknown, secret: string, phase: "upload" | "create"): Promise<ExternalTrainingJob> {
    const next = { ...job, events: [...job.events] } as ExternalTrainingJob;
    const text = this.store.scrub(error instanceof Error ? error.message : String(error), secret);
    if (error instanceof ProviderHttpError) {
      // A definite HTTP refusal means no job exists.
      (next as { state: ExternalTrainingJob["state"] }).state = "failed";
      (next as { stopReason?: ExternalTrainingJob["stopReason"] }).stopReason =
        BILLING.test(`${error.code ?? ""} ${error.message}`) ? "provider-billing" : "provider-failed";
      if (error.status === 401 || error.status === 403) (next as { attention?: ExternalTrainingJob["attention"] }).attention = "auth-expired";
      (next as { error?: string }).error = text;
      this.store.event(next, "rejected", `The provider refused the ${phase}: ${text}`);
    } else if (phase === "upload") {
      (next as { state: ExternalTrainingJob["state"] }).state = "failed";
      (next as { stopReason?: ExternalTrainingJob["stopReason"] }).stopReason = "abandoned";
      (next as { error?: string }).error = `The upload was not confirmed: ${text}`;
      this.store.event(next, "upload-unconfirmed", `${next.error} No job was created; a stray file may exist at the provider.`);
    } else {
      (next as { state: ExternalTrainingJob["state"] }).state = "submission-unconfirmed";
      (next as { error?: string }).error = `The job request was sent but its result is unknown: ${text}`;
      this.store.event(next, "unconfirmed", `${next.error} Reconcile to look for it; nothing was resubmitted.`);
    }
    const saved = await this.store.saveJob(next);
    void this.#reconcileTimer();
    return saved;
  }

  // ---- status ------------------------------------------------------------------------------


  // ---- polling -----------------------------------------------------------------------------

  #isPollable(job: ExternalTrainingJob): boolean {
    return isExternalTrainingPollable(job.state) && job.attention !== "auth-expired" && job.attention !== "credential-missing";
  }

  #syncTimer(pollable: boolean): void {
    if (this.#started && !this.#disposed && pollable) {
      if (!this.#timer) {
        const interval = this.#options.pollIntervalMs ?? EXTERNAL_TRAINING_POLL_INTERVAL_MS;
        this.#timer = setInterval(() => void this.pollOnce(), interval);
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
      await this.store.ensureReady();
      if (this.#disposed) return;
      const jobs = await this.store.loadJobs();
      this.#syncTimer(jobs.some((job) => this.#isPollable(job)));
    } catch {
      // A transient store error is left for the next user action.
    }
  }

  /** Resumes polling of jobs the user already submitted (called when Main starts). */
  start(): void {
    if (this.#disposed) return;
    this.#started = true;
    void this.#reconcileTimer();
  }

  /** One pass over active jobs; never overlaps a previous pass; never retries sooner. */
  async pollOnce(): Promise<void> {
    if (this.#polling || this.#disposed) return;
    this.#polling = true;
    try {
      await this.store.ensureReady();
      for (const job of await this.store.loadJobs()) {
        if (this.#disposed) return;
        if (!this.#isPollable(job)) continue;
        await this.refresh(job.id).catch((error) => this.#options.logger?.warn(`[external-training] poll failed: ${error instanceof Error ? error.message : "error"}`));
      }
      if (!this.#disposed) {
        const remaining = await this.store.loadJobs();
        this.#syncTimer(remaining.some((job) => this.#isPollable(job)));
      }
    } finally {
      this.#polling = false;
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#started = false;
    this.#syncTimer(false);
    await Promise.allSettled(this.store.queues.values());
  }
}

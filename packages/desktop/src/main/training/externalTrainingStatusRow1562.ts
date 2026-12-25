import { randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  isExternalTrainingTerminal,
  type ExternalTrainingJob,
} from "@orvlet/shared/train-and-export";
import {
  ProviderHttpError,
  cancelFineTuningJob,
  downloadProviderArtifact,
  getFineTuningJob,
  listFineTuningJobs,
  validateSafetensorsFile,
  type ProviderContext,
  type RemoteJob,
} from "./externalTrainingProviderRow1562.js";
import { CredentialMissingError, hostOf, type ExternalTrainingStoreRow1562 } from "./externalTrainingStoreRow1562.js";

const BILLING = /quota|billing|insufficient|payment|credit/iu;

/** Status, budget, cancel, reconcile and artifact handling for submitted external jobs. */
export class ExternalTrainingStatusRow1562 {
  constructor(private readonly store: ExternalTrainingStoreRow1562, private readonly fetch: typeof globalThis.fetch) {}

  async applyRemote(job: ExternalTrainingJob, remote: RemoteJob, context: ProviderContext, secret: string): Promise<ExternalTrainingJob> {
    let next: ExternalTrainingJob = { ...job, events: [...job.events] };
    delete (next as { attention?: unknown }).attention;
    const setNext = (patch: Partial<Record<keyof ExternalTrainingJob, unknown>>) => { next = { ...next, ...patch } as ExternalTrainingJob; };
    setNext({ lastPolledAt: this.store.now(), providerStatus: remote.rawStatus.slice(0, 64) });
    if (remote.trainedTokens !== undefined) {
      setNext({
        trainedTokens: remote.trainedTokens,
        costSoFarUSD: (remote.trainedTokens / 1_000_000) * next.pricePer1MTrainingTokensUSD,
      });
    }
    if (remote.fineTunedModel) setNext({ fineTunedModel: remote.fineTunedModel });

    if (isExternalTrainingTerminal(job.state)) {
      if (remote.rawStatus !== job.providerStatus) this.store.event(next, "late-status", `The provider now reports "${remote.rawStatus}"; the recorded final state is unchanged.`);
      return this.store.saveJob(next);
    }
    switch (remote.status) {
      case "queued":
        if (next.state !== "cancelling") setNext({ state: "queued" });
        break;
      case "running":
        if (next.state !== "cancelling") setNext({ state: "running" });
        break;
      case "succeeded": {
        const raced = next.cancelRequestedAt !== undefined;
        setNext({
          state: "succeeded",
          artifact:
            next.artifactPolicy.kind === "provider-only"
              ? { kind: "provider-only", ...(remote.fineTunedModel ? { modelName: remote.fineTunedModel } : {}) }
              : { kind: "none" },
        });
        delete (next as { stopReason?: unknown }).stopReason;
        this.store.event(next, "succeeded", raced ? "The job finished before the cancel request took effect (cancel lost the race)." : "The provider reports the job succeeded.");
        break;
      }
      case "failed": {
        const billing = BILLING.test(`${remote.errorCode ?? ""} ${remote.errorMessage ?? ""}`);
        const message = this.store.scrub(remote.errorMessage ?? "The provider reported the job failed.", secret);
        setNext({ state: "failed", stopReason: billing ? "provider-billing" : "provider-failed", error: message });
        this.store.event(next, "failed", message);
        break;
      }
      case "cancelled":
        setNext({ state: "cancelled", ...(next.stopReason ? {} : next.cancelRequestedAt !== undefined ? { stopReason: "user-cancelled" } : {}) });
        this.store.event(next, "cancelled", next.stopReason === "budget-exceeded" ? "The job was cancelled at the budget ceiling." : "The provider reports the job was cancelled.");
        break;
      default:
        this.store.event(next, "unknown-status", `The provider reported an unrecognized status "${remote.rawStatus.slice(0, 40)}".`);
    }
    next = await this.store.saveJob(next);

    // Budget ceiling: one cancel request when the provider-reported spend reaches the user's limit.
    if (
      (next.state === "queued" || next.state === "running") &&
      next.costSoFarUSD !== undefined &&
      next.costSoFarUSD >= next.budgetUSD &&
      next.providerJobId
    ) {
      next = { ...next, events: [...next.events], state: "cancelling", stopReason: "budget-exceeded", cancelRequestedAt: this.store.now() };
      this.store.event(next, "budget-exceeded", `Reported spend $${next.costSoFarUSD!.toFixed(4)} reached the $${next.budgetUSD} ceiling; cancelling once.`);
      next = await this.store.saveJob(next);
      return this.sendCancel(next, context, secret);
    }
    return next;
  }

  async sendCancel(job: ExternalTrainingJob, context: ProviderContext, secret: string): Promise<ExternalTrainingJob> {
    let next = job;
    try {
      await cancelFineTuningJob(context, job.providerJobId!);
    } catch (error) {
      const message = this.store.scrub(error instanceof Error ? error.message : String(error), secret);
      next = { ...next, events: [...next.events] };
      this.store.event(next, "cancel-response", `The cancel request was answered with: ${message}`);
      next = await this.store.saveJob(next);
    }
    try {
      const remote = await getFineTuningJob(context, job.providerJobId!);
      return await this.applyRemote(next, remote, context, secret);
    } catch (error) {
      return this.recordPollFailure(next, error, secret);
    }
  }

  async recordPollFailure(job: ExternalTrainingJob, error: unknown, secret: string): Promise<ExternalTrainingJob> {
    const next: ExternalTrainingJob = { ...job, events: [...job.events] };
    const message = this.store.scrub(error instanceof Error ? error.message : String(error), secret);
    if (error instanceof ProviderHttpError && (error.status === 401 || error.status === 403)) {
      (next as { attention?: ExternalTrainingJob["attention"] }).attention = "auth-expired";
      this.store.event(next, "auth-expired", "The provider rejected the saved credential. The job is unchanged; save a new credential to resume polling.");
    } else if (error instanceof CredentialMissingError) {
      (next as { attention?: ExternalTrainingJob["attention"] }).attention = "credential-missing";
      this.store.event(next, "credential-missing", error.message);
    } else {
      (next as { attention?: ExternalTrainingJob["attention"] }).attention = "poll-failed";
      this.store.event(next, "poll-failed", `Status check failed: ${message}`);
    }
    (next as { lastPolledAt?: number }).lastPolledAt = this.store.now();
    return this.store.saveJob(next);
  }

  async context(job: ExternalTrainingJob): Promise<{ context: ProviderContext; secret: string }> {
    const profile = await this.store.profile(job.profileId);
    if (hostOf(profile.baseURL) !== job.host) throw new Error("This job's provider profile now points at a different host.");
    const secret = await this.store.secret(profile.id);
    return { context: { baseURL: profile.baseURL, secret, fetch: this.fetch }, secret };
  }

  async refresh(jobId: string): Promise<ExternalTrainingJob> {
    await this.store.ensureReady();
    return this.store.serial(jobId, async () => {
      const job = await this.store.job(jobId);
      if (!job.providerJobId || isExternalTrainingTerminal(job.state) || job.state === "submitting" || job.state === "submission-unconfirmed") return job;
      let resolved: { context: ProviderContext; secret: string };
      try {
        resolved = await this.context(job);
      } catch (error) {
        return this.recordPollFailure(job, error instanceof CredentialMissingError ? error : error, "");
      }
      try {
        return await this.applyRemote(job, await getFineTuningJob(resolved.context, job.providerJobId), resolved.context, resolved.secret);
      } catch (error) {
        return this.recordPollFailure(job, error, resolved.secret);
      }
    });
  }

  async cancel(jobId: string): Promise<ExternalTrainingJob> {
    await this.store.ensureReady();
    return this.store.serial(jobId, async () => {
      let job = await this.store.job(jobId);
      if (isExternalTrainingTerminal(job.state)) throw new Error("This job already ended; there is nothing to cancel.");
      if (!job.providerJobId) throw new Error("This job has no confirmed provider job to cancel. Reconcile it or abandon it first.");
      const resolved = await this.context(job);
      job = { ...job, events: [...job.events], state: "cancelling", cancelRequestedAt: this.store.now(), stopReason: job.stopReason ?? "user-cancelled" };
      this.store.event(job, "cancel-requested", "Cancellation was requested by the user.");
      job = await this.store.saveJob(job);
      return this.sendCancel(job, resolved.context, resolved.secret);
    });
  }

  async reconcile(jobId: string): Promise<ExternalTrainingJob> {
    await this.store.ensureReady();
    return this.store.serial(jobId, async () => {
      const job = await this.store.job(jobId);
      if (job.state !== "submission-unconfirmed") throw new Error("Only an unconfirmed submission can be reconciled.");
      if (!job.upload.providerFileId) throw new Error("There is no provider file ID to match against; abandon this submission instead.");
      const resolved = await this.context(job);
      let list: readonly RemoteJob[];
      try {
        list = await listFineTuningJobs(resolved.context);
      } catch (error) {
        return this.recordPollFailure(job, error, resolved.secret);
      }
      const matches = list.filter((entry) => entry.trainingFile === job.upload.providerFileId);
      const next: ExternalTrainingJob = { ...job, events: [...job.events] };
      if (matches.length === 0) {
        this.store.event(next, "reconcile-none", "The provider lists no job for this file. Nothing was created or resubmitted; abandon this submission, or review and approve a new one.");
        return this.store.saveJob(next);
      }
      if (matches.length > 1) {
        this.store.event(next, "reconcile-ambiguous", `The provider lists ${matches.length} jobs for this file. Orvlet did not choose one.`);
        return this.store.saveJob(next);
      }
      const [match] = matches;
      (next as { providerJobId?: string }).providerJobId = match!.id;
      (next as { state: ExternalTrainingJob["state"] }).state = "queued";
      delete (next as { error?: unknown }).error;
      this.store.event(next, "reconciled", `Adopted the provider's existing job ${match!.id}; no new job was created.`);
      return this.applyRemote(next, match!, resolved.context, resolved.secret);
    });
  }

  async abandon(jobId: string): Promise<ExternalTrainingJob> {
    await this.store.ensureReady();
    return this.store.serial(jobId, async () => {
      const job = await this.store.job(jobId);
      if (job.state !== "submission-unconfirmed") throw new Error("Only an unconfirmed submission can be abandoned.");
      const next: ExternalTrainingJob = { ...job, events: [...job.events], state: "failed", stopReason: "abandoned" };
      this.store.event(next, "abandoned", "The user abandoned this unconfirmed submission. If the provider did create a job it may still be running and billing; check the provider's console.");
      return this.store.saveJob(next);
    });
  }

  // ---- artifact ----------------------------------------------------------------------------

  async fetchArtifact(jobId: string): Promise<ExternalTrainingJob> {
    await this.store.ensureReady();
    return this.store.serial(jobId, async () => {
      const job = await this.store.job(jobId);
      if (job.state !== "succeeded") throw new Error("An artifact can be fetched only from a succeeded job.");
      if (job.artifactPolicy.kind !== "adapter-download") {
        throw new Error("This provider profile does not export weights. The result stays hosted at the provider.");
      }
      if (job.artifact.kind === "retained") return job;
      if (!job.providerJobId) throw new Error("This job has no provider job ID.");
      const { context, secret } = await this.context(job);
      const directory = join(this.store.artifactsDir, job.id);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const staging = join(directory, `.download-${randomUUID()}`);
      const final = join(directory, "adapter.safetensors");
      try {
        const path = job.artifactPolicy.pathTemplate.replace("{jobId}", encodeURIComponent(job.providerJobId));
        const { bytes, sha256 } = await downloadProviderArtifact(context, path, job.artifactPolicy.maxBytes, staging);
        const tensorCount = await validateSafetensorsFile(staging);
        await rename(staging, final);
        const next: ExternalTrainingJob = {
          ...job,
          events: [...job.events],
          artifact: { kind: "retained", path: final, sha256, bytes, tensorCount, sourceHost: job.host, retrievedAt: this.store.now() },
        };
        this.store.event(next, "artifact-retained", `Retained a validated safetensors artifact (${bytes} bytes, ${tensorCount} tensors, sha256 ${sha256.slice(0, 12)}…).`);
        return await this.store.saveJob(next);
      } catch (error) {
        await rm(staging, { force: true });
        const next: ExternalTrainingJob = { ...job, events: [...job.events] };
        const message = this.store.scrub(error instanceof Error ? error.message : String(error), secret);
        if (error instanceof ProviderHttpError && (error.status === 401 || error.status === 403)) {
          (next as { attention?: ExternalTrainingJob["attention"] }).attention = "auth-expired";
        }
        this.store.event(next, "artifact-rejected", `The artifact was not admitted: ${message}`);
        await this.store.saveJob(next);
        throw new Error(`The artifact was not admitted: ${message}`);
      }
    });
  }

  // ---- polling -----------------------------------------------------------------------------
}

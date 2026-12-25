/* eslint-disable max-lines -- One job service owns every job state change, route kind, progress record and retry, so no state is split. */
// Media creation job service (specs/media-creation-jobs.md): explicit local or external route,
// consent and upload scope, durable job identity, cancellation, restart recovery and import of
// remote results into the owning workspace. Every provider call is one attempt; nothing retries.
import { createHash, randomUUID } from "node:crypto";
import {
  type ArtifactSink, type ExternalMediaRoute, type HybridMediaRoute, type LocalMediaRoute, type MediaArtifactRef, type MediaCreationRequest,
  type MediaFailureCode, type MediaJobProgress, type MediaJobRecord, type MediaJobState, type MediaRoute, type MediaRouteCapabilities,
  type MediaRouteOutput, type MediaSubmitResult, MEDIA_JOB_TERMINAL_STATES, MediaResultExpiredError, MediaRouteInterruptedError,
  MediaSubmitRejectedError, mediaWorkspaceKey,
} from "./mediaCreationTypes.js";
import type { MediaJobStore } from "./mediaJobStore.js";

export interface MediaCreationService {
  listRoutes(): MediaRouteCapabilities[];
  /** Replaces the route list (the Host rebuilds it when settings or route files change). Jobs are kept. */
  setRoutes(routes: readonly MediaRoute[]): void;
  submit(request: MediaCreationRequest): Promise<MediaSubmitResult>;
  /** One provider status read (external) and, on completion, one result import. */
  refresh(jobId: string): Promise<MediaJobRecord | undefined>;
  /** Repeated status reads for a non-terminal job; ends `timed-out` at the deadline. */
  pollUntilSettled(jobId: string, options: { intervalMs: number; timeoutMs: number }): Promise<MediaJobRecord | undefined>;
  cancel(jobId: string): Promise<MediaJobRecord | undefined>;
  /**
   * Runs a failed, interrupted or canceled local job again on a route that keeps finished parts
   * (a windowed video route keeps its finished windows); refused with a message otherwise.
   */
  retry(jobId: string): Promise<{ ok: true; job: MediaJobRecord } | { ok: false; message: string }>;
  get(jobId: string): MediaJobRecord | undefined;
  /** Every job of every workspace (the Host's restart follow). */
  listAll(): MediaJobRecord[];
  /** A followed external job passed its deadline: `timed-out`, provider identity kept. */
  markTimedOut(jobId: string, message: string): Promise<MediaJobRecord | undefined>;
  list(workspace: { workspacePath: string; workspaceIdentity?: string }): MediaJobRecord[];
  /** Loads persisted jobs and settles those a restart orphaned. */
  recover(): Promise<MediaJobRecord[]>;
  /** Resolves when a local run of this job has settled. */
  whenSettled(jobId: string): Promise<void>;
  /** The Host is closing: stops every local run and records it `interrupted` (not canceled by the user). */
  shutdown(): Promise<void>;
}

export function createMediaCreationService(options: {
  routes: readonly MediaRoute[];
  store: MediaJobStore;
  sink: ArtifactSink;
  now?: () => number;
  newId?: () => string;
  sleep?: (ms: number) => Promise<void>;
}): MediaCreationService {
  const now = options.now ?? Date.now;
  const newId = options.newId ?? randomUUID;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let routes = new Map(options.routes.map((route) => [route.capabilities.routeId, route]));
  const jobs = new Map<string, MediaJobRecord>();
  const controllers = new Map<string, AbortController>();
  const localRuns = new Map<string, Promise<void>>();
  const inflight = new Map<string, Promise<MediaJobRecord | undefined>>();
  let shuttingDown = false;
  const interruptedMessage = "The app closed during the local run; no artifact was retained. Submit again to retry.";

  async function put(job: MediaJobRecord, state: MediaJobState, patch: Partial<MediaJobRecord> = {}, message?: string): Promise<MediaJobRecord> {
    const at = now();
    const { message: _previous, ...base } = { ...job, ...patch };
    const next: MediaJobRecord = {
      ...base,
      state,
      ...(message !== undefined ? { message } : {}),
      updatedAt: at,
      history: state === job.state && message === job.message ? job.history : [...job.history, { state, at, ...(message ? { message } : {}) }],
    };
    jobs.set(next.jobId, next);
    await options.store.write(next);
    return next;
  }

  function refuse(code: Extract<MediaSubmitResult, { ok: false }>["code"], message: string): MediaSubmitResult {
    return { ok: false, code, message };
  }

  function validate(request: MediaCreationRequest, route: MediaRoute | undefined): MediaSubmitResult | undefined {
    if (!route) return refuse("unknown-route", `No media route named "${request.routeId}" is available.`);
    if (!request.prompt.trim()) return refuse("empty-prompt", "A creation request needs a prompt.");
    const caps = route.capabilities;
    const modality = caps.modalities[request.modality];
    if (!modality) return refuse("unsupported-modality", `${caps.model} does not create ${request.modality}.`);
    if (request.durationSeconds !== undefined) {
      if (modality.maxDurationSeconds === undefined || request.durationSeconds > modality.maxDurationSeconds || request.durationSeconds <= 0) {
        return refuse("unsupported-duration", `${caps.model} supports at most ${modality.maxDurationSeconds ?? 0} s of ${request.modality}; ${request.durationSeconds} s was requested.`);
      }
      if (modality.minDurationSeconds !== undefined && request.durationSeconds < modality.minDurationSeconds) {
        return refuse("unsupported-duration", `${caps.model} makes at least ${modality.minDurationSeconds} s of ${request.modality}; ${request.durationSeconds} s was requested.`);
      }
    }
    if ((request.count ?? 1) > modality.maxCount || (request.count ?? 1) < 1) {
      return refuse("unsupported-count", `${caps.model} creates 1 to ${modality.maxCount} ${request.modality} outputs per request.`);
    }
    const assets = request.inputAssets ?? [];
    if (assets.length > 0 && !modality.acceptsInputAssets) {
      return refuse("unsupported-input-assets", `${caps.model} does not accept input assets for ${request.modality}.`);
    }
    if (caps.kind === "hybrid") {
      const first = (route as HybridMediaRoute).first.capabilities.modalities[(route as HybridMediaRoute).firstModality];
      if (assets.length > 0 && !first?.acceptsInputAssets) {
        return refuse("unsupported-input-assets", `${caps.model}: the first stage does not accept input assets.`);
      }
    }
    if (caps.kind === "external" || caps.kind === "hybrid") {
      const consent = request.consent;
      if (!consent) return refuse("consent-required", `${caps.provider} sends data off this Mac. Choose it explicitly and confirm what is uploaded and the budget.`);
      if (consent.routeId !== caps.routeId) return refuse("consent-route-mismatch", "The consent names a different route than the one selected.");
      // A hybrid route uploads what its local stage made; the user's own input assets stay on this Mac.
      const needed = (caps.kind === "hybrid" ? ["prompt", "generatedAssets"] : ["prompt", ...(assets.length > 0 ? ["inputAssets"] : [])]).sort();
      const given = [...new Set(consent.uploadScope)].sort();
      if (needed.join() !== given.join()) {
        return refuse("upload-scope-mismatch", `The consent covers [${given.join(", ")}] but this request uploads [${needed.join(", ")}].`);
      }
      if (assets.length > 0 && caps.uploadsInputAssets === false) {
        return refuse("unsupported-input-assets", `${caps.provider} cannot receive input assets.`);
      }
      const cost = (caps.estimatedCostPerRequest ?? 0) * (request.count ?? 1);
      if (cost > consent.maxCost) {
        return refuse("budget-exceeded", `Estimated cost ${cost} ${caps.costUnit ?? "units"} exceeds the confirmed budget ${consent.maxCost}.`);
      }
    }
    return undefined;
  }

  /** Writes outputs after the job's earlier artifacts; `final` settles the job `succeeded`. */
  async function keepOutputs(job: MediaJobRecord, outputs: readonly MediaRouteOutput[], stage?: { stage: 1 | 2; routeId: string; kind: "local" | "external" }): Promise<MediaArtifactRef[]> {
    const artifacts: MediaArtifactRef[] = [...job.artifacts];
    let index = job.artifacts.length;
    for (const output of outputs) {
      const safe = output.fileName.replace(/[^A-Za-z0-9._-]/gu, "_").replace(/^\.+/u, "") || "output";
      const path = `.orvlet/media/${job.jobId}/${String(index + 1).padStart(2, "0")}-${safe}`;
      const sha256 = createHash("sha256").update(output.bytes).digest("hex");
      const target = { workspacePath: job.workspacePath, workspaceIdentity: job.workspaceIdentity };
      await options.sink.write(target, path, output.bytes);
      const provenancePath = `${path}.provenance.json`;
      const provenance = {
        provider: job.provider, model: job.model, revision: job.revision, routeKind: job.routeKind, modality: job.modality,
        prompt: job.prompt, settings: job.settings, durationSeconds: job.durationSeconds, consent: job.consent,
        providerJobId: job.providerJobId, jobId: job.jobId, workspaceIdentity: job.workspaceIdentity,
        ...(stage ? { stage: stage.stage, stageRouteId: stage.routeId, stageKind: stage.kind } : {}),
        ...(output.report ? { tool: output.report } : {}),
        createdAt: now(), bytes: output.bytes.byteLength, sha256,
      };
      await options.sink.write(target, provenancePath, new TextEncoder().encode(`${JSON.stringify(provenance, null, 2)}\n`));
      artifacts.push({ path, provenancePath, bytes: output.bytes.byteLength, sha256, mime: output.mime });
      index += 1;
    }
    return artifacts;
  }

  async function importOutputs(job: MediaJobRecord, outputs: readonly MediaRouteOutput[]): Promise<MediaJobRecord> {
    let artifacts: MediaArtifactRef[];
    try {
      const route = routes.get(job.routeId);
      artifacts = await keepOutputs(job, outputs, job.routeKind === "hybrid" && route?.capabilities.kind === "hybrid"
        ? { stage: 2, routeId: (route as HybridMediaRoute).second.capabilities.routeId, kind: "external" }
        : undefined);
    } catch (error) {
      return put(job, "failed", { failureCode: "artifact-write-failed" }, `The artifact could not be written: ${String(error instanceof Error ? error.message : error)}`);
    }
    return put(job, "succeeded", { artifacts }, `${artifacts.length} artifact(s) retained in the workspace.`);
  }

  function errorText(error: unknown): string {
    return String(error instanceof Error ? error.message : error);
  }

  /** Stage 1 on this Mac (kept), then stage 2 submitted once to the runner with stage 1's outputs. */
  function startHybrid(job: MediaJobRecord, route: HybridMediaRoute, request: MediaCreationRequest): void {
    const controller = new AbortController();
    controllers.set(job.jobId, controller);
    const first = route.first.capabilities;
    const second = route.second.capabilities;
    const run = (async () => {
      let current = await put(job, "running", { stage: 1 }, `Stage 1 of 2 on this Mac: ${first.provider} (${first.model}).`);
      let outputs: readonly MediaRouteOutput[];
      try {
        outputs = await route.first.run({
          request: { ...request, routeId: first.routeId, modality: route.firstModality, settings: { ...route.firstSettings }, count: 1 },
          signal: controller.signal,
        });
      } catch (error) {
        current = jobs.get(job.jobId) ?? current;
        if (controller.signal.aborted && shuttingDown) await put(current, "interrupted", {}, interruptedMessage);
        else if (controller.signal.aborted) await put(current, "canceled", {}, "Canceled during stage 1 on this Mac; nothing was sent.");
        else if (error instanceof MediaRouteInterruptedError) await put(current, "interrupted", {}, `${error.message} Stage 1 did not finish; nothing was sent.`);
        else await fail(current, "route-error", `Stage 1 on this Mac failed: ${errorText(error)} Nothing was sent.`);
        return;
      } finally {
        controllers.delete(job.jobId);
      }
      current = jobs.get(job.jobId) ?? current;
      if (controller.signal.aborted) {
        await put(current, shuttingDown ? "interrupted" : "canceled", {}, shuttingDown ? interruptedMessage : "Canceled after stage 1; nothing was sent.");
        return;
      }
      if (outputs.length === 0) {
        await fail(current, "result-unavailable", "Stage 1 on this Mac returned no output; nothing was sent.");
        return;
      }
      let artifacts: MediaArtifactRef[];
      try {
        artifacts = await keepOutputs(current, outputs, { stage: 1, routeId: first.routeId, kind: "local" });
      } catch (error) {
        await put(current, "failed", { failureCode: "artifact-write-failed" }, `Stage 1's output could not be written: ${errorText(error)} Nothing was sent.`);
        return;
      }
      current = await put(current, "submitting", { artifacts, stage: 2 }, `Stage 1 kept ${artifacts.length} file(s). Stage 2: sending them and the prompt to ${second.provider}.`);
      if (shuttingDown) {
        await put(current, "interrupted", {}, "The app closed after stage 1; stage 2 was not sent. Submit again to retry.");
        return;
      }
      try {
        const accepted = await route.second.submit(
          { ...request, routeId: second.routeId, inputAssets: outputs.map((output) => ({ name: output.fileName, bytes: output.bytes })) },
          new AbortController().signal,
        );
        await put(current, "queued", { providerJobId: accepted.providerJobId, submittedAt: now() }, `Stage 2 accepted by ${second.provider}.`);
      } catch (error) {
        await (error instanceof MediaSubmitRejectedError
          ? fail(current, "provider-failed", `${second.provider} refused stage 2: ${errorText(error)}`)
          : put(current, "submission-unknown", {}, `Stage 2 may have started on ${second.provider} (${errorText(error)}). It was not re-submitted; check the runner before submitting again.`));
      }
    })();
    localRuns.set(job.jobId, run);
  }

  function fail(job: MediaJobRecord, code: MediaFailureCode, message: string): Promise<MediaJobRecord> {
    return put(job, "failed", { failureCode: code }, message);
  }

  /**
   * Records a route's progress on the running job: at most every 500 ms, except a change of a
   * window's status and the final report, which are written at once. Writes are chained so they never overtake each other.
   */
  function progressRecorder(jobId: string): { report(progress: MediaJobProgress): void; flush(): Promise<void> } {
    let chain: Promise<unknown> = Promise.resolve();
    let lastAt = 0;
    let lastStatuses = "";
    return {
      report(progress) {
        const statuses = (progress.windows?.items ?? []).map((item) => item.status).join();
        if (statuses === lastStatuses && progress.percent < 100 && now() - lastAt < 500) return;
        lastAt = now();
        lastStatuses = statuses;
        chain = chain.then(async () => {
          const current = jobs.get(jobId);
          if (current && (current.state === "running" || current.state === "canceling")) await put(current, current.state, { progress }, current.message);
        }).catch(() => undefined);
      },
      flush: () => chain.then(() => undefined),
    };
  }

  function startLocal(job: MediaJobRecord, route: LocalMediaRoute, request: MediaCreationRequest, retry = false): void {
    const controller = new AbortController();
    controllers.set(job.jobId, controller);
    const progress = progressRecorder(job.jobId);
    const run = (async () => {
      let current = await put(job, "running", {}, retry ? "Retrying: finished parts of the earlier run are kept." : undefined);
      try {
        const outputs = await route.run({
          request,
          signal: controller.signal,
          jobId: job.jobId,
          ...(retry ? { retry: true } : {}),
          onProgress: (value) => progress.report(value),
        });
        await progress.flush();
        current = jobs.get(job.jobId) ?? current;
        if (controller.signal.aborted && shuttingDown) {
          await put(current, "interrupted", {}, interruptedMessage);
        } else if (controller.signal.aborted) {
          await put(current, "canceled", {}, "Canceled before any artifact was retained.");
        } else if (outputs.length === 0) {
          await fail(current, "result-unavailable", "The local route returned no output.");
        } else {
          const settled = await importOutputs(current, outputs);
          if (settled.state === "succeeded") await route.discardKeptWork?.(job.jobId).catch(() => undefined);
        }
      } catch (error) {
        await progress.flush();
        current = jobs.get(job.jobId) ?? current;
        if (controller.signal.aborted && shuttingDown) await put(current, "interrupted", {}, interruptedMessage);
        else if (controller.signal.aborted) await put(current, "canceled", {}, "Canceled.");
        else if (error instanceof MediaRouteInterruptedError) {
          await put(current, "interrupted", {}, `${error.message} No artifact was retained; submit again to retry.`);
        }
        else await fail(current, "route-error", String(error instanceof Error ? error.message : error));
      } finally {
        controllers.delete(job.jobId);
      }
    })();
    localRuns.set(job.jobId, run);
  }

  async function refreshOnce(jobId: string): Promise<MediaJobRecord | undefined> {
    const job = jobs.get(jobId);
    if (!job || job.routeKind === "local" || !job.providerJobId) return job;
    if (MEDIA_JOB_TERMINAL_STATES.includes(job.state)) return job;
    const route = externalPart(job);
    if (!route) return job;
    const signal = new AbortController().signal;
    let status;
    try {
      status = await route.status(job.providerJobId, signal);
    } catch (error) {
      return put(job, job.state, {}, `Provider status unavailable: ${String(error instanceof Error ? error.message : error)}`);
    }
    if (status.status === "queued" || status.status === "running") {
      return job.state === "canceling" ? job : put(job, status.status, {}, undefined);
    }
    if (status.status === "canceled") return put(job, "canceled", {}, "The provider confirmed the cancellation.");
    if (status.status === "failed") return fail(job, "provider-failed", status.message);
    if (status.status !== "succeeded") return job;
    if (status.resultUrls.length === 0) return fail(job, "result-unavailable", "The provider reported completion without a result.");
    const outputs: MediaRouteOutput[] = [];
    for (const url of status.resultUrls) {
      try {
        outputs.push(await route.download(url, signal));
      } catch (error) {
        if (error instanceof MediaResultExpiredError) {
          return fail(job, "result-expired", "The provider result URL expired before it was imported. Nothing was retained; the provider job id is kept.");
        }
        return fail(job, "result-unavailable", `The result could not be downloaded: ${String(error instanceof Error ? error.message : error)}`);
      }
    }
    return importOutputs(job, outputs);
  }

  /** The external route that holds a job's provider identity (an external route, or a hybrid's stage 2). */
  function externalPart(job: MediaJobRecord): ExternalMediaRoute | undefined {
    const route = routes.get(job.routeId);
    if (!route) return undefined;
    if (job.routeKind === "external" && route.capabilities.kind === "external") return route as ExternalMediaRoute;
    if (job.routeKind === "hybrid" && route.capabilities.kind === "hybrid") return (route as HybridMediaRoute).second;
    return undefined;
  }

  return {
    listRoutes: () => [...routes.values()].map((route) => route.capabilities),
    setRoutes(next) {
      routes = new Map(next.map((route) => [route.capabilities.routeId, route]));
    },
    async submit(request) {
      const route = routes.get(request.routeId);
      const refusal = validate(request, route);
      if (refusal) return refusal;
      const key = mediaWorkspaceKey(request);
      if (request.idempotencyKey) {
        const existing = [...jobs.values()].find((job) => job.idempotencyKey === request.idempotencyKey && job.workspaceIdentity === key);
        if (existing) return { ok: true, job: existing, duplicate: true };
      }
      const caps = (route as MediaRoute).capabilities;
      const at = now();
      let job: MediaJobRecord = {
        version: 1, jobId: newId(), workspaceIdentity: key, workspacePath: request.workspacePath, routeId: caps.routeId,
        routeKind: caps.kind, provider: caps.provider, model: caps.model, ...(caps.revision ? { revision: caps.revision } : {}),
        modality: request.modality, prompt: request.prompt, ...(request.durationSeconds !== undefined ? { durationSeconds: request.durationSeconds } : {}),
        count: request.count ?? 1, settings: { ...request.settings },
        ...(caps.kind !== "local" && request.consent ? { consent: request.consent } : {}),
        ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
        state: caps.kind === "external" ? "submitting" : "queued", artifacts: [],
        ...(caps.kind === "hybrid" ? { stage: 1 as const } : {}),
        history: [{ state: caps.kind === "external" ? "submitting" : "queued", at }], createdAt: at, updatedAt: at,
      };
      jobs.set(job.jobId, job);
      await options.store.write(job);
      if (caps.kind === "local") {
        startLocal(job, route as LocalMediaRoute, request);
        return { ok: true, job, duplicate: false };
      }
      if (caps.kind === "hybrid") {
        startHybrid(job, route as HybridMediaRoute, request);
        return { ok: true, job, duplicate: false };
      }
      try {
        const accepted = await (route as ExternalMediaRoute).submit(request, new AbortController().signal);
        job = await put(job, "queued", { providerJobId: accepted.providerJobId, submittedAt: now() }, "Accepted by the provider.");
      } catch (error) {
        const text = String(error instanceof Error ? error.message : error);
        job = error instanceof MediaSubmitRejectedError
          ? await fail(job, "provider-failed", `The provider rejected the submission: ${text}`)
          : await put(job, "submission-unknown", {}, `The provider may have accepted this request (${text}). It was not re-submitted; check the provider before submitting again to avoid a duplicate charge.`);
      }
      return { ok: true, job, duplicate: false };
    },
    refresh(jobId) {
      const running = inflight.get(jobId);
      if (running) return running;
      const next = refreshOnce(jobId).finally(() => inflight.delete(jobId));
      inflight.set(jobId, next);
      return next;
    },
    async pollUntilSettled(jobId, poll) {
      const deadline = now() + poll.timeoutMs;
      for (;;) {
        const job = await this.refresh(jobId);
        if (!job || MEDIA_JOB_TERMINAL_STATES.includes(job.state)) return job;
        if (now() >= deadline) return put(job, "timed-out", {}, "The provider job did not finish in time. It may still be running; refresh or cancel it.");
        await sleep(poll.intervalMs);
      }
    },
    async cancel(jobId) {
      const job = jobs.get(jobId);
      if (!job || MEDIA_JOB_TERMINAL_STATES.includes(job.state)) return job;
      if (job.routeKind === "local" || (job.routeKind === "hybrid" && controllers.has(jobId))) {
        const controller = controllers.get(jobId);
        if (!controller) return job;
        const canceling = await put(job, "canceling");
        controller.abort();
        await localRuns.get(jobId);
        return jobs.get(jobId) ?? canceling;
      }
      const route = externalPart(job);
      if (!job.providerJobId || !route) return put(job, job.state, {}, "The job has no provider identity yet, so it cannot be canceled at the provider.");
      try {
        const result = await route.cancel(job.providerJobId, new AbortController().signal);
        if (result.confirmed) return put(job, "canceled", {}, "The provider confirmed the cancellation.");
        return put(job, "canceling", {}, result.message ?? "The provider has not confirmed the cancellation yet.");
      } catch (error) {
        return put(job, "canceling", {}, `Cancellation was requested but not confirmed: ${String(error instanceof Error ? error.message : error)}`);
      }
    },
    async retry(jobId) {
      const job = jobs.get(jobId);
      if (!job) return { ok: false, message: "No such media job." };
      if (job.routeKind !== "local") return { ok: false, message: "Only a job on a route on this Mac can be retried; submit an external request again yourself." };
      if (!["failed", "interrupted", "canceled"].includes(job.state)) return { ok: false, message: `A ${job.state} job cannot be retried.` };
      if (localRuns.has(jobId) && controllers.has(jobId)) return { ok: false, message: "The job is still running." };
      const route = routes.get(job.routeId);
      if (!route || route.capabilities.kind !== "local") return { ok: false, message: `The route ${job.routeId} is not available now.` };
      if (!(route as LocalMediaRoute).retryable) return { ok: false, message: `${job.provider} keeps nothing from a failed run; submit the request again.` };
      const request: MediaCreationRequest = {
        workspacePath: job.workspacePath, workspaceIdentity: job.workspaceIdentity, routeId: job.routeId, modality: job.modality,
        prompt: job.prompt, count: job.count, settings: { ...job.settings },
        ...(job.durationSeconds !== undefined ? { durationSeconds: job.durationSeconds } : {}),
      };
      const { failureCode: _failure, ...rest } = job;
      const queued = await put({ ...rest, retries: (job.retries ?? 0) + 1 } as MediaJobRecord, "queued", {}, "Retry requested.");
      startLocal(queued, route as LocalMediaRoute, request, true);
      return { ok: true, job: queued };
    },
    get: (jobId) => jobs.get(jobId),
    listAll: () => [...jobs.values()],
    async markTimedOut(jobId, message) {
      const job = jobs.get(jobId);
      if (!job || MEDIA_JOB_TERMINAL_STATES.includes(job.state)) return job;
      return put(job, "timed-out", {}, message);
    },
    list(workspace) {
      const key = mediaWorkspaceKey(workspace);
      return [...jobs.values()].filter((job) => job.workspaceIdentity === key).sort((a, b) => b.createdAt - a.createdAt);
    },
    async recover() {
      for (const stored of await options.store.list()) {
        let job = stored;
        if (job.state === "submitting") {
          job = { ...job, state: "submission-unknown", updatedAt: now(), history: [...job.history, { state: "submission-unknown", at: now(), message: "The app ended while submitting." }], message: "The app ended while the request was being submitted. The provider may have accepted it; it was not re-submitted automatically." };
          await options.store.write(job);
        } else if ((job.routeKind === "local" || (job.routeKind === "hybrid" && !job.providerJobId)) && (job.state === "queued" || job.state === "running" || job.state === "canceling")) {
          job = { ...job, state: "interrupted", updatedAt: now(), history: [...job.history, { state: "interrupted", at: now(), message: "The app ended during a local run." }], message: "The app ended during the local run; no artifact was retained. Submit again to retry." };
          await options.store.write(job);
        }
        jobs.set(job.jobId, job);
      }
      return [...jobs.values()];
    },
    async whenSettled(jobId) {
      await localRuns.get(jobId);
    },
    async shutdown() {
      shuttingDown = true;
      for (const controller of controllers.values()) controller.abort();
      await Promise.allSettled(localRuns.values());
    },
  };
}

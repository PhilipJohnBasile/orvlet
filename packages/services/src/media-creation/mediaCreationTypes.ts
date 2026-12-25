// Contracts of media creation jobs (specs/media-creation-jobs.md).
export type MediaModality = "image" | "audio" | "music" | "video" | "document" | "model3d";
export type MediaRouteKind = "local" | "external" | "hybrid";

export interface MediaModalityCapability {
  readonly minDurationSeconds?: number;
  readonly maxDurationSeconds?: number;
  readonly maxCount: number;
  readonly acceptsInputAssets: boolean;
}

export interface MediaRouteCapabilities {
  readonly routeId: string;
  readonly kind: MediaRouteKind;
  readonly provider: string;
  readonly model: string;
  readonly revision?: string;
  readonly modalities: Partial<Record<MediaModality, MediaModalityCapability>>;
  /** External only: whether input assets leave the Mac. */
  readonly uploadsInputAssets?: boolean;
  readonly costUnit?: string;
  readonly estimatedCostPerRequest?: number;
  /** The model's licence as the route declares it (tool routes). */
  readonly license?: string;
  /** Runner routes: the runner's identity (`ssh://host[:port]/dir`) everything is sent to. */
  readonly runnerIdentity?: string;
  /** Hybrid routes: stage 1 on this Mac, then stage 2 on the runner, in order. */
  readonly stages?: readonly MediaRouteStage[];
}

export interface MediaRouteStage {
  readonly routeId: string;
  readonly kind: "local" | "external";
  readonly provider: string;
  readonly model: string;
  readonly modality: MediaModality;
}

export interface MediaInputAsset {
  readonly name: string;
  readonly bytes: Uint8Array;
}

export interface MediaCreationConsent {
  readonly routeId: string;
  /** `generatedAssets`: a hybrid route uploads what its local stage made. */
  readonly uploadScope: readonly ("prompt" | "inputAssets" | "generatedAssets")[];
  readonly maxCost: number;
}

export interface MediaCreationRequest {
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly routeId: string;
  readonly modality: MediaModality;
  readonly prompt: string;
  readonly durationSeconds?: number;
  readonly count?: number;
  readonly settings?: Readonly<Record<string, string | number | boolean>>;
  readonly inputAssets?: readonly MediaInputAsset[];
  readonly consent?: MediaCreationConsent;
  readonly idempotencyKey?: string;
}

export type MediaJobState =
  | "submitting" | "queued" | "running" | "canceling" | "succeeded" | "failed" | "canceled"
  | "timed-out" | "interrupted" | "submission-unknown";

export const MEDIA_JOB_TERMINAL_STATES: readonly MediaJobState[] = ["succeeded", "failed", "canceled", "interrupted", "submission-unknown"];

export type MediaRefusalCode =
  | "unknown-route" | "unsupported-modality" | "unsupported-duration" | "unsupported-count" | "unsupported-input-assets"
  | "consent-required" | "consent-route-mismatch" | "upload-scope-mismatch" | "budget-exceeded" | "empty-prompt";

export type MediaFailureCode =
  | "route-error" | "result-expired" | "result-unavailable" | "provider-failed" | "provider-unreachable" | "artifact-write-failed";

export interface MediaArtifactRef {
  readonly path: string;
  readonly provenancePath: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly mime: string;
}

export interface MediaJobHistoryEntry {
  readonly state: MediaJobState;
  readonly at: number;
  readonly message?: string;
}

/** One window of a long clip made in overlapping windows (specs/video-long-windows.md, "Desktop"). */
export interface MediaWindowProgress {
  readonly index: number;
  readonly status: "pending" | "running" | "done" | "failed";
  readonly frames: number;
  readonly startFrame: number;
  readonly conditionFrames: number;
  readonly seed: number;
  readonly attempts: number;
  /** Seconds the window took to make (done windows). */
  readonly seconds?: number;
  readonly sha256?: string;
  /** A window kept from an earlier attempt (its file still has its recorded SHA-256). */
  readonly kept?: boolean;
  readonly error?: string;
}

/** What a running local job reports while it works (a windowed video job: its plan and windows). */
export interface MediaJobProgress {
  /** 0–100. */
  readonly percent: number;
  /** From the time per window made so far in this attempt; null until one window is done. */
  readonly estimatedSecondsRemaining: number | null;
  readonly step?: string;
  readonly windows?: {
    readonly totalFrames: number;
    readonly fps: number;
    readonly windowFrames: number;
    readonly overlapFrames: number;
    readonly blendFrames: number;
    readonly items: readonly MediaWindowProgress[];
  };
}

export interface MediaJobRecord {
  readonly version: 1;
  readonly jobId: string;
  readonly workspaceIdentity: string;
  readonly workspacePath: string;
  readonly routeId: string;
  readonly routeKind: MediaRouteKind;
  readonly provider: string;
  readonly model: string;
  readonly revision?: string;
  readonly modality: MediaModality;
  readonly prompt: string;
  readonly durationSeconds?: number;
  readonly count: number;
  readonly settings: Readonly<Record<string, string | number | boolean>>;
  readonly consent?: MediaCreationConsent;
  readonly idempotencyKey?: string;
  readonly providerJobId?: string;
  /** When the provider accepted the job (for a hybrid, stage 2's acceptance); the follow deadline counts from here. */
  readonly submittedAt?: number;
  /** Hybrid jobs: the stage the job is in (1 on this Mac, 2 on the runner). */
  readonly stage?: 1 | 2;
  readonly state: MediaJobState;
  /** A local route's own progress report (windowed video: the plan, each window and the estimate). */
  readonly progress?: MediaJobProgress;
  /** Retry runs of a failed or interrupted job (a windowed route keeps its finished windows). */
  readonly retries?: number;
  readonly failureCode?: MediaFailureCode;
  readonly message?: string;
  readonly artifacts: readonly MediaArtifactRef[];
  readonly history: readonly MediaJobHistoryEntry[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type MediaSubmitResult =
  | { readonly ok: true; readonly job: MediaJobRecord; readonly duplicate: boolean }
  | { readonly ok: false; readonly code: MediaRefusalCode; readonly message: string };

export interface MediaRouteOutput {
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly fileName: string;
  /** What the tool reported about the run (model, seed, licence, weights), kept in the provenance. */
  readonly report?: Readonly<Record<string, unknown>>;
}

export interface MediaRouteRunInput {
  readonly request: MediaCreationRequest;
  readonly signal: AbortSignal;
  /** The job this run belongs to (a route that keeps partial work keeps it per job). */
  readonly jobId?: string;
  /** A retry of a failed or interrupted job: keep what the earlier attempt finished. */
  readonly retry?: boolean;
  /** Progress while the route works; the service records it on the job. */
  readonly onProgress?: (progress: MediaJobProgress) => void;
}

/** A route that runs on this Mac. */
export interface LocalMediaRoute {
  readonly capabilities: MediaRouteCapabilities & { readonly kind: "local" };
  run(input: MediaRouteRunInput): Promise<readonly MediaRouteOutput[]>;
  /** The route keeps finished parts of a failed run, so a retry makes only the rest. */
  readonly retryable?: boolean;
  /** The job ended for good (succeeded, or its kept work is no longer wanted): drop kept work. */
  discardKeptWork?(jobId: string): Promise<void>;
}

export type ProviderJobStatus =
  | { readonly status: "queued" | "running" }
  | { readonly status: "succeeded"; readonly resultUrls: readonly string[] }
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "canceled" };

/** A route that sends the request to a provider the user selected. Each call is one attempt. */
export interface ExternalMediaRoute {
  readonly capabilities: MediaRouteCapabilities & { readonly kind: "external" };
  submit(request: MediaCreationRequest, signal: AbortSignal): Promise<{ providerJobId: string }>;
  status(providerJobId: string, signal: AbortSignal): Promise<ProviderJobStatus>;
  /** Resolves true when the provider confirms the cancellation. */
  cancel(providerJobId: string, signal: AbortSignal): Promise<{ confirmed: boolean; message?: string }>;
  /** Throws {@link MediaResultExpiredError} when the URL no longer serves the result. */
  download(resultUrl: string, signal: AbortSignal): Promise<MediaRouteOutput>;
}

/**
 * A route with a local stage and an external (runner) stage (specs/media-tool-routes.md, "Hybrid
 * routes"): stage 1 runs on this Mac and its outputs are kept, then they are uploaded as the input
 * assets of stage 2. Each stage is one attempt; nothing falls back.
 */
export interface HybridMediaRoute {
  readonly capabilities: MediaRouteCapabilities & { readonly kind: "hybrid" };
  readonly first: LocalMediaRoute;
  readonly firstModality: MediaModality;
  readonly firstSettings: Readonly<Record<string, string | number | boolean>>;
  readonly second: ExternalMediaRoute;
}

export type MediaRoute = LocalMediaRoute | ExternalMediaRoute | HybridMediaRoute;

export class MediaResultExpiredError extends Error {
  constructor(message = "The provider result URL has expired.") {
    super(message);
    this.name = "MediaResultExpiredError";
  }
}

/** A local route lost what runs it (the engine process ended, for example while the app quits). */
export class MediaRouteInterruptedError extends Error {
  constructor(message = "The local engine stopped during the run.") {
    super(message);
    this.name = "MediaRouteInterruptedError";
  }
}

const CONNECTION_LOST = new Set(["ECONNREFUSED", "ECONNRESET", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CLOSED"]);

/** A fetch to a local process that is gone: refused, reset or closed (undici reports "fetch failed"). */
export function isLocalConnectionLoss(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const cause = (error as { cause?: { code?: unknown } }).cause;
  if (typeof cause?.code === "string" && CONNECTION_LOST.has(cause.code)) return true;
  return error.name === "TypeError" && error.message === "fetch failed";
}

/** The provider definitely did not accept the submission (for example an HTTP 4xx answer). */
export class MediaSubmitRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaSubmitRejectedError";
  }
}

export interface ArtifactSink {
  write(target: { workspacePath: string; workspaceIdentity: string }, relativePath: string, bytes: Uint8Array): Promise<void>;
}

export function mediaWorkspaceKey(target: { workspacePath: string; workspaceIdentity?: string }): string {
  return target.workspaceIdentity?.trim() || target.workspacePath;
}

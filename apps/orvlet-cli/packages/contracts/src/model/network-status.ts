import type { ModelApiErrorPhase, ResolvedModelApiCallObservation } from "../telemetry/index.js";
import { ModelFailureReason, ModelTransportKind } from "./protocol-identity.js";
import type {
  ModelErrorCode,
  ModelId,
  ModelProviderId,
  ModelRetryReason,
} from "./protocol-identity.js";
import type { ModelUsage } from "./usage.js";
import type { PromptCacheMissCause, ProviderCacheControls } from "@orvlet/shared";
import type {
  QueryId,
  SessionId,
  TraceId,
  TurnId,
} from "../interfaces/shared.js";

interface ModelNetworkStatusBase {
  timestamp: string;
  traceId: TraceId;
  queryId?: QueryId;
  sessionId?: SessionId;
  turnId?: TurnId;
  parentSessionId?: SessionId;
  toolCallId?: string;
  spanId?: string;
  parentSpanId?: string;
  querySource?: string;
  requestId: string;
  providerId: ModelProviderId;
  modelId: ModelId;
  baseURL?: string;
  providerKind?: string;
  transport: ModelTransportKind;
  attempt: number;
  /**
   * Total number of attempts for this request's retry budget (including the first). **`0` = unlimited** (`ModelRetryBudget.Unbounded`): `Infinity` is not ordered, and 0 is not any existing legal value.
   * The consumer's "t" n/N times, or when deriving maxRetries, must be judged as 0.
   */
  maxAttempts: number;
  streamRecovery?: ModelStreamRecoveryStatus;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestHeaderCount?: number;
  responseHeaderCount?: number;
  modelCall?: ResolvedModelApiCallObservation;
}

export interface ModelStreamRecoveryStatus {
  attemptId: string;
  retryNumber: number;
  maxRetries: number;
  recoveredFromRequestId?: string;
  anchorId?: string;
}

export interface ModelRequestStartedStatusEvent extends ModelNetworkStatusBase {
  type: "model_request_started";
}

/**
 * The two ends of access are waiting: the runner's `tryAcquire` returns
 * immediately `queued`; obtaining a ticket immediately returns `admitted` (they are long... runtime observation—the driver reports, "the waiting room,
 * the tool executor suspends the tool overtime—not to enter provider request; the consumption of this status type on the protocol side is explicitly ignored.
 */
export interface ModelRequestQueuedStatusEvent extends ModelNetworkStatusBase {
  type: "model_request_queued";
}

export interface ModelRequestAdmittedStatusEvent extends ModelNetworkStatusBase {
  type: "model_request_admitted";
  queuedMs: number;
}

/**
 * Arrival cadence of a streamed request's content deltas, measured by the agent while reading the
 * stream (specs/request-timing.md). Local only.
 */
export interface ModelStreamCadence {
  deltaCount: number;
  /** When the first content delta arrived from the provider, before local parsing held it. */
  firstDeltaMs: number;
  /** Gaps between consecutive content deltas (ms, 0.1 ms precision), the first 512 only. */
  intervalsMs: number[];
  truncated: boolean;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  /** Standard deviation of every gap (jitter). */
  stddevMs: number;
}

export interface ModelRequestCompletedStatusEvent extends ModelNetworkStatusBase {
  type: "model_request_completed";
  /** Time waiting for a request slot before the request was sent (specs/request-timing.md). */
  admissionWaitMs?: number;
  streamCadence?: ModelStreamCadence;
  durationMs: number;
  finishReason?: string;
  usage?: ModelUsage;
  cacheMissCause?: PromptCacheMissCause;
  /** Cache controls of the completed physical request (specs/provider-cache-controls.md). */
  cacheControls?: ProviderCacheControls;
  /**
   * Whether the provider's response carried cache counts at all. The SDK reports a missing count as
   * 0; a `false` here means that 0 is unknown, not zero (specs/provider-cache-controls.md).
   */
  cacheUsageReport?: { read: boolean; write: boolean };
  providerRequestId?: string;
  timeToFirstProviderEventMs?: number;
  timeToFirstContentMs?: number;
  timeToFirstTextMs?: number;
  streamMaxIdleMs?: number;
  streamStallCount?: number;
  streamOutputCommitted?: boolean;
}

export interface ModelRequestFailedStatusEvent extends ModelNetworkStatusBase {
  type: "model_request_failed";
  durationMs?: number;
  reason: ModelFailureReason;
  retryable: boolean;
  message: string;
  statusCode?: number;
  errorCode?: ModelErrorCode;
  providerErrorCode?: string;
  providerErrorMessage?: string;
  providerRequestId?: string;
  retryAfterMs?: number;
  errorPhase?: ModelApiErrorPhase;
  exceptionType?: string;
  streamOutputCommitted?: boolean;
}

export interface ModelRetryScheduledStatusEvent extends ModelNetworkStatusBase {
  type: "model_retry_scheduled";
  delayMs: number;
  nextAttempt: number;
  reason: ModelRetryReason;
  message: string;
  statusCode?: number;
  errorCode?: ModelErrorCode;
  providerErrorCode?: string;
  providerErrorMessage?: string;
  providerRequestId?: string;
  retryAfterMs?: number;
}

/**
 * Prompt processing progress a server streamed (the Orvlet Engine's `prompt_progress`,
 * specs/provider-neutral-models.md "Waiting for the first token"). Display only.
 */
export interface ModelPromptProgressStatusEvent extends ModelNetworkStatusBase {
  type: "model_prompt_progress";
  processed: number;
  total: number;
  cached: number;
}

export interface ModelStreamStalledStatusEvent extends ModelNetworkStatusBase {
  type: "model_stream_stalled";
  idleMs: number;
  timeoutMs: number;
  message: string;
}

export type ModelNetworkStatusEvent =
  | ModelRequestQueuedStatusEvent
  | ModelRequestAdmittedStatusEvent
  | ModelRequestStartedStatusEvent
  | ModelRequestCompletedStatusEvent
  | ModelRequestFailedStatusEvent
  | ModelRetryScheduledStatusEvent
  | ModelStreamStalledStatusEvent
  | ModelPromptProgressStatusEvent;

export interface ModelStatusSink {
  publish(event: ModelNetworkStatusEvent): void | Promise<void>;
  /**
   * When transport capture fails, the original exception can be passed directly to the process-level observation Sink. Products SessionEvent/the journal only consume
   * publish(event), avoiding the original anomaly object and message body entering the persistence field.
   */
  publishFailure?(event: ModelRequestFailedStatusEvent, error: unknown): void | Promise<void>;
}

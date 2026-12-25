import { AsyncLocalStorage } from "node:async_hooks";
import type { OrvletProviderCredentialBinding } from "@orvlet/shared";
import type { AutoRoutingDecision } from "@orvlet/shared/auto-routing";
import type { ModelApiCallObservation } from "../telemetry/index.js";
import type { TraceContext } from "../tracing/tracer.js";
import type {
  ModelRequestAdmission,
  ModelRequestSessionType,
  ModelRetryBudget,
  ModelStatusSink,
  ModelStreamRecoveryStatus,
} from "./index.js";

/** Per-task processing-tier selection; `inherit` leaves the provider's saved tier authoritative. */
export type TaskServiceTierSelection = "inherit" | "priority" | "default" | "flex";
export type RequestServiceTierOverride = Exclude<TaskServiceTierSelection, "inherit">;

/**
 * Runtime and adapter information at the call level.
 *
 * It is not part of the business ModelRequest, and ordinary callers are not allowed to change the Provider or model identity based on it.
 * Runtime is set only at the unified model call boundary; the Adapter reads it within the same out-of-band call chain.
 */
/** Transient matching material from existing loaded context, never sent or persisted itself. */
export interface ModelContextDocumentCandidate {
  sourcePath: string;
  activation: "always" | "glob" | "onRequest" | "manual" | "nested" | "mentioned";
  activationReason: string;
  observedRevision?: string;
  sliceRevision?: string;
  state: "configured" | "selected" | "unavailable";
  reason: string;
  matchText?: string;
}

export interface ModelInvocationContext {
  /**
   * Runtime-owned: the conversation used Phone control and may only reach a model on this Mac
   * (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1706). The adapter refuses any other
   * endpoint before sending. Absent means false.
   */
  phoneLocalOnly?: boolean;
  contextDocuments?: { entries: readonly ModelContextDocumentCandidate[]; omitted: number };
  /**
   * Registered tools the turn withheld from this request, with reasons
   * (specs/turn-tool-withholding.md); the request inspector lists them.
   */
  withheldTools?: readonly { name: string; reason: string }[];
  metadata?: Record<string, unknown>;
  modelCall?: ModelApiCallObservation;
  /** Task-level processing-tier request (specs/session-fast-mode.md); never changes provider identity. */
  requestServiceTierOverride?: RequestServiceTierOverride;
  /**
   * Runtime-owned: a title, summary, commit-message or extraction request that nothing continues. The
   * adapter sends `orvlet_one_shot: true` to the Orvlet Engine only, so it never takes a conversation's
   * kept cache slot (specs/orvlet-engine-one-shot-side-requests-rows-2228-2287.md). Absent means false.
   */
  oneShotSideRequest?: boolean;
  /** Runtime-owned permission for Orvlet Engine automatic cache persistence; absent means false. */
  cachePersistenceAllowed?: boolean;
  /**
   * Runtime-owned: the agent's saved speculation setting for this request, sent to the Orvlet Engine
   * as `orvlet_speculation` (row 2585): `auto` keeps the engine's load-time choice, `off` disables
   * speculation for the request, `self` asks for GGUF n-gram self-speculation.
   */
  engineSpeculationRequest?: "auto" | "off" | "self";
  /**
   * This message asked for the model card instead of its saved task preset (row 2927). Absent
   * means the preset applies. The composer sets it for that message only.
   */
  useModelCardDefaults?: boolean;
  /**
   * Body fields the task preset filled for this call (row 2927). The Orvlet Engine fetch copies
   * only keys the JSON body does not already set. Never sent to another provider.
   */
  taskPresetRequestFields?: Readonly<Record<string, string | number | boolean>>;
  /**
   * Row 2565: the automatic routing decision that chose this request's model and effort tier. The
   * request inspector shows its reason; it never changes routing itself.
   */
  modelRouting?: AutoRoutingDecision;
  /**
   * Runtime-owned: this request belongs to a temporary (ephemeral) session, so the adapter may
   * remember its Orvlet Engine endpoint and keys until the session ends, to wipe them
   * (specs/orvlet-engine-cache-and-reasoning.md, "Session wipe"). Absent means false.
   */
  engineSessionWipeEligible?: boolean;
  modelRequestSessionType?: ModelRequestSessionType;
  /** Budget re-check archive; the runtime decides based on taskType, and the adapter relaxes the immediate-failure condition. */
  modelRetryBudget?: ModelRetryBudget;
  /** Access port; the runtime injects it from deps, and the adapter attempts to acquire it first on each attempt. */
  modelRequestAdmission?: ModelRequestAdmission;
  statusSink?: ModelStatusSink;
  traceContext?: TraceContext;
  streamIdleTimeoutRetryNumber?: number;
  streamRecovery?: ModelStreamRecoveryStatus;
  preserveProviderStreamBoundaries?: boolean;
  /**
   * The session a request belongs to, for providers that accept a prompt cache key
   * (specs/provider-neutral-models.md "Prompt cache keys"). Never sent as is; the adapter hashes it.
   */
  promptCacheScope?: string;
  /**
   * Parallel subagents of one task and one agent type (specs/subagent-prompt-cache-sharing.md): the
   * scope of their shared key on `prompt_cache_key` providers. Hashed by the adapter, never sent as is.
   */
  promptCacheFamilyScope?: string;
  /**
   * Ask an OpenAI Chat Completions provider for token log-probabilities on agent steps
   * (specs/confidence-aware-handoff.md); set only when the task's routing needs a confidence signal.
   */
  requestTokenConfidence?: boolean;
  /**
   * A typed decision request (specs/typed-decisions.md, "Experimental inputs"): ask for this reply's
   * token log-probabilities whatever the task's routing says. Set only by the decision itself, so the
   * runtime layer's per-request `requestTokenConfidence` refresh cannot clear it.
   */
  decisionTokenConfidence?: boolean;
  /**
   * Receives the token log-probabilities of each streamed chunk while `requestTokenConfidence` is on
   * (specs/loop-monitor.md). Runtime-only: never persisted, logged or sent. Must stay cheap.
   */
  onTokenLogprobs?: (chunk: { logprobs: readonly number[]; text: string }) => void;
  /**
   * A fallback model is available for this request (specs/provider-neutral-models.md "Model
   * fallback"): a rate-limit, overload or server failure is not retried on this model.
   */
  modelFallbackAvailable?: boolean;
  /**
   * Tool names the runtime's offered-tools gate allows for this request, including deferred tools
   * ToolSearch can load that the request carries no definition for (specs/tool-approvals.md "Only
   * offered tools run"). Text tool calling accepts a call of any of them; the gate still decides.
   */
  callableToolNames?: readonly string[];
  /**
   * Privacy filter scope and report (specs/privacy-filter.md, "Where it runs"): the session making
   * the request and its parent (a subagent or workflow actor joins its parent task's mapping), and a
   * callback that receives the placeholders, never the values, of each filtered request.
   */
  privacyFilter?: ModelPrivacyFilterInvocation;
  /**
   * Row 2765: true while `withPrivacyFilter` wraps a model request, so the local Orvlet Engine
   * adapter marks the request excluded from idle draft-head training.
   */
  privacyFilterActive?: boolean;
  /**
   * Called for every body chunk of a streamed model response, before any text is held back (local
   * <think> detection, text tool calling). The sleep watch uses it as evidence of progress
   * (specs/interrupted-turns.md). Must stay cheap: it runs per chunk.
   */
  onProviderStreamActivity?: () => void;
  refreshRuntimeHeadersBeforeAttempt?: (input: {
    credentialBinding?: OrvletProviderCredentialBinding;
    /** The previous physical request's result for its pool key (specs/credential-pools.md). */
    credentialOutcome?: ModelCredentialOutcome;
    /** The previous physical request's refreshable credential was rejected (specs/cloud-provider-credentials.md). */
    credentialRefresh?: boolean;
    /** The local endpoint lease this logical request already holds (specs/ollama-endpoint-pools.md). */
    endpointLease?: ModelEndpointLeaseBinding;
    attempt: number;
    reason?: "model-request";
    abortSignal?: AbortSignal;
    providerId: string;
    modelId: string;
    traceContext?: TraceContext;
  }) => Promise<{
    headersApplied: boolean;
    requestAuth?: ModelRequestAuth;
    credentialPool?: ModelCredentialPoolKey;
    /** The credential came from a source that can produce a new one. */
    credentialRefreshable?: boolean;
    /** The local endpoint lease the Host bound this logical request to (specs/ollama-endpoint-pools.md). */
    endpointLease?: ModelEndpointLease;
  }>;
  /**
   * Reports the end of the logical request that held a local endpoint lease, exactly once
   * (specs/ollama-endpoint-pools.md, "Pool routing"). The Host releases the endpoint's in-flight slot
   * and applies the outcome to its health; nothing is retried on another endpoint.
   */
  releaseEndpointLease?: (input: ModelEndpointLeaseRelease) => Promise<void>;
}

/** A Host-issued lease of one pooled local endpoint (specs/ollama-endpoint-pools.md). */
export interface ModelEndpointLease {
  leaseId: string;
  endpointId: string;
  poolSize: number;
}

export interface ModelEndpointLeaseBinding {
  leaseId: string;
}

export type ModelEndpointLeaseOutcome =
  | "success"
  | "transient-failure"
  | "rate-limited"
  | "authentication-failure"
  | "cancelled"
  /** The upstream failed after the stream had delivered content (specs/ollama-endpoint-pools.md). */
  | "partial-stream-failure";

export interface ModelEndpointLeaseRelease {
  providerId: string;
  leaseId: string;
  outcome: ModelEndpointLeaseOutcome;
  retryAfterMs?: number;
}

export interface ModelPrivacyFilterInvocation {
  sessionId: string;
  parentSessionId?: string;
  report?: (placeholders: readonly string[]) => void;
  /** Whether the optional neural lane ran for a filtered request (specs/privacy-filter.md, "Neural detection"). */
  reportNeural?: (report: ModelPrivacyNeuralReport) => void;
  /**
   * The Orvlet Engine endpoint for the neural lane, resolved through the Host like a model request's
   * credentials. Undefined (or resolving undefined) means the lane cannot run in this task.
   */
  resolveNeuralEndpoint?: (input: {
    providerId?: string;
    modelId: string;
    signal?: AbortSignal;
  }) => Promise<{ baseUrl: string; headers: Record<string, string> } | undefined>;
}

/** One filtered request's neural lane outcome. `reason` is an English message without values. */
export interface ModelPrivacyNeuralReport {
  status: "ran" | "unavailable";
  reason?: string;
}

/** The pool key a request attempt uses (specs/credential-pools.md). Never carries the key value. */
export interface ModelCredentialPoolKey {
  keyId: string;
  /** False when every key of the pool is cooling down or invalid. */
  available: boolean;
  poolSize: number;
}

/** A physical request's result for the pool key it used. */
export interface ModelCredentialOutcome {
  keyId: string;
  outcome: "rate_limited" | "invalid";
  retryAfterMs?: number;
}

/**
 * Switches the key of one request attempt to the next key of the same provider's pool. Returns
 * undefined when no other key is available; the caller then keeps the response it has.
 */
export type ModelCredentialRotation = (input: {
  outcome: "rate_limited" | "invalid";
  retryAfterMs?: number;
}) => Promise<{ apiKey: string; keyId: string; fromKeyId: string } | undefined>;

/**
 * Asks the Host for a new credential after a refreshable one was rejected
 * (specs/cloud-provider-credentials.md, "Refresh on rejection"). Undefined when none is available.
 */
export type ModelCredentialRefresh = () => Promise<ModelRequestAuth | undefined>;

/** AWS credentials a request is signed with; never persisted. */
export interface ModelRequestAwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/** Dynamic identification material used by the adapter for each physical request attempt. */
export interface ModelRequestAuth {
  apiKey?: string;
  headers?: Record<string, string>;
  /**
   * The saved credential (provider account) the Host resolved for this request (row 3073,
   * specs/rate-limits-and-reset.md). Per-response records — rate limits, the last-request
   * capture — are labelled with this reference rather than the provider's active account,
   * so a task on a non-active account reports its quota under its own account.
   */
  credentialRef?: string;
  /** AWS credentials for SigV4 signing (specs/cloud-provider-credentials.md). */
  aws?: ModelRequestAwsCredentials;
  /**
   * The running Orvlet Engine's loopback endpoint (specs/orvlet-engine.md, "Provider binding").
   * Applied only to a provider whose stored base URL is the Orvlet Engine placeholder.
   */
  baseUrl?: string;
  /**
   * The pooled local endpoint this request is bound to (specs/ollama-endpoint-pools.md). Applied
   * only to a provider that has a local endpoint pool, and only for a local-network base URL.
   */
  endpoint?: { endpointId: string; baseUrl: string };
  /**
   * Saved task presets of an Orvlet Engine model (row 2927, specs/task-knob-tuning.md), by task kind.
   * The adapter fills only the knobs a request leaves unset: request > preset > model card.
   */
  taskPresets?: Partial<Record<ModelRequestTaskKind, ModelRequestTaskKnobs>>;
}

export type ModelRequestTaskKind = "coding" | "chat" | "reasoning" | "tools" | "longDocuments" | "vision-perception";

export interface ModelRequestTaskKnobs {
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  repetitionPenalty?: number;
  presencePenalty?: number;
  maxTokens?: number;
  maxImageTokens?: number;
  thinking?: boolean;
  thinkingBudget?: number;
  contextLength?: number;
  kvPrecision?: "fp16" | "int8" | "int4";
  kvSizeTokens?: number;
  promptCacheRetention?: "5m" | "1h";
  draftDepth?: number;
  draftWidth?: number;
}

export interface ModelRequestAuthSourceInput {
  attempt: number;
  abortSignal?: AbortSignal;
  providerId: string;
  modelId: string;
  traceContext?: TraceContext;
}

/** The model connection at each physical request attempt; the pre-analysis role implementation is the source of domain identification. */
export interface ModelRequestAuthSource {
  resolve(input: ModelRequestAuthSourceInput): Promise<ModelRequestAuth | undefined>;
}

export interface ModelRequestDependencies {
  /** When properties are present, model requirements must be obtained; if the source is missing, fail closed. */
  requestAuth?: {
    source?: ModelRequestAuthSource;
  };
}

const modelInvocationStorage = new AsyncLocalStorage<ModelInvocationContext>();

export function getCurrentModelInvocationContext(): ModelInvocationContext | undefined {
  return modelInvocationStorage.getStore();
}

export function runWithModelInvocationContext<T>(context: ModelInvocationContext, run: () => T): T {
  const result = modelInvocationStorage.run(context, run);
  if (!isAsyncIterable(result)) return result;

  const source = result;
  return {
    [Symbol.asyncIterator]() {
      const iterator = source[Symbol.asyncIterator]();
      return {
        next: (value?: unknown) =>
          modelInvocationStorage.run(context, () => iterator.next(value as never)),
        return: (value?: unknown) =>
          modelInvocationStorage.run(context, () =>
            iterator.return
              ? iterator.return(value as never)
              : Promise.resolve({ done: true, value }),
          ),
        throw: (error?: unknown) =>
          modelInvocationStorage.run(context, () =>
            iterator.throw ? iterator.throw(error) : Promise.reject(error),
          ),
      };
    },
  } as T;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    Symbol.asyncIterator in value &&
    typeof (value as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function"
  );
}

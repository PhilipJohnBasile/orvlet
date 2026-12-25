import type {
  JsonSchema,
  ModelRequestSessionType,
  ModelRequestTarget,
  ModelRetryBudget,
} from "./protocol-identity.js";
import type { ModelApiCallObservation } from "../telemetry/index.js";
import type {
  ModelInputMessage,
  ModelReasoningContentBlock,
  ModelTextContentBlock,
  ModelToolCall,
} from "./message-content.js";
import type { ModelStatusSink, ModelStreamRecoveryStatus } from "./network-status.js";
import type { ModelToolChoice, ModelToolContract } from "./tool-contract.js";
import type { ModelUsage } from "./usage.js";
import type { TraceContext } from "../tracing/tracer.js";

/**
 * Access ticket for a single model request attempt (runtime-only).
 *
 * It is also the state of this attempt's event: the runner emits the `ModelNetworkStatus` event
 * (`model_request_started` / `model_request_completed` / `model_request_failed` /
 * `model_retry_scheduled`); it is also submitted to it, and the governor judges this request's result (success / rate limit / immediate failure /
 * ended); no need for the runner to write another result on each failure branch. `release()` is the bottom line: end the attempt anyway (success,
 * the consumer has already given up the flow; the runner's `finally` never sees the end of the event; the end of the incident is not seen; **idempotent**.
 */
export interface ModelRequestAdmissionTicket extends ModelStatusSink {
  release(): void;
}

/**
 * Access port for model requests (runtime-only). Before each attempt, the runner tries the synchronous fast path
 * `tryAcquire`; otherwise it must `acquire` after the request is received; it calls `release` at the end of the attempt to avoid sleeping while there are no tickets —
 * the process-level cap binds the provider's actual number of in-flight requests. When `signal` is aborted
 * `acquire` rejects with `signal.reason`.
 *
 * `tryAcquire`'s failure is the runner's only basis for emitting `model_request_queued` / `model_request_admitted`.
 * Without a fast path, the runner cannot distinguish "queued" from "immediately released", and neither event is produced.
 *
 * The port is wired into the runtime's Model Factory: every model call in the runtime — turn step, inner tool
 * model call, compression, title sidecar — goes through it; it is not a gate and does not change the runner's behavior. The main agent uses
 * the Governor observer to implement it: `tryAcquire` ultimately only feeds the signal.
 */
export interface ModelRequestAdmission {
  /** Fast synchronous path: the gate is open and no one is queued for a ticket; otherwise undefined, and the runner must fall back to `acquire` to enter the queue. */
  tryAcquire?(input: { model: ModelRequestTarget }): ModelRequestAdmissionTicket | undefined;
  /** Optional remaining cooldown (ms) shared across callers targeting the same provider/model bucket. */
  retryCooldownMs?(input: { model: ModelRequestTarget }): number | undefined;
  acquire(input: {
    model: ModelRequestTarget;
    signal?: AbortSignal;
  }): Promise<ModelRequestAdmissionTicket>;
}

export interface ModelRequestSettings {
  temperature?: number;
  maxOutputTokens?: number;
  topP?: number;
  topK?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  stopSequences?: string[];
  seed?: number;
}

export interface ModelTextRequest extends ModelRequestSettings {
  messages: ModelInputMessage[];
  tools?: ModelToolContract[];
  toolChoice?: ModelToolChoice;
  responseJsonSchema?: JsonSchema;
  providerOptions?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  abortSignal?: AbortSignal;
  /**
   * Runtime-only hook for propagating model transport status to UI/session layers.
   * This is intentionally omitted from the JSON schema below because it is not serializable.
   */
  statusSink?: ModelStatusSink;
  /**
   * Runtime-only trace context. Serialized requests should pass trace ids through metadata.
   */
  traceContext?: TraceContext;
  /** Runtime-only, A strong model API Calling class; not entering Provider The request. */
  modelCall?: ModelApiCallObservation;
  /**
   * Runtime-only The host session Grass of class. Adapter Write it into the controlled reason header;
   * Not allowed to pass the call provider static headers and cover.
   */
  modelRequestSessionType?: ModelRequestSessionType;
  /**
   * Runtime-only Repeat the budget archive (see {@link ModelRetryBudget}). and modelRequestSessionType The family:
   * Not to enter JSON schema, Not to enter provider Request: The lack of `default`.
   */
  modelRetryBudget?: ModelRetryBudget;
  /**
   * Runtime-only Access to the port (see {@link ModelRequestAdmission}): when present runner Every time you try first acquire,
   * Ended by release. and statusSink Family: Not to enter JSON schema, Not to enter provider The request.
   */
  modelRequestAdmission?: ModelRequestAdmission;
  /**
   * Runtime-only SSE idle timeout Add a number. 0/undefined to present the first request;
   * Every trial once adapter base timeout Added 30000ms.
   */
  streamIdleTimeoutRetryNumber?: number;
  /** Runtime-only recovery attribution; Only entering status/telemetry, Not sent to Provider. */
  streamRecovery?: ModelStreamRecoveryStatus;
  /**
   * Runtime-only provider stream the border connection. compact Hidden flow it keeps the first real provider event
   * and content block provenance; tool input Submission is not controlled by this switch, all requests are waiting AI SDK end.
   */
  preserveProviderStreamBoundaries?: boolean;
  /** Runtime-only session scope of a prompt cache key; hashed by the adapter, never sent as is. */
  promptCacheScope?: string;
  /** Runtime-only scope shared by parallel subagents of one type (specs/subagent-prompt-cache-sharing.md). */
  promptCacheFamilyScope?: string;
  /** Runtime-only: ask for token log-probabilities on agent steps (specs/confidence-aware-handoff.md). */
  requestTokenConfidence?: boolean;
  /** Runtime-only: a typed decision reply is scored for confidence (specs/typed-decisions.md). */
  decisionTokenConfidence?: boolean;
  /** Runtime-only: token probabilities and optional engine entropy for the loop monitor. */
  onTokenLogprobs?: (chunk: {
    logprobs: readonly number[];
    entropy?: readonly (number | undefined)[];
    text: string;
  }) => void;
  /** Runtime-only: a fallback model is available, so fallback-eligible failures are not retried. */
  modelFallbackAvailable?: boolean;
}

export interface ModelSource {
  type: "source";
  sourceType: "url" | "document";
  id?: string;
  url?: string;
  title?: string;
  mediaType?: string;
  filename?: string;
  providerMetadata?: Record<string, unknown>;
}

export interface ModelToolResult {
  id: string;
  name: string;
  input: unknown;
  output: unknown;
  providerExecuted?: boolean;
  providerMetadata?: Record<string, unknown>;
}

export interface ModelTextResult {
  text: string;
  /** Ordered text blocks with shared `blockIndex` when produced by a non-streamed generation. */
  textBlocks?: ModelTextContentBlock[];
  finishReason: string;
  usage: ModelUsage;
  reasoning?: ModelReasoningContentBlock[];
  toolCalls?: ModelToolCall[];
  toolResults?: ModelToolResult[];
  sources?: ModelSource[];
  providerMetadata?: Record<string, unknown>;
  /**
   * Messages the adapter appended after the request's history to get this reply (the forced-tool
   * instruction, specs/anthropic-5x-compatibility.md). A caller that keeps the reply in a
   * conversation appends them before it, so the history stays append-only.
   */
  appendedMessages?: ModelInputMessage[];
  /** True when this reply succeeded after repairing rejected Anthropic thinking signatures. */
  signedReasoningReset?: boolean;
}

export type ModelStreamEvent =
  | {
      type: "start";
    }
  | {
      /**
       * Compact-only replay boundary. Adapter from raw provider stream the real boundaries;
       * none raw provenance of direct tool-call The failure of the test can be supplemented inferred commit.
       * The incident does not carry provider Not to enter session/UI streaming.
       */
      type: "compact_stream_boundary";
      boundary: "provider_response_start" | "inferred_content_block_stop";
    }
  | {
      type: "compact_stream_boundary";
      boundary: "provider_content_block_start";
      blockType: string | null;
      index: number | null;
    }
  | {
      /** Raw delta Only carrying provenance type, Not carrying the original text. */
      type: "compact_stream_boundary";
      boundary: "provider_content_block_delta";
      deltaType: string | null;
      index: number | null;
    }
  | {
      type: "compact_stream_boundary";
      boundary: "provider_content_block_stop";
      index: number | null;
    }
  | {
      /** each of provider message_delta covered at present stop reason The state, followed null It will eliminate the previous value. */
      type: "compact_stream_boundary";
      boundary: "provider_stop_reason";
      present: boolean;
    }
  | {
      type: "text_start";
      id: string;
    }
  | {
      type: "text_delta";
      id?: string;
      text: string;
    }
  | {
      type: "text_end";
      id: string;
    }
  | {
      type: "reasoning_start";
      id: string;
      providerMetadata?: Record<string, unknown>;
    }
  | {
      type: "reasoning_delta";
      id?: string;
      text: string;
      providerMetadata?: Record<string, unknown>;
    }
  | {
      type: "reasoning_end";
      id: string;
      providerMetadata?: Record<string, unknown>;
    }
  | {
      type: "tool_input_start";
      id: string;
      toolName: string;
      providerExecuted?: boolean;
    }
  | {
      type: "tool_input_delta";
      id: string;
      delta: string;
    }
  | {
      type: "tool_input_end";
      id: string;
    }
  | {
      type: "tool_call";
      toolCall: ModelToolCall;
    }
  | {
      /** Result of a tool executed server-side by the provider during this assistant response. */
      type: "provider_tool_result";
      toolCallId: string;
      toolName: string;
      output: unknown;
      isError: boolean;
    }
  | {
      type: "finish";
      finishReason: string;
      providerMetadata?: Record<string, unknown>;
      usage: ModelUsage;
      /** As {@link ModelTextResult.appendedMessages}. */
      appendedMessages?: ModelInputMessage[];
      /** As {@link ModelTextResult.signedReasoningReset}. */
      signedReasoningReset?: boolean;
    }
  | {
      type: "error";
      error: unknown;
    };

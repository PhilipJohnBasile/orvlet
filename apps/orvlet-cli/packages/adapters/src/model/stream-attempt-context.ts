import type { TextStreamPart, ToolSet } from "ai";
import type { ModelStreamEvent } from "@orvlet/contracts";
import { createModelCredentialOutputBoundary } from "./model-credential-output.js";
import { createLinkedAbortController } from "./stream-idle-timeout.js";
import { createStreamDiagnostics } from "./runner-diagnostics.js";
import { type AttemptAdmission } from "./request-admission.js";
import { createAttemptStreamCadence } from "./stream-cadence.js";
import { createAttemptStatusContext } from "./runner-status.js";
import { StreamingToolCallAssembler } from "./streaming-tool-call-assembler.js";
import type {
  AiSdkStreamTextResult,
  AiSdkModelTextRequest,
  ResolvedAiSdkModel,
  AiSdkStreamTextOptions,
} from "./runner-runtime.js";
import type { StreamTextInput } from "./stream-types.js";

export interface StreamAttemptContext {
  readonly input: StreamTextInput;
  readonly output: ReturnType<typeof createModelCredentialOutputBoundary>;
  readonly retryBudget: AiSdkModelTextRequest["modelRetryBudget"];
  readonly attempt: number;
  readonly retryBudgetAttempt: number;
  readonly startedAt: number;
  readonly streamIdleTimeoutMs: number;
  readonly pendingRetrySafeEvents: ModelStreamEvent[];
  readonly diagnostics: ReturnType<typeof createStreamDiagnostics>;
  readonly attemptAbortController: ReturnType<typeof createLinkedAbortController>;
  readonly attemptRequest: AiSdkModelTextRequest;
  readonly toolCallAssembler: StreamingToolCallAssembler;
  readonly streamCadence: ReturnType<typeof createAttemptStreamCadence>;
  readonly statusMaxAttempts: (extraAttempts: number) => number;
  readonly recordModelIO: boolean;
  readonly isDev: boolean;
  readonly extendRateLimitRetryBudget: () => number;
  readonly repairThinkingSignatureRejection: (error: unknown) => boolean;
  readonly publishVisibleMilestones: (observation: { contentMs?: number; textMs?: number }) => Promise<void>;
  readonly admission: AttemptAdmission;
  readonly admissionWaitMs: number | undefined;
  readonly rateLimitRetryExtensions: number;
  readonly signatureRepairAttempted: boolean;
  resolved: ResolvedAiSdkModel;
  statusContext: ReturnType<typeof createAttemptStatusContext>;
  options: AiSdkStreamTextOptions | undefined;
  result: AiSdkStreamTextResult | undefined;
  streamIterator: AsyncIterator<TextStreamPart<ToolSet>> | undefined;
  streamReachedNaturalEnd: boolean;
  /** The runner ended the turn (repetition guard) before the provider response reached its end. */
  stoppedBeforeProviderEnd: boolean;
  attemptFailed: boolean;
  awaitIteratorClose: boolean;
  terminalStatusPublished: boolean;
  emittedEvent: boolean;
  emittedRetryBoundaryEvent: boolean;
  emittedError: boolean;
  retryScheduledFromStreamChunk: boolean;
  requestHeaders: Record<string, string>;
  requestHeaderCount: number;
  timeToFirstProviderEventMs: number | undefined;
  timeToFirstContentMs: number | undefined;
  timeToFirstTextMs: number | undefined;
  streamMaxIdleMs: number;
  streamStallCount: number;
  streamOutputCommitted: boolean;
  emptyCompletionRetryCount: number;
}

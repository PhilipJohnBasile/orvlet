import type {
  ExecuteTurnOptions,
  TurnAttachment,
  ModelExecutionContext,
  TurnResult,
} from "@orvlet/core";
import type {
  InputDelivery,
  SessionEvent,
  QueryId,
  TraceContext,
  TurnId,
  TurnSteerResult,
  TurnSteerHoldReason,
  TurnInputIntentMetadata,
  MessageWithParts,
} from "@orvlet/contracts";

export interface SubmitPromptOptionsBase {
  freshProviderSession?: true;
  traceContext?: TraceContext;
  abortSignal?: AbortSignal;
  /** The submitted input's source presentation, persisted for turn history hydration. */
  inputPresentation?: ExecuteTurnOptions["inputPresentation"];
  /** Verbatim prompt (row 1863): no slash-command dispatch, no `!`/`@` expansion, no automatic additions. */
  verbatim?: boolean;
  inputId?: string;
  queryId?: QueryId;
  intent?: TurnInputIntentMetadata;
  sharedContextRefs?: TurnInputIntentMetadata["sharedContextRefs"];
  onEvent?: (event: SessionEvent) => void | Promise<void>;
  /** within admission Point of observation: only indicate runtime sink Seeed TurnStarted, Not represented projection already apply. */
  onTurnStartedObserved?: (event: SessionEvent) => void;
  /** Only Current turn from provider Tools list removed; no permanent change session runtime. */
  toolDisallowlist?: readonly string[];
  /** App Read-only provider-only IAB Environmental conditions, not entering UI transcript. */
  browserAmbientContext?: ExecuteTurnOptions["browserAmbientContext"];
  /** The standard Selection Single implementation restrictions; not entering Session Selection or persistence. */
  modelExecution?: ModelExecutionContext;
  /** Caller-supplied JSON Schema (<= 32 KB) requiring `submit_output` on this turn (specs/typed-turn-outputs.md). */
  outputSchema?: Record<string, unknown>;
  /** The origin of the turn; a goal continuation asked for from a remote connection is remote (row #3453). */
  turnOrigin?: import("@orvlet/shared/dec2026-audit-hardening").TurnOrigin;
}

export type SubmitPromptOptions = SubmitPromptOptionsBase &
  import("@orvlet/contracts").TurnBackgroundAttribution;

export type PrepareUserExecutionBoundary = (
  options?: Pick<SubmitPromptOptions, "abortSignal" | "traceContext">,
) => Promise<void>;

export interface SteerTurnOptions {
  inputId?: string;
  queryId?: QueryId;
  expectedTurnId?: TurnId;
  /** Preserve the caller's non-user origin through CommandInbox admission and session replay. */
  inputPresentation?: ExecuteTurnOptions["inputPresentation"];
  commandKind?: "sendText" | "sendGoalCommand" | "compact";
  /** Submitted to Word: queue=New wheels during consumption; guide=Current Round: Lack of District queue. */
  delivery?: "guide" | "queue";
  intent?: TurnInputIntentMetadata;
  attachments?: TurnAttachment[];
  /** current queued/guide Not to enter consumption provider The instrument name. */
  toolDisallowlist?: readonly string[];
  /** Why the queued input is held instead of started (specs/worktrees.md). */
  holdReason?: TurnSteerHoldReason;
  onEvent?: (event: SessionEvent) => void | Promise<void>;
  traceContext?: TraceContext;
}

export type SendInputOptions = SubmitPromptOptions & {
  inputId?: string;
  /** Trusted consumer entrance defined display markings; not changing the original user content or mediation meaning. */
  inputPresentation?: ExecuteTurnOptions["inputPresentation"];
  delivery?: InputDelivery;
  /** sendText of products guide/queue The intention; or busy Still by Core admission to judge. */
  queueDelivery?: "guide" | "queue";
  requireIdle?: boolean;
  persistAdmission?: () => Promise<void>;
  /** Local owner guard only; never serialized as task input or restored from storage. */
  assertBeforeAdmission?: () => void;
  expectedTurnId?: TurnId;
  commandKind?: "sendText" | "sendGoalCommand" | "compact";
};

export interface UserPromptInput {
  text: string;
  attachments?: TurnAttachment[];
}

export type PromptInput = string | UserPromptInput;

export type SendInputResult =
  | {
      /** Core Completed admission; completion Only for life cycle cleaning, not ACK Waiting for the border. */
      completion: Promise<TurnResult>;
      kind: "started_turn";
      turnId: TurnId;
    }
  | TurnSteerResult;

export interface ResumeOptions {
  abortSignal?: AbortSignal;
  traceContext?: TraceContext;
  onEvent?: (event: SessionEvent) => void | Promise<void>;
  /** The same cold recovery call level has materialized the result; does not enter app Life cycle cache. compact Repair must be updated after return. */
  persistedMessages?: MessageWithParts[];
}

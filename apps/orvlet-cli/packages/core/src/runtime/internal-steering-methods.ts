import type {
  CollaborationMode,
  Model,
  ModelSelection,
  ModelSelectionOrigin,
  MessageId,
  SessionEvent,
  TraceContext,
  TurnSteerInput,
  TurnSteerRejectReason,
  TurnSteerResult,
  TurnId,
} from "./deps.js";
import type { BackgroundResultOriginMeta } from "@orvlet/contracts";
import type { RuntimeCommand, RuntimeCommandId } from "./command-queue.js";
import type { RuntimeMessageEntry } from "../agent/message-history.js";
import type {
  AcquireForegroundPromotionLeaseResult,
  ActiveTurnKind,
  ActiveTurnSteeringState,
  DrainedPendingInputDiagnostics,
  ForegroundPromotionLeaseMode,
  EnqueueSubagentMessageInput,
  SealBackgroundTaskNotificationsInput,
  StopActiveForegroundExecutionOptions,
  StopActiveForegroundExecutionResult,
} from "./types.js";

export interface AgentRuntimeSteeringMethods {
  enqueueDeferredInput(input: string | TurnSteerInput): Promise<TurnSteerResult>;
  steerTurn(input: string | TurnSteerInput): Promise<TurnSteerResult>;
  beginActiveTurn(
    turnId: TurnId,
    traceContext: TraceContext,
    kind: ActiveTurnKind,
    steerable: boolean,
    options?: { inputId?: string },
  ): ActiveTurnSteeringState;
  reserveTurnStart(turnId: TurnId, traceContext: TraceContext, kind: ActiveTurnKind): void;
  releaseTurnStart(turnId: TurnId): void;
  finishActiveTurn(activeTurn: ActiveTurnSteeringState | undefined): void;
  createPendingInputId(turnId: TurnId): string;
  rejectTurnSteer(
    reason: TurnSteerRejectReason,
    options: {
      activeTurn?: ActiveTurnSteeringState;
      expectedTurnId?: TurnId;
      inputPreview?: string;
      inputSize?: number;
      traceContext?: TraceContext;
    },
  ): Promise<TurnSteerResult>;
  hasPendingInput(activeTurn: ActiveTurnSteeringState): boolean;
  hasInlineGuidePendingInput(activeTurn: ActiveTurnSteeringState): boolean;
  fallbackPendingGuidesToQueue(options: {
    activeTurn: ActiveTurnSteeringState;
    events?: SessionEvent[];
    reasonCode: "guide.noToolBoundary" | "guide.turnInterrupted";
    traceContext: TraceContext;
  }): Promise<number>;
  drainPendingInput(options: {
    activeTurn: ActiveTurnSteeringState;
    events: SessionEvent[];
    traceContext: TraceContext;
  }): Promise<DrainedPendingInputDiagnostics | undefined>;
  enqueueRuntimeCommand(command: RuntimeCommand): void;
  drainRuntimeCommandQueue(): Promise<void>;
  hasActiveOrQueuedTurnWork(): boolean;
  hasResidencyBlockingWork(): boolean;
  trackResidencyBlockingWork<T>(work: Promise<T>): Promise<T>;
  getActiveForegroundExecutionId(): string | undefined;
  acquireForegroundPromotionLease(options: {
    leaseId: string;
    mode: ForegroundPromotionLeaseMode;
    promotedInputId: string;
  }): AcquireForegroundPromotionLeaseResult;
  releaseForegroundPromotionLease(leaseId: string): boolean;
  stopActiveForegroundExecution(
    options?: StopActiveForegroundExecutionOptions,
  ): StopActiveForegroundExecutionResult;
  enqueueBackgroundTaskNotification(notification: {
    originMeta?: BackgroundResultOriginMeta;
    stallCheck?: {
      readonly lastProgressAt: number;
      readonly executionId?: string;
    };
    taskId?: string;
    text: string;
    toolName?: string;
    traceContext: TraceContext;
  }): void;
  enqueueSubagentMessage(input: EnqueueSubagentMessageInput): undefined;
  drainPendingRuntimeCommandsForActiveLoop(): Promise<{
    backgroundSubagentResultConsumed: boolean;
    workflowResultConsumed: boolean;
    consumedCommandIds: RuntimeCommandId[];
    drained: number;
    messageIds: MessageId[];
    runtimeEntries: readonly RuntimeMessageEntry[];
  }>;
  sealBackgroundTaskNotifications(input: SealBackgroundTaskNotificationsInput): void;
  discardPendingInput(options: {
    activeTurn: ActiveTurnSteeringState;
    events?: SessionEvent[];
    reason: "turn_cancelled" | "turn_failed" | "session_resumed";
    traceContext: TraceContext;
  }): Promise<void>;
  removePendingInputById(options: {
    pendingInputId: string;
    reason: "user_removed" | "promoted";
    reservationId?: string;
    traceContext: TraceContext;
  }): Promise<boolean>;
  reservePendingInputById(options: {
    pendingInputId: string;
    reservationId: string;
    traceContext: TraceContext;
  }): Promise<boolean>;
  markPendingInputPromoting(options: {
    pendingInputId: string;
    reservationId: string;
    traceContext: TraceContext;
  }): Promise<boolean>;
  releasePendingInputReservation(options: {
    pendingInputId: string;
    reservationId: string;
    traceContext: TraceContext;
  }): Promise<boolean>;
  editPendingInputById(options: {
    pendingInputId: string;
    newText: string;
    traceContext: TraceContext;
  }): Promise<boolean>;
  reorderPendingInput(options: {
    pendingInputId: string;
    beforePendingInputId: string | null;
    traceContext: TraceContext;
  }): Promise<boolean>;
  setQueueAutoDrain(options: {
    autoDrain: boolean;
    pauseReason?: import("@orvlet/contracts").QueuePauseReason;
    traceContext: TraceContext;
  }): Promise<void>;
  completeExternalQueueDrain(): void;
  setFollowupMode(options: { mode: "queue" | "guide"; traceContext: TraceContext }): Promise<void>;
  setTaskMcpServerEnabled(options: { server: string; enabled: boolean; traceContext?: TraceContext }): Promise<string[]>;
  getTaskDisabledMcpServers(): string[];
  restoreTaskMcpServers(): Promise<void>;
  setContextLimit(options: { tokens: number | null; traceContext?: TraceContext }): Promise<{ changed: boolean; tokens: number | null }>;
  getContextLimit(): number | null;
  restoreContextLimit(): Promise<void>;
  taskDisabledMcpToolNames(): string[];
  emitModelSelected(options: {
    modelSelection: ModelSelection;
    model?: Model;
    effectiveReasoningLevel?: string;
    previousModelSelection?: ModelSelection | null;
    contextLimit?: number | null;
    origin?: ModelSelectionOrigin;
    supportedThoughtLevels?: readonly string[];
    traceContext: TraceContext;
  }): Promise<void>;
  emitModeChanged(options: {
    mode: CollaborationMode;
    previousMode: CollaborationMode;
    traceContext: TraceContext;
  }): Promise<void>;
  discardPersistedPendingSteerInputs(traceContext: TraceContext): Promise<number>;
  /** held The subject id The abandonment ( held to fall back: active turn Finished by projection TurnSteerDiscarded. */
  discardHeldPendingInputById(
    pendingInputId: string,
    traceContext: TraceContext,
    reservationId?: string,
    reason?: "user_removed" | "promoted",
  ): Promise<boolean>;
  /** All of the entries are open ( clearQueueAndSend Return to the abandoned number. */
  clearAllPendingInputs(traceContext: TraceContext): Promise<number>;
}

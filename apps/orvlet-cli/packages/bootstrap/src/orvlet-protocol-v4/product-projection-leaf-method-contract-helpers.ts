import type {
  CanonicalAssistantSegmentFact,
  CanonicalConversationFact,
  CanonicalModelStream,
  CanonicalOpenSegmentIdentity,
  CanonicalUserIntentFact,
} from "./event-normalizer.js";
import { ProductProjectionPublicMethodContract } from "./product-projection-leaf-method-contract-public.js";
import type { ProductProjectionControlContext, ProductProjectionRowBase } from "./product-projection-leaf-row-base-type.js";
import type { ConversationEditTarget } from "./product-projection-leaf-types.js";
import type {
  HookRunLifecyclePayload,
  ModelStreamingPayload,
  PermissionRequestedPayload,
  SessionEvent,
  TargetCompletionVerificationPayload,
} from "@orvlet/contracts";
import type { extractPlanStepsFromToolInput } from "@orvlet/shared";
import type {
  ApiRetryState,
  ConversationDelta,
  ConversationRow,
  ConversationSnapshot,
  GoalState,
  HookExecutionProjection,
  HookInvocationRow,
  ModelWaitState,
  PendingInteraction,
  SessionControl,
  StatePatch,
  SubagentRow,
  ToolCallRow,
  TurnFailure,
  TurnHeaderRow,
  TurnWorkSegment,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ProductProjectionHelpersMethodContract extends ProductProjectionPublicMethodContract {
  protected abstract applyEventInternal(
    event: SessionEvent,
    materializeActions: boolean,
  ): ConversationDelta[];

  protected abstract materializeCommandRowActions(reduced: ConversationDelta[]): ConversationDelta[];

  protected abstract attachRevision(deltas: ConversationDelta[]): ConversationDelta[];

  protected abstract reduce(fact: CanonicalConversationFact): ConversationDelta[];

  protected abstract hookBlockErrorDelta(
    event: SessionEvent,
    payload: HookRunLifecyclePayload,
    didExecute: boolean,
    blockReason: string | undefined,
  ): ConversationDelta | null;

  protected abstract flushPendingSessionHookInvocations(turnId: string): ConversationDelta[];

  protected abstract hookExecutionState(eventType: SessionEvent["type"]): HookExecutionProjection["state"];

  protected abstract hookExecutionOutcome(
    eventType: SessionEvent["type"],
    outcome: HookRunLifecyclePayload["outcome"],
  ): HookExecutionProjection["outcome"];

  protected abstract hookInvocationState(
    executions: readonly HookExecutionProjection[],
    hookCount: number,
  ): HookInvocationRow["state"];

  protected abstract hookInvocationLane(
    eventName: HookRunLifecyclePayload["hookEventName"],
  ): HookInvocationRow["lane"];

  protected abstract rowIdForMessageId(messageId: string): number | null;

  protected abstract rewindAnchorForRows(rows: readonly ConversationRow[], rowId: number): string | null;

  protected abstract registerCanonicalUserRowTarget(
    rowId: number,
    entityId: string,
    editTarget?: ConversationEditTarget,
  ): void;

  protected abstract applyBackgroundTaskNotification(fact: CanonicalUserIntentFact): ConversationDelta[];

  protected abstract leaveDraftAfterControlOnlyTurn(
    phase: Exclude<SessionControl["phase"], "draft" | "prewarming" | "running">,
  ): ConversationDelta[];

  protected abstract streamRecoveryApiRetry(
    retryNumber: number,
    maxRetriesValue: number,
    nextRetryAt: number,
    reasonCode: string,
  ): ApiRetryState;

  protected abstract setApiRetry(apiRetry: ApiRetryState | null): ConversationDelta[];

  protected abstract setModelActivity(change: {
    apiRetry?: ApiRetryState | null;
    modelWait?: ModelWaitState | null;
  }): ConversationDelta[];

  protected abstract acceptsActiveModelEvent(event: SessionEvent): boolean;

  protected abstract openTextRow(
    event: SessionEvent,
    fact: CanonicalAssistantSegmentFact,
  ): ConversationDelta[];

  protected abstract closeTextRow(
    state: "complete" | "interrupted",
    tokenMetrics?: ModelStreamingPayload["tokenMetrics"],
  ): ConversationDelta[];

  protected abstract openReasoningRow(
    event: SessionEvent,
    fact: CanonicalAssistantSegmentFact,
  ): ConversationDelta[];

  protected abstract closeReasoningRow(state?: "complete" | "interrupted"): ConversationDelta[];

  protected abstract closeStreamingRows(state: "complete" | "interrupted"): ConversationDelta[];

  protected abstract closeOpenToolRows(
    event: SessionEvent,
    status: "cancelled" | "error",
    only?: (row: ToolCallRow) => boolean,
  ): ConversationDelta[];

  protected abstract isOpenForegroundToolRow(row: ToolCallRow): boolean;

  protected abstract updateToolIndexesAfterDeltas(deltas: readonly ConversationDelta[]): void;

  protected abstract pruneRemovedSubagentIndexes(): void;

  protected abstract openToolRow(
    event: SessionEvent,
    payload: CanonicalModelStream,
    entityId?: string,
  ): ConversationDelta[];

  protected abstract appendStreamingToolInput(
    event: SessionEvent,
    payload: CanonicalModelStream,
  ): ConversationDelta[];

  protected abstract flushStreamingToolInput(toolCallId: string): ConversationDelta[];

  protected abstract takePendingStreamingToolInput(toolCallId: string): string;

  protected abstract finalizeStreamingToolInput(
    event: SessionEvent,
    payload: CanonicalModelStream,
  ): ConversationDelta[];

  protected abstract todoPlanDeltas(
    event: SessionEvent,
    steps: ReturnType<typeof extractPlanStepsFromToolInput>,
  ): ConversationDelta[];

  protected abstract createPendingInteractionFromPermissionEvent(
    event: SessionEvent,
    payload: PermissionRequestedPayload,
    toolCallId: string,
    interactionId: string,
  ): PendingInteraction;

  protected abstract removeWorkspaceHookReview(interactionId: string): ConversationDelta[];

  protected abstract settlePermission(
    toolCallId: string,
    status: ToolCallRow["status"],
    reviewerApproval?: ToolCallRow["reviewerApproval"],
    reviewerDenial?: ToolCallRow["reviewerDenial"],
  ): ConversationDelta[];

  protected abstract splitProductTurn(
    event: SessionEvent,
    runtimeTurnId: string,
    promotedUserMessageId?: string,
  ): ConversationDelta[];

  protected abstract activeMsForCompletion(event: SessionEvent, runtimeDuration?: number): number | undefined;

  protected abstract materializeSubagentProjection(
    reduced: readonly ConversationDelta[],
  ): ConversationDelta[];

  protected abstract resumedSubagentBackgroundWorkDelta(
    event: SessionEvent,
    payload: Record<string, unknown>,
    agentId: string,
    childSessionId: string | undefined,
  ): ConversationDelta | undefined;

  protected abstract removeQueueItems(ids: readonly string[]): ConversationDelta[];

  protected abstract goalVerifyLifecycleKey(
    payload: TargetCompletionVerificationPayload,
    iteration: number,
  ): string;

  protected abstract goalVerifyTurnId(
    payload: TargetCompletionVerificationPayload,
    event: SessionEvent,
  ): string;

  protected abstract controlPatch(
    control: Partial<SessionControl>,
    goal?: GoalState | null,
    queue?: ConversationSnapshot["queue"],
  ): StatePatch;

  protected abstract goalPatch(goal: GoalState | null): StatePatch;

  protected abstract queuePatch(queue: ConversationSnapshot["queue"]): StatePatch;

  protected abstract deriveContext(overrides: {
    goal?: GoalState | null;
    queue?: ConversationSnapshot["queue"];
  }): ProductProjectionControlContext;

  protected abstract upsertTurnHeader(
    event: SessionEvent,
    state: "completedSuccess" | "completedInterrupted" | "failed",
    activeMs?: number,
    historyRoundCount?: number,
    output?: unknown,
    failure?: TurnFailure,
  ): ConversationDelta[];

  protected abstract openGuidedWorkSegment(event: SessionEvent, triggerEntityId: string): ConversationDelta[];

  protected abstract completeWorkSegments(
    segments: readonly TurnWorkSegment[],
    endedAt: number,
  ): TurnWorkSegment[];

  protected abstract turnHeaderForEvent(event: SessionEvent): TurnHeaderRow | undefined;

  protected abstract markStableForkAssistant(event: SessionEvent): ConversationDelta[];

  protected abstract isRunning(): boolean;

  protected abstract isMirroredSubagentToolEvent(event: SessionEvent): boolean;

  protected abstract openAssistantSegments(): Partial<
    Record<"text" | "reasoning", CanonicalOpenSegmentIdentity>
  >;

  protected abstract openSegmentIdentity(rowId: number | null): CanonicalOpenSegmentIdentity | null;

  protected abstract rowBase(event: SessionEvent, turnId: string, entityId?: string): ProductProjectionRowBase;

  protected abstract turnIdOf(event: SessionEvent): string;

  protected abstract ms(event: SessionEvent): number;

  protected abstract findRow(rowId: number): ConversationRow | undefined;

  protected abstract updateRowIndexAfterImmutableApply(
    previousRowsLength: number,
    deltas: readonly ConversationDelta[],
  ): void;

  protected abstract findToolRow(toolCallId: string): ToolCallRow | undefined;

  protected abstract findSubagentRow(agentId: string): SubagentRow | undefined;

  protected abstract findSubagentLifecycleRow(
    agentId: string,
    payload: Record<string, unknown>,
    event: SessionEvent,
  ): SubagentRow | undefined;

  protected abstract subagentAgentId(payload: Record<string, unknown>, event: SessionEvent): string;

  protected abstract stringPayload(payload: Record<string, unknown>, key: string): string | undefined;

  protected abstract mapSubagentStatus(status: string | undefined): SubagentRow["status"];
}

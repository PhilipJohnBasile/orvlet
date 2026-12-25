import type {
  OrvletActiveToolCall,
  OrvletDeliveryKind,
  OrvletPendingPermission,
  OrvletSessionProjection,
  OrvletSessionRuntimeState,
} from "@orvlet/shared";
import type {
  ActiveToolCall,
  BackgroundTaskInfo,
  MessageWithParts,
  PendingPermission,
  SessionEvent,
  SessionProjection,
} from "@orvlet/contracts";
import type { OrvletApp } from "../app/types.js";
import { buildProtocolPermissionOptions, toLegacyPermissionOptionsPolicy } from "./permission-options.js";
import { resolveSessionContextUsage } from "./session-context-usage.js";
import {
  mapGoalVerifications,
  mapGoalVerificationTimeline,
  mapSessionGoal,
} from "./session-goal-history.js";

export function mapSessionProjection(projection: SessionProjection): OrvletSessionProjection {
  return {
    activeToolCalls: projection.activeToolCalls.map(mapActiveToolCall),
    backgroundJobs: projection.backgroundTasks.map(mapBackgroundTask),
    contextUsed: projection.contextUsed,
    contextWindow: projection.contextWindow,
    currentTurnId: projection.currentTurnId ? String(projection.currentTurnId) : undefined,
    lastError: projection.lastError,
    mode: projection.mode,
    pendingPermissions: projection.pendingPermissions.map(mapPendingPermission),
    sessionId: String(projection.id),
    status: projection.status,
    target: mapSessionGoal(projection.target),
    totalTokenCount: projection.totalTokenCount,
    turnCount: projection.turnCount,
  };
}

export function mapRuntimeState(input: {
  activeTurn?: ReturnType<OrvletApp["runtime"]["getActiveTurnInfo"]>;
  deliveryKind?: OrvletDeliveryKind;
  eventSeq: number;
  messages: MessageWithParts[];
  persistedContextUsageBreakdownEvents?: readonly SessionEvent[];
  projection: SessionProjection;
  stateRevision: number;
}): OrvletSessionRuntimeState {
  // projection.currentTurnId The project was finally processed turn, This does not mean that it is still operating.
  // session Recovery/subscribe Take a picture if you fill it back runtime.activeTurnId, will be given idle/complete The task is shown as thinking.
  const activeTurnId = input.activeTurn?.turnId;
  const contextUsage = resolveSessionContextUsage({
    messages: input.messages,
    persistedContextUsageBreakdownEvents: input.persistedContextUsageBreakdownEvents,
    projection: input.projection,
  });
  // Shared runtime schema used activeTurnId/activeTurnKind Expression is in operation turn;
  // mainActive is old UI Finding the field, continue from CLI Write to meet bootstrap Independence build and failure.
  return {
    activeTurnId: activeTurnId ? String(activeTurnId) : undefined,
    activeTurnKind: input.activeTurn?.kind,
    deliveryKind: input.deliveryKind,
    eventSeq: input.eventSeq,
    pendingRequestIds: input.projection.pendingPermissions.map(
      (permission) => permission.requestId ?? permission.toolCallId,
    ),
    ...(contextUsage ? { contextUsage } : {}),
    goalVerifications: mapGoalVerifications(input.projection.targetCompletionVerifications),
    goalVerificationTimeline: mapGoalVerificationTimeline(
      input.projection.targetCompletionVerificationTimeline,
    ),
    stateRevision: input.stateRevision,
  };
}

function mapPendingPermission(permission: PendingPermission): OrvletPendingPermission {
  // display / optionsPolicy Do not intentionally enter legacy v3 and output.
  // The root is not"Expanded schema Only one-way compatibility", but strict schema by packages/shared Enter each table
  // The product: Today orvletPendingPermissionSchema (shared/src/orvlet-protocol/index.ts:1139)and
  // orvletPermissionRequestedEventPayloadSchema (with the document:1536)Changed to optional, and not protected already installed
  // The Old Table, New CLI Once there is v3 With these two fields on the route, the old desk will complete the quick picture resolution failure, and use safeParse
  // silently discard the entire permission.requested event — confirm that the window itself is missing, it is a violation "only permits the pre-view down,"
  // not allowed gate The low". Disconnecting at the source is the only practice to be secure for the version of the disconnect; legacy There is no interface of the cause map.
  // optionsPolicy The effect is still in effect: it is buildProtocolPermissionOptions Cut the input
  // allow_always, Only after cutting options Listed by protocol. Session exempts from confirmation that the same downgrades are to crop:
  // The old table returns response The original text, not to meet the word (see toLegacyPermissionOptionsPolicy).
  return {
    input: permission.input,
    ...(permission.origin ? { origin: permission.origin } : {}),
    options: buildProtocolPermissionOptions({
      ...permission,
      optionsPolicy: toLegacyPermissionOptionsPolicy(permission.optionsPolicy),
    }),
    reason: permission.reason ?? "",
    requestId: permission.requestId ?? permission.toolCallId,
    requestedAt: permission.requestedAt.getTime(),
    riskLevel: permission.riskLevel,
    toolCallId: permission.toolCallId,
    toolName: permission.toolName,
  };
}

function mapActiveToolCall(toolCall: ActiveToolCall): OrvletActiveToolCall {
  return {
    startedAt: toolCall.startedAt?.getTime(),
    status: toolCall.status,
    toolCallId: toolCall.toolCallId,
    toolName: toolCall.toolName,
  };
}

function mapBackgroundTask(task: BackgroundTaskInfo): Record<string, unknown> {
  return { ...task };
}

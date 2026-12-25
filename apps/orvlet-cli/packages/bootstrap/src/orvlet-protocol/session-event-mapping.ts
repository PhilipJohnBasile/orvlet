import {
  orvletApiRetryFromModelNetworkStatusPayload,
  orvletApiRetryFromStreamRecoveryPayload,
  type OrvletDeliveryKind,
  type OrvletSessionEvent,
} from "@orvlet/shared";
import {
  SessionEventType,
  type PendingPermission,
  type SessionEvent,
} from "@orvlet/contracts";
import { buildProtocolPermissionOptions, toLegacyPermissionOptionsPolicy } from "./permission-options.js";
import { asRecord, stringValue } from "./session-mapper-values.js";

export function mapSessionEvent(
  event: SessionEvent,
  deliveryKind?: OrvletDeliveryKind,
  options: { seq?: number } = {},
): OrvletSessionEvent {
  return {
    deliveryKind,
    eventId: String(event.id),
    payload: mapSessionEventPayload(event),
    seq: options.seq ?? event.sequenceNumber,
    sessionId: String(event.sessionId),
    timestamp: event.timestamp.getTime(),
    traceId: String(event.traceId),
    turnId: event.turnId ? String(event.turnId) : undefined,
    type: mapSessionEventType(event.type),
  };
}

export function mapSessionEventForProtocol(
  event: SessionEvent,
  deliveryKind?: OrvletDeliveryKind,
  options: { seq?: number } = {},
): OrvletSessionEvent | null {
  if (!shouldExposeSessionEventToProtocol(event)) {
    return null;
  }
  return mapSessionEvent(event, deliveryKind, options);
}

export function mapSessionEvents(
  events: readonly SessionEvent[],
  deliveryKind?: OrvletDeliveryKind,
): OrvletSessionEvent[] {
  return events
    .map((event) => mapSessionEventForProtocol(event, deliveryKind))
    .filter((event): event is OrvletSessionEvent => event !== null);
}

export function shouldExposeSessionEventToProtocol(event: SessionEvent): boolean {
  if (event.type === SessionEventType.StreamingToolLedgerUpdated) {
    // The performance repair: StreamingToolLedgerUpdated is runtime replay The book is often closed/queued/started/committed
    // The stage carries the same complete tool input. UI The agreement is already model.streaming/tool.updated The life cycle,
    // Continuing the interconnection results in a large number of parameters repeatedly full amount of transmitted through the process, and mapper In the end, these internal conditions will not be consumed.
    return false;
  }

  if (event.type === SessionEventType.DynamicWorkflowRunProgress) {
    // The same above seam, the same reason: workflow run the incident is v3 completely compatible — v4 there is authority projection
    // (workflowRuns The state key, v3 mapper Not to consume these internal states, continue to reveal just put each nod in place
    // The migration process is repeated.**Attention is different from the front-range characteristics**: The displacement is not to prevent the loss of events
    // The new type will not be v3 Rejected by ( mapSessionEventType of default falling session.updated, The payload
    // is relaxed jsonObjectSchema), It is purely bandwidth and speech clean.
    return false;
  }

  if (event.type !== SessionEventType.ModelStreaming) {
    return true;
  }

  const payload = asRecord(event.payload);
  const kind = stringValue(payload.kind);
  const delta = stringValue(payload.delta);
  // UI After supported tool parameters preview, tool_input_* no longer to be thrown at the agreement borders;
  // otherwise Write/Edit It will be completely invisible in the model thinking phase runtime The fusion delta and control.
  if (kind === "text_delta" || kind === "reasoning_delta") {
    return Boolean(delta);
  }
  return (
    kind === "tool_input_start" ||
    kind === "tool_input_delta" ||
    kind === "tool_input_end" ||
    kind === "tool_call"
  );
}

function mapSessionEventPayload(event: SessionEvent): unknown {
  const payload = event.payload;
  switch (event.type) {
    case SessionEventType.ModelRequest:
      return mapModelRequestPayload(payload);
    case SessionEventType.ModelNetworkStatus:
      return mapModelNetworkStatusPayload(payload);
    case SessionEventType.StreamRecoveryAnchorCreated:
    case SessionEventType.StreamRecoveryStarted:
    case SessionEventType.StreamRecoveryAnchorSelected:
    case SessionEventType.StreamRecoveryRetryStarted:
    case SessionEventType.StreamRecoveryTailDiscarded:
    case SessionEventType.StreamRecoveryBlocked:
      return mapStreamRecoveryPayload(payload);
    case SessionEventType.ToolCallScheduled:
      return { ...(payload as Record<string, unknown>), kind: "scheduled" };
    case SessionEventType.ToolCallStarted:
      return mapToolCallStartedPayload(payload, event.timestamp);
    case SessionEventType.ToolCallProgress:
      return { ...(payload as Record<string, unknown>), kind: "progress" };
    case SessionEventType.ToolCallResult:
      return { ...(payload as Record<string, unknown>), kind: "result" };
    case SessionEventType.ToolCallError:
      return { ...(payload as Record<string, unknown>), kind: "error" };
    case SessionEventType.ToolBatchComplete:
      return { ...(payload as Record<string, unknown>), kind: "batch" };
    case SessionEventType.PermissionRequested:
      return mapPermissionRequestedPayload(payload);
    case SessionEventType.PermissionDenied:
      return mapPermissionDeniedPayload(payload);
    default:
      return payload;
  }
}

function mapPermissionDeniedPayload(payload: unknown): Record<string, unknown> {
  const record = asRecord(payload);
  return {
    ...record,
    // PermissionDenied Recycled permission.resolved The agreement incident.
    // Depending on the project decision=deny It will only turn the existing tool card into a failure.
    decision: "deny",
  };
}

function mapToolCallStartedPayload(
  payload: unknown,
  eventTimestamp: Date,
): Record<string, unknown> {
  const record = asRecord(payload);
  return {
    ...record,
    // ToolCallStarted of startedAt from runtime Date The subject; the agreement must be under the process
    // Stability JSON Values, otherwise receiving side strict schema sets started The incident is considered to be ineffective.
    startedAt: protocolInstantValue(record.startedAt) ?? eventTimestamp.getTime(),
    kind: "started",
  };
}

function protocolInstantValue(value: unknown): number | string | undefined {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    return value;
  }
  return undefined;
}

function mapModelRequestPayload(payload: unknown): Record<string, unknown> {
  const record = asRecord(payload);
  const messages = Array.isArray(record.messages) ? record.messages : [];
  const result: Record<string, unknown> = {
    messageCount: messages.length,
  };
  for (const key of [
    "providerId",
    "modelId",
    "temperature",
    "maxTokens",
    "toolCount",
    "iteration",
  ]) {
    if (record[key] !== undefined) {
      result[key] = record[key];
    }
  }
  // model_request of messages It is the full version of the model, only for use core Internal tracking .
  // Previously filmed session.updated Then the full amount of the above text will be pushed again and again to the desktop, the more tool round the bigger single pack.
  return result;
}

function mapModelNetworkStatusPayload(payload: unknown): Record<string, unknown> {
  const record = asRecord(payload);
  const apiRetry = orvletApiRetryFromModelNetworkStatusPayload(record);
  if (apiRetry === undefined) {
    return record;
  }
  const meta = asRecord(record._meta);
  const orvletMeta = asRecord(meta.orvlet);
  return {
    ...record,
    _meta: {
      ...meta,
      orvlet: {
        ...orvletMeta,
        // The network retry is the model ’s request running state and is not part of a persistence message.
        // passed here app Private have meta exposed to the old task The project, app Write again host runtime snapshot.
        apiRetry,
      },
    },
  };
}

function mapStreamRecoveryPayload(payload: unknown): Record<string, unknown> {
  const record = asRecord(payload);
  const apiRetry = orvletApiRetryFromStreamRecoveryPayload(record);
  if (apiRetry === undefined) {
    return record;
  }
  const meta = asRecord(record._meta);
  const orvletMeta = asRecord(meta.orvlet);
  return {
    ...record,
    _meta: {
      ...meta,
      orvlet: {
        ...orvletMeta,
        // streamRecovery.updated It is SSE The core progress of the break-flow recovery.
        // Before only following model_request_started Supplemented meta, UI The number of re-examinations will not be displayed when the incident is missed.
        apiRetry,
      },
    },
  };
}

function mapPermissionRequestedPayload(payload: unknown): Record<string, unknown> {
  // same mapPendingPermission: This is payload is the whole spread Out, the new field must be clearly dismantled here
  // Remove it, otherwise it will go directly strict of orvletPermissionRequestedEventPayloadSchema.
  // browserSiteOrigin feeds the v4-only per-task browser site option; legacy v3 never sees it.
  const {
    browserSiteOrigin: _browserSiteOrigin,
    display: _display,
    optionsPolicy,
    ...record
  } = asRecord(payload);
  const toolName = stringValue(record.toolName) ?? "unknown";
  return {
    ...record,
    options: buildProtocolPermissionOptions({
      input: record.input,
      suggestedPermissionUpdates: Array.isArray(record.suggestedPermissionUpdates)
        ? (record.suggestedPermissionUpdates as PendingPermission["suggestedPermissionUpdates"])
        : undefined,
      optionsPolicy: toLegacyPermissionOptionsPolicy(optionsPolicy),
      toolName,
    }),
  };
}

function mapSessionEventType(type: SessionEvent["type"]): OrvletSessionEvent["type"] {
  switch (type) {
    case SessionEventType.SessionCreated:
      return "session.created";
    case SessionEventType.SessionResumed:
      return "session.resumed";
    case SessionEventType.SessionTitleUpdated:
      return "session.titleUpdated";
    case SessionEventType.SessionEnded:
      return "session.closed";
    case SessionEventType.TurnStarted:
      return "turn.started";
    case SessionEventType.TurnSteerQueued:
      return "turn.steerQueued";
    case SessionEventType.TurnSteerDrained:
      return "turn.steerDrained";
    case SessionEventType.TurnComplete:
      return "turn.completed";
    case SessionEventType.TurnError:
      return "turn.failed";
    case SessionEventType.UserMessage:
    case SessionEventType.AssistantMessage:
    case SessionEventType.SystemMessage:
      return "message.upserted";
    case SessionEventType.ModelStreaming:
      return "model.streaming";
    case SessionEventType.ToolCallScheduled:
    case SessionEventType.ToolCallStarted:
    case SessionEventType.ToolCallProgress:
    case SessionEventType.ToolCallResult:
    case SessionEventType.ToolCallError:
    case SessionEventType.ToolBatchComplete:
      return "tool.updated";
    case SessionEventType.PermissionRequested:
      return "permission.requested";
    case SessionEventType.PermissionResolved:
    case SessionEventType.PermissionDenied:
      return "permission.resolved";
    case SessionEventType.CheckpointCreated:
      return "checkpoint.created";
    case SessionEventType.RewindTriggered:
      return "rewind.triggered";
    case SessionEventType.StreamRecoveryAnchorCreated:
    case SessionEventType.StreamRecoveryStarted:
    case SessionEventType.StreamRecoveryAnchorSelected:
    case SessionEventType.StreamRecoveryRetryStarted:
    case SessionEventType.StreamRecoveryTailDiscarded:
    case SessionEventType.StreamRecoveryBlocked:
      return "streamRecovery.updated";
    default:
      return "session.updated";
  }
}

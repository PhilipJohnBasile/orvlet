// setTaskFastMode (specs/session-fast-mode.md): the runtime persists the task choice and the
// memory-only event updates the owning v4 session projection.
import { randomUUID } from "node:crypto";
import {
  SessionEventType,
  type EventId,
  type FastModeChangedPayload,
  type TaskServiceTierChangedPayload,
  type TaskServiceTierSelection,
  type SessionEvent,
  type SessionId,
  type TraceId,
} from "@orvlet/contracts";
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost, V4SessionRecordView } from "../types.js";
import { V4CommandNoopError } from "../../v4-gateway.js";

export class V4TaskFastModeUnavailableError extends Error {
  readonly reasonCode = "fault.taskFastMode.unavailable";

  constructor(options?: ErrorOptions) {
    super("Fast mode could not be saved for this task.", options);
  }
}

export class V4TaskServiceTierUnavailableError extends V4TaskFastModeUnavailableError {
  constructor(options?: ErrorOptions) {
    super(options);
    this.message = "Task processing tier could not be saved for this task.";
  }
}

async function setTaskFastMode(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const payload = envelope.payload as CommandPayloadMap["setTaskFastMode"];
  const result = await applyTaskFastModeToRecord(record, payload.enabled);
  if (result.status === "unavailable") throw new V4TaskFastModeUnavailableError();
  if (!result.changed) throw new V4CommandNoopError("proto.alreadyApplied");
  host.logger?.info?.("v4 task fast mode set", {
    sessionId: record.app.sessionId,
    enabled: result.enabled,
  });
  return undefined;
}

async function setTaskServiceTier(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const payload = envelope.payload as CommandPayloadMap["setTaskServiceTier"];
  const result = await applyTaskServiceTierToRecord(record, payload.selection);
  if (result.status === "unavailable") throw new V4TaskServiceTierUnavailableError();
  if (!result.changed) throw new V4CommandNoopError("proto.alreadyApplied");
  host.logger?.info?.("v4 task processing tier set", {
    sessionId: record.app.sessionId,
    selection: result.selection,
  });
  return undefined;
}

/** Apply the setting to one new or existing task and publish its projection event when it changes. */
export async function applyTaskFastModeToRecord(
  record: V4SessionRecordView,
  enabled: boolean,
): Promise<Awaited<ReturnType<V4SessionRecordView["app"]["runtime"]["setTaskFastMode"]>>> {
  const result = await record.app.runtime.setTaskFastMode(enabled);
  if (result.status === "unavailable" || !result.changed) return result;
  const eventPayload: FastModeChangedPayload = { enabled: result.enabled };
  const event: SessionEvent = {
    id: randomUUID() as EventId,
    sessionId: record.app.sessionId as SessionId,
    type: SessionEventType.FastModeChanged,
    timestamp: new Date(),
    traceId: record.traceContext.traceId as TraceId,
    sequenceNumber: 0,
    payload: eventPayload,
  };
  await record.app.runtime.appendEvent(event, record.traceContext);
  return result;
}

/** Apply a task tier through its runtime owner, then publish the projection event. */
export async function applyTaskServiceTierToRecord(
  record: V4SessionRecordView,
  selection: TaskServiceTierSelection,
): Promise<Awaited<ReturnType<V4SessionRecordView["app"]["runtime"]["setTaskServiceTier"]>>> {
  const result = await record.app.runtime.setTaskServiceTier(selection);
  if (result.status === "unavailable" || !result.changed) return result;
  const eventPayload: TaskServiceTierChangedPayload = { selection: result.selection };
  const event: SessionEvent = {
    id: randomUUID() as EventId,
    sessionId: record.app.sessionId as SessionId,
    type: SessionEventType.TaskServiceTierChanged,
    timestamp: new Date(),
    traceId: record.traceContext.traceId as TraceId,
    sequenceNumber: 0,
    payload: eventPayload,
  };
  await record.app.runtime.appendEvent(event, record.traceContext);
  return result;
}

export const taskFastModeHandlers = { setTaskFastMode, setTaskServiceTier };

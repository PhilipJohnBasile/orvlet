// setTaskMemory (specs/instruction-controls.md): the per-task memory switch. The session runtime
// persists the choice as a session entry and applies it from the next model request; the projection
// learns it from the memory-only task_memory_changed event.
import { randomUUID } from "node:crypto";
import {
  SessionEventType,
  type EventId,
  type SessionEvent,
  type SessionId,
  type TaskMemoryChangedPayload,
  type TraceId,
} from "@orvlet/contracts";
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost } from "../types.js";
import { V4CommandNoopError } from "../../v4-gateway.js";

class V4TaskMemoryUnavailableError extends Error {
  readonly reasonCode = "fault.taskMemory.unavailable";
  constructor() {
    super("Memory is not available for this task. Turn memory on in Settings first.");
  }
}

async function setTaskMemory(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const payload = envelope.payload as CommandPayloadMap["setTaskMemory"];
  const result = await record.app.runtime.setTaskMemoryEnabled(payload.enabled);
  if (result.status === "unavailable") throw new V4TaskMemoryUnavailableError();
  if (!result.changed) throw new V4CommandNoopError("proto.alreadyApplied");
  const eventPayload: TaskMemoryChangedPayload = { enabled: result.enabled };
  const event: SessionEvent = {
    id: randomUUID() as EventId,
    sessionId: record.app.sessionId as SessionId,
    type: SessionEventType.TaskMemoryChanged,
    timestamp: new Date(),
    traceId: record.traceContext.traceId as TraceId,
    sequenceNumber: 0,
    payload: eventPayload,
  };
  await record.app.runtime.appendEvent(event, record.traceContext);
  host.logger?.info?.("v4 task memory set", { sessionId: record.app.sessionId, enabled: result.enabled });
  return undefined;
}

export const taskMemoryHandlers = { setTaskMemory };

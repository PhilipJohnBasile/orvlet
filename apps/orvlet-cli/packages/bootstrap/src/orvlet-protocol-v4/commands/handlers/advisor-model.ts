// setAdvisorModel (specs/advisor-model.md): the task's advisor model. The session runtime validates
// the model against its registry, persists the choice as a session entry (upsert) and applies it from
// the next model step; the projection learns it from the memory-only advisor_model_changed event.
import { randomUUID } from "node:crypto";
import {
  SessionEventType,
  type AdvisorModelChangedPayload,
  type EventId,
  type ModelSelection,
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
import type { V4CommandCoreHost } from "../types.js";

class V4AdvisorModelUnavailableError extends Error {
  readonly reasonCode = "fault.advisor.modelUnavailable";
  constructor(label: string) {
    super(`${label} is not a configured, enabled model.`);
  }
}

async function setAdvisorModel(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const payload = envelope.payload as CommandPayloadMap["setAdvisorModel"];
  const selection = payload.modelSelection
    ? ({ providerId: payload.modelSelection.providerId, modelId: payload.modelSelection.modelId } as ModelSelection)
    : null;
  if (selection) await host.ensureProviderAvailable?.(record.app.sessionId, String(selection.providerId));
  const result = await record.app.runtime.setAdvisorModel(selection);
  if (result.status === "unavailable") {
    throw new V4AdvisorModelUnavailableError(`${String(selection?.providerId)}/${String(selection?.modelId)}`);
  }
  const eventPayload: AdvisorModelChangedPayload = {
    modelSelection: result.modelSelection
      ? { providerId: String(result.modelSelection.providerId), modelId: String(result.modelSelection.modelId) }
      : null,
  };
  const event: SessionEvent = {
    id: randomUUID() as EventId,
    sessionId: record.app.sessionId as SessionId,
    type: SessionEventType.AdvisorModelChanged,
    timestamp: new Date(),
    traceId: record.traceContext.traceId as TraceId,
    sequenceNumber: 0,
    payload: eventPayload,
  };
  await record.app.runtime.appendEvent(event, record.traceContext);
  host.logger?.info?.("v4 advisor model set", {
    sessionId: record.app.sessionId,
    advisor: eventPayload.modelSelection
      ? `${eventPayload.modelSelection.providerId}/${eventPayload.modelSelection.modelId}`
      : "off",
  });
  return undefined;
}

export const advisorModelHandlers = { setAdvisorModel };

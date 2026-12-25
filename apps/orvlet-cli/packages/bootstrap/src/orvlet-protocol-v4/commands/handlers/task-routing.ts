// setTaskRouting (specs/model-routing-and-review-loops.md): the task's model routing and review
// loops. The session runtime validates every model against its registry, persists the setting as a
// session entry (upsert) and applies it from the next model step; the projection learns it from the
// memory-only task_routing_changed event.
import { randomUUID } from "node:crypto";
import {
  SessionEventType,
  type EventId,
  type SessionEvent,
  type SessionId,
  type TaskRoutingChangedPayload,
  type TraceId,
} from "@orvlet/contracts";
import type { CommandEnvelope, CommandPayloadMap, CommandResult } from "@orvlet/shared/orvlet-protocol-v4";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost } from "../types.js";

class V4TaskRoutingModelUnavailableError extends Error {
  readonly reasonCode = "fault.taskRouting.modelUnavailable";
  constructor(label: string) {
    super(`${label} is not a configured, enabled model.`);
  }
}

class V4TaskRoutingNoAdvisorError extends Error {
  readonly reasonCode = "fault.taskRouting.noAdvisor";
  constructor() {
    super("The advisor review needs an advisor model. Choose an advisor in the composer first.");
  }
}

class V4TaskRoutingPromotionRequiredError extends Error {
  readonly reasonCode = "fault.taskRouting.promotionRequired";
  constructor() {
    super("Adaptive routing can choose models only after you review its shadow results and promote it explicitly.");
  }
}

class V4TaskRoutingAdaptiveNoCandidatesError extends Error {
  readonly reasonCode = "fault.taskRouting.adaptiveNoCandidates";
  constructor() {
    super("Adaptive routing needs a lead, planner or handoff model besides the task's own model.");
  }
}

async function setTaskRouting(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const payload = envelope.payload as CommandPayloadMap["setTaskRouting"];
  const routing = payload.routing;
  for (const model of [routing?.lead?.model, routing?.planner?.model, routing?.refusalRetry?.model]) {
    if (model) await host.ensureProviderAvailable?.(record.app.sessionId, model.providerId);
  }
  const result = await record.app.runtime.setTaskRouting(routing);
  if (result.status === "unavailable") {
    throw new V4TaskRoutingModelUnavailableError(`${result.model.providerId}/${result.model.modelId}`);
  }
  if (result.status === "noAdvisor") throw new V4TaskRoutingNoAdvisorError();
  if (result.status === "promotionRequired") throw new V4TaskRoutingPromotionRequiredError();
  if (result.status === "adaptiveNoCandidates") throw new V4TaskRoutingAdaptiveNoCandidatesError();
  const eventPayload: TaskRoutingChangedPayload = { routing: result.routing };
  const event: SessionEvent = {
    id: randomUUID() as EventId,
    sessionId: record.app.sessionId as SessionId,
    type: SessionEventType.TaskRoutingChanged,
    timestamp: new Date(),
    traceId: record.traceContext.traceId as TraceId,
    sequenceNumber: 0,
    payload: eventPayload,
  };
  await record.app.runtime.appendEvent(event, record.traceContext);
  host.logger?.info?.("v4 task routing set", {
    sessionId: record.app.sessionId,
    parts: result.routing ? Object.keys(result.routing).filter((key) => key !== "leadTurnsUsed").join(",") : "off",
  });
  return undefined;
}

export const taskRoutingHandlers = { setTaskRouting };

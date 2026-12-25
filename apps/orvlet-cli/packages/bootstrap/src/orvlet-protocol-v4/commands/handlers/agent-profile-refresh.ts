// refreshAgentProfile (specs/agent-profiles.md, "Live refresh of generation defaults"): the Host re-reads
// the task's profile and applies only its generation defaults from the next model request. No values
// travel in the command, and the task's tools, read-only and memory stay as its snapshot set them.
import { randomUUID } from "node:crypto";
import {
  SessionEventType,
  type AgentProfileDefaultsChangedPayload,
  type EventId,
  type SessionEvent,
  type SessionId,
  type TraceId,
} from "@orvlet/contracts";
import type { CommandEnvelope, CommandResult } from "@orvlet/shared/orvlet-protocol-v4";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost } from "../types.js";
import { V4CommandNoopError } from "../../v4-gateway.js";

async function refreshAgentProfile(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const changed = (await host.refreshAgentProfileDefaults?.(record.app.sessionId)) ?? false;
  if (!changed) throw new V4CommandNoopError("proto.alreadyApplied");
  const payload: AgentProfileDefaultsChangedPayload = {
    generationDefaults: record.app.runtime.getAgentProfileGenerationDefaults() ?? null,
  };
  const event: SessionEvent = {
    id: randomUUID() as EventId,
    sessionId: record.app.sessionId as SessionId,
    type: SessionEventType.AgentProfileDefaultsChanged,
    timestamp: new Date(),
    traceId: record.traceContext.traceId as TraceId,
    sequenceNumber: 0,
    payload,
  };
  await record.app.runtime.appendEvent(event, record.traceContext);
  host.logger?.info?.("v4 agent profile defaults refreshed", { sessionId: record.app.sessionId });
  return undefined;
}

export const agentProfileRefreshHandlers = { refreshAgentProfile };

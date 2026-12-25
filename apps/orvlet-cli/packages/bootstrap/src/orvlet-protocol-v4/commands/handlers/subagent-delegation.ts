// setSubagentDelegation (specs/subagent-delegation-controls.md): the per-task delegation mode. The
// runtime applies it from the task's next model request; it is runtime state and is not persisted,
// so a reopened task starts with the configured default again.
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost } from "../types.js";
import { V4CommandNoopError } from "../../v4-gateway.js";

async function setSubagentDelegation(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const payload = envelope.payload as CommandPayloadMap["setSubagentDelegation"];
  if (record.app.runtime.getSubagentDelegation() === payload.mode) {
    throw new V4CommandNoopError("proto.alreadyApplied");
  }
  record.app.runtime.setSubagentDelegation(payload.mode);
  host.logger?.info?.("v4 subagent delegation set", { sessionId: record.app.sessionId, mode: payload.mode });
  return undefined;
}

export const subagentDelegationHandlers = { setSubagentDelegation };

import { externalAgentSessionOptionsSchema } from "@orvlet/shared/external-agents";
import type { CommandEnvelope, CommandPayloadMap, CommandResult } from "@orvlet/shared/orvlet-protocol-v4";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost } from "../types.js";
async function optionsCommand(host: V4CommandCoreHost, envelope: CommandEnvelope): Promise<CommandResult> {
  const payload = envelope.payload as CommandPayloadMap["discoverExternalAgentOptions"] & Partial<CommandPayloadMap["setExternalAgentOption"]>;
  const record = requireRecord(host, envelope.sessionId);
  if (!record.app.configureExternalAgentOptions) throw new Error("This task does not expose external agent options.");
  let options;
  try { options = await record.app.configureExternalAgentOptions({ agentId: payload.agentId, ...(envelope.type === "setExternalAgentOption" ? { option: { id: payload.optionId!, value: payload.value! } } : {}) });
  } finally { if (record.app.runtime.isSessionPersisted()) record.persistence = "immediate"; }
  return { type: "externalAgentOptions", agentId: payload.agentId, options: externalAgentSessionOptionsSchema.parse(options) };
}
export const externalAgentOptionsHandlers = { discoverExternalAgentOptions: optionsCommand, setExternalAgentOption: optionsCommand };

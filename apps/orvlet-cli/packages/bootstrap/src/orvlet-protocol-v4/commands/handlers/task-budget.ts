// setTaskBudget (specs/multi-ai-chat.md, row 3231): a budget on the task across every AI and child. The runtime saves it as a
// session entry and checks it before new work starts; the task view reads it back.
import type { CommandEnvelope, CommandPayloadMap, CommandResult } from "@orvlet/shared/orvlet-protocol-v4";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost } from "../types.js";

async function setTaskBudget(host: V4CommandCoreHost, envelope: CommandEnvelope): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const payload = envelope.payload as CommandPayloadMap["setTaskBudget"];
  const result = await record.app.runtime.setTaskAiBudget(payload.budget);
  host.logger?.info?.("v4 task budget set", {
    sessionId: record.app.sessionId,
    limits: result.budget ? Object.keys(result.budget).filter((key) => key !== "version").join(",") : "off",
  });
  return undefined;
}

async function setTaskAiSuggestions(host: V4CommandCoreHost, envelope: CommandEnvelope): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const payload = envelope.payload as CommandPayloadMap["setTaskAiSuggestions"];
  await record.app.runtime.setTaskAiSuggestions(payload.enabled);
  host.logger?.info?.("v4 task AI suggestions set", { sessionId: record.app.sessionId, enabled: payload.enabled });
  return undefined;
}

export const taskBudgetHandlers = { setTaskBudget, setTaskAiSuggestions };

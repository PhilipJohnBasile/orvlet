import type { CommandEnvelope, CommandPayloadMap, CommandResult } from "@orvlet/shared/orvlet-protocol-v4";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost } from "../types.js";

function ownedRecord(host: V4CommandCoreHost, envelope: CommandEnvelope) {
  const record = requireRecord(host, envelope.sessionId);
  record.app.runtime.setTurnBriefOwner(async () => {
    if (host.getRecord(record.app.sessionId) !== record) throw new Error("The task owner changed.");
    await host.assertSessionNotDrivenElsewhere?.(record.app.sessionId);
    if (host.getRecord(record.app.sessionId) !== record) throw new Error("The task owner changed.");
  });
  return record;
}
async function setTurnBriefs(host: V4CommandCoreHost, envelope: CommandEnvelope): Promise<CommandResult | undefined> {
  const record = ownedRecord(host, envelope);
  await record.app.runtime.setTurnBriefsEnabled((envelope.payload as CommandPayloadMap["setTurnBriefs"]).enabled);
  return undefined;
}
async function generateTurnBrief(host: V4CommandCoreHost, envelope: CommandEnvelope): Promise<CommandResult | undefined> {
  const record = ownedRecord(host, envelope);
  const { target, modelSource } = envelope.payload as CommandPayloadMap["generateTurnBrief"];
  const resolution = host.resolveRowActionTarget?.(record.app.sessionId, target, "generateTurnBrief");
  if (!resolution?.ok || resolution.row.kind !== "turnHeader" || resolution.row.state === "running" || resolution.row.executionKind === "controlOnly" || !resolution.messageIds?.length) {
    throw new Error("This finished turn is no longer available for a brief.");
  }
  await record.app.runtime.generateTurnBrief(resolution.messageIds, modelSource, resolution.row.state === "completedInterrupted");
  return undefined;
}
async function cancelTurnBrief(host: V4CommandCoreHost, envelope: CommandEnvelope): Promise<CommandResult | undefined> {
  const record = ownedRecord(host, envelope);
  record.app.runtime.cancelTurnBrief((envelope.payload as CommandPayloadMap["cancelTurnBrief"]).attemptId);
  return undefined;
}
export const turnBriefHandlers = { setTurnBriefs, generateTurnBrief, cancelTurnBrief };

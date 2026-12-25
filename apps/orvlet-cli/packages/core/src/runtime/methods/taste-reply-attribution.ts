import { createHash } from "node:crypto";
import { tasteInstructionSnapshotSchema, type TasteReplyAttribution } from "@orvlet/shared";
import { modelMessageContentToText, type ModelInputMessage } from "@orvlet/contracts";
import { sanitizeWorkspaceInstructions } from "../../context/sections/workspace-instructions.js";
import { createPartId } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { AgentRuntimeConfig } from "../types.js";
import type { MessageId, TraceContext } from "../deps.js";

export function externalTasteAttribution(): TasteReplyAttribution {
  return { version: 1, source: "external-agent", instructionHash: createHash("sha256").update("").digest("hex"), preferences: [] };
}

/** Admit only a complete Host contribution present in the actual assembled request. */
export function tasteAttributionForRequest(config: Pick<AgentRuntimeConfig, "tasteInstructionSnapshot" | "subagentContext" | "workspaceInstructions">, messages: readonly ModelInputMessage[]): TasteReplyAttribution | undefined {
  if (config.subagentContext) return undefined;
  const parsed = tasteInstructionSnapshotSchema.safeParse(config.tasteInstructionSnapshot);
  if (!parsed.success) return undefined;
  const snapshot = parsed.data;
  const contribution = snapshot.contributionText;
  const workspace = sanitizeWorkspaceInstructions(config.workspaceInstructions);
  if (snapshot.preferences.length && (!contribution || !workspace.includes(`## Learned style preferences\n${contribution}`) || !messages.some((message) =>
    modelMessageContentToText(message.content).includes(`# Workspace instructions\n${workspace}`)))) return undefined;
  if (!snapshot.preferences.length && contribution) return undefined;
  if (new Set(snapshot.preferences.map((entry) => entry.id)).size !== snapshot.preferences.length ||
      snapshot.preferences.some((entry) => !contribution.includes(`- ${entry.text}`))) return undefined;
  return { version: 1, source: "workspace-instructions", instructionHash: createHash("sha256").update(contribution).digest("hex"), preferences: snapshot.preferences.map((entry) => ({ ...entry })) };
}

export async function persistTasteRequestStart(runtime: AgentRuntimeInternal, messageID: MessageId, trace: TraceContext, messages: readonly ModelInputMessage[]): Promise<TasteReplyAttribution | undefined> {
  const tasteAttribution = tasteAttributionForRequest(runtime.config, messages);
  if (!tasteAttribution) return undefined;
  await runtime.persistPart({ id: createPartId(), sessionID: runtime.sessionId, messageID, type: "step-start", ...(tasteAttribution ? { tasteAttribution } : {}) }, trace);
  return tasteAttribution;
}

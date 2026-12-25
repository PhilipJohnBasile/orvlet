import { orvletWorkspaceUpdateCompactionPreferencesParamsSchema } from "@orvlet/shared";
import { parseParams, type OrvletProtocolAgentServerContext } from "./server-types.js";

/**
 * Host-saved preferences (threshold, strategy; specs/model-context-compaction.md). They change policy
 * only when the runtime next evaluates compaction.
 */
export async function updateCompactionPreferences(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
) {
  const params = parseParams(orvletWorkspaceUpdateCompactionPreferencesParamsSchema, rawParams);
  const percent = params.preferences.thresholdPercent;
  const strategy = params.preferences.strategy;
  const budget = params.preferences.attachmentTokenBudget;
  const handoff = params.preferences.contextHandoffMaxChars;
  const idle = params.preferences.idleCacheCompaction;
  if (idle !== undefined) {
    // Read when a task next becomes idle (specs/prompt-cache-idle.md).
    context.appRuntimePreferences.idleCacheCompaction = idle;
    if (!idle.enabled) for (const record of context.sessions.values()) context.idleCacheCompaction?.clear(record.app.sessionId);
  }
  if (percent !== undefined) context.appRuntimePreferences.autoCompactThresholdPercent = percent;
  if (strategy !== undefined) context.appRuntimePreferences.autoCompactStrategy = strategy;
  if (budget !== undefined) {
    // `null` turns it off for new sessions too; the key stays so older runtime preferences do not win.
    context.appRuntimePreferences.attachmentTokenBudget = budget ?? undefined;
  }
  if (handoff !== undefined) context.appRuntimePreferences.contextHandoffMaxChars = handoff ?? undefined;
  let updatedSessionCount = 0;
  for (const record of context.sessions.values()) {
    if (percent !== undefined) {
      record.app.runtime.setAutoCompactThresholdPercent(percent);
      record.autoCompactThresholdPercent = percent;
    }
    if (strategy !== undefined) {
      record.app.runtime.setAutoCompactStrategy(strategy);
      record.autoCompactStrategy = strategy;
    }
    if (budget !== undefined) {
      record.app.runtime.setAttachmentTokenBudget(budget);
      record.attachmentTokenBudget = budget ?? undefined;
    }
    if (handoff !== undefined) {
      record.app.runtime.setContextHandoffMaxChars(handoff);
      record.contextHandoffMaxChars = handoff ?? undefined;
    }
    updatedSessionCount += 1;
  }
  return {
    workspace: params.workspace,
    ...(percent !== undefined ? { thresholdPercent: percent } : {}),
    ...(strategy !== undefined ? { strategy } : {}),
    ...(budget !== undefined ? { attachmentTokenBudget: budget } : {}),
    ...(handoff !== undefined ? { contextHandoffMaxChars: handoff } : {}),
    ...(idle !== undefined ? { idleCacheCompaction: idle } : {}),
    updatedSessionCount,
  };
}

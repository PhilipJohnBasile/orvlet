import { tryCreateRoleRuntimeModel } from "../helpers/model-role.js";
import { CompactTrigger, getCompactKeptTailBudget, type Model } from "../deps.js";
import {
  estimateCompactPrefixTokens,
  selectCompactEntries,
  selectCompactEntriesForInitialPromptTooLong,
} from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";

const SMALL_WINDOW_COMPACT_MAX_TOKENS = 16_384;

export function selectInitialCompactEntriesForActiveConversation(input: {
  activeEntries: readonly RuntimeMessageEntry[];
  contextWindow?: number;
  initialPromptTooLongCause?: unknown;
  trigger: CompactTrigger;
  useMidConversationSystem?: boolean;
  autoCompactThreshold?: number;
}) {
  const isSmallWindow =
    input.contextWindow !== undefined &&
    Number.isFinite(input.contextWindow) &&
    input.contextWindow > 0 &&
    input.contextWindow <= SMALL_WINDOW_COMPACT_MAX_TOKENS;

  let keptTokenBudget: number | undefined;
  if (input.autoCompactThreshold !== undefined) {
    const baseBudget = getCompactKeptTailBudget(input.autoCompactThreshold);
    if (isSmallWindow) {
      const prefixTokens = estimateCompactPrefixTokens(
        input.activeEntries,
        input.useMidConversationSystem,
      );
      const summaryAndReminderReserve = 700;
      const smallWindowTargetTotal = Math.floor(input.autoCompactThreshold * 0.52);
      keptTokenBudget = Math.max(
        0,
        Math.min(baseBudget, smallWindowTargetTotal - prefixTokens - summaryAndReminderReserve),
      );
    } else {
      keptTokenBudget = baseBudget;
    }
  }

  const baseSelection = selectCompactEntries({
    entries: input.activeEntries,
    trigger: input.trigger,
    ...(keptTokenBudget !== undefined
      ? {
          keptTokenBudget,
          useMidConversationSystem: input.useMidConversationSystem,
        }
      : {}),
  });
  if (input.initialPromptTooLongCause === undefined || isSmallWindow) {
    return baseSelection;
  }

  return (
    selectCompactEntriesForInitialPromptTooLong({
      entries: input.activeEntries,
      promptTooLongCause: input.initialPromptTooLongCause,
      trigger: input.trigger,
      useMidConversationSystem: input.useMidConversationSystem,
    }) ?? baseSelection
  );
}

/**
 * The compaction role default replaces the session model only when it can read the history being
 * summarized: a model with a smaller context window than the session model is skipped.
 */
export function selectCompactionModel(runtime: AgentRuntimeInternal, sessionModel: Model): Model {
  const role = tryCreateRoleRuntimeModel(runtime, "compaction");
  if (!role) return sessionModel;
  const roleWindow = role.model.properties.contextWindow;
  const sessionWindow = sessionModel.properties.contextWindow;
  if (
    typeof roleWindow === "number" &&
    typeof sessionWindow === "number" &&
    roleWindow < sessionWindow
  ) {
    runtime.logger?.warn("Compaction role model has a smaller context window; using the session model", {
      event: "model_role_default.compaction_window_too_small",
      providerId: role.selection.providerId,
      modelId: role.selection.modelId,
      roleContextWindow: roleWindow,
      sessionContextWindow: sessionWindow,
    });
    return sessionModel;
  }
  return role.model;
}

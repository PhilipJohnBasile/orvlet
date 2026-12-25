import type { OrvletSessionContextUsage } from "@orvlet/shared";
import type { SessionUsageSeed } from "../orvlet-protocol-v4/product-projection.js";
import type { CollaborationMode, ModelSelection } from "@orvlet/contracts";
import type { OrvletProtocolSessionRecord } from "./server-types.js";

export function sessionUsageSeedFromRuntimeContextUsage(
  contextUsage: OrvletSessionContextUsage | undefined,
  contextWindowOverride?: number,
): SessionUsageSeed | null {
  if (!contextUsage || contextUsage.used <= 0) {
    return null;
  }
  return {
    contextWindow: {
      usedTokens: contextUsage.used,
      maxTokens: contextWindowOverride ?? null,
      autoCompactThresholdTokens: null,
      ...(contextUsage.cache ? { cache: contextUsage.cache } : {}),
      ...(contextUsage.breakdown ? { breakdown: contextUsage.breakdown } : {}),
    },
  };
}

const STABLE_FORK_MODES = new Set<CollaborationMode>(["plan", "build", "edit", "yolo", "auto"]);

export function stableForkMode(value: string, fallback: CollaborationMode): CollaborationMode {
  return STABLE_FORK_MODES.has(value as CollaborationMode)
    ? (value as CollaborationMode)
    : fallback;
}

export function modelSelectionWithOptionFallback(
  selection: ModelSelection | undefined,
  fallback: ModelSelection | undefined,
): ModelSelection | undefined {
  if (!selection) return fallback && cloneModelSelection(fallback);
  // For compatibility with older forks, messages may lack reasoning; the output budget belongs to a single request, not to the selection.
  const reasoningLevel = selection.options?.reasoningLevel ?? fallback?.options?.reasoningLevel;
  return {
    providerId: selection.providerId,
    modelId: selection.modelId,
    ...(reasoningLevel !== undefined
      ? {
          options: (reasoningLevel !== undefined ? { reasoningLevel } : {}),
        }
      : {}),
  };
}

export function cloneModelSelection(
  selection: ReturnType<OrvletProtocolSessionRecord["app"]["runtime"]["getSessionModelSelection"]>,
): ModelSelection | undefined {
  if (!selection) return undefined;
  return {
    providerId: selection.providerId,
    modelId: selection.modelId,
    ...(selection.options ? { options: { ...selection.options } } : {}),
  };
}

export function advisorModelSeed(
  selection: { providerId: unknown; modelId: unknown } | undefined,
): { providerId: string; modelId: string } | null {
  return selection ? { providerId: String(selection.providerId), modelId: String(selection.modelId) } : null;
}

/** The external agent of a task for the conversation snapshot (specs/external-agents.md). */
export function externalAgentConfigSeed(
  port: {
    binding(): {
      agentId: string;
      title: string;
      executionRole?: "text-only" | "read-only";
      worktree?: { path: string; branch: string };
      idleCompactionMode?: "when-you-return" | "before-cache-expires" | "never";
      lastPromptAt?: number;
      lastTurnEndedAt?: number;
      compactionHandledForPromptAt?: number;
    };
  } | undefined,
): {
  externalAgent?: {
    id: string;
    title: string;
    executionRole?: "text-only" | "read-only";
    worktree?: { path: string; branch: string };
    idleCompactionMode?: "when-you-return" | "before-cache-expires" | "never";
    lastPromptAt?: number;
    lastTurnEndedAt?: number;
    compactionHandledForPromptAt?: number;
  };
} {
  if (!port) return {};
  const binding = port.binding();
  return {
    externalAgent: {
      id: binding.agentId,
        ...(binding.executionRole ? { executionRole: binding.executionRole } : {}),
      title: binding.title,
      ...(binding.worktree ? { worktree: { path: binding.worktree.path, branch: binding.worktree.branch } } : {}),
      ...(binding.idleCompactionMode ? { idleCompactionMode: binding.idleCompactionMode } : {}),
      ...(binding.lastPromptAt ? { lastPromptAt: binding.lastPromptAt } : {}),
      ...(binding.lastTurnEndedAt ? { lastTurnEndedAt: binding.lastTurnEndedAt } : {}),
      ...(binding.compactionHandledForPromptAt
        ? { compactionHandledForPromptAt: binding.compactionHandledForPromptAt }
        : {}),
    },
  };
}

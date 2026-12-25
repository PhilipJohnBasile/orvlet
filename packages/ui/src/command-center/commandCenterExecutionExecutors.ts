// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Filtering and side-effect executors for Command Center model, reasoning-depth, and Orvlet Engine
 * actions (specs/command-palette-actions.md).
 */
import type { IProviderSettingsService } from "@orvlet/services";
import {
  requestComposerModelHandoff,
  requestComposerThoughtHandoff,
} from "@/lib/composerModelHandoff.js";
import type {
  CommandCenterEngineAction,
  CommandCenterExecutionActions,
  CommandCenterModelAction,
  CommandCenterThoughtAction,
} from "@/command-center/commandCenterExecutionActions.js";

function matchesTokens(haystack: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const lower = haystack.toLowerCase();
  return tokens.every((token) => lower.includes(token));
}

export function filterCommandCenterExecutionActions(
  actions: CommandCenterExecutionActions,
  rawQuery: string,
): CommandCenterExecutionActions {
  const tokens = rawQuery.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  if (tokens.length === 0) return actions;

  return {
    models: actions.models.filter((item) =>
      matchesTokens(
        `${item.name} ${item.providerLabel} ${item.reasoningLabel ?? ""} ${item.keywords.join(" ")}`,
        tokens,
      ),
    ),
    thoughts: actions.thoughts.filter((item) =>
      matchesTokens(
        `Reasoning: ${item.label} ${item.modelLabel} ${item.keywords.join(" ")}`,
        tokens,
      ),
    ),
    engine: actions.engine.filter((item) =>
      matchesTokens(
        `${item.kind === "engine-unload" ? "Unload local model" : `Load local model: ${item.modelName}`} ${item.subtitle} ${item.keywords.join(" ")}`,
        tokens,
      ),
    ),
  };
}

export function executeCommandCenterModelAction(params: {
  workspaceKey: string;
  action: CommandCenterModelAction;
}): void {
  requestComposerModelHandoff({
    workspaceKey: params.workspaceKey,
    providerId: params.action.providerId,
    modelId: params.action.modelId,
    label: params.action.name,
    ...(params.action.reasoningLevel ? { reasoningLevel: params.action.reasoningLevel } : {}),
  });
}

export function executeCommandCenterThoughtAction(params: {
  workspaceKey: string;
  action: CommandCenterThoughtAction;
}): void {
  requestComposerThoughtHandoff({
    workspaceKey: params.workspaceKey,
    reasoningLevel: params.action.level,
    label: params.action.label,
  });
}

export type CommandCenterEngineService = Pick<
  IProviderSettingsService,
  "loadOrvletEngineModel" | "unloadOrvletEngineModel"
>;

export async function executeCommandCenterEngineAction(params: {
  service: CommandCenterEngineService;
  action: CommandCenterEngineAction;
  notify: (message: string, options?: { variant?: "warning"; dedupeKey?: string }) => void;
}): Promise<void> {
  const { service, action, notify } = params;
  if (action.kind === "engine-unload") {
    try {
      await service.unloadOrvletEngineModel(action.modelId);
      notify(`Unloaded ${action.modelName} from Orvlet Engine.`, {
        dedupeKey: "command-center-engine",
      });
    } catch (error) {
      notify(
        `Could not unload ${action.modelName}: ${error instanceof Error ? error.message : String(error)}`,
        { variant: "warning", dedupeKey: "command-center-engine" },
      );
    }
    return;
  }

  notify(`Loading ${action.modelName} in Orvlet Engine…`, {
    dedupeKey: "command-center-engine",
  });
  try {
    const next = await service.loadOrvletEngineModel(action.modelId);
    if (next.process === "unavailable" || next.process === "failed") {
      throw new Error(next.detail || "Orvlet Engine could not load the selected model.");
    }
    notify(`Loaded ${action.modelName} in Orvlet Engine.`, {
      dedupeKey: "command-center-engine",
    });
  } catch (error) {
    notify(
      `Could not load ${action.modelName}: ${error instanceof Error ? error.message : String(error)}`,
      { variant: "warning", dedupeKey: "command-center-engine" },
    );
  }
}

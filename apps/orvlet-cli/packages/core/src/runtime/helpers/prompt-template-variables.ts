// Values of the variables in prompt template overrides (specs/prompt-templates.md, "Variables").
// Computed from the task's context snapshot; `session_start` is fixed the first time.

import { basename } from "node:path";
import type { PromptTemplateVariables } from "@orvlet/shared/prompt-templates";
import type { ContextSourceSnapshot, Model } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function localStamp(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function buildPromptTemplateVariables(
  runtime: AgentRuntimeInternal,
  snapshot: ContextSourceSnapshot,
  model: Model | undefined,
): PromptTemplateVariables {
  runtime.promptSessionStartedAt ??= localStamp(new Date(runtime.now()));
  const env = snapshot.envInfo;
  return {
    builtin: {
      workspace: basename(runtime.workspaceRoot) || runtime.workspaceRoot,
      workspace_path: runtime.workspaceRoot,
      git_branch: env.gitBranch?.trim() || "(no branch)",
      ...(snapshot.currentDate ? { date: snapshot.currentDate } : {}),
      session_start: runtime.promptSessionStartedAt,
      os: `${env.platform} ${env.osVersion}`.trim(),
      ...(model ? { model: `${String(model.providerId)}/${String(model.modelId)}` } : {}),
      profile: runtime.config.agentProfile?.name ?? "Default",
    },
    project: { ...runtime.config.promptTemplateVariables },
  };
}

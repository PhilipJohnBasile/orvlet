// Starting a task from a paired device, the window's side (specs/remote-control.md, "Starting tasks
// from a paired device"). Pure: which allowed projects this window has open, and the re-validation
// of a start Main relayed. A task started from a device only ever runs in Ask before changes.
import {
  REMOTE_CONTROL_MAX_MODELS,
  REMOTE_CONTROL_MAX_START_PROJECTS,
  remoteStartTargetProblem,
  sameRemoteStartTarget,
  type RemoteControlStart,
  type RemoteStartModel,
  type RemoteStartTarget,
} from "@orvlet/shared";
import type { AgentManagerProjectInput } from "@/agent-manager/agentManagerModel.js";
import type { ProviderSettingsFormProvider } from "@/lib/providerSettingsFormTypes.js";
import { buildMcpBridgeModels, workspaceKeyOf } from "@/mcp-bridge/mcpBridgeProjection.js";

/** A project as an allowlist entry: its workspace key and whether it is on a remote host. */
export function remoteStartTargetOf(project: AgentManagerProjectInput): RemoteStartTarget {
  return { workspace: workspaceKeyOf(project), remote: Boolean(project.endpointKey) };
}

/**
 * Whether an open project is the allowed target: the same workspace key and remote flag, and for a
 * remote project the same remote identity. A path alone never matches a remote identity.
 */
export function projectMatchesStartTarget(project: AgentManagerProjectInput, target: RemoteStartTarget): boolean {
  if (project.isNoProject) return false;
  const own = remoteStartTargetOf(project);
  if (!sameRemoteStartTarget(own, target)) return false;
  if (target.remote && project.workspaceIdentity?.trim() !== target.workspace) return false;
  return remoteStartTargetProblem(own) === null;
}

/** The allowed projects this window has open, reported to Main with the task list. */
export function buildRemoteStartTargets(
  projects: readonly AgentManagerProjectInput[],
  allowed: readonly RemoteStartTarget[],
): RemoteStartTarget[] {
  const targets: RemoteStartTarget[] = [];
  for (const entry of allowed) {
    if (targets.some((target) => sameRemoteStartTarget(target, entry))) continue;
    if (!projects.some((project) => projectMatchesStartTarget(project, entry))) continue;
    targets.push({ workspace: entry.workspace, remote: entry.remote });
    if (targets.length >= REMOTE_CONTROL_MAX_START_PROJECTS) break;
  }
  return targets;
}

/**
 * The models a new task may use: enabled providers' selectable models (the list "Use Orvlet from
 * other apps" offers), each with the reasoning level a new task needs when the model has levels:
 * its "default" level when it offers one, else the first it lists.
 */
export function buildRemoteStartModels(providers: readonly ProviderSettingsFormProvider[]): RemoteStartModel[] {
  const levels = new Map<string, string>();
  for (const provider of providers) {
    for (const model of provider.models) {
      const config = model.config as { optionSpecs?: { reasoningLevel?: { values?: readonly string[] } | null } | null };
      const values = config.optionSpecs?.reasoningLevel?.values ?? [];
      const level = values.includes("default") ? "default" : values[0];
      if (level) levels.set(`${provider.providerId}\u0000${model.modelId}`, level.slice(0, 64));
    }
  }
  return buildMcpBridgeModels(providers)
    .slice(0, REMOTE_CONTROL_MAX_MODELS)
    .map(({ provider, providerName, model }) => {
      const reasoningLevel = levels.get(`${provider}\u0000${model}`);
      return { provider, providerName, model, ...(reasoningLevel ? { reasoningLevel } : {}) };
    });
}

import { remoteStartFirstInput } from "@orvlet/shared/remote-control-policy/startInput";
export { remoteStartFirstInput } from "@orvlet/shared/remote-control-policy/startInput";

export type RemoteStartDecision =
  | { kind: "refused"; message: string }
  | { kind: "start"; project: AgentManagerProjectInput; firstInput: ReturnType<typeof remoteStartFirstInput> };

/** Re-validates a start against what this window holds now. Pure. */
export function decideRemoteStart(
  start: RemoteControlStart,
  context: {
    allowed: readonly RemoteStartTarget[];
    projects: readonly AgentManagerProjectInput[];
    models: readonly RemoteStartModel[];
  },
): RemoteStartDecision {
  const target = { workspace: start.workspace, remote: start.remote };
  if (!context.allowed.some((entry) => sameRemoteStartTarget(entry, target))) {
    return { kind: "refused", message: "This project does not allow new tasks from paired devices." };
  }
  const project = context.projects.find((candidate) => projectMatchesStartTarget(candidate, target));
  if (!project) return { kind: "refused", message: "Open this project on your Mac first." };
  const chosen = start.model
    ? context.models.find((candidate) => candidate.provider === start.model?.provider && candidate.model === start.model.model)
    : undefined;
  if (start.model && !chosen) return { kind: "refused", message: "That model is not available on your Mac." };
  return { kind: "start", project, firstInput: remoteStartFirstInput(start.prompt, chosen, start.files) };
}

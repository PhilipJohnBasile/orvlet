// Items of the composer's Agent profile menu (specs/agent-profiles.md). Pure functions, testable
// without rendering.
import { DOT_MAIN_AGENT_PROFILE_ID, type AgentSummary, type DotView, type ModelSelection } from "@orvlet/shared";
import {
  customMainAgentProfileId,
  DEFAULT_MAIN_AGENT_PROFILE_ID,
  ORCHESTRATOR_MAIN_AGENT_PROFILE_ID,
  PLANNER_MAIN_AGENT_PROFILE_ID,
  REVIEWER_MAIN_AGENT_PROFILE_ID,
} from "@orvlet/shared/agent-profiles";
import type { ModelSelectionView } from "@orvlet/services";

export interface AgentProfileMenuItem {
  id: string;
  name: string;
  description: string;
  /** The profile's `avatar` frontmatter glyph or initials, when it declares one. */
  avatar?: string;
  /** The profile's identity `color`, for avatar tinting (presentation only). */
  color?: string;
  planOnStart: boolean;
  /** Includes the profile's reasoning effort (`thoughtLevel`) as `options.reasoningLevel`. */
  modelSelection?: ModelSelection;
  /** Where the profile comes from; a project (`workspace`) profile may only lower permissions. */
  scope: "built-in" | "user" | "workspace";
  promptProfile?: "full" | "compact" | "minimal";
  defaultPermissionMode?: "ask" | "edit" | "full";
  /** The profile's `tools` visibility allowlist, when it narrows; read-only display data. */
  tools?: readonly string[];
  /** The profile's hidden tools (`disallowedTools`); read-only display data. */
  disallowedTools?: readonly string[];
}

type FormatMessage = (descriptor: { id: string }, values?: Record<string, string>) => string;

export function builtInAgentProfileItems(formatMessage: FormatMessage): AgentProfileMenuItem[] {
  return [
    {
      id: DEFAULT_MAIN_AGENT_PROFILE_ID,
      name: formatMessage({ id: "agentLayer.profile.default" }),
      description: formatMessage({ id: "agentLayer.profile.default.description" }),
      color: "blue",
      planOnStart: false,
      scope: "built-in",
    },
    {
      id: REVIEWER_MAIN_AGENT_PROFILE_ID,
      name: formatMessage({ id: "agentLayer.profile.reviewer" }),
      description: formatMessage({ id: "agentLayer.profile.reviewer.description" }),
      color: "purple",
      planOnStart: false,
      scope: "built-in",
    },
    {
      id: PLANNER_MAIN_AGENT_PROFILE_ID,
      name: formatMessage({ id: "agentLayer.profile.planner" }),
      description: formatMessage({ id: "agentLayer.profile.planner.description" }),
      color: "cyan",
      planOnStart: true,
      scope: "built-in",
    },
    {
      id: ORCHESTRATOR_MAIN_AGENT_PROFILE_ID,
      name: formatMessage({ id: "agentLayer.profile.orchestrator" }),
      description: formatMessage({ id: "agentLayer.profile.orchestrator.description" }),
      color: "orange",
      planOnStart: false,
      scope: "built-in",
    },
  ];
}

/**
 * The user's dot (specs/dots.md), offered only while it is set up and on. It declares no model or
 * permission mode, so choosing it changes neither.
 */
export function dotAgentProfileItem(view: DotView | null | undefined): AgentProfileMenuItem | null {
  const settings = view?.settings;
  if (!settings?.enabled || view?.error) return null;
  return {
    id: DOT_MAIN_AGENT_PROFILE_ID,
    name: settings.name,
    description: "Your bot: your goals, standards and voice.",
    color: "pink",
    planOnStart: false,
    scope: "built-in",
  };
}

/** Markdown profiles of the project and the user that can run as the main agent. */
export function customAgentProfileItems(agents: readonly AgentSummary[]): AgentProfileMenuItem[] {
  const byName = new Map<string, AgentProfileMenuItem>();
  for (const agent of agents) {
    if (agent.source !== "user" || !agent.enabled) continue;
    if (agent.scope !== "user" && agent.scope !== "workspace") continue;
    // The runtime lets a project file override a user file of the same name.
    const existing = byName.get(agent.name);
    if (existing && agent.scope === "user") continue;
    byName.set(agent.name, {
      id: customMainAgentProfileId(agent.name),
      name: agent.name,
      description: agent.description,
      ...(agent.avatar ? { avatar: agent.avatar } : {}),
      ...(agent.color ? { color: agent.color } : {}),
      planOnStart: agent.permissionMode === "plan",
      ...(agent.modelSelection ? { modelSelection: agent.modelSelection } : {}),
      scope: agent.scope,
      ...(agent.promptProfile ? { promptProfile: agent.promptProfile } : {}),
      ...(agent.defaultPermissionMode ? { defaultPermissionMode: agent.defaultPermissionMode } : {}),
      ...(agent.tools?.length ? { tools: agent.tools } : {}),
      ...(agent.disallowedTools?.length ? { disallowedTools: agent.disallowedTools } : {}),
    });
  }
  return [...byName.values()].sort((left, right) => left.name.localeCompare(right.name));
}

export function isModelConfigured(
  view: ModelSelectionView | null | undefined,
  selection: ModelSelection,
): boolean {
  return Boolean(
    view?.providers
      .find((provider) => provider.providerId === selection.providerId)
      ?.models.some((model) => model.modelId === selection.modelId),
  );
}

/** Whether the configured model offers the reasoning level a profile asks for. */
export function modelOffersReasoningLevel(
  view: ModelSelectionView | null | undefined,
  selection: ModelSelection,
  level: string,
): boolean {
  const model = view?.providers
    .find((provider) => provider.providerId === selection.providerId)
    ?.models.find((candidate) => candidate.modelId === selection.modelId);
  const values = (model?.config as { optionSpecs?: { reasoningLevel?: { values?: readonly string[] } } })
    ?.optionSpecs?.reasoningLevel?.values;
  return Array.isArray(values) && values.includes(level);
}

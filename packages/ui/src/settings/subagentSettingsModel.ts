import type { AgentSummary, BuiltInSubagentName } from "@orvlet/shared";

const BUILT_IN_NAMES: readonly BuiltInSubagentName[] = [
  "general-purpose",
  "Explore",
  "Research",
  "Review",
  "Debug",
];

export function isBuiltInAgent(agent: AgentSummary): boolean {
  return agent.scope === "built-in" || agent.source === "built-in";
}

/** The built-in name Settings can model-override, or null for a user/workspace/plugin agent. */
export function builtInSubagentName(agent: AgentSummary): BuiltInSubagentName | null {
  if (!isBuiltInAgent(agent)) return null;
  return (BUILT_IN_NAMES as readonly string[]).includes(agent.name)
    ? (agent.name as BuiltInSubagentName)
    : null;
}

/** The four specialists plus Explore can be switched off; general-purpose cannot. */
export function builtInToggleable(agent: AgentSummary): boolean {
  return isBuiltInAgent(agent) && agent.name !== "general-purpose";
}

/**
 * Estimated context cost of a plugin (row 1772, specs/plugin-component-inventory.md). Pure: counts
 * what the plugin's definition puts in front of the model in every task, from the component names and
 * descriptions the plugin page already lists. An estimate (about four characters a token), not a bill.
 *
 *  - skills: the name and description of each skill are in every task's skill list;
 *  - agents: the name and description of each agent are in the Agent tool's description;
 *  - commands: the user types them; nothing is in the model's context until one runs;
 *  - hooks: they run outside the model's context;
 *  - MCP and language servers: their tool definitions count once the plugin connects them, which the
 *    definition does not say, so they are reported as a count and not given a number;
 *  - answer-card functions: data a card calls, not text in every task's context.
 */
export type PluginCostComponentKind = "agent" | "command" | "skill" | "hook" | "mcp" | "lsp" | "function";

export interface PluginCostGroup {
  kind: PluginCostComponentKind;
  items: ReadonlyArray<{ name: string; description?: string }>;
}

export interface PluginContextCost {
  /** Estimated tokens added to every task by skills and agents. */
  perTaskTokens: number;
  skillTokens: number;
  agentTokens: number;
  /** MCP and language servers whose tool definitions are counted after they connect. */
  connectedServers: number;
  /** Counts per component kind, for the inventory line. */
  counts: Record<PluginCostComponentKind, number>;
}

function tokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function estimatePluginContextCost(groups: readonly PluginCostGroup[]): PluginContextCost {
  const counts: Record<PluginCostComponentKind, number> = { agent: 0, command: 0, skill: 0, hook: 0, mcp: 0, lsp: 0, function: 0 };
  let skillTokens = 0;
  let agentTokens = 0;
  for (const group of groups) {
    counts[group.kind] += group.items.length;
    for (const item of group.items) {
      const line = `${item.name}: ${item.description ?? ""}`;
      if (group.kind === "skill") skillTokens += tokens(line);
      if (group.kind === "agent") agentTokens += tokens(line);
    }
  }
  return { perTaskTokens: skillTokens + agentTokens, skillTokens, agentTokens, connectedServers: counts.mcp + counts.lsp, counts };
}

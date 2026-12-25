// Per-turn tool withholding (row 2519, specs/turn-tool-withholding.md): for one turn, chosen tools are removed from
// the set offered to the model, and the request inspector lists which tools were withheld and why.
export interface WithholdingRule {
  /** Exact tool name or a prefix ending in `*`. */
  pattern: string;
  reason: string;
}
export interface ToolLike {
  name: string;
}
export interface WithholdingResult<T extends ToolLike> {
  offered: T[];
  withheld: Array<{ name: string; reason: string }>;
}

const matches = (pattern: string, name: string) => (pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : pattern === name);

export function withholdToolsForTurn<T extends ToolLike>(tools: readonly T[], rules: readonly WithholdingRule[]): WithholdingResult<T> {
  const offered: T[] = [];
  const withheld: Array<{ name: string; reason: string }> = [];
  for (const tool of tools) {
    const rule = rules.find((candidate) => matches(candidate.pattern, tool.name));
    if (rule) withheld.push({ name: tool.name, reason: rule.reason });
    else offered.push(tool);
  }
  return { offered, withheld };
}

export function describeWithheld(withheld: ReadonlyArray<{ name: string; reason: string }>): string {
  return withheld.length === 0 ? "No tools were withheld this turn." : `Withheld this turn: ${withheld.map((entry) => `${entry.name} (${entry.reason})`).join(", ")}.`;
}

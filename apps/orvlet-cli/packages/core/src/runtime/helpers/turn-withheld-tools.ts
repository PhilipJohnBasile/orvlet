// Per-turn tool withholding report (row 2519, specs/turn-tool-withholding.md): for the request
// inspector, list the tools that were registered but removed from this turn's offered set, with the
// reason each one was withheld. The offered set itself is built by the turn loop.

export interface WithheldToolReportEntry {
  name: string;
  reason: string;
}

export interface WithheldToolSources {
  /** The turn's own denylist (user choice or a policy/automation input). */
  user?: readonly string[];
  /** Tools of MCP servers the task turned off (specs/composer-controls.md). */
  disabledConnectors?: readonly string[];
  /** Tools a skill loaded in this turn removed (specs/skills.md). */
  skills?: readonly string[];
  /** Tools no automation turn may use (specs/automation.md). */
  automationMutation?: readonly string[];
}

/** Bound of `lastModelRequestRecordSchema.withheldTools`. */
export const WITHHELD_TOOL_REPORT_LIMIT = 64;

const REASONS = {
  user: "Withheld for this turn.",
  disabledConnectors: "Its connector is turned off for this task.",
  skills: "A skill loaded in this turn withheld it.",
  automationMutation: "Automation turns cannot change task definitions.",
} as const;

/**
 * The registered tools the turn withheld, each with the first matching reason. A name that is not
 * registered is skipped: it was never offered, so listing it would misstate the request.
 */
export function describeWithheldToolsForTurn(input: {
  registeredToolNames: readonly string[];
  withheld: ReadonlySet<string> | null | undefined;
  sources: WithheldToolSources;
}): WithheldToolReportEntry[] {
  const withheld = input.withheld;
  if (!withheld || withheld.size === 0) return [];
  const reasonFor = buildReasonLookup(input.sources);
  const report: WithheldToolReportEntry[] = [];
  for (const name of input.registeredToolNames) {
    if (!withheld.has(name)) continue;
    report.push({ name, reason: reasonFor(name) });
    if (report.length >= WITHHELD_TOOL_REPORT_LIMIT) break;
  }
  return report;
}

function buildReasonLookup(sources: WithheldToolSources): (name: string) => string {
  const ordered: ReadonlyArray<readonly [ReadonlySet<string>, string]> = [
    [new Set(sources.user ?? []), REASONS.user],
    [new Set(sources.disabledConnectors ?? []), REASONS.disabledConnectors],
    [new Set(sources.skills ?? []), REASONS.skills],
    [new Set(sources.automationMutation ?? []), REASONS.automationMutation],
  ];
  return (name) => {
    for (const [names, reason] of ordered) if (names.has(name)) return reason;
    // A policy input the loop merged without a named source still removed the tool this turn.
    return REASONS.user;
  };
}

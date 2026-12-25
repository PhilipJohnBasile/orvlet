const SORTED_PROVIDER_TOOL_NAMES = new Set([
  "Agent",
  "AskUserQuestion",
  "Bash",
  "CronCreate",
  "CronDelete",
  "CronList",
  "CronUpdate",
  "Edit",
  "EnterPlanMode",
  "EnterWorktree",
  "ExitPlanMode",
  "ExitWorktree",
  "Glob",
  "Grep",
  "LSP",
  "lsp_code_actions",
  "lsp_definition",
  "lsp_diagnostics",
  "lsp_hover",
  "lsp_references",
  "lsp_rename",
  "lsp_symbols",
  "Monitor",
  "NotebookEdit",
  "Read",
  "ScheduleWakeup",
  "Skill",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskOutput",
  "TaskStop",
  "TaskUpdate",
  "TodoRead",
  "TodoWrite",
  "Calculate",
  "Wait",
  "WebFetch",
  "WebSearch",
  "Workflow",
  "Write",
]);

/**
 * Total, locale-independent name order: locale collation first (matching the reference-tool
 * order and `canonicalizeMcpToolListForCache`), then a code-unit tie-break so names that
 * collate equal (e.g. differing only by case) still order deterministically.
 */
function compareToolNames(left: string, right: string): number {
  const collated = left.localeCompare(right);
  if (collated !== 0) return collated;
  return left < right ? -1 : left > right ? 1 : 0;
}

export function orderProviderVisibleToolContracts<T extends { name: string }>(
  tools: readonly T[],
): T[] {
  const referenceTools: T[] = [];
  const localTools: T[] = [];
  for (const tool of tools) {
    if (SORTED_PROVIDER_TOOL_NAMES.has(tool.name)) {
      referenceTools.push(tool);
    } else {
      localTools.push(tool);
    }
  }

  // Non-reference tools (local, extension and `mcp__<server>__<tool>` tools) are sorted too:
  // registry insertion order depends on registration/reconnect order, and the provider-visible
  // list must be a pure function of the visible tool set so KV prompt-cache prefixes stay
  // stable across MCP reconnects (row 3454, specs/dec-2026-audit-council-upgrades.md).
  return [
    ...referenceTools.sort((left, right) => compareToolNames(left.name, right.name)),
    ...localTools.sort((left, right) => compareToolNames(left.name, right.name)),
  ];
}

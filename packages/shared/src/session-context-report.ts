/**
 * `/context` report logic (specs/context-and-doctor.md), shared by the desktop app and the CLI.
 * Pure: the caller supplies the runtime's measured facts.
 */

/* ---------------------------------------------------------------- /context */

export type ContextReportCategoryId =
  | "system_prompt"
  | "tools"
  | "instructions"
  | "memory"
  | "skills"
  | "conversation";

export interface ContextReportBreakdownItem {
  readonly source: string;
  readonly chars: number;
}

export interface ContextReportInput {
  /** Prompt tokens of the last request, as the provider reported them (or the runtime estimated). */
  readonly usedTokens: number;
  /** Serving context window of the model that handled that request. */
  readonly windowTokens: number;
  readonly autoCompactThresholdTokens?: number | null;
  /** Characters per part of the last request, as the runtime measured them. */
  readonly breakdown?: readonly ContextReportBreakdownItem[];
}

export interface ContextReportCategory {
  readonly id: ContextReportCategoryId;
  readonly label: string;
  readonly tokens: number;
  /** Share of the context window, 0–1. */
  readonly percentOfWindow: number;
}

export interface ContextReport {
  readonly windowTokens: number;
  readonly usedTokens: number;
  readonly freeTokens: number;
  readonly usedPercent: number;
  readonly freePercent: number;
  readonly autoCompactThresholdTokens?: number;
  /** Empty when the runtime reported no breakdown; the used total is still exact. */
  readonly categories: readonly ContextReportCategory[];
}

const CONTEXT_CATEGORY_LABELS: Readonly<Record<ContextReportCategoryId, string>> = {
  system_prompt: "System prompt",
  tools: "Tools",
  instructions: "Instructions",
  memory: "Memory",
  skills: "Skills",
  conversation: "Conversation",
};

const CONTEXT_CATEGORY_ORDER: readonly ContextReportCategoryId[] = [
  "system_prompt",
  "tools",
  "instructions",
  "memory",
  "skills",
  "conversation",
];

/** Maps a runtime breakdown source to the category `/context` shows. */
export function contextReportCategoryOf(source: string): ContextReportCategoryId | undefined {
  switch (source) {
    case "system_prompt":
    case "meta_user_context":
      return "system_prompt";
    case "tool_prompt":
    case "system_tool_schemas":
    case "mcp_tool_schemas":
      return "tools";
    case "instructions":
      return "instructions";
    case "memory":
      return "memory";
    case "skills":
      return "skills";
    case "messages":
      return "conversation";
    default:
      return undefined;
  }
}

/**
 * Splits the used tokens over the categories in proportion to their size in characters. The total
 * is the measured one; only the split is an estimate, and it always adds up to the total.
 */
export function buildContextReport(input: ContextReportInput): ContextReport | undefined {
  const windowTokens = Math.trunc(input.windowTokens);
  const usedTokens = Math.max(0, Math.trunc(input.usedTokens));
  if (!Number.isFinite(windowTokens) || windowTokens <= 0 || !Number.isFinite(usedTokens)) {
    return undefined;
  }
  const chars = new Map<ContextReportCategoryId, number>();
  for (const item of input.breakdown ?? []) {
    const category = contextReportCategoryOf(item.source);
    if (!category || !Number.isFinite(item.chars) || item.chars <= 0) continue;
    chars.set(category, (chars.get(category) ?? 0) + item.chars);
  }
  const totalChars = [...chars.values()].reduce((sum, value) => sum + value, 0);
  const tokens = new Map<ContextReportCategoryId, number>();
  if (totalChars > 0) {
    let assigned = 0;
    for (const id of CONTEXT_CATEGORY_ORDER) {
      const share = Math.floor((usedTokens * (chars.get(id) ?? 0)) / totalChars);
      tokens.set(id, share);
      assigned += share;
    }
    // Rounding remainder goes to the largest part, so the split adds up to the measured total.
    const largest = [...chars.entries()].sort((left, right) => right[1] - left[1])[0]?.[0];
    if (largest) tokens.set(largest, (tokens.get(largest) ?? 0) + (usedTokens - assigned));
  }
  const freeTokens = Math.max(0, windowTokens - usedTokens);
  const threshold = input.autoCompactThresholdTokens;
  return {
    windowTokens,
    usedTokens,
    freeTokens,
    usedPercent: usedTokens / windowTokens,
    freePercent: freeTokens / windowTokens,
    ...(threshold !== undefined && threshold !== null && threshold > 0
      ? { autoCompactThresholdTokens: Math.trunc(threshold) }
      : {}),
    categories:
      totalChars > 0
        ? CONTEXT_CATEGORY_ORDER.map((id) => ({
            id,
            label: CONTEXT_CATEGORY_LABELS[id],
            tokens: tokens.get(id) ?? 0,
            percentOfWindow: (tokens.get(id) ?? 0) / windowTokens,
          }))
        : [],
  };
}

function formatInteger(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function formatPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

export const CONTEXT_REPORT_SPLIT_NOTE =
  "The split by category is estimated from the size of each part of the last request; the total is measured.";

/** Plain-text report for the CLI. */
export function formatContextReport(report: ContextReport, options: { model?: string } = {}): string {
  const rows: Array<[string, number, number]> = [
    ...report.categories.map((category): [string, number, number] => [
      category.label,
      category.tokens,
      category.percentOfWindow,
    ]),
    ["Free", report.freeTokens, report.freePercent],
  ];
  const labelWidth = Math.max(...rows.map(([label]) => label.length));
  const numberWidth = Math.max(...rows.map(([, value]) => formatInteger(value).length));
  const lines = [
    `Context usage${options.model ? ` · ${options.model}` : ""}`,
    `Used ${formatInteger(report.usedTokens)} of ${formatInteger(report.windowTokens)} tokens (${formatPercent(report.usedPercent)})`,
    "",
    ...rows.map(
      ([label, value, percent]) =>
        `  ${label.padEnd(labelWidth)}  ${formatInteger(value).padStart(numberWidth)}  ${formatPercent(percent).padStart(6)}`,
    ),
  ];
  if (report.categories.length === 0) {
    lines.push("", "No breakdown was reported for the last request.");
  } else {
    lines.push("", CONTEXT_REPORT_SPLIT_NOTE);
  }
  if (report.autoCompactThresholdTokens !== undefined) {
    lines.push(`Automatic compaction starts at ${formatInteger(report.autoCompactThresholdTokens)} tokens.`);
  }
  return lines.join("\n");
}

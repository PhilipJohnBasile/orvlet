// Plan completion summary as the pull request body (specs/plan-pr-summary.md). Pure: the form the agent writes
// when its whole plan is done ("## Summary / ## Changes / ## Testing"), its strict validation and the title it
// suggests. Clean-room from the behaviour described by JetBrains ThinkRail; no upstream code.

export const PLAN_SUMMARY_TOOL_NAME = "WritePlanSummary";
export const PLAN_SUMMARY_MAX_CHARS = 16_000;
export const PLAN_SUMMARY_SECTIONS = ["Summary", "Changes", "Testing"] as const;
export type PlanSummarySection = (typeof PLAN_SUMMARY_SECTIONS)[number];

export interface ParsedPlanSummary {
  sections: Record<PlanSummarySection, string>;
  /** Non-empty list items of the Testing section ("- ", "* " or "1. "): one per verified step. */
  testingItems: string[];
}

export type PlanSummaryCheck = { ok: true; summary: ParsedPlanSummary } | { ok: false; error: string };

const HEADING = /^##[ \t]+(.+?)[ \t]*$/u;
const ITEM = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\S/u;

/**
 * Splits the text into its three sections. The headings must be exactly `## Summary`, `## Changes` and
 * `## Testing`, in that order, each at most once, with text before the first heading not allowed, and every
 * section must have content. Code fences are respected so a heading inside one is text.
 */
export function parsePlanSummary(text: string): PlanSummaryCheck {
  if (typeof text !== "string" || !text.trim()) return { ok: false, error: "The summary is empty." };
  if (text.length > PLAN_SUMMARY_MAX_CHARS) return { ok: false, error: `The summary is longer than ${PLAN_SUMMARY_MAX_CHARS} characters.` };
  const found: Array<{ name: string; lines: string[] }> = [];
  let fence = false;
  for (const line of text.replace(/\r\n/gu, "\n").split("\n")) {
    if (/^[ \t]*(```|~~~)/u.test(line)) fence = !fence;
    const heading = fence ? null : HEADING.exec(line);
    if (heading) {
      found.push({ name: heading[1]!, lines: [] });
    } else if (found.length === 0) {
      if (line.trim()) return { ok: false, error: "Start with the heading ## Summary: nothing may come before it." };
    } else {
      found.at(-1)!.lines.push(line);
    }
  }
  const names = found.map((section) => section.name);
  if (names.join("|") !== PLAN_SUMMARY_SECTIONS.join("|")) {
    return { ok: false, error: `Use exactly these headings in this order: ${PLAN_SUMMARY_SECTIONS.map((name) => `## ${name}`).join(", ")}. Found: ${names.length ? names.map((name) => `## ${name}`).join(", ") : "none"}.` };
  }
  const sections = Object.fromEntries(found.map((section) => [section.name, section.lines.join("\n").trim()])) as Record<PlanSummarySection, string>;
  for (const name of PLAN_SUMMARY_SECTIONS) if (!sections[name]) return { ok: false, error: `The ## ${name} section is empty.` };
  const testingItems = sections.Testing.split("\n").filter((line) => ITEM.test(line)).map((line) => line.trim());
  return { ok: true, summary: { sections, testingItems } };
}

/** The tool's validation: the form, and a verification line in Testing for every step of the finished plan. */
export function validatePlanSummary(text: string, options: { stepCount: number }): PlanSummaryCheck {
  const parsed = parsePlanSummary(text);
  if (!parsed.ok) return parsed;
  if (parsed.summary.testingItems.length < options.stepCount) {
    return {
      ok: false,
      error: `## Testing must list the verification of each plan step as a list item: ${options.stepCount} step${options.stepCount === 1 ? "" : "s"}, ${parsed.summary.testingItems.length} item${parsed.summary.testingItems.length === 1 ? "" : "s"} found.`,
    };
  }
  return parsed;
}

/** A pull request title from the summary's first sentence, at most 72 characters. */
export function planSummaryTitle(summary: ParsedPlanSummary): string {
  const first = summary.sections.Summary.split("\n").map((line) => line.trim()).find((line) => line && !line.startsWith("#")) ?? "";
  const text = first.replace(/^[-*+][ \t]+/u, "").replace(/[`*_]/gu, "");
  const sentence = /^(.+?[.!?])(\s|$)/u.exec(text)?.[1] ?? text;
  const clean = sentence.replace(/[.!?]+$/u, "").trim();
  return clean.length <= 72 ? clean : `${clean.slice(0, 71).trimEnd()}…`;
}

/** The newest valid summary among tool rows (oldest first), or null. */
export function findPlanSummary(rows: ReadonlyArray<{ kind?: string; toolName?: string; status?: string; input?: unknown }>): { text: string; summary: ParsedPlanSummary } | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (row.kind !== "toolCall" || row.toolName !== PLAN_SUMMARY_TOOL_NAME || row.status !== "success") continue;
    const text = typeof row.input === "object" && row.input !== null ? (row.input as Record<string, unknown>)["summary"] : undefined;
    if (typeof text !== "string") continue;
    const parsed = parsePlanSummary(text);
    if (parsed.ok) return { text: text.trim(), summary: parsed.summary };
  }
  return null;
}

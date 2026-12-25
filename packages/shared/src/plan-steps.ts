// Structured, editable plans (specs/plan-approval.md, "Structured, editable plans"): the steps of a
// plan are its top-level Markdown checklist items, or, when it has none, its top-level ordered list
// items. The desktop's step editor rewrites the step list in place; the agent seeds the todo list
// from the approved plan's steps. Pure functions shared by the agent and the desktop.

export const PLAN_STEP_MAX_CHARS = 500;
export const PLAN_STEPS_MAX = 50;
/** Response content key of an accepted plan answer carrying the user's edited plan. */
export const PLAN_APPROVAL_EDITED_PLAN_CONTENT_KEY = "editedPlan";
export const PLAN_APPROVAL_EDITED_PLAN_MAX_CHARS = 20_000;

export interface PlanStepLine {
  /** Index of the step's line in the plan (split on "\n"). */
  line: number;
  text: string;
  checked: boolean;
}

const FENCE_RE = /^\s{0,3}(```+|~~~+)/;
const CHECKLIST_RE = /^ {0,3}[-*+]\s+\[([ xX])\]\s+(.*\S)\s*$/;
const ORDERED_RE = /^ {0,3}\d{1,4}[.)]\s+(.*\S)\s*$/;

function clampStep(text: string): string {
  const flat = text.trim();
  return flat.length <= PLAN_STEP_MAX_CHARS ? flat : `${flat.slice(0, PLAN_STEP_MAX_CHARS - 1)}…`;
}

function scan(markdown: string, pattern: RegExp): PlanStepLine[] {
  const steps: PlanStepLine[] = [];
  let fence: string | null = null;
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  for (let index = 0; index < lines.length && steps.length < PLAN_STEPS_MAX; index += 1) {
    const line = lines[index]!;
    const fenceMatch = FENCE_RE.exec(line);
    if (fence) {
      if (fenceMatch && fenceMatch[1]!.startsWith(fence[0]!) && fenceMatch[1]!.length >= fence.length) fence = null;
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1]!;
      continue;
    }
    const match = pattern.exec(line);
    if (!match) continue;
    if (pattern === CHECKLIST_RE) {
      steps.push({ line: index, text: clampStep(match[2]!), checked: match[1] !== " " });
    } else {
      steps.push({ line: index, text: clampStep(match[1]!), checked: false });
    }
  }
  return steps;
}

/** The plan's step lines: checklist items first, else ordered list items. */
export function extractPlanStepLines(markdown: string): PlanStepLine[] {
  const checklist = scan(markdown, CHECKLIST_RE);
  return checklist.length > 0 ? checklist : scan(markdown, ORDERED_RE);
}

/** The plan's step texts (at most 50, each at most 500 characters). */
export function extractPlanSteps(markdown: string): string[] {
  return extractPlanStepLines(markdown).map((step) => step.text);
}

function sanitizeStep(text: string): string {
  return clampStep(text.replace(/[\r\n]+/g, " "));
}

/**
 * Replaces the plan's step list with `steps` as unchecked checklist lines: the lines from the first
 * to the last step are replaced; a plan without steps gets a `## Steps` section at the end. Empty
 * steps are dropped.
 */
export function replacePlanSteps(markdown: string, steps: readonly string[]): string {
  const cleaned = steps.map(sanitizeStep).filter((step) => step.length > 0).slice(0, PLAN_STEPS_MAX);
  const block = cleaned.map((step) => `- [ ] ${step}`);
  const normalized = markdown.replace(/\r\n/g, "\n");
  const existing = extractPlanStepLines(normalized);
  const lines = normalized.split("\n");
  if (existing.length === 0) {
    if (block.length === 0) return normalized;
    const body = normalized.replace(/\s+$/, "");
    return `${body}${body ? "\n\n" : ""}## Steps\n\n${block.join("\n")}\n`;
  }
  const first = existing[0]!.line;
  const last = existing[existing.length - 1]!.line;
  // The last step's indented continuation lines belong to it and are replaced with it.
  let end = last;
  while (end + 1 < lines.length && /^\s{2,}\S/.test(lines[end + 1]!)) end += 1;
  return [...lines.slice(0, first), ...block, ...lines.slice(end + 1)].join("\n");
}

/** Heading before the plan in ExitPlanMode's approved result text. */
export const APPROVED_PLAN_HEADING = "## Approved Plan:\n";
/** Phrase of ExitPlanMode's result text when it seeded the todo list from the plan's steps. */
export const PLAN_STEPS_SEEDED_PHRASE = "steps are now your todo list";

/** The approved plan (the user's edited version when there is one) from ExitPlanMode's result text. */
export function approvedPlanFromExitPlanResult(content: string): string | null {
  const at = content.indexOf(APPROVED_PLAN_HEADING);
  return at < 0 ? null : content.slice(at + APPROVED_PLAN_HEADING.length);
}

/**
 * The steps ExitPlanMode seeded as todos, read back from its result text (the conversation
 * projection turns them into the task's plan state). Null when it seeded none.
 */
export function seededPlanStepsFromExitPlanResult(content: string): string[] | null {
  if (!content.includes(PLAN_STEPS_SEEDED_PHRASE)) return null;
  const at = content.indexOf(APPROVED_PLAN_HEADING);
  if (at < 0) return null;
  const steps = extractPlanSteps(content.slice(at + APPROVED_PLAN_HEADING.length));
  return steps.length > 0 ? steps : null;
}

/** Validates an edited plan from an approval answer; undefined when it must be ignored. */
export function readEditedPlan(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.trim().length === 0 || value.length > PLAN_APPROVAL_EDITED_PLAN_MAX_CHARS) return undefined;
  return value;
}

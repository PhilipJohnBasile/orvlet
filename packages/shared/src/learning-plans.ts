/**
 * Learning and application plans (specs/guided-study.md, "Learning plans"). Pure: the plan file
 * format, edits, the conflict review and the calendar (.ics) export. The Local Host owns the files;
 * nothing here submits an application or writes to a calendar.
 */
import { z } from "zod";

export const PLAN_MAX_ITEMS = 200;
export const PLAN_MAX_GOALS = 20;
export const PLAN_MAX_TARGETS = 20;
export const PLANS_PER_PROJECT_MAX = 20;
export const PLAN_TEXT_MAX_CHARS = 300;
export const PLAN_NOTE_MAX_CHARS = 1_000;
export const PLAN_ITEM_MAX_CORRECTIONS = 10;

export const PLAN_ITEM_KINDS = ["requirement", "deadline", "task", "aid", "fee-waiver", "next-step"] as const;
export type PlanItemKind = (typeof PLAN_ITEM_KINDS)[number];
export const PLAN_ITEM_KIND_LABELS: Record<PlanItemKind, string> = {
  requirement: "Requirement",
  deadline: "Deadline",
  task: "Task",
  aid: "Financial aid",
  "fee-waiver": "Fee waiver",
  "next-step": "Next step",
};
/** How sure the date is: `unavailable` means no date could be found yet. */
export const PLAN_DATE_STATES = ["confirmed", "unverified", "unavailable"] as const;
export type PlanDateState = (typeof PLAN_DATE_STATES)[number];
export const PLAN_ITEM_STATUSES = ["open", "done", "cancelled"] as const;

const ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u;
export const planItemIdSchema = z.string().regex(ID);
export const planIdSchema = z.string().regex(/^plan-[a-z0-9]{8,32}$/u);
const oneLine = (max: number) =>
  z
    .string()
    .transform((value) => value.replace(/[\s\p{Cc}]+/gu, " ").trim())
    .pipe(z.string().min(1).max(max));
const note = z.string().transform((value) => value.replace(/\r\n?/gu, "\n").trim()).pipe(z.string().max(PLAN_NOTE_MAX_CHARS));
/** A calendar date, `YYYY-MM-DD`, that exists. */
export const planDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/u)
  .refine((value) => {
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, "Use a real date as YYYY-MM-DD.");

export const planSourceSchema = z.strictObject({
  label: oneLine(PLAN_TEXT_MAX_CHARS),
  /** An http(s) link or a plain note of where the fact came from; never opened by the planner. */
  reference: z.string().max(500).optional(),
  /** When the user (or the model's source) last checked the fact. */
  checkedOn: planDateSchema,
});
export type PlanSource = z.infer<typeof planSourceSchema>;

/** What the user enters or accepts for an item. */
export const planItemInputSchema = z
  .strictObject({
    id: planItemIdSchema,
    kind: z.enum(PLAN_ITEM_KINDS),
    title: oneLine(PLAN_TEXT_MAX_CHARS),
    target: planItemIdSchema.optional(),
    due: planDateSchema.optional(),
    dateState: z.enum(PLAN_DATE_STATES),
    source: planSourceSchema.optional(),
    dependsOn: z.array(planItemIdSchema).max(10).optional(),
    notes: note.optional(),
  })
  .superRefine((value, context) => {
    if (value.dateState === "unavailable" && value.due !== undefined)
      context.addIssue({ code: "custom", path: ["due"], message: "An unavailable date has no due date." });
    if (value.dateState !== "unavailable" && value.due === undefined)
      context.addIssue({ code: "custom", path: ["due"], message: "Give the date, or mark it unavailable." });
    if (value.dependsOn?.includes(value.id))
      context.addIssue({ code: "custom", path: ["dependsOn"], message: "An item cannot depend on itself." });
  });
export type PlanItemInput = z.infer<typeof planItemInputSchema>;

const correctionSchema = z.strictObject({
  at: z.number().int().positive(),
  field: z.enum(["title", "due", "dateState", "source", "kind", "target", "dependsOn", "notes"]),
  from: z.string().max(PLAN_NOTE_MAX_CHARS),
  to: z.string().max(PLAN_NOTE_MAX_CHARS),
});

const planItemSchema = z.strictObject({
  id: planItemIdSchema,
  kind: z.enum(PLAN_ITEM_KINDS),
  title: z.string().min(1).max(PLAN_TEXT_MAX_CHARS),
  target: planItemIdSchema.optional(),
  due: planDateSchema.optional(),
  dateState: z.enum(PLAN_DATE_STATES),
  source: planSourceSchema.optional(),
  dependsOn: z.array(planItemIdSchema).max(10).optional(),
  notes: z.string().max(PLAN_NOTE_MAX_CHARS).optional(),
  status: z.enum(PLAN_ITEM_STATUSES),
  /** `suggested` items came from a model answer and stay out of the plan's review and export until accepted. */
  origin: z.enum(["user", "suggested"]),
  reviewed: z.boolean(),
  corrections: z.array(correctionSchema).max(PLAN_ITEM_MAX_CORRECTIONS),
  /** Bumped on every change that a calendar would see; the .ics SEQUENCE. */
  revision: z.number().int().min(0),
});
export type PlanItem = z.infer<typeof planItemSchema>;

export const planGoalSchema = z.strictObject({ id: planItemIdSchema, text: oneLine(PLAN_TEXT_MAX_CHARS), done: z.boolean() });
export const planTargetSchema = z.strictObject({ id: planItemIdSchema, name: oneLine(PLAN_TEXT_MAX_CHARS) });

export const planFileSchema = z
  .strictObject({
    version: z.literal(1),
    id: planIdSchema,
    owner: z.strictObject({ workspaceKey: z.string().min(1).max(4_096), workspacePath: z.string().min(1).max(4_096) }),
    title: z.string().min(1).max(PLAN_TEXT_MAX_CHARS),
    goals: z.array(planGoalSchema).max(PLAN_MAX_GOALS),
    targets: z.array(planTargetSchema).max(PLAN_MAX_TARGETS),
    items: z.array(planItemSchema).max(PLAN_MAX_ITEMS),
    /** What the last successful export wrote, by item: the calendar's view of the plan. */
    exported: z.record(planItemIdSchema, z.strictObject({ revision: z.number().int().min(0), due: planDateSchema, status: z.enum(["open", "done", "cancelled"]) })),
    lastExportAt: z.number().int().positive().optional(),
    createdAt: z.number().int().positive(),
    updatedAt: z.number().int().positive(),
  })
  .superRefine((value, context) => {
    const ids = new Set(value.items.map((item) => item.id));
    if (ids.size !== value.items.length) context.addIssue({ code: "custom", path: ["items"], message: "Duplicate item ID." });
    const targets = new Set(value.targets.map((target) => target.id));
    if (value.items.some((item) => item.target !== undefined && !targets.has(item.target)))
      context.addIssue({ code: "custom", path: ["items"], message: "An item names an unknown target." });
  });
export type PlanFile = z.infer<typeof planFileSchema>;

/** A model-suggested plan from a `plan` answer card; every item arrives unreviewed. */
export const planSuggestionSchema = z
  .strictObject({
    targets: z.array(planTargetSchema).max(PLAN_MAX_TARGETS).optional(),
    goals: z.array(oneLine(PLAN_TEXT_MAX_CHARS)).max(PLAN_MAX_GOALS).optional(),
    items: z.array(planItemInputSchema).min(1).max(50),
  })
  .superRefine((value, context) => {
    const targets = new Set((value.targets ?? []).map((target) => target.id));
    const ids = new Set<string>();
    for (const [index, item] of value.items.entries()) {
      if (ids.has(item.id)) context.addIssue({ code: "custom", path: ["items", index, "id"], message: "Duplicate item ID." });
      ids.add(item.id);
      if (item.target !== undefined && !targets.has(item.target))
        context.addIssue({ code: "custom", path: ["items", index, "target"], message: "An item names a target that is not listed." });
    }
  });
export type PlanSuggestion = z.infer<typeof planSuggestionSchema>;

export type PlanIssue =
  | { kind: "conflicting-deadline"; items: string[]; detail: string }
  | { kind: "date-unavailable"; items: string[]; detail: string }
  | { kind: "before-prerequisite"; items: string[]; detail: string }
  | { kind: "missing-prerequisite"; items: string[]; detail: string }
  | { kind: "overdue"; items: string[]; detail: string }
  | { kind: "needs-review"; items: string[]; detail: string }
  | { kind: "stale-source"; items: string[]; detail: string };

const titleKey = (title: string) => title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * The review of a plan: conflicts and gaps stay listed until the user resolves them by correcting,
 * confirming or cancelling items. `today` is the local calendar date (YYYY-MM-DD).
 */
export function reviewPlan(plan: Pick<PlanFile, "items" | "targets">, today: string, staleAfterDays = 180): PlanIssue[] {
  const issues: PlanIssue[] = [];
  const active = plan.items.filter((item) => item.status !== "cancelled" && item.reviewed);
  const byId = new Map(plan.items.map((item) => [item.id, item]));
  const targetName = (id?: string) => plan.targets.find((target) => target.id === id)?.name ?? "No target";
  const groups = new Map<string, PlanItem[]>();
  for (const item of active) {
    if (item.kind !== "deadline" || !item.due) continue;
    const key = `${item.target ?? ""}\u0000${titleKey(item.title)}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  for (const group of groups.values()) {
    const dates = new Set(group.map((item) => item.due));
    if (dates.size > 1)
      issues.push({
        kind: "conflicting-deadline",
        items: group.map((item) => item.id),
        detail: `${targetName(group[0]!.target)}: "${group[0]!.title}" has different dates (${[...dates].sort().join(", ")}). Confirm one and cancel the other.`,
      });
  }
  for (const item of active) {
    if (item.dateState === "unavailable" && item.status === "open")
      issues.push({ kind: "date-unavailable", items: [item.id], detail: `"${item.title}" has no confirmed date yet.` });
    if (item.status === "open" && item.due && item.due < today)
      issues.push({ kind: "overdue", items: [item.id], detail: `"${item.title}" was due ${item.due}.` });
    if (item.source && staleAfterDays > 0) {
      const age = (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${item.source.checkedOn}T00:00:00Z`)) / 86_400_000;
      if (age > staleAfterDays)
        issues.push({ kind: "stale-source", items: [item.id], detail: `"${item.title}" was last checked on ${item.source.checkedOn}; check the source again.` });
    }
    for (const dependency of item.dependsOn ?? []) {
      const before = byId.get(dependency);
      if (!before || before.status === "cancelled") {
        issues.push({ kind: "missing-prerequisite", items: [item.id], detail: `"${item.title}" depends on an item that is missing or cancelled.` });
        continue;
      }
      if (item.due && before.due && item.due < before.due && before.status !== "done")
        issues.push({
          kind: "before-prerequisite",
          items: [item.id, before.id],
          detail: `"${item.title}" (${item.due}) is due before its prerequisite "${before.title}" (${before.due}).`,
        });
    }
  }
  const unreviewed = plan.items.filter((item) => !item.reviewed && item.status !== "cancelled");
  if (unreviewed.length)
    issues.push({ kind: "needs-review", items: unreviewed.map((item) => item.id), detail: `${unreviewed.length} suggested items wait for your review.` });
  return issues;
}

/** Items a calendar export may write: reviewed, dated and not part of an unresolved deadline conflict. */
export function planExportCandidates(plan: PlanFile, today: string): { events: PlanItem[]; held: Array<{ item: PlanItem; reason: string }> } {
  const issues = reviewPlan(plan, today, 0);
  const conflicting = new Set(issues.filter((issue) => issue.kind === "conflicting-deadline").flatMap((issue) => issue.items));
  const events: PlanItem[] = [];
  const held: Array<{ item: PlanItem; reason: string }> = [];
  for (const item of plan.items) {
    const wasExported = Object.hasOwn(plan.exported, item.id);
    if (!item.reviewed) {
      if (item.status !== "cancelled") held.push({ item, reason: "Not reviewed yet" });
      continue;
    }
    if (item.status === "cancelled") {
      // A cancelled item the calendar still shows is sent once more as cancelled, so it is removed.
      if (wasExported && plan.exported[item.id]!.status === "open") events.push(item);
      continue;
    }
    if (item.status === "done") continue;
    if (!item.due) {
      held.push({ item, reason: "No confirmed date" });
      continue;
    }
    if (conflicting.has(item.id)) {
      held.push({ item, reason: "Conflicting deadline" });
      continue;
    }
    events.push(item);
  }
  return { events, held };
}

function icsText(value: string): string {
  return value.replace(/\\/gu, "\\\\").replace(/\n/gu, "\\n").replace(/([,;])/gu, "\\$1");
}

/** Folds a content line at 75 octets (RFC 5545 §3.1). */
function fold(line: string): string {
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 75) return line;
  const parts: string[] = [];
  let current = "";
  let size = 0;
  for (const char of line) {
    const length = new TextEncoder().encode(char).length;
    if (size + length > (parts.length === 0 ? 75 : 74)) {
      parts.push(current);
      current = "";
      size = 0;
    }
    current += char;
    size += length;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

const stamp = (at: number) => new Date(at).toISOString().replace(/[-:]/gu, "").replace(/\.\d{3}/u, "");

/**
 * The .ics text for an explicit export: one all-day VEVENT per candidate with a stable UID, the item's
 * revision as SEQUENCE and STATUS:CANCELLED for items the calendar must drop. The description says
 * what the date rests on and that nothing was submitted.
 */
export function planCalendarText(plan: PlanFile, events: PlanItem[], now: number): string {
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Orvlet//Learning plan//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH"];
  const target = (id?: string) => plan.targets.find((entry) => entry.id === id)?.name;
  for (const item of events) {
    const exported = plan.exported[item.id];
    const due = item.due ?? exported?.due;
    if (!due) continue;
    const next = new Date(`${due}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    const cancelled = item.status === "cancelled";
    const description = [
      `${PLAN_ITEM_KIND_LABELS[item.kind]} in the plan "${plan.title}".`,
      item.dateState === "unverified" ? "The date is not verified yet." : "",
      item.source ? `Source: ${item.source.label}${item.source.reference ? ` (${item.source.reference})` : ""}, checked ${item.source.checkedOn}.` : "No source recorded.",
      "Planning reminder only; Orvlet did not submit anything.",
    ]
      .filter(Boolean)
      .join("\n");
    lines.push(
      "BEGIN:VEVENT",
      `UID:${plan.id}-${item.id}@orvlet.local`,
      `DTSTAMP:${stamp(now)}`,
      `SEQUENCE:${item.revision}`,
      `DTSTART;VALUE=DATE:${due.replace(/-/gu, "")}`,
      `DTEND;VALUE=DATE:${next.toISOString().slice(0, 10).replace(/-/gu, "")}`,
      `SUMMARY:${icsText(`${target(item.target) ? `${target(item.target)}: ` : ""}${item.title}`)}`,
      `DESCRIPTION:${icsText(description)}`,
      `STATUS:${cancelled ? "CANCELLED" : item.dateState === "confirmed" ? "CONFIRMED" : "TENTATIVE"}`,
      "TRANSP:TRANSPARENT",
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return `${lines.map(fold).join("\r\n")}\r\n`;
}

export interface PlanView {
  id: string;
  title: string;
  goals: PlanFile["goals"];
  targets: PlanFile["targets"];
  items: Array<PlanItem & { exportState: "not-exported" | "exported" | "changed-since-export" | "cancel-pending" }>;
  issues: PlanIssue[];
  lastExportAt?: number;
  createdAt: number;
  updatedAt: number;
}

export function planItemExportState(plan: PlanFile, item: PlanItem): PlanView["items"][number]["exportState"] {
  const exported = plan.exported[item.id];
  if (!exported) return "not-exported";
  if (item.status === "cancelled") return exported.status === "open" ? "cancel-pending" : "exported";
  if (item.status === "done") return "exported";
  return exported.revision === item.revision && exported.due === item.due ? "exported" : "changed-since-export";
}

export interface PlanSummary {
  id: string;
  title: string;
  items: number;
  issues: number;
  updatedAt: number;
}

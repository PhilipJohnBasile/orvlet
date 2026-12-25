import { z } from "zod";
import {
  answerComponentBase,
  answerFollowUpPromptIssue,
  answerFollowUpSchema,
  answerId,
  answerLabel,
  evaluateAnswerExpression,
  validateAnswerExpression,
} from "./primitives.js";

// Answer forms and checklists (specs/intelligent-answers.md, "Forms, checklists and explicit local
// actions"). Records are data only: nothing here can submit, call a model or tool, or reach a URL.

export const FORM_TEXT_MAX_CHARS = 500;
export const FORM_TEMPLATE_MAX_PLACEHOLDERS = 16;
export const ANSWER_RESULT_VALUE_MAX_CHARS = 2_000;
export const CHECKLIST_MAX_GROUPS = 8;
/** A stepped range spans at most this many steps, so its grid stays countable and finite. */
export const RANGE_MAX_STEPS = 1_000_000;
/** Most decimals a snapped range value is rounded to and shown with. */
const RANGE_MAX_DECIMALS = 20;

const PLACEHOLDER = /\{([a-zA-Z][a-zA-Z0-9_-]{0,63})\}/gu;
const affix = z.string().max(24).optional();
const selectOption = z.union([
  answerLabel,
  z.strictObject({ label: answerLabel, number: z.number().finite() }),
]);

/** One answer form field; what-if cards reuse it for their numeric inputs. */
export const answerFormFieldSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    id: answerId,
    kind: z.literal("select"),
    label: answerLabel,
    options: z.array(selectOption).min(2).max(12),
    value: answerLabel.optional(),
  }),
  z.strictObject({
    id: answerId,
    kind: z.literal("text"),
    label: answerLabel,
    value: z.string().max(FORM_TEXT_MAX_CHARS).optional(),
    placeholder: z.string().max(120).optional(),
    maxLength: z.number().int().min(1).max(FORM_TEXT_MAX_CHARS).optional(),
    multiline: z.boolean().optional(),
  }),
  z.strictObject({
    id: answerId,
    kind: z.literal("range"),
    label: answerLabel,
    value: z.number().finite(),
    min: z.number().finite(),
    max: z.number().finite(),
    step: z.number().positive().finite().optional(),
  }),
  z.strictObject({
    id: answerId,
    kind: z.literal("toggle"),
    label: answerLabel,
    value: z.boolean().optional(),
  }),
]);

const formOutput = z.strictObject({
  label: answerLabel,
  template: z.string().trim().min(1).max(500).optional(),
  expression: z.unknown().optional(),
  prefix: affix,
  suffix: affix,
  precision: z.number().int().min(0).max(8).optional(),
  when: z.strictObject({ field: answerId, equals: z.union([answerLabel, z.boolean()]) }).optional(),
});

type FormFieldDefinition = z.infer<typeof answerFormFieldSchema>;
type RangeField = Extract<FormFieldDefinition, { kind: "range" }>;
type SelectOption = z.infer<typeof selectOption>;

export function answerOptionLabel(option: SelectOption): string {
  return typeof option === "string" ? option : option.label;
}

/** Range, toggle (1 or 0) and selects whose every option carries a number. */
export function isNumericFormField(field: FormFieldDefinition): boolean {
  if (field.kind === "range" || field.kind === "toggle") return true;
  return field.kind === "select" && field.options.every((option) => typeof option !== "string");
}

export const formComponentSchema = z
  .strictObject({
    ...answerComponentBase,
    type: z.literal("form"),
    fields: z.array(answerFormFieldSchema).min(1).max(12),
    outputs: z.array(formOutput).min(1).max(12),
    followUp: answerFollowUpSchema.optional(),
  })
  .superRefine((value, context) => {
    const issue = (path: Array<string | number>, message: string) =>
      context.addIssue({ code: "custom", path, message });
    const fields = new Map<string, FormFieldDefinition>();
    for (const [index, field] of value.fields.entries()) {
      if (fields.has(field.id)) issue(["fields", index, "id"], "Duplicate field ID.");
      fields.set(field.id, field);
      if (field.kind === "select") {
        const labels = field.options.map(answerOptionLabel);
        if (new Set(labels).size !== labels.length)
          issue(["fields", index, "options"], "Duplicate option label.");
        if (field.value !== undefined && !labels.includes(field.value))
          issue(["fields", index, "value"], "The default must name an option.");
      } else if (field.kind === "text") {
        if ((field.value?.length ?? 0) > (field.maxLength ?? FORM_TEXT_MAX_CHARS))
          issue(["fields", index, "value"], "The default is longer than maxLength.");
      } else if (field.kind === "range") {
        if (!(field.min < field.max && field.value >= field.min && field.value <= field.max))
          issue(["fields", index], "A field's default must be inside its numeric range.");
        else if (field.step && !(rangeStepCount(field.min, field.max, field.step) <= RANGE_MAX_STEPS))
          issue(["fields", index], "A range has at most 1,000,000 steps.");
      }
    }
    const numeric = new Set([...fields.values()].filter(isNumericFormField).map((field) => field.id));
    for (const [index, output] of value.outputs.entries()) {
      const path = ["outputs", index];
      if ((output.template === undefined) === (output.expression === undefined)) {
        issue(path, "An output needs exactly one of template or expression.");
      } else if (output.template !== undefined) {
        const names = [...output.template.matchAll(PLACEHOLDER)].map((match) => match[1]!);
        if (names.length > FORM_TEMPLATE_MAX_PLACEHOLDERS)
          issue([...path, "template"], "A template has at most 16 placeholders.");
        if (names.some((name) => !fields.has(name)))
          issue([...path, "template"], "A placeholder names no field.");
        if (output.precision !== undefined)
          issue([...path, "precision"], "Precision applies only to an expression.");
      } else if (!validateAnswerExpression(output.expression, numeric)) {
        issue(
          [...path, "expression"],
          "Invalid arithmetic operation, numeric field reference or expression limit.",
        );
      }
      if (output.when) {
        const target = fields.get(output.when.field);
        const equals = output.when.equals;
        const valid =
          target?.kind === "toggle"
            ? typeof equals === "boolean"
            : target?.kind === "select" &&
              typeof equals === "string" &&
              target.options.map(answerOptionLabel).includes(equals);
        if (!valid)
          issue(
            [...path, "when"],
            "A condition names a toggle with true or false, or a select with one of its options.",
          );
      }
    }
    const followUpIssue = answerFollowUpPromptIssue(value.followUp?.prompt, new Set(fields.keys()));
    if (followUpIssue) issue(["followUp", "prompt"], followUpIssue);
  });

export const checklistComponentSchema = z
  .strictObject({
    ...answerComponentBase,
    type: z.literal("checklist"),
    items: z
      .array(
        z.strictObject({
          id: answerId,
          label: answerLabel,
          detail: z.string().max(500).optional(),
          group: answerLabel.optional(),
          checked: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(50),
    followUp: answerFollowUpSchema.optional(),
  })
  .superRefine((value, context) => {
    const ids = new Set<string>();
    for (const [index, item] of value.items.entries()) {
      if (ids.has(item.id))
        context.addIssue({ code: "custom", path: ["items", index, "id"], message: "Duplicate item ID." });
      ids.add(item.id);
    }
    const groups = new Set(value.items.flatMap((item) => (item.group ? [item.group] : [])));
    if (groups.size > CHECKLIST_MAX_GROUPS)
      context.addIssue({ code: "custom", path: ["items"], message: "A checklist has at most 8 groups." });
    const followUpIssue = answerFollowUpPromptIssue(value.followUp?.prompt, null);
    if (followUpIssue)
      context.addIssue({ code: "custom", path: ["followUp", "prompt"], message: followUpIssue });
  });

export type FormComponent = z.infer<typeof formComponentSchema>;
export type FormField = FormFieldDefinition;
export type FormValue = string | number | boolean;
export type ChecklistComponent = z.infer<typeof checklistComponentSchema>;
export type ChecklistItem = ChecklistComponent["items"][number];
export interface AnswerResultLine {
  label: string;
  value: string;
  available: boolean;
}
export interface ChecklistGroupProgress {
  name: string | null;
  items: ChecklistItem[];
  done: number;
  total: number;
}

/** Decimal places in the shortest form of a finite number: 2 for 0.25, 12 for 1e-12. */
function decimalPlaces(value: number): number {
  const [mantissa = "", exponent = "0"] = Math.abs(value).toString().split("e");
  return Math.max(0, (mantissa.split(".")[1]?.length ?? 0) - Number(exponent));
}

/** The decimals a stepped range's grid needs: those of `min` and of `step`, at most 20. */
function rangeGridDecimals(min: number, step: number): number {
  return Math.min(RANGE_MAX_DECIMALS, Math.max(decimalPlaces(min), decimalPlaces(step)));
}

/** Whole steps from `min` to `max`; Infinity when the grid is too fine for a double to count. */
function rangeStepCount(min: number, max: number, step: number): number {
  return Math.floor((max - min) / step + 1e-9);
}

/**
 * The value a native slider would hold: on the step grid from `min`, never past `max` and never
 * below `min`, rounded to the grid's decimals so it carries no floating-point residue. A grid too
 * fine to count (the parser refuses those, other callers may not) keeps the in-bounds value.
 */
export function snapRangeValue(field: RangeField, value: number): number | null {
  const { min, max, step } = field;
  if (!Number.isFinite(value) || value < min || value > max) return null;
  if (!step) return value;
  const last = rangeStepCount(min, max, step);
  if (!Number.isFinite(last)) return value;
  const index = Math.min(Math.max(Math.round((value - min) / step), 0), last);
  const snapped = Number((min + index * step).toFixed(rangeGridDecimals(min, step)));
  return Math.min(Math.max(snapped, min), max);
}

export function formatRangeValue(field: RangeField, value: number): string {
  return value.toLocaleString("en-US", {
    maximumFractionDigits: field.step ? rangeGridDecimals(field.min, field.step) : 2,
  });
}

function fieldDefault(field: FormFieldDefinition): FormValue {
  switch (field.kind) {
    case "select":
      return field.value ?? answerOptionLabel(field.options[0]!);
    case "text":
      return field.value ?? "";
    case "range":
      return snapRangeValue(field, field.value) ?? field.min;
    case "toggle":
      return field.value ?? false;
  }
}

function validFieldValue(field: FormFieldDefinition, raw: unknown): FormValue | null {
  switch (field.kind) {
    case "select":
      return typeof raw === "string" && field.options.some((option) => answerOptionLabel(option) === raw)
        ? raw
        : null;
    case "text":
      return typeof raw === "string" ? raw.slice(0, field.maxLength ?? FORM_TEXT_MAX_CHARS) : null;
    case "range":
      return typeof raw === "number" ? snapRangeValue(field, raw) : null;
    case "toggle":
      return typeof raw === "boolean" ? raw : null;
  }
}

/** Current values of these fields, re-validated; anything invalid falls back to its default. */
export function answerFieldValues(
  fields: readonly FormFieldDefinition[],
  stored?: Readonly<Record<string, unknown>>,
): Record<string, FormValue> {
  const values: Record<string, FormValue> = {};
  for (const field of fields) {
    const raw = stored && Object.hasOwn(stored, field.id) ? stored[field.id] : undefined;
    values[field.id] = validFieldValue(field, raw) ?? fieldDefault(field);
  }
  return values;
}

/** Current values, re-validated against the definition; anything invalid falls back to its default. */
export function answerFormValues(
  component: FormComponent,
  stored?: Readonly<Record<string, unknown>>,
): Record<string, FormValue> {
  return answerFieldValues(component.fields, stored);
}

/** The arithmetic value of every numeric field: ranges, toggles as 1 or 0, numbered selects. */
export function answerFieldNumbers(
  fields: readonly FormFieldDefinition[],
  values: Readonly<Record<string, FormValue>>,
): Record<string, number> {
  const numbers: Record<string, number> = {};
  for (const field of fields) {
    const value = values[field.id];
    if (field.kind === "range" && typeof value === "number") numbers[field.id] = value;
    else if (field.kind === "toggle") numbers[field.id] = value === true ? 1 : 0;
    else if (field.kind === "select" && isNumericFormField(field)) {
      const option = field.options.find((candidate) => answerOptionLabel(candidate) === value);
      if (option && typeof option !== "string") numbers[field.id] = option.number;
    }
  }
  return numbers;
}

/** How a validated field value reads in templates and follow-up drafts. */
export function displayFieldValue(field: FormFieldDefinition, value: FormValue): string {
  if (field.kind === "toggle") return value === true ? "Yes" : "No";
  if (field.kind === "range" && typeof value === "number") return formatRangeValue(field, value);
  return String(value).trim();
}

/** Any line break a value may hold: CR LF, CR, LF, VT, FF, U+0085, U+2028 and U+2029. */
const VALUE_LINE_BREAK = /\r\n?|[\n\v\f\u0085\u2028\u2029]/gu;
/** Control characters other than tab and line feed. */
const VALUE_CONTROL = /(?![\t\n])\p{Cc}/gu;

/** Breaks become one line feed and other controls are dropped, so card and copy break alike. */
function normalizeResultValue(value: string): string {
  return value.replace(VALUE_LINE_BREAK, "\n").replace(VALUE_CONTROL, "");
}

function capResultValue(value: string): string {
  return value.length > ANSWER_RESULT_VALUE_MAX_CHARS
    ? `${value.slice(0, ANSWER_RESULT_VALUE_MAX_CHARS - 1)}…`
    : value;
}

/** The derived result for these validated values: shown outputs only, in record order. */
export function answerFormResult(
  component: FormComponent,
  values: Record<string, FormValue>,
): AnswerResultLine[] {
  const fields = new Map(component.fields.map((field) => [field.id, field]));
  const numbers = answerFieldNumbers(component.fields, values);
  const lines: AnswerResultLine[] = [];
  for (const output of component.outputs) {
    if (output.when && values[output.when.field] !== output.when.equals) continue;
    const affixed = (value: string) =>
      capResultValue(normalizeResultValue(`${output.prefix ?? ""}${value}${output.suffix ?? ""}`));
    if (output.template !== undefined) {
      const text = normalizeResultValue(
        output.template.replace(PLACEHOLDER, (match, name: string) => {
          const field = fields.get(name);
          return field ? displayFieldValue(field, values[name]!) : match;
        }),
      ).trim();
      // A blank result is a bare dash: "$—" would read as a price.
      lines.push({ label: output.label, value: text ? affixed(text) : "—", available: true });
      continue;
    }
    const result = evaluateAnswerExpression(output.expression, numbers);
    const precision = output.precision ?? 2;
    lines.push(
      result === null
        ? { label: output.label, value: "Unavailable for these values", available: false }
        : {
            label: output.label,
            value: affixed(
              result.toLocaleString("en-US", {
                maximumFractionDigits: precision,
                minimumFractionDigits: precision,
              }),
            ),
            available: true,
          },
    );
  }
  return lines;
}

/**
 * What Copy result writes: the title, then one `Label: value` line per shown output. A value the
 * card shows on several lines continues on lines indented by two spaces, so every unindented line
 * after the title is exactly one output.
 */
export function answerFormResultText(component: FormComponent, lines: AnswerResultLine[]): string {
  return [
    component.title,
    ...lines.map((line) => `${line.label}: ${line.value.replaceAll("\n", "\n  ")}`),
  ].join("\n");
}

export function answerChecklistChecked(
  component: ChecklistComponent,
  stored?: Readonly<Record<string, unknown>>,
): Record<string, boolean> {
  const checked: Record<string, boolean> = {};
  for (const item of component.items) {
    const raw = stored && Object.hasOwn(stored, item.id) ? stored[item.id] : undefined;
    checked[item.id] = typeof raw === "boolean" ? raw : item.checked === true;
  }
  return checked;
}

/**
 * Overall and per-group counts. Ungrouped items come first, without a heading, in record order;
 * named groups follow in first-appearance order. An ungrouped item written after a group is
 * therefore never shown or copied under that group's heading.
 */
export function answerChecklistProgress(
  component: ChecklistComponent,
  checked: Record<string, boolean>,
): { done: number; total: number; groups: ChecklistGroupProgress[] } {
  const groups = new Map<string | null, ChecklistGroupProgress>();
  for (const item of component.items) {
    const name = item.group ?? null;
    const group = groups.get(name) ?? { name, items: [], done: 0, total: 0 };
    group.items.push(item);
    group.total += 1;
    if (checked[item.id] === true) group.done += 1;
    groups.set(name, group);
  }
  const ungrouped = groups.get(null);
  const list = [
    ...(ungrouped ? [ungrouped] : []),
    ...[...groups.values()].filter((group) => group.name !== null),
  ];
  return {
    done: list.reduce((sum, group) => sum + group.done, 0),
    total: component.items.length,
    groups: list,
  };
}

export function checklistCountText(done: number, total: number): string {
  return `${done} of ${total} done`;
}

/**
 * What Copy checklist writes: the overall count, the ungrouped items, then each group heading with
 * its count after a blank line, and one Markdown task line per item. The parser keeps every title,
 * group and label on one line, so each task line is exactly one item the card shows.
 */
export function answerChecklistText(
  component: ChecklistComponent,
  checked: Record<string, boolean>,
): string {
  const progress = answerChecklistProgress(component, checked);
  const lines = [`${component.title} (${checklistCountText(progress.done, progress.total)})`];
  for (const group of progress.groups) {
    if (group.name !== null) lines.push("", `${group.name} (${checklistCountText(group.done, group.total)})`);
    for (const item of group.items) lines.push(`- [${checked[item.id] === true ? "x" : " "}] ${item.label}`);
  }
  return lines.join("\n");
}

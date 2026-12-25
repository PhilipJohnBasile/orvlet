import { z } from "zod";
import {
  answerFieldNumbers,
  answerFieldValues,
  answerFormFieldSchema,
  answerOptionLabel,
  isNumericFormField,
  type FormField,
  type FormValue,
} from "./form-model.js";
import {
  answerComponentBase,
  answerFollowUpPromptIssue,
  answerFollowUpSchema,
  answerId,
  answerLabel,
  evaluateAnswerExpression,
  validateAnswerExpression,
  type AnswerEvaluationBudget,
} from "./primitives.js";
import { validateWhatIfLinked, whatIfLinkedFields, whatIfLinkedResults } from "./whatif-linked.js";

// Linked what-if charts and bounded simulations (specs/intelligent-answers.md, "Linked what-if
// charts and bounded simulations"). The input values are the card's only state: rows, series,
// metrics and the inspected row are derived from them here, purely and within fixed bounds.

export const WHATIF_MAX_INPUTS = 8;
export const WHATIF_MAX_STEPS = 360;
export const WHATIF_MAX_BAR_STEPS = 60;
export const WHATIF_MAX_STATE = 6;
export const WHATIF_MAX_SERIES = 4;
export const WHATIF_MAX_OUTPUTS = 8;
/** The reserved step name every what-if expression may use. */
export const WHATIF_STEP_NAME = "t";
/** Node evaluations a whole run may spend, across every row and expression. */
export const WHATIF_EVALUATION_BUDGET = 5_000_000;

const numberFormat = {
  prefix: z.string().max(24).optional(),
  suffix: z.string().max(24).optional(),
  precision: z.number().int().min(0).max(8).optional(),
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A calculator-style input (no `kind`) is a range, so a model can reuse the calculator shape.
const whatIfInput = z.preprocess(
  (value) => (isPlainRecord(value) && !Object.hasOwn(value, "kind") ? { ...value, kind: "range" } : value),
  answerFormFieldSchema,
);

export const whatIfComponentSchema = z
  .strictObject({
    ...answerComponentBase,
    type: z.literal("whatif"),
    inputs: z.array(whatIfInput).min(1).max(WHATIF_MAX_INPUTS),
    steps: z.union([z.number().int().min(1).max(WHATIF_MAX_STEPS), answerId]),
    state: z
      .array(
        z.strictObject({
          id: answerId,
          label: answerLabel,
          initial: z.unknown(),
          next: z.unknown(),
          ...numberFormat,
        }),
      )
      .max(WHATIF_MAX_STATE)
      .optional(),
    x: z
      .strictObject({
        label: answerLabel,
        expression: z.unknown().optional(),
        precision: numberFormat.precision,
        /** One name per row (steps + 1) for a categorical axis, for example GDP components. */
        categories: z.array(answerLabel).min(2).max(WHATIF_MAX_STEPS + 1).optional(),
      })
      .optional(),
    yLabel: answerLabel.optional(),
    mark: z.enum(["line", "area", "point", "bar"]).optional(),
    series: z
      .array(z.strictObject({ label: answerLabel, expression: z.unknown(), ...numberFormat }))
      .min(1)
      .max(WHATIF_MAX_SERIES),
    stopWhen: z.strictObject({ value: z.unknown(), below: z.number().finite() }).optional(),
    outputs: z
      .array(z.strictObject({ id: answerId.optional(), label: answerLabel, expression: z.unknown(), ...numberFormat }))
      .max(WHATIF_MAX_OUTPUTS)
      .optional(),
    ...whatIfLinkedFields,
    followUp: answerFollowUpSchema.optional(),
  })
  .superRefine((value, context) => {
    const issue = (path: Array<string | number>, message: string) =>
      context.addIssue({ code: "custom", path, message });
    const inputs = new Map<string, FormField>();
    for (const [index, field] of value.inputs.entries()) {
      if (!isNumericFormField(field)) {
        issue(["inputs", index], "A what-if input is a range, a toggle or a select whose options all carry a number.");
      } else if (field.kind === "range" && !(field.min < field.max && field.value >= field.min && field.value <= field.max)) {
        issue(["inputs", index], "A field's default must be inside its numeric range.");
      } else if (field.kind === "select") {
        const labels = field.options.map(answerOptionLabel);
        if (new Set(labels).size !== labels.length) issue(["inputs", index, "options"], "Duplicate option label.");
        if (field.value !== undefined && !labels.includes(field.value))
          issue(["inputs", index, "value"], "The default must name an option.");
      }
      if (field.id === WHATIF_STEP_NAME) issue(["inputs", index, "id"], 'The name "t" is reserved for the step.');
      else if (inputs.has(field.id)) issue(["inputs", index, "id"], "Duplicate input or state ID.");
      inputs.set(field.id, field);
    }
    const state = new Set<string>();
    for (const [index, variable] of (value.state ?? []).entries()) {
      if (variable.id === WHATIF_STEP_NAME) issue(["state", index, "id"], 'The name "t" is reserved for the step.');
      else if (inputs.has(variable.id) || state.has(variable.id))
        issue(["state", index, "id"], "Duplicate input or state ID.");
      state.add(variable.id);
    }
    if (typeof value.steps === "string") {
      const field = inputs.get(value.steps);
      if (field?.kind !== "range" || field.min < 1 || field.max > WHATIF_MAX_STEPS)
        issue(["steps"], "Steps name a range input whose min is at least 1 and whose max is at most 360.");
    }
    if (value.mark === "bar" && maxSteps(value.steps, inputs) > WHATIF_MAX_BAR_STEPS)
      issue(["mark"], "A bar chart allows at most 60 steps.");
    const inputNames = new Set(inputs.keys());
    const rowNames = new Set([...inputNames, ...state, WHATIF_STEP_NAME]);
    const expression = (path: Array<string | number>, candidate: unknown, names: Set<string>) => {
      if (!validateAnswerExpression(candidate, names))
        issue(path, "Invalid arithmetic operation, name reference or expression limit.");
    };
    for (const [index, variable] of (value.state ?? []).entries()) {
      expression(["state", index, "initial"], variable.initial, inputNames);
      expression(["state", index, "next"], variable.next, rowNames);
    }
    if (value.x?.expression !== undefined) expression(["x", "expression"], value.x.expression, rowNames);
    const labels = new Set<string>();
    for (const [index, series] of value.series.entries()) {
      if (labels.has(series.label)) issue(["series", index, "label"], "Duplicate series label.");
      labels.add(series.label);
      expression(["series", index, "expression"], series.expression, rowNames);
    }
    if (value.stopWhen) expression(["stopWhen", "value"], value.stopWhen.value, rowNames);
    const outputIds = new Set<string>();
    for (const [index, output] of (value.outputs ?? []).entries()) {
      expression(["outputs", index, "expression"], output.expression, rowNames);
      if (output.id === undefined) continue;
      if (output.id === WHATIF_STEP_NAME || rowNames.has(output.id) || outputIds.has(output.id))
        issue(["outputs", index, "id"], "Output IDs are unique and differ from input and state IDs.");
      outputIds.add(output.id);
    }
    validateWhatIfLinked(value, issue, { inputs, rowNames, labels, outputIds, expression });
    const followUpIssue = answerFollowUpPromptIssue(value.followUp?.prompt, inputNames);
    if (followUpIssue) issue(["followUp", "prompt"], followUpIssue);
  });

function maxSteps(steps: number | string, inputs: Map<string, FormField>): number {
  if (typeof steps === "number") return steps;
  const field = inputs.get(steps);
  return field?.kind === "range" ? Math.round(field.max) : WHATIF_MAX_STEPS;
}

export type WhatIfComponent = z.infer<typeof whatIfComponentSchema>;
export interface WhatIfNumberFormat {
  prefix?: string;
  suffix?: string;
  precision?: number;
}
export interface WhatIfRow {
  step: number;
  x: number;
  /** One value per series, in record order; null where the value is not a finite number. */
  series: Array<number | null>;
  state: Record<string, number>;
}
export type WhatIfEnd =
  | { kind: "complete" }
  | { kind: "stopped"; step: number }
  | { kind: "halted"; step: number; label: string };
export interface WhatIfOutputLine {
  id?: string;
  label: string;
  value: string;
  available: boolean;
}
export interface WhatIfSimulation {
  /** The step count the inputs asked for. */
  steps: number;
  rows: WhatIfRow[];
  end: WhatIfEnd;
  outputs: WhatIfOutputLine[];
  /** Notes whose condition holds, with their placeholders filled. */
  notes: string[];
  /** The tone index of every figure part, by part ID. */
  tones: Record<string, number>;
}

/** Current input values, re-validated against the record like form values. */
export function whatIfValues(
  component: WhatIfComponent,
  stored?: Readonly<Record<string, unknown>>,
): Record<string, FormValue> {
  return answerFieldValues(component.inputs, stored);
}

/** Every name an expression refers to. */
export function whatIfExpressionNames(expression: unknown): Set<string> {
  const names = new Set<string>();
  const visit = (part: unknown) => {
    if (typeof part === "string") names.add(part);
    else if (Array.isArray(part)) part.slice(1).forEach(visit);
  };
  visit(expression);
  return names;
}

export function formatWhatIfNumber(value: number, format: WhatIfNumberFormat = {}): string {
  const precision = format.precision ?? 2;
  const text = value.toLocaleString("en-US", {
    maximumFractionDigits: precision,
    minimumFractionDigits: precision,
  });
  return `${format.prefix ?? ""}${text}${format.suffix ?? ""}`;
}

/** The horizontal axis value; whole numbers by default, at most two decimals unless set. */
export function formatWhatIfAxis(component: WhatIfComponent, value: number): string {
  const precision = component.x?.precision;
  return value.toLocaleString("en-US", {
    maximumFractionDigits: precision ?? 2,
    minimumFractionDigits: precision ?? 0,
  });
}

export function whatIfAxisLabel(component: WhatIfComponent): string {
  return component.x?.label ?? "Step";
}

export function whatIfValueLabel(component: WhatIfComponent): string {
  return component.yLabel ?? (component.series.length === 1 ? component.series[0]!.label : "Value");
}

/** Runs the bounded simulation for these validated values: deterministic, no I/O. */
export function simulateWhatIf(
  component: WhatIfComponent,
  values: Readonly<Record<string, FormValue>>,
): WhatIfSimulation {
  const budget: AnswerEvaluationBudget = { remaining: WHATIF_EVALUATION_BUDGET };
  const evaluate = (expression: unknown, names: Record<string, number>) =>
    evaluateAnswerExpression(expression, names, budget);
  const inputs = answerFieldNumbers(component.inputs, values);
  const steps =
    typeof component.steps === "number"
      ? component.steps
      : Math.min(WHATIF_MAX_STEPS, Math.max(1, Math.round(inputs[component.steps] ?? 1)));
  const scope = (state: Readonly<Record<string, number>>, step: number): Record<string, number> => ({
    ...inputs,
    ...state,
    [WHATIF_STEP_NAME]: step,
  });
  const { rows, end } = runWhatIf(component, inputs, steps, scope, evaluate);
  const last = rows.at(-1);
  const runNames = new Set([...(component.state ?? []).map((variable) => variable.id), WHATIF_STEP_NAME]);
  // Outputs, notes and figure tones read the final row; one that needs the run is unavailable when
  // the run halted or has no row.
  const finalValue = (expression: unknown) => {
    const usesRun = [...whatIfExpressionNames(expression)].some((name) => runNames.has(name));
    return usesRun && (end.kind === "halted" || !last)
      ? null
      : evaluate(expression, last ? scope(last.state, last.step) : scope({}, 0));
  };
  const outputs = (component.outputs ?? []).map((output): WhatIfOutputLine => {
    const result = finalValue(output.expression);
    const id = output.id === undefined ? {} : { id: output.id };
    return result === null
      ? { ...id, label: output.label, value: "Unavailable for these values", available: false }
      : { ...id, label: output.label, value: formatWhatIfNumber(result, output), available: true };
  });
  const { notes, tones } = whatIfLinkedResults(component, values, outputs, finalValue);
  return { steps, rows, end, outputs, notes, tones };
}

function runWhatIf(
  component: WhatIfComponent,
  inputs: Readonly<Record<string, number>>,
  steps: number,
  scope: (state: Readonly<Record<string, number>>, step: number) => Record<string, number>,
  evaluateAnswerExpression: (expression: unknown, names: Record<string, number>) => number | null,
): { rows: WhatIfRow[]; end: WhatIfEnd } {
  const rows: WhatIfRow[] = [];
  const variables = component.state ?? [];
  const xExpression: unknown = component.x?.expression ?? WHATIF_STEP_NAME;
  const axisHalt = (step: number): WhatIfEnd => ({ kind: "halted", step, label: whatIfAxisLabel(component) });
  const makeRow = (state: Record<string, number>, step: number): WhatIfRow | null => {
    const names = scope(state, step);
    const x = evaluateAnswerExpression(xExpression, names);
    if (x === null) return null;
    return {
      step,
      x,
      series: component.series.map((series) => evaluateAnswerExpression(series.expression, names)),
      state,
    };
  };
  let state: Record<string, number> = {};
  for (const variable of variables) {
    const initial = evaluateAnswerExpression(variable.initial, inputs);
    if (initial === null) return { rows, end: { kind: "halted", step: 0, label: variable.label } };
    state[variable.id] = initial;
  }
  const first = makeRow(state, 0);
  if (!first) return { rows, end: axisHalt(0) };
  rows.push(first);
  for (let step = 1; step <= steps; step++) {
    // Every variable reads the values of step t - 1 and the new step number; all update together.
    const previous = scope(state, step);
    const next: Record<string, number> = {};
    for (const variable of variables) {
      const value = evaluateAnswerExpression(variable.next, previous);
      if (value === null) return { rows, end: { kind: "halted", step, label: variable.label } };
      next[variable.id] = value;
    }
    state = next;
    const current = makeRow(state, step);
    if (!current) return { rows, end: axisHalt(step) };
    rows.push(current);
    if (component.stopWhen) {
      const value = evaluateAnswerExpression(component.stopWhen.value, scope(state, step));
      if (value === null) return { rows, end: { kind: "halted", step, label: "The stop condition" } };
      if (value < component.stopWhen.below) return { rows, end: { kind: "stopped", step } };
    }
  }
  return { rows, end: { kind: "complete" } };
}

/** The row an Inspect step control shows: the stored row clamped to the run, or the last row. */
export function whatIfInspectedIndex(simulation: WhatIfSimulation, stored: unknown): number {
  const last = simulation.rows.length - 1;
  if (last < 0) return -1;
  return typeof stored === "number" && Number.isInteger(stored) && stored >= 0 ? Math.min(stored, last) : last;
}

/** The category name a row's axis shows, or null for a numeric axis. */
export function whatIfCategory(component: WhatIfComponent, row: WhatIfRow): string | null {
  return component.x?.categories?.[row.step] ?? null;
}

/** How a row's axis value reads: its category name, or the formatted axis number. */
export function whatIfRowAxis(component: WhatIfComponent, row: WhatIfRow): string {
  return whatIfCategory(component, row) ?? formatWhatIfAxis(component, row.x);
}

/** State variables that are not already plotted on their own as a series. */
export function whatIfUnplottedState(component: WhatIfComponent): NonNullable<WhatIfComponent["state"]> {
  const plotted = new Set(
    component.series.flatMap((series) => (typeof series.expression === "string" ? [series.expression] : [])),
  );
  return (component.state ?? []).filter((variable) => !plotted.has(variable.id));
}

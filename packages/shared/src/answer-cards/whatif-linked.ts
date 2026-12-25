import { z } from "zod";
import { answerFieldValues, displayFieldValue, type FormField, type FormValue } from "./form-model.js";
import {
  ANSWER_DIAGRAM_HEIGHT,
  ANSWER_DIAGRAM_WIDTH,
  diagramShapeBounds,
  diagramShapeSchema,
} from "./diagram-model.js";
import { answerId, answerLabel } from "./primitives.js";
import type { WhatIfComponent, WhatIfOutputLine } from "./whatif-model.js";

// Validation of a what-if card's linked extras (specs/intelligent-answers.md, "Linked explanations,
// presets, categories and histograms"): categories, histogram, presets, notes and figure, and
// the notes and figure tones they derive.

export const WHATIF_MAX_PRESETS = 8;
export const WHATIF_MAX_NOTES = 6;
export const WHATIF_MAX_BINS = 40;
export const WHATIF_MAX_FIGURE_PARTS = 12;
export const WHATIF_MAX_TONES = 5;
export const WHATIF_PLACEHOLDER = /\{([a-zA-Z][a-zA-Z0-9_-]{0,63})\}/gu;

/** The linked extras' record fields, spread into the what-if schema. */
export const whatIfLinkedFields = {
  /** Draws a histogram of one series' values over every row instead of plotting it by row. */
  histogram: z
    .strictObject({
      series: answerLabel,
      bins: z.strictObject({
        min: z.number().finite(),
        max: z.number().finite(),
        count: z.number().int().min(2).max(WHATIF_MAX_BINS),
      }),
      precision: z.number().int().min(0).max(8).optional(),
    })
    .optional(),
  /** Named input settings; the one matching the current values is shown as selected. */
  presets: z
    .array(
      z.strictObject({
        label: answerLabel,
        values: z.record(z.string(), z.union([z.number().finite(), z.string(), z.boolean()])),
      }),
    )
    .min(1)
    .max(WHATIF_MAX_PRESETS)
    .optional(),
  /** Explanations shown when their condition holds; `{inputId}` and `{outputId}` insert values. */
  notes: z
    .array(z.strictObject({ text: z.string().trim().min(1).max(500), when: z.unknown().optional() }))
    .max(WHATIF_MAX_NOTES)
    .optional(),
  /** A schematic whose parts take one of the named tones, chosen by an expression per part. */
  figure: z
    .strictObject({
      tones: z.array(answerLabel).min(1).max(WHATIF_MAX_TONES),
      parts: z
        .array(z.strictObject({ id: answerId, label: answerLabel, shape: diagramShapeSchema, tone: z.unknown() }))
        .min(1)
        .max(WHATIF_MAX_FIGURE_PARTS),
    })
    .optional(),
};

type Issue = (path: Array<string | number>, message: string) => void;
type Value = Omit<WhatIfComponent, "outputs"> & { outputs?: Array<{ id?: string }> };

export function validateWhatIfLinked(
  value: Value,
  issue: Issue,
  names: {
    inputs: Map<string, FormField>;
    rowNames: Set<string>;
    labels: Set<string>;
    outputIds: Set<string>;
    expression: (path: Array<string | number>, candidate: unknown, names: Set<string>) => void;
  },
): void {
  const { inputs, rowNames, labels, outputIds, expression } = names;
  const inputNames = new Set(inputs.keys());
  const categories = value.x?.categories;
  if (categories && (typeof value.steps !== "number" || categories.length !== value.steps + 1))
    issue(["x", "categories"], "Categories need a fixed step count and one name per row (steps + 1).");
  if (categories && new Set(categories).size !== categories.length)
    issue(["x", "categories"], "Duplicate category.");
  if (value.histogram) {
    if (!labels.has(value.histogram.series)) issue(["histogram", "series"], "The histogram names one of the series.");
    if (!(value.histogram.bins.min < value.histogram.bins.max))
      issue(["histogram", "bins"], "The bins need min below max.");
    if (categories) issue(["histogram"], "A histogram cannot also have categories.");
  }
  for (const [index, preset] of (value.presets ?? []).entries()) {
    const names = Object.keys(preset.values);
    if (names.length === 0) issue(["presets", index, "values"], "A preset sets at least one input.");
    for (const name of names) {
      const field = inputs.get(name);
      const valid =
        field !== undefined &&
        Object.is(answerFieldValues([field], { [name]: preset.values[name] })[name], preset.values[name]);
      if (!valid) issue(["presets", index, "values", name], "Preset values name inputs and fit them exactly.");
    }
  }
  const noteNames = new Set([...inputNames, ...outputIds]);
  for (const [index, note] of (value.notes ?? []).entries()) {
    if ([...note.text.matchAll(WHATIF_PLACEHOLDER)].some((match) => !noteNames.has(match[1]!)))
      issue(["notes", index, "text"], "A placeholder names no input or output.");
    if (note.when !== undefined) expression(["notes", index, "when"], note.when, rowNames);
  }
  if (value.figure) {
    const parts = new Set<string>();
    for (const [index, part] of value.figure.parts.entries()) {
      if (parts.has(part.id)) issue(["figure", "parts", index, "id"], "Duplicate part ID.");
      parts.add(part.id);
      const bounds = diagramShapeBounds(part.shape);
      if (bounds.left < 8 || bounds.top < 8 || bounds.right > ANSWER_DIAGRAM_WIDTH - 8 || bounds.bottom > ANSWER_DIAGRAM_HEIGHT - 8)
        issue(["figure", "parts", index, "shape"], "Shapes must fit the figure's 8-unit inset.");
      if (part.shape.kind === "line" && bounds.left === bounds.right && bounds.top === bounds.bottom)
        issue(["figure", "parts", index, "shape"], "A line needs distinct endpoints.");
      expression(["figure", "parts", index, "tone"], part.tone, rowNames);
    }
  }
}

/** Notes whose condition holds, with placeholders filled, and every figure part's tone index. */
export function whatIfLinkedResults(
  component: WhatIfComponent,
  values: Readonly<Record<string, FormValue>>,
  outputs: WhatIfOutputLine[],
  finalValue: (expression: unknown) => number | null,
): { notes: string[]; tones: Record<string, number> } {
  const fields = new Map(component.inputs.map((field) => [field.id, field]));
  const outputText = new Map(outputs.flatMap((line) => (line.id ? [[line.id, line.value] as const] : [])));
  const notes = (component.notes ?? []).flatMap((note) => {
    if (note.when !== undefined) {
      const holds = finalValue(note.when);
      if (holds === null || holds === 0) return [];
    }
    return [
      note.text.replace(WHATIF_PLACEHOLDER, (match, name: string) => {
        const field = fields.get(name);
        if (field) return displayFieldValue(field, values[name]!);
        return outputText.get(name) ?? match;
      }),
    ];
  });
  const toneCount = component.figure?.tones.length ?? 0;
  const tones = Object.fromEntries(
    (component.figure?.parts ?? []).map((part) => {
      const value = finalValue(part.tone);
      const index = value === null ? 0 : Math.round(value);
      return [part.id, index >= 0 && index < toneCount ? index : 0];
    }),
  );
  return { notes, tones };
}

/** The preset whose every value matches the current inputs, or null. */
export function whatIfActivePreset(
  component: WhatIfComponent,
  values: Readonly<Record<string, FormValue>>,
): number | null {
  const index = (component.presets ?? []).findIndex((preset) =>
    Object.entries(preset.values).every(([name, value]) => Object.is(values[name], value)),
  );
  return index >= 0 ? index : null;
}

// Weight edits, diffs and receipts for the Weight-Space Programming workspace (ledger row 3016).
// An edit names a tensor and a contiguous column (or row) range; applying it never trains, uses no
// gradients and changes no other byte. The changed fraction is exact over the file's parameter count.
import { z } from "zod";
import { shapeElements, type SafetensorsTensorEntry, type WeightDtype } from "./safetensors.js";

export const WEIGHT_SPACE_MODES = ["read", "fix", "improve", "quantize"] as const;
export type WeightSpaceMode = (typeof WEIGHT_SPACE_MODES)[number];

export const weightSpaceModeSchema = z.enum(WEIGHT_SPACE_MODES);

export const weightEditSchema = z.object({
  tensor: z.string().min(1).max(512),
  op: z.enum(["scale", "zero"]),
  axis: z.enum(["columns", "rows"]).default("columns"),
  from: z.number().int().min(0),
  to: z.number().int().min(0),
  factor: z.number().finite().min(-1000).max(1000).default(1),
}).strict();
export type WeightEdit = z.infer<typeof weightEditSchema>;

export const weightSpaceBudgetSchema = z.object({
  maxForwardPasses: z.number().int().min(1).max(100),
  usedForwardPasses: z.number().int().min(0).max(100),
}).strict();
export type WeightSpaceBudget = z.infer<typeof weightSpaceBudgetSchema>;

export interface WeightEditTarget {
  name: string;
  shape: readonly number[];
  dtype: WeightDtype;
}

export interface NormalizedWeightEdit extends WeightEdit {
  /** Elements changed by this edit. */
  changed: number;
  /** Length of the axis the range indexes. */
  axisLength: number;
}

export class WeightEditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WeightEditError";
  }
}

/**
 * Validates an edit against a tensor and computes the exact number of elements it touches.
 * A 1-D tensor is one row; its columns are its elements and only `axis: "columns"` is accepted.
 */
export function normalizeWeightEdit(edit: WeightEdit, tensor: WeightEditTarget): NormalizedWeightEdit {
  if (edit.tensor !== tensor.name) throw new WeightEditError(`The edit names ${edit.tensor}, not ${tensor.name}.`);
  const dimensions = tensor.shape.length;
  if (dimensions === 0) throw new WeightEditError(`Tensor ${tensor.name} is a scalar and cannot be edited.`);
  if (dimensions === 1 && edit.axis === "rows") throw new WeightEditError(`Tensor ${tensor.name} is one-dimensional; edit its columns.`);
  const axisLength = (edit.axis === "rows" ? tensor.shape[0] : dimensions === 1 ? tensor.shape[0] : tensor.shape[dimensions - 1]) ?? 0;
  if (!Number.isInteger(edit.from) || !Number.isInteger(edit.to) || edit.from < 0 || edit.to <= edit.from || edit.to > axisLength) {
    throw new WeightEditError(`Choose a ${edit.axis === "rows" ? "row" : "column"} range inside 0 to ${axisLength} for ${tensor.name}.`);
  }
  if (edit.op === "scale" && !Number.isFinite(edit.factor)) throw new WeightEditError("The scale factor must be a number.");
  if (edit.op === "scale" && edit.factor < -1000) throw new WeightEditError("The scale factor is too small.");
  if (edit.op === "scale" && edit.factor > 1000) throw new WeightEditError("The scale factor is too large.");
  const other = edit.axis === "rows" ? shapeElements(tensor.shape.slice(1)) : dimensions === 1 ? 1 : shapeElements(tensor.shape.slice(0, -1));
  return { ...edit, factor: edit.op === "zero" ? 1 : edit.factor, axisLength, changed: other * (edit.to - edit.from) };
}

/** The value an edited element takes before dtype rounding. */
export function editedWeightValue(value: number, edit: Pick<WeightEdit, "op" | "factor">): number {
  if (edit.op === "zero") return 0;
  return value * edit.factor;
}

export interface TensorDiff {
  name: string;
  changed: number;
  total: number;
  maxAbsDelta: number;
  l2Delta: number;
}

export interface WeightDiff {
  changedParameters: number;
  totalParameters: number;
  changedFraction: number;
  maxAbsDelta: number;
  l2Delta: number;
  tensors: TensorDiff[];
}

/** Exact element-wise difference of two equal-length float arrays already decoded from the file. */
export function diffWeightValues(base: ArrayLike<number>, edited: ArrayLike<number>): Omit<TensorDiff, "name" | "total"> {
  if (base.length !== edited.length) throw new WeightEditError("The base and edited tensors have different lengths.");
  let changed = 0;
  let maxAbsDelta = 0;
  let l2Delta = 0;
  for (let at = 0; at < base.length; at += 1) {
    const baseValue = base[at] ?? 0;
    const editedValue = edited[at] ?? 0;
    const delta = editedValue - baseValue;
    if (delta !== 0) {
      changed += 1;
      l2Delta += delta * delta;
      if (Math.abs(delta) > maxAbsDelta) maxAbsDelta = Math.abs(delta);
    }
  }
  return { changed, maxAbsDelta, l2Delta: Math.sqrt(l2Delta) };
}

export function combineTensorDiffs(tensors: readonly TensorDiff[], totalParameters: number): WeightDiff {
  let changedParameters = 0;
  let maxAbsDelta = 0;
  let squared = 0;
  for (const tensor of tensors) {
    changedParameters += tensor.changed;
    if (tensor.maxAbsDelta > maxAbsDelta) maxAbsDelta = tensor.maxAbsDelta;
    squared += tensor.l2Delta * tensor.l2Delta;
  }
  return {
    changedParameters,
    totalParameters,
    changedFraction: totalParameters > 0 ? changedParameters / totalParameters : 0,
    maxAbsDelta,
    l2Delta: Math.sqrt(squared),
    tensors: [...tensors],
  };
}

/** `0.016%`, `3.5%`, `100%`: enough digits to see a targeted edit without hiding it in rounding. */
export function formatChangedFraction(fraction: number): string {
  if (!Number.isFinite(fraction) || fraction <= 0) return "0%";
  const percent = fraction * 100;
  if (percent >= 10) return `${percent.toFixed(1).replace(/\.0$/u, "")}%`;
  if (percent >= 0.1) return `${percent.toFixed(2).replace(/0$/u, "")}%`;
  return `${percent.toFixed(3).replace(/0+$/u, "")}%`;
}

export function tensorsOf(entries: Iterable<SafetensorsTensorEntry>): WeightEditTarget[] {
  return [...entries].map(({ name, shape, dtype }) => ({ name, shape, dtype }));
}

/** Stable JSON (sorted keys) so a receipt hash is reproducible on another machine. */
export function canonicalJson(value: unknown): string {
  const walk = (input: unknown): string => {
    if (input === null || typeof input !== "object") return JSON.stringify(input) ?? "null";
    if (Array.isArray(input)) return `[${input.map(walk).join(",")}]`;
    const record = input as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${walk(record[key])}`).join(",")}}`;
  };
  return walk(value);
}

export function isWeightFilePath(path: string): boolean {
  return /\.(safetensors|npz)$/iu.test(path.trim());
}

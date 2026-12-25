// ============================================================
// NotebookEdit Tool - Jupyter notebook cell editing
// ============================================================
// specs/patch-and-structural-edit-tools.md, "NotebookEdit".

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";
import { ToolExecutionTelemetrySchema } from "./performance.js";
import { WriteDiffHunkSchema } from "./write.js";

export const NOTEBOOK_EDIT_TOOL_NAME = "NotebookEdit";

export const NOTEBOOK_EDIT_MODES = ["replace", "insert", "delete"] as const;
export type NotebookEditMode = (typeof NOTEBOOK_EDIT_MODES)[number];

export const NOTEBOOK_CELL_TYPES = ["code", "markdown", "raw"] as const;
export type NotebookCellType = (typeof NOTEBOOK_CELL_TYPES)[number];

function optionalBoolean() {
  return z.preprocess((value) => {
    if (typeof value !== "string") return value;
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
    return value;
  }, z.boolean().optional());
}

function optionalIndex() {
  return z.preprocess((value) => {
    if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
    return value;
  }, contractInteger().min(0).optional());
}

export const NotebookEditInputSchema = z.object({
  notebook_path: z
    .string()
    .describe("The absolute path to the Jupyter notebook (.ipynb) to edit"),
  cell_id: z
    .string()
    .optional()
    .describe(
      "The id of the cell to change. For insert, the new cell goes after this cell (at the start when neither cell_id nor cell_index is given)",
    ),
  cell_index: optionalIndex().describe(
    "0-based position of the cell, used when cell_id is not given. For insert, the position the new cell takes",
  ),
  new_source: z
    .string()
    .optional()
    .describe("The new source of the cell (required for replace and insert)"),
  cell_type: z
    .enum(NOTEBOOK_CELL_TYPES)
    .optional()
    .describe("The cell type. Required for insert; for replace, changes the cell's type"),
  edit_mode: z
    .enum(NOTEBOOK_EDIT_MODES)
    .optional()
    .describe("replace (default), insert or delete"),
  clear_outputs: optionalBoolean().describe(
    "For replace of a code cell: also clear its outputs and execution count (default false)",
  ),
});

export type NotebookEditInput = z.infer<typeof NotebookEditInputSchema>;

export const NotebookEditInputJsonSchema = lazyToolJsonSchema(NotebookEditInputSchema);

export const NotebookEditOutputSchema = z
  .object({
    type: z.literal("update"),
    filePath: z.string(),
    editMode: z.enum(NOTEBOOK_EDIT_MODES),
    cellId: z.string().optional(),
    cellIndex: contractInteger(),
    cellType: z.enum(NOTEBOOK_CELL_TYPES),
    cellCount: contractInteger(),
    content: z.string(),
    originalFile: z.string(),
    structuredPatch: z.array(WriteDiffHunkSchema),
    perf: ToolExecutionTelemetrySchema.optional(),
  })
  .strict();

export type NotebookEditOutput = z.infer<typeof NotebookEditOutputSchema>;

export const NotebookEditOutputJsonSchema = lazyToolJsonSchema(NotebookEditOutputSchema);

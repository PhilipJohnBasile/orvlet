// ============================================================
// Canvas Tool - open and list the living documents the agent and the user share
// ============================================================
// Evidence for parity ledger row 2708 (interactive canvases shared by user and agent).

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const CANVAS_TOOL_NAME = "Canvas";

/** The suffix of a canvas file: the doc artifact living document (specs/doc-artifact.md). */
export const CANVAS_FILE_SUFFIX = ".orvdoc.json";

export const CanvasSummarySchema = z
  .object({
    /** Project-relative path with `/` separators. */
    path: z.string().min(1).max(512),
    title: z.string().min(1).max(200),
    tabs: contractInteger().nonnegative(),
  })
  .strict();

export type CanvasSummary = z.infer<typeof CanvasSummarySchema>;

export const CanvasInputSchema = z
  .object({
    action: z
      .enum(["open", "list"])
      .default("open")
      .describe("open one canvas beside the chat, or list the project's canvases"),
    path: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe("Project-relative path of a .orvdoc.json canvas; required for open"),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.action === "open" && value.path === undefined) {
      context.addIssue({
        code: "custom",
        path: ["path"],
        message: "open needs the project-relative path of a canvas",
      });
    }
    if (value.action === "list" && value.path !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["path"],
        message: "list does not take a path",
      });
    }
  });

export type CanvasInput = z.infer<typeof CanvasInputSchema>;
export const CanvasInputJsonSchema = lazyToolJsonSchema(CanvasInputSchema);

export const CanvasOutputSchema = z
  .object({
    status: z.enum(["opened", "listed", "missing", "refused"]),
    /** The canvas that open found, or every canvas list found (at most 50). */
    canvases: z.array(CanvasSummarySchema).max(50),
    /** A plain reason for missing and refused. */
    message: z.string().max(500).optional(),
  })
  .strict();

export type CanvasOutput = z.infer<typeof CanvasOutputSchema>;
export const CanvasOutputJsonSchema = lazyToolJsonSchema(CanvasOutputSchema);

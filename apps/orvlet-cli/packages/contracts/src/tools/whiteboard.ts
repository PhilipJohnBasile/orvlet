// ============================================================
// Whiteboard Tool - edit the drawn board the user and the agent share
// ============================================================
// Evidence for parity ledger row 2370 (specs/whiteboard-shared-board.md). Operations are atomic
// and never touch the user's pen or eraser strokes.
import { z } from "zod";
import { BoardOperationSchema } from "@orvlet/shared/whiteboard-board";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const WHITEBOARD_TOOL_NAME = "Whiteboard";

export const WhiteboardBoardSummarySchema = z
  .object({
    id: z.string().min(1).max(200),
    name: z.string().min(1).max(200),
    /** Project-relative file inside `.orvlet/whiteboards`. */
    path: z.string().min(1).max(512),
    strokes: contractInteger().nonnegative(),
    shapes: contractInteger().nonnegative(),
    updatedAt: contractInteger().nonnegative(),
  })
  .strict();

export type WhiteboardBoardSummary = z.infer<typeof WhiteboardBoardSummarySchema>;

export const WhiteboardInputSchema = z
  .object({
    action: z
      .enum(["list", "read", "apply"])
      .default("list")
      .describe("list the project's boards, read one board's shapes, or apply shape operations"),
    board: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe("The board's name or id (a file stem also works); required for read and apply"),
    operations: z
      .array(BoardOperationSchema)
      .min(1)
      .max(50)
      .optional()
      .describe("Atomic shape edits; required for apply. addShape, updateShape, removeShape, clearShapes"),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.action === "list" && (value.board !== undefined || value.operations !== undefined)) {
      context.addIssue({ code: "custom", path: ["board"], message: "list takes no board or operations" });
    }
    if (value.action !== "list" && value.board === undefined) {
      context.addIssue({ code: "custom", path: ["board"], message: `${value.action} needs a board name or id` });
    }
    if (value.action === "apply" && value.operations === undefined) {
      context.addIssue({ code: "custom", path: ["operations"], message: "apply needs at least one operation" });
    }
    if (value.action === "read" && value.operations !== undefined) {
      context.addIssue({ code: "custom", path: ["operations"], message: "read takes no operations" });
    }
  });

export type WhiteboardInput = z.infer<typeof WhiteboardInputSchema>;
export const WhiteboardInputJsonSchema = lazyToolJsonSchema(WhiteboardInputSchema);

const WhiteboardShapeSchema = z
  .object({
    id: z.string().min(1).max(64),
    kind: z.string().min(1).max(20),
    x: z.number().optional(),
    y: z.number().optional(),
    x2: z.number().optional(),
    y2: z.number().optional(),
    width: z.number().optional(),
    height: z.number().optional(),
    size: z.number().optional(),
    stroke: z.string().optional(),
    strokeWidth: z.number().optional(),
    fill: z.string().optional(),
    text: z.string().optional(),
    dash: z.string().optional(),
    opacity: z.number().optional(),
    sloppiness: z.number().optional(),
    arrowType: z.string().optional(),
    arrowhead: z.string().optional(),
  })
  .loose();

export const WhiteboardOutputSchema = z
  .object({
    status: z.enum(["listed", "read", "applied", "missing", "refused"]),
    boards: z.array(WhiteboardBoardSummarySchema).max(50).optional(),
    board: WhiteboardBoardSummarySchema.optional(),
    shapes: z.array(WhiteboardShapeSchema).max(500).optional(),
    strokes: contractInteger().nonnegative().optional(),
    message: z.string().max(500).optional(),
  })
  .strict();

export type WhiteboardOutput = z.infer<typeof WhiteboardOutputSchema>;
export const WhiteboardOutputJsonSchema = lazyToolJsonSchema(WhiteboardOutputSchema);

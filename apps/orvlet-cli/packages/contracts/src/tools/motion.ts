// ============================================================
// CreateMotion / EditMotion / ReadMotion contracts (specs/editable-motion.md, "Agent tools",
// parity row 1574). The outline schema is the shared pure one the Host builder also uses.
// ============================================================

import { z } from "zod";
import { motionOutlineSchema } from "@orvlet/shared/motion";
import { orvletMotionResponseSchema } from "@orvlet/shared";
import { lazyToolJsonSchema } from "./json-schema.js";

export const CREATE_MOTION_TOOL_NAME = "CreateMotion";
export const EDIT_MOTION_TOOL_NAME = "EditMotion";
export const READ_MOTION_TOOL_NAME = "ReadMotion";

export const CreateMotionInputSchema = motionOutlineSchema;
export type CreateMotionInput = z.infer<typeof CreateMotionInputSchema>;
export const CreateMotionInputJsonSchema = lazyToolJsonSchema(CreateMotionInputSchema);

const docIdField = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u).describe("docId returned by CreateMotion or ReadMotion.");

export const EditMotionInputSchema = z
  .object({
    docId: docIdField,
    baseVersionHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .describe("versionHash of the version you read; the edit is refused if it is no longer current."),
    operations: z
      .array(
        z
          .object({
            op: z.enum(["setText", "setChartPoint", "setSceneDuration", "setElementStyle", "setElementBox", "removeElement", "setInput"]),
          })
          .passthrough(),
      )
      .min(1)
      .max(64)
      .describe(
        'Scoped changes, e.g. {"op":"setText","elementId":"s1-heading","text":"..."}, {"op":"setChartPoint","elementId":"s2-chart","label":"Q3","value":42}, {"op":"setSceneDuration","sceneId":"scene-2","durationMs":4000}.',
      ),
  })
  .strict();
export type EditMotionInput = z.infer<typeof EditMotionInputSchema>;
export const EditMotionInputJsonSchema = lazyToolJsonSchema(EditMotionInputSchema);

export const ReadMotionInputSchema = z.object({ docId: docIdField.optional() }).strict();
export const ReadMotionInputJsonSchema = lazyToolJsonSchema(ReadMotionInputSchema);

export const MotionToolOutputSchema = z
  .object({
    status: z.enum(["success", "refused", "unavailable", "failed"]),
    response: orvletMotionResponseSchema.optional(),
    error: z.string().optional(),
  })
  .strict();
export type MotionToolOutput = z.infer<typeof MotionToolOutputSchema>;
export const MotionToolOutputJsonSchema = lazyToolJsonSchema(MotionToolOutputSchema);
